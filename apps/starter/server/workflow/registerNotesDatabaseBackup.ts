import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import type { App } from '@db3.ai/app';
import { QueueableJob, QueueTerminalError, type QueueableJobContext } from '@db3.ai/app/queue';

interface BackupIdentity {
	version: 1;
	id: string;
	createdAt: string;
	trigger: 'manual' | 'schedule';
	database: string;
	path: string;
}

interface BackupManifest extends BackupIdentity {
	size: number;
	sha256: string;
}

/** Registers the durable Notes job and configures its app-owned backup policy. */
export function registerNotesDatabaseBackup(application: App): void {
	const directory = process.env.DB3_NOTES_BACKUP_DIR;
	const options = process.env.DB3_NOTES_BACKUP_CLIENT_FILE;
	const delivery = new AsyncLocalStorage<QueueableJobContext>();
	if (directory && options) {
		application.db.setBackupHandler(async request => {
			const db = application.db.knex;
			const row = await db.select(db.raw('DATABASE() AS schemaName')).first();
			return publishBackup(directory, options, backupIdentity(request, row?.schemaName),
				() => delivery.getStore()?.assertOwnership?.());
		});
	}

	/** Delegates the saved request to the policy installed by the app. */
	class NotesDatabaseBackup extends QueueableJob {
		static readonly jobName = 'demo.database-backup';

		/** Keeps the delivery's ownership check available until publication. */
		override async handle(context: QueueableJobContext): Promise<void> {
			if (!directory || !options) throw new QueueTerminalError('Database backup has not been configured for this application.');
			await delivery.run(context, () => application.db.backup(this.data));
		}
	}
	application.queue.registerJob(NotesDatabaseBackup);
}

/** Builds the immutable file identity from validated metadata and the active schema. */
function backupIdentity(request: Record<string, unknown>, database: unknown): BackupIdentity {
	const { backupId, createdAt, trigger } = request;
	if (typeof backupId !== 'string' || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(backupId)
		|| typeof createdAt !== 'string' || createdAt.length !== 24 || !Number.isFinite(Date.parse(createdAt))
		|| new Date(createdAt).toISOString() !== createdAt || (trigger !== 'manual' && trigger !== 'schedule')) {
		throw new QueueTerminalError('Invalid Notes database backup request.');
	}
	if (typeof database !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(database)) {
		throw new QueueTerminalError('Invalid Notes database name for backup.');
	}
	return { version: 1, id: backupId, createdAt, trigger, database, path: backupId + '/database.sql' };
}

/** Makes the private SQL and manifest visible together and accepts identical replays. */
async function publishBackup(directory: string, options: string, identity: BackupIdentity,
	assertOwnership: () => Promise<void> | undefined): Promise<BackupManifest> {
	const target = join(directory, identity.id);
	const previous = await readBackup(target, identity);
	if (previous) return previous;
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const stage = await mkdtemp(join(directory, '.pending-'));
	try {
		const output = join(stage, 'database.sql');
		await writeDump(options, identity.database, output);
		const digest = await dumpDigest(output);
		if (digest.size === 0) throw new Error('Could not verify the Notes database dump.');
		const manifest = { ...identity, ...digest };
		await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
		await assertOwnership();
		try {
			await rename(stage, target);
		} catch (error) {
			const winner = await readBackup(target, identity);
			if (winner) return winner;
			throw error;
		}
		return manifest;
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}

/** Streams the MariaDB client output into a private file using the operator's client settings. */
async function writeDump(options: string, database: string, output: string): Promise<void> {
	const file = await open(output, 'wx', 0o600);
	try {
		await new Promise<void>((resolve, reject) => {
			const client = spawn('mariadb-dump', [
				'--defaults-file=' + options, '--single-transaction', '--quick', '--skip-lock-tables',
				'--no-tablespaces', '--hex-blob', '--default-character-set=utf8mb4', database,
			], { stdio: ['ignore', file.fd, 'ignore'] });
			/** Keeps client diagnostics out of persisted job metadata. */
			const failed = () => reject(new Error('Could not create the Notes database dump.'));
			client.once('error', failed);
			client.once('close', code => code === 0 ? resolve() : failed());
		});
	} finally {
		await file.close();
	}
}

/** Checks the original request binding and bytes before acknowledging a completed archive. */
async function readBackup(target: string, identity: BackupIdentity): Promise<BackupManifest | undefined> {
	const raw = await readFile(join(target, 'manifest.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	});
	if (raw === undefined) return undefined;
	const manifest = JSON.parse(raw) as BackupManifest | null;
	const fields = Object.keys(identity) as Array<keyof BackupIdentity>;
	if (!manifest || fields.some(key => manifest[key] !== identity[key])) {
		throw new QueueTerminalError('Notes backup ID is already bound to a different request.');
	}
	const digest = await dumpDigest(join(target, 'database.sql')).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	});
	if (!digest?.size || digest.size !== manifest.size || digest.sha256 !== manifest.sha256) {
		throw new QueueTerminalError('The completed Notes backup failed verification.');
	}
	return manifest;
}

/** Hashes the archive and counts its bytes with bounded memory. */
async function dumpDigest(path: string): Promise<Pick<BackupManifest, 'size' | 'sha256'>> {
	const hash = createHash('sha256');
	let size = 0;
	for await (const chunk of createReadStream(path)) {
		size += chunk.length;
		hash.update(chunk);
	}
	return { size, sha256: hash.digest('hex') };
}
