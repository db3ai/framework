import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [go, rust, ...options] = process.argv.slice(2);
if (!go || !rust || options.length > 1 || (options.length === 1 && options[0] !== '--check')) {
	throw new Error('Usage: node contracts/stage-edition-docs.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
}
const target = fileURLToPath(new URL('../apps/framework/content/native-edition-guides.json', import.meta.url));

/** Captures exact guide bytes while keeping local machine paths out of the public package. */
async function capture(checkout, source) {
	const bytes = await readFile(resolve(checkout, source));
	return { source, sha256: createHash('sha256').update(bytes).digest('hex'), markdown: bytes.toString('utf8') };
}

const [goGuide, rustGuide] = await Promise.all([capture(go, 'README.md'), capture(rust, 'docs/EDITION.md')]);
const saved = JSON.stringify({ format: 1, go: goGuide, rust: rustGuide }, null, '\t') + '\n';
if (options.length) {
	if (saved !== await readFile(target, 'utf8')) throw new Error('Native edition guides changed. Regenerate the documentation snapshot.');
	console.log('Native documentation snapshots match their source guides.');
} else {
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, saved);
}
