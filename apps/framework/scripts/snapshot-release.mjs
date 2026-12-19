import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run only against a reviewed framework release. The tag's own article registry is executable source.
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Supply a release version such as 0.1.1.');
const tag = 'framework-v' + version;
const commit = execFileSync('git', ['rev-parse', '--verify', tag + '^{commit}'], { encoding: 'utf8' }).trim();
const stage = await mkdtemp(join(tmpdir(), 'framework-tag-'));
try {
	const source = 'apps/framework/client';
	const archive = execFileSync('git', ['archive', commit, source], {
		cwd: new URL('../../../', import.meta.url), maxBuffer: 64 * 1024 * 1024,
	});
	execFileSync('tar', ['-xf', '-', '-C', stage], { input: archive });
	const { docArticles } = await import(pathToFileURL(join(stage, source, 'docs.ts')).href);
	if (!docArticles?.length) throw new Error('The release has no documentation catalogue.');
	const sha256 = createHash('sha256').update(JSON.stringify(docArticles)).digest('hex');
	const target = new URL('../content/editions/typescript-' + version + '.json', import.meta.url);
	await writeFile(target, JSON.stringify({ tag, commit, sha256, articles: docArticles }) + '\n', { flag: 'wx' });
	console.log(tag, commit, docArticles.length, 'articles', sha256);
} finally {
	await rm(stage, { recursive: true, force: true });
}
