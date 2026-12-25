import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { projectDestination } from './createProject.mjs';

const contractPath = 'framework-preview/contracts/';
const digestPattern = /^[0-9a-f]{64}$/;

/** Generates an editable native starter using a locally staged candidate release. */
export async function createNativeProject(destination, edition, releaseDirectory) {
	if (edition !== 'go' && edition !== 'rust') throw new Error('Choose the go or rust edition.');
	const { target, name } = projectDestination(destination);
	const release = await realpath(resolve(releaseDirectory));
	const manifest = JSON.parse((await readRegular(release, 'release.json')).toString('utf8'));
	const files = readManifest(manifest, edition);
	const template = join(release, edition, 'template');
	// Claim an exclusive destination. Any cleanup below is confined to this new directory.
	await mkdir(target);
	try {
		for (const [entry, expected] of Object.entries(files)) {
			const data = await readRegular(template, entry);
			if (sha256(data) !== expected) throw new Error(`Native release checksum mismatch for ${entry}.`);
			const output = join(target, entry);
			await mkdir(dirname(output), { recursive: true });
			await writeFile(output, nameProjectFile(entry, data, name, edition), { flag: 'wx' });
		}
		await writeFile(join(target, 'framework-preview/release.json'), JSON.stringify({
			format: 1, edition, version: manifest.version, contract: manifest.contract,
		}, null, '\t') + '\n', { flag: 'wx' });
		return target;
	} catch (error) {
		await rm(target, { recursive: true, force: true });
		throw error;
	}
}

/** Checks the selected file list and binds the shared fixtures to the release digest. */
function readManifest(manifest, edition) {
	const files = manifest?.editions?.[edition]?.files;
	if (manifest?.format !== 1 || !/^\d+\.\d+\.\d+$/.test(manifest.version ?? '') ||
		manifest.contract?.format !== 1 || !digestPattern.test(manifest.contract?.sha256 ?? '') ||
		!files || typeof files !== 'object' || Array.isArray(files)) {
		throw new Error('The native candidate manifest is invalid.');
	}
	for (const [path, digest] of Object.entries(files)) {
		assertRelativeFile(path);
		if (!digestPattern.test(digest)) throw new Error(`Invalid release checksum for ${path}.`);
	}
	const expected = edition === 'go' ? ['go.mod', 'go.sum'] : ['Cargo.toml', 'Cargo.lock'];
	for (const path of [...expected, 'db3.app.json', 'README.md', '.env.example']) {
		if (!Object.hasOwn(files, path)) throw new Error(`The native candidate is missing ${path}.`);
	}
	const fixtures = Object.keys(files).filter(path => path.startsWith(contractPath + 'fixtures/')).sort();
	if (!fixtures.length) throw new Error('The native candidate is missing its shared fixtures.');
	const inputs = [contractPath + 'sections.json', contractPath + 'public-exports.json', ...fixtures];
	const contract = Object.fromEntries(inputs.map(path => {
		if (!Object.hasOwn(files, path)) throw new Error(`The native candidate is missing ${path}.`);
		return [path.slice(contractPath.length), files[path]];
	}));
	if (sha256(JSON.stringify(contract)) !== manifest.contract.sha256) throw new Error('The shared contract digest does not match the candidate.');
	return files;
}

/** Rejects paths outside the release or reserved for local credentials. */
function assertRelativeFile(path) {
	for (const segment of path.split('/')) {
		if (!/^[a-zA-Z0-9@._+-]+$/.test(segment) || segment === '.' || segment === '..' || segment === '.git' ||
			(segment.startsWith('.env') && segment !== '.env.example') || /\.(?:key|pem|p12)$/i.test(segment)) {
			throw new Error('The native candidate contains an unsafe file path.');
		}
	}
}

/** Reads a regular file while refusing symlinked files and parent directories. */
async function readRegular(root, relative) {
	const path = join(root, relative);
	if (await realpath(path) !== path || !(await lstat(path)).isFile()) {
		throw new Error(`The native release entry must be a regular source file: ${relative}.`);
	}
	return readFile(path);
}

/** Updates application names while preserving the packaged framework bytes. */
function nameProjectFile(file, bytes, name, edition) {
	if (file === 'db3.app.json') {
		const profile = JSON.parse(bytes.toString('utf8'));
		profile.name = name;
		return JSON.stringify(profile, null, '\t') + '\n';
	}
	if (edition === 'go' && file === 'go.mod') {
		return bytes.toString('utf8').replace(/^module db3\.local\/notes$/m, `module db3.local/${name}`);
	}
	if (edition === 'go' && /^examples\/notes-(redis|s3)\/go\.mod$/.test(file)) {
		return bytes.toString('utf8').replaceAll('db3.local/notes', `db3.local/${name}`);
	}
	if (edition === 'go' && file.endsWith('.go') &&
		['apps/notes/', 'cmd/', 'examples/notes-redis/', 'examples/notes-s3/'].some(directory => file.startsWith(directory))) {
		return bytes.toString('utf8').replaceAll('"db3.local/notes/', `"db3.local/${name}/`);
	}
	return bytes;
}

/** Produces a portable content digest. */
function sha256(value) {
	return createHash('sha256').update(value).digest('hex');
}
