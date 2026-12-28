import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { nativeDevelopmentWeb } from '../../packages/create/src/nativeDevelopmentWeb.mjs';

const compiler = `
import { watch } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
const source = await readFile('source.go', 'utf8');
const script = '#!/usr/bin/env node\\n' + [
	"const fs = require('node:fs')",
	'fs.appendFileSync("started.log", ' + JSON.stringify(source + '\\n') + ')',
	'setTimeout(() => process.exit(0), 60_000)',
	"console.log('fixture web ready')",
].join('\\n');
await writeFile('compiled-web', script, { mode: 0o700 });
if (source === 'superseded') {
	const release = new Promise((resolve, reject) => {
		const watcher = watch('.', (_event, file) => {
			if (file === 'release-build') { watcher.close(); resolve(); }
		});
		watcher.once('error', reject);
	});
	await writeFile('completed-build', source);
	await release;
}
`;

/** Waits for the fixture compiler's file notification without repeatedly checking the filesystem. */
async function waitForBuildMarker(root, name) {
	if (existsSync(resolve(root, name))) return;
	const seen = Promise.withResolvers();
	const watcher = watch(root, (_event, file) => { if (file === name) seen.resolve(); });
	watcher.once('error', seen.reject);
	const timeout = setTimeout(() => seen.reject(new Error(`The fixture never recorded ${name}.`)), 8000);
	try {
		if (!existsSync(resolve(root, name))) await seen.promise;
	} finally {
		clearTimeout(timeout);
		watcher.close();
	}
}

test('keeps the active web role and discards a completed build when a newer save has arrived', { timeout: 24_000, skip: process.platform === 'win32' }, async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'db3-native-build-generation-'));
	const signal = new AbortController();
	const watcher = new EventEmitter();
	const reload = Promise.withResolvers();
	let web;
	let timeout;
	try {
		const directory = resolve(root, 'staged');
		const source = resolve(root, 'source.go');
		await mkdir(directory);
		await writeFile(source, 'original');
		await writeFile(resolve(root, 'compile.mjs'), compiler);
		web = nativeDevelopmentWeb({
			root, directory, environment: process.env, signal: signal.signal, prebuilt: false,
			profile: { runtime: 'go', build: [process.execPath, 'compile.mjs'], processes: { web: ['./compiled-web'] }, ready: 'fixture web ready' },
			onReload: reload.resolve,
		});
		await web.start(watcher);
		await writeFile(source, 'superseded');
		watcher.emit('all', 'change', source);
		await waitForBuildMarker(root, 'completed-build');
		assert.equal(web.ready, true);
		assert.equal(await readFile(resolve(root, 'started.log'), 'utf8'), 'original\n');
		await writeFile(source, 'latest');
		watcher.emit('all', 'change', source);
		await writeFile(resolve(root, 'release-build'), 'release');
		timeout = setTimeout(() => reload.reject(new Error('The latest fixture build did not start.')), 8000);
		await reload.promise;
		assert.equal(web.ready, true);
		assert.equal(await readFile(resolve(root, 'started.log'), 'utf8'), 'original\nlatest\n');
	} finally {
		clearTimeout(timeout);
		signal.abort();
		try { await web?.close(); }
		finally { await rm(root, { recursive: true, force: true }); }
	}
});
