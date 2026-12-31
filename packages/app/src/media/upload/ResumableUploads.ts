import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { MediaUploadError } from './MediaUploadError';
import { matchesUploadSignature, UPLOAD_SIGNATURE_BYTES, type MediaUploadType } from './mediaUploadTypes';

/** How long an unfinished upload is kept by default: one day. */
export const RESUMABLE_UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** A claim older than this is left by a process that died: one hour, longer than storing any finished file takes. */
export const STALE_CLAIM_MS = 60 * 60 * 1000;

/** Most unfinished uploads one person can have open at once. */
export const MAX_OPEN_UPLOADS_PER_OWNER = 16;

/** Server-generated identifiers are the only names accepted by the staging directory. */
const identifier = /^[0-9a-f]{32}$/;

/** One upload that arrives in parts, as saved beside its bytes. */
export interface ResumableUpload {
	/** Random id, used in the upload's address. */
	id: string;
	/** Who started it; only they can add to it. */
	owner: string;
	/** What it was started for, such as the route and its parameters; a part sent for anything else is refused. */
	scope: string;
	/** File name as sent. */
	name: string;
	/** Size the whole file will be, in bytes. */
	length: number;
	/** When it is removed if still unfinished, in epoch milliseconds. */
	expiresAt: number;
	/** What finishing it answered, kept so a client that lost the answer can ask again. */
	result?: unknown;
}

/**
 * Unfinished uploads that arrive in parts, kept as files in one directory: the bytes so far in
 * `<id>.part` and the details in `<id>.json`. Each part is streamed to the end of the file, so no
 * part is held in memory, and the file's size is how much has arrived. The directory must be one
 * every web process of the app can reach.
 *
 * The first bytes are checked against the kind the name claims as soon as they arrive, so a
 * renamed file is refused before the rest is sent. Finishing reads the whole file back through
 * the normal upload checks.
 */
export class ResumableUploads {
	/**
	 * @param directory - Where unfinished uploads are kept.
	 * @param lifetimeMs - How long an unfinished upload is kept.
	 */
	constructor(readonly directory: string, readonly lifetimeMs = RESUMABLE_UPLOAD_LIFETIME_MS) {}

	/**
	 * Starts an upload. Expired uploads are removed first, so the directory cleans itself
	 * as uploads come in.
	 *
	 * @param input - Who is uploading, for what, the name and the whole size.
	 * @returns The new upload.
	 */
	async create(input: { owner: string; scope: string; name: string; length: number; maxBytes: number }): Promise<ResumableUpload> {
		if (!Number.isSafeInteger(input.length) || input.length < 1) throw new MediaUploadError(`${input.name} is empty.`);
		if (input.length > input.maxBytes) throw new MediaUploadError(`${input.name} is larger than ${formatBytes(input.maxBytes)}.`);
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const open = await this.#sweep(input.owner);
		if (open >= MAX_OPEN_UPLOADS_PER_OWNER) throw new MediaUploadError('Too many uploads are unfinished. Finish or cancel some first.');
		const upload: ResumableUpload = { id: randomBytes(16).toString('hex'), owner: input.owner, scope: input.scope, name: input.name, length: input.length, expiresAt: Date.now() + this.lifetimeMs };
		await writeFile(this.#path(upload.id, 'part'), '', { flag: 'wx', mode: 0o600 });
		try {
			await this.#save(upload);
		} catch (error) {
			await this.remove(upload.id);
			throw error;
		}
		return upload;
	}

	/**
	 * An upload and how many bytes of it have arrived, when it exists, is not expired and
	 * belongs to `owner` and `scope`.
	 */
	async find(id: string, owner: string, scope: string): Promise<{ upload: ResumableUpload; offset: number } | null> {
		if (!identifier.test(id)) return null;
		const upload = await this.#read(id);
		if (!upload || upload.owner !== owner || upload.scope !== scope || upload.expiresAt <= Date.now()) return null;
		if (upload.result !== undefined) return { upload, offset: upload.length };
		const size = await stat(this.#path(id, 'part')).then(file => file.size, () => null);
		if (size !== null) return { upload, offset: size };
		// Completion can publish the receipt and remove the bytes between the two reads.
		const latest = await this.#read(id);
		if (latest?.result !== undefined && latest.owner === owner && latest.scope === scope && latest.expiresAt > Date.now()) {
			return { upload: latest, offset: latest.length };
		}
		return null;
	}

	/**
	 * Claims an upload for one request, across every process sharing the directory, by creating
	 * `<id>.lock` exclusively. Hold it from reading the offset until the part is written and,
	 * for the last part, until the finished file is stored and its answer saved, so a retry
	 * can neither append the same bytes twice nor store the file twice. A claim older than
	 * {@link STALE_CLAIM_MS} is from a process that died and is taken over.
	 *
	 * @param id - The upload's id.
	 * @returns Releases the claim.
	 * @throws ResumableUploadConflict when another request holds it.
	 */
	async claim(id: string): Promise<() => Promise<void>> {
		const path = this.#path(id, 'lock');
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const file = await open(path, 'wx', 0o600);
				await file.close();
				return () => rm(path, { force: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
				const since = await stat(path).then(file => Date.now() - file.mtimeMs, () => 0);
				if (since < STALE_CLAIM_MS) break;
				await rm(path, { force: true });
			}
		}
		throw new ResumableUploadConflict('Another part of this upload is still being handled. Try again shortly.');
	}

	/**
	 * Adds one part to the end of an upload, while holding its {@link claim}. The part must start
	 * where the upload stands; it may be cut short by a dropped connection, and what arrived is kept.
	 *
	 * @param upload - The upload, from {@link find}.
	 * @param offset - Where the client says the part starts.
	 * @param part - The part's bytes as they arrive.
	 * @param type - Kind the name claims, checked once the first bytes are in; null takes any file.
	 * @returns How many bytes of the upload have arrived now.
	 */
	async append(upload: ResumableUpload, offset: number, part: Readable, type: MediaUploadType | null): Promise<number> {
		const path = this.#path(upload.id, 'part');
		const before = (await stat(path)).size;
		if (offset !== before) { part.resume(); throw new ResumableUploadConflict(`This upload is at byte ${before}, not ${offset}.`); }
		const room = upload.length - before;
		const tooLong = await writePart(part, path, room);
		if (tooLong) { await this.remove(upload.id); throw new MediaUploadError(`${upload.name} is longer than the size it was started with.`); }
		const after = (await stat(path)).size;
		if (type && before < UPLOAD_SIGNATURE_BYTES && (after >= UPLOAD_SIGNATURE_BYTES || after === upload.length)) {
			const head = await this.#head(path);
			if (!matchesUploadSignature(type, head)) { await this.remove(upload.id); throw new MediaUploadError(`${upload.name} is not a ${type.label} file.`); }
		}
		return after;
	}

	/** The whole file of a finished upload, read from disk as it is streamed on. */
	read(upload: ResumableUpload): Readable {
		return createReadStream(this.#path(upload.id, 'part'));
	}

	/**
	 * Keeps what finishing an upload answered and removes its bytes. The details stay until the
	 * upload would have expired, so a client that lost the answer can send the last part again.
	 */
	async finish(upload: ResumableUpload, result: unknown): Promise<void> {
		await this.#save({ ...upload, result: result ?? null });
		await rm(this.#path(upload.id, 'part'), { force: true });
	}

	/** Removes an upload and whatever of it arrived. */
	async remove(id: string): Promise<void> {
		await Promise.all([rm(this.#path(id, 'part'), { force: true }), rm(this.#path(id, 'json'), { force: true })]);
	}

	/** Removes expired uploads and counts the ones `owner` still has open. */
	async #sweep(owner: string): Promise<number> {
		let open = 0;
		for (const entry of await readdir(this.directory)) {
			if (!entry.endsWith('.json')) continue;
			const id = entry.slice(0, -5);
			if (!identifier.test(id)) continue;
			const upload = await this.#read(id);
			if (!upload || upload.expiresAt <= Date.now()) await this.#discardExpired(id);
			else if (upload.owner === owner && upload.result === undefined) open++;
		}
		return open;
	}

	/** Removes an expired session only after acquiring the same claim used by its writer. */
	async #discardExpired(id: string): Promise<void> {
		let release: () => Promise<void>;
		try {
			release = await this.claim(id);
		} catch (error) {
			if (error instanceof ResumableUploadConflict) return;
			throw error;
		}
		try {
			const current = await this.#read(id);
			if (!current || current.expiresAt <= Date.now()) await this.remove(id);
		} finally {
			await release();
		}
	}

	/** Publishes complete metadata atomically so readers never observe a partial reply. */
	async #save(upload: ResumableUpload): Promise<void> {
		const path = this.#path(upload.id, 'json');
		const temporary = path + '.' + randomBytes(8).toString('hex') + '.tmp';
		try {
			await writeFile(temporary, JSON.stringify(upload), { flag: 'wx', mode: 0o600 });
			await rename(temporary, path);
		} finally {
			await rm(temporary, { force: true });
		}
	}

	/** An upload's saved details, or null when missing or unreadable. */
	async #read(id: string): Promise<ResumableUpload | null> {
		try { return JSON.parse(await readFile(this.#path(id, 'json'), 'utf8')) as ResumableUpload; }
		catch { return null; }
	}

	/** The first bytes of a file, for its signature. */
	async #head(path: string): Promise<Buffer> {
		const file = await open(path, 'r');
		try {
			const head = Buffer.alloc(UPLOAD_SIGNATURE_BYTES);
			const { bytesRead } = await file.read(head, 0, UPLOAD_SIGNATURE_BYTES, 0);
			return head.subarray(0, bytesRead);
		} finally { await file.close(); }
	}

	/** Path of one of an upload's two files. */
	#path(id: string, kind: 'part' | 'json' | 'lock'): string {
		if (!identifier.test(id)) throw new Error('Invalid resumable upload identifier.');
		return join(this.directory, `${id}.${kind}`);
	}
}

/**
 * Streams a part to the end of the file, up to `room` bytes. Bytes past `room` are read and
 * discarded rather than the stream destroyed, so an HTTP request ends normally and its refusal
 * can still be answered. A dropped connection keeps what arrived.
 *
 * @returns Whether the part was longer than `room`.
 */
async function writePart(part: Readable, path: string, room: number): Promise<boolean> {
	const file = createWriteStream(path, { flags: 'a' });
	// Listened from the start, so a failing disk (such as a full volume) is reported, never uncaught.
	let failed: Error | null = null;
	file.on('error', error => { failed ??= error; });
	let received = 0;
	try {
		for await (const value of part) {
			if (failed) break;
			const chunk = Buffer.from(value as Uint8Array);
			received += chunk.length;
			if (received > room) continue;
			if (!file.write(chunk)) await once(file, 'drain').catch(() => {});
		}
	} catch {
		// The connection dropped: keep what arrived so the client can resume.
	} finally {
		file.end();
		await finished(file).catch(() => {});
	}
	if (failed) { part.resume(); throw new Error('The upload could not be written to disk.', { cause: failed }); }
	return received > room;
}

/** A part was sent at the wrong place, or while another part of the same upload was arriving. HTTP answers 409. */
export class ResumableUploadConflict extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ResumableUploadConflict';
	}
}

/** A byte count as people read it, such as "20 MB". */
function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${Math.round(bytes / 1024 / 1024 / 1024 * 10) / 10} GB`;
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} bytes`;
}
