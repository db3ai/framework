#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const START = '<!-- @db3.ai/app:start -->';
const END = '<!-- @db3.ai/app:end -->';
const usage = 'Usage: db3-agents [--target PATH] [--check | --update]\n       db3-agents --instructions';

await run(process.argv.slice(2)).catch(error => {
	console.error(error.message);
	process.exitCode = 1;
});

/** Adds, checks or refreshes the installed block independently of the app. */
async function run(args) {
	if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
		console.log(usage);
		return;
	}
	if (args.length === 1 && args[0] === '--instructions') {
		process.stdout.write(await readFile(new URL('../agent-instructions.md', import.meta.url), 'utf8'));
		return;
	}
	const options = parseArguments(args);
	const path = resolve(options.target);
	const previous = await readInstructions(path);
	const markers = bounds(previous.content);
	if (options.check) {
		if (!markers) throw new Error(path + ' does not contain the @db3.ai/app instruction scaffold.');
		console.log(path + ' contains the @db3.ai/app instruction scaffold.');
		return;
	}
	if (markers && !options.update) {
		console.log(path + ' already contains the @db3.ai/app instruction scaffold.');
		return;
	}
	const template = await readFile(new URL('../templates/AGENTS.md', import.meta.url), 'utf8');
	const updated = merge(previous.content, markers, template);
	if (updated !== previous.content) await publish(path, previous, updated);
	console.log((markers ? 'Updated' : 'Added') + ' the @db3.ai/app instructions in ' + path + '.');
}

/** Validates supported flags before resolving or opening the target. */
function parseArguments(args) {
	const parsed = { target: 'AGENTS.md', check: false, update: false };
	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		if (argument === '--check' || argument === '--update') {
			parsed[argument.slice(2)] = true;
		} else if (argument === '--target') {
			const target = args[++index];
			if (!target || target.startsWith('--')) throw new Error('--target requires a file path.');
			parsed.target = target;
		} else {
			throw new Error('Unknown db3-agents option ' + JSON.stringify(argument) + '.');
		}
	}
	if (parsed.check && parsed.update) throw new Error('--check and --update cannot be used together.');
	return parsed;
}

/** Loads a regular UTF-8 instruction file without changing it. */
async function readInstructions(path) {
	const info = await lstat(path).catch(error => {
		if (error.code === 'ENOENT') return null;
		throw error;
	});
	if (!info) return { content: '', mode: null };
	if (!info.isFile()) throw new Error(path + ' must be a regular instruction file.');
	const bytes = await readFile(path);
	const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	return { content, mode: info.mode & 0o777 };
}

/** Resolves one ordered pair of markers and refuses ambiguous instructions. */
function bounds(content) {
	const start = content.indexOf(START);
	const end = content.indexOf(END);
	if (start < 0 && end < 0) return null;
	if (start < 0 || end < start || start !== content.lastIndexOf(START) || end !== content.lastIndexOf(END)) {
		throw new Error('Framework markers must form one complete ordered block.');
	}
	return { start, end: end + END.length };
}

/** Keeps the original bytes outside the framework block, including adjacent whitespace. */
function merge(content, markers, template) {
	const newline = content.includes('\r\n') ? '\r\n' : '\n';
	const block = template.replaceAll('\n', newline);
	if (markers) return content.slice(0, markers.start) + block.trimEnd() + content.slice(markers.end);
	if (!content) return block;
	const blank = newline + newline;
	const separator = content.endsWith(blank) ? '' : content.endsWith(newline) ? newline : blank;
	return content + separator + block;
}

/** Publishes complete content after checking that the target still matches the original. */
async function publish(path, previous, content) {
	const temporary = join(dirname(path), '.db3-agents-' + randomUUID());
	const file = await open(temporary, 'wx', 0o666);
	try {
		try {
			await file.writeFile(content, 'utf8');
			if (previous.mode !== null) await file.chmod(previous.mode);
		} finally {
			await file.close();
		}
		const current = await readInstructions(path);
		if (current.mode !== previous.mode || current.content !== previous.content) {
			throw new Error(path + ' changed while preparing the instruction update.');
		}
		if (previous.mode === null) await link(temporary, path);
		else await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}
