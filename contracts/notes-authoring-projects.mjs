import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createProject } from '../packages/create/src/createProject.mjs';
import { listStarterFiles } from '../packages/create/src/starterFiles.mjs';
import { notesWebRoles, prepare, preparedNativeNotes } from './notes-process-fixture.mjs';

const execute = promisify(execFile);

/** Selects the editable Notes sources, installed dependencies and initial binaries for authoring fixtures. */
export function notesAuthoringEditions(go, rust) {
	const packaged = Boolean(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP);
	const baselines = preparedNativeNotes();
	assert.ok(!packaged || baselines, 'Packaged authoring checks require the compatibility gate builds.');
	return notesWebRoles(resolve(go), resolve(rust), baselines ?? {}).map(edition => ({
		...edition,
		source: edition.cwd,
		packaged,
		prefix: edition.prefix.map(path => resolve(edition.cwd, path)),
	}));
}

/** Stages editable sources with the selected framework and keeps prior release snapshots available. */
export async function stageNotesAuthoringProject(edition, destination, source = edition.source) {
	if (edition.name === 'TypeScript') {
		if (source === edition.source) {
			await createProject(destination);
		} else {
			await mkdir(destination);
			for (const file of await listStarterFiles(source)) {
				const target = resolve(destination, file);
				await mkdir(dirname(target), { recursive: true });
				await copyFile(resolve(source, file), target);
			}
		}
		const modules = resolve(edition.source, edition.packaged ? 'node_modules' : '../../node_modules');
		await symlink(modules, resolve(destination, 'node_modules'), 'dir');
		return;
	}

	const generated = new Set(['.git', '.db3', '.cache', 'node_modules', 'target', 'dist', 'dist-server']);
	const binaries = resolve(source, 'bin');
	await cp(source, destination, {
		recursive: true,
		/** Excludes the source project's credentials and local build products. */
		filter(file) {
			const name = basename(file);
			return file !== binaries && !generated.has(name) && !name.startsWith('.env');
		},
	});
}

/** Builds from newly copied inputs so a shared Cargo cache cannot reuse a newer binary from another checkout. */
export async function withFreshRustNotesSource(source, scratch, build) {
	const project = await mkdtemp(resolve(scratch, 'rust-notes-source-'));
	try {
		await stageNotesAuthoringProject({ name: 'Rust', source }, project);
		return await build(project);
	} finally {
		await rm(project, { recursive: true, force: true });
	}
}

/** Compiles an edited Notes app against the same framework selected for its baseline. */
export async function buildNotesAuthoringProject(edition, project, binary) {
	if (edition.name === 'TypeScript') return edition.command;
	if (edition.name === 'Go') {
		const args = ['build', '-mod=readonly', '-o', binary, './cmd/db3-notes'];
		prepare('Go Notes authoring build', edition.packaged ? 'sh' : 'go',
			edition.packaged ? ['scripts/go.sh', ...args] : args, project);
		return binary;
	}
	const target = resolve(edition.source, process.env.CARGO_TARGET_DIR || 'target');
	prepare('Rust Notes authoring build', 'cargo', [
		'build', '--locked', '-p', 'db3-demo', '--no-default-features', '--target-dir', target,
	], project);
	await copyFile(resolve(target, 'debug', process.platform === 'win32' ? 'db3-demo.exe' : 'db3-demo'), binary);
	return binary;
}

/** Runs a Notes maintenance command and captures its receipt even for a planned refusal. */
export async function migrationNotesCommand(edition, runtime, cwd, env, args, expected = 0) {
	const result = await execute(runtime, [...edition.prefix, ...args], { cwd, env, timeout: 60_000 })
		.then(({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
			error => ({ status: error.code ?? error.signal, stdout: error.stdout, stderr: error.stderr }));
	assert.equal(result.status, expected, `${edition.name} ${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
	return result.stdout;
}
