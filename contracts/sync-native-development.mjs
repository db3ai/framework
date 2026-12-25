import { copyFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [go, rust, flag] = process.argv.slice(2);
if (!go || !rust || (flag !== '--check' && flag !== undefined)) {
	throw new Error('Pass the Go and Rust checkouts and optionally --check.');
}
for (const file of ['nativeDevelopment.mjs', 'nativeDevelopmentWeb.mjs']) {
	const source = fileURLToPath(new URL(`../packages/create/src/${file}`, import.meta.url));
	const expected = await readFile(source);
	for (const checkout of [go, rust]) {
		const target = resolve(checkout, 'db3/dev', file);
		if (flag === '--check') {
			if (!expected.equals(await readFile(target))) throw new Error(`Update ${file} in ${checkout}.`);
		} else {
			await copyFile(source, target);
		}
	}
}
