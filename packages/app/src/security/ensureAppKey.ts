import {
	accessSync, chmodSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync,
	readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'dotenv';
import { Security } from './Security';
import { SecurityError } from './SecurityError';

/**
 * Returns the conventional `APP_KEY`, generating it in `.env` when missing.
 *
 * Applications should normally call this from their security config after
 * checking the environment. Existing non-empty values are preserved so invalid
 * keys fail normal security validation instead of being silently replaced.
 *
 * @returns Existing or newly generated application key.
 * @throws {SecurityError} When `.env` cannot be read or updated.
 *
 * @example
 * export default defineConfig({
 * 	key: env.string('APP_KEY') || ensureAppKey(),
 * });
 */
export function ensureAppKey(): string {
	const environmentKey = process.env.APP_KEY?.trim();

	if (environmentKey) return environmentKey;

	try {
		const key = provisionKey(resolve(process.cwd(), '.env'));
		process.env.APP_KEY = key;
		return key;
	} catch (error) {
		if (error instanceof SecurityError) throw error;

		throw new SecurityError(
			'Application security could not persist APP_KEY to ".env".',
			{ cause: error },
		);
	}
}

/** Reads one complete regular file, preserving the existing permissions for an update. */
function readKeyFile(path: string): { content: string; mode: number } | undefined {
	try {
		const info = statSync(path);
		if (!info.isFile()) throw new Error('Expected a regular settings file.');
		return { content: readFileSync(path, 'utf8'), mode: info.mode & 0o777 };
	} catch (error) {
		if (!hasCode(error, 'ENOENT')) throw error;
		return undefined;
	}
}

/** Publishes one candidate before any caller updates .env so concurrent retries reuse it. */
function provisionKey(path: string): string {
	let linked = false;
	try {
		linked = lstatSync(path).isSymbolicLink();
	} catch (error) {
		if (!hasCode(error, 'ENOENT')) throw error;
	}
	const file = linked ? realpathSync(path) : path;
	const pending = file + '.db3-app-key.pending';
	const before = readKeyFile(file);
	const existing = parse(before?.content ?? '').APP_KEY?.trim();
	if (existing) return existing;
	if (before) accessSync(file, constants.W_OK);

	let prepared = readKeyFile(pending)?.content;
	if (prepared === undefined) {
		try {
			writeKeyFile(pending, Security.generateKey(), 0o600, temporary => linkSync(temporary, pending));
		} catch (error) {
			if (!hasCode(error, 'EEXIST')) throw error;
		}
		prepared = readKeyFile(pending)?.content;
	}

	// Read after the claim. A peer may already have published the key and retired its candidate.
	const state = readKeyFile(file);
	const content = state?.content ?? '';
	const values = parse(content);
	const published = values.APP_KEY?.trim();
	if (published) {
		removeCandidate(pending);
		return published;
	}
	if (!prepared || prepared.length !== 51 || !/^base64:[A-Za-z0-9+/]{43}=$/.test(prepared)) {
		throw new Error('The pending application key is invalid.');
	}
	const keyLine = `APP_KEY=${prepared}`;
	const candidate = content.replace(/^(?:export[ \t]+)?APP_KEY[ \t]*=[^\r\n]*/m, keyLine);
	const replaced = parse(candidate);
	const otherNames = new Set([...Object.keys(values), ...Object.keys(replaced)]);
	otherNames.delete('APP_KEY');
	const safeReplacement = replaced.APP_KEY === prepared
		&& [...otherNames].every(name => values[name] === replaced[name]);
	const updated = safeReplacement ? candidate : `${content}${content && !content.endsWith('\n') ? '\n' : ''}${keyLine}\n`;
	writeKeyFile(file, updated, state?.mode ?? 0o600, temporary => renameSync(temporary, file));
	removeCandidate(pending);
	return prepared;
}

/** Flushes a private sibling before making a complete key file visible. */
function writeKeyFile(path: string, content: string, mode: number, publish: (temporary: string) => void): void {
	const directory = mkdtempSync(path + '.');
	const temporary = join(directory, 'value');
	try {
		const file = openSync(temporary, 'wx', 0o600);
		try {
			writeFileSync(file, content, 'utf8');
			chmodSync(temporary, mode);
			fsyncSync(file);
		} finally {
			closeSync(file);
		}
		publish(temporary);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** Tidies the recoverable candidate after the durable app setting has been published. */
function removeCandidate(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (!hasCode(error, 'ENOENT')) throw error;
	}
}

/** Checks a filesystem error without including paths or values in key diagnostics. */
function hasCode(error: unknown, code: string): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
