import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const packages = new URL('../packages/', import.meta.url);
const output = new URL('./public-exports.json', import.meta.url);
const snapshots = {};

for (const entry of readdirSync(packages, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
	if (!entry.isDirectory() || entry.name === 'node_modules') continue;
	const manifest = JSON.parse(readFileSync(new URL(`${entry.name}/package.json`, packages), 'utf8'));
	if (typeof manifest.name !== 'string') throw new Error(`Missing package name for ${entry.name}`);
	const explicit = Object.keys(typeof manifest.exports === 'object' ? manifest.exports : {}).filter(key => key.startsWith('.'));
	const exports = explicit.length ? explicit : manifest.exports || manifest.main || manifest.module ? ['.'] : [];
	snapshots[manifest.name] = { exports: exports.sort(), commands: Object.keys(manifest.bin ?? {}).sort() };
}

const next = `${JSON.stringify(snapshots, null, '\t')}\n`;
if (process.argv[2] === '--write') {
	writeFileSync(output, next);
} else if (readFileSync(output, 'utf8') !== next) {
	throw new Error('Public framework entry points changed. Review edition coverage and regenerate contracts/public-exports.json.');
}
