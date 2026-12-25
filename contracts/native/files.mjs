import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';

const sourceExtensions = new Set(['.go', '.rs', '.mod', '.sum', '.toml', '.lock', '.md', '.json', '.txt', '.sql',
	'.html', '.css', '.js', '.mjs', '.svg']);
const sourceNames = new Set(['LICENSE', 'Dockerfile', '.dockerignore', '.gitignore']);
// Native packages embed these generated assets and include the vocabulary's notice.
const embeddedAssets = new Set([
	'src/media/tests/fixtures/pictures.docx', 'media/testdata/pictures.docx',
	'ai/internal/cl100k/data.bin', 'src/ai/cl100k.bin', 'src/ai/cl100k.LICENSE',
	'ai/workspace-skills.sh', 'src/ai/workspace-skills.sh',
]);

/** Collects reviewed source paths, skipping child modules or explicitly named build output. */
export async function sourceFiles(root, paths, omit = new Set()) {
	const result = [];
	for (const path of paths) await visit(path);
	return result.sort();

	/** Traverses a known source subtree without following links. */
	async function visit(path) {
		if (omit.has(path)) return;
		const name = path.split('/').at(-1);
		if (name === '.DS_Store') return;
		if (!/^[a-zA-Z0-9._-]+$/.test(name) || name.startsWith('.') && !sourceNames.has(name)) {
			throw new Error(`Unreviewed native source path: ${path}`);
		}
		const stat = await lstat(join(root, path));
		if (stat.isDirectory()) {
			for (const entry of await readdir(join(root, path))) await visit(`${path}/${entry}`);
			return;
		}
		if (!stat.isFile() || (!sourceNames.has(name) && !sourceExtensions.has(extname(name)) && !embeddedAssets.has(path))) {
			throw new Error(`Unreviewed native source file: ${path}`);
		}
		result.push(path);
	}
}

/** Copies repository-owned source into a new release directory. */
export async function copySources(source, target, paths) {
	for (const path of paths) {
		const file = join(target, path);
		await mkdir(dirname(file), { recursive: true });
		await copyFile(join(source, path), file);
	}
}

/** Enumerates the regular files created by the native packaging tools for hashing. */
export async function listArtifacts(root, relative = '') {
	const directory = join(root, relative);
	const entries = await readdir(directory, { withFileTypes: true });
	const result = [];
	for (const entry of entries) {
		const path = relative ? `${relative}/${entry.name}` : entry.name;
		if (entry.isDirectory()) result.push(...await listArtifacts(root, path));
		else if (entry.isFile()) result.push(path);
		else throw new Error(`Unexpected native release entry: ${path}`);
	}
	return result.sort();
}

/** Records each file's exact bytes for validation by the creator. */
export async function fileDigests(root, paths) {
	const results = {};
	for (const path of paths) results[path] = createHash('sha256').update(await readFile(join(root, path))).digest('hex');
	return results;
}
