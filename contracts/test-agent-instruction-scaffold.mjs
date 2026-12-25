import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepare, preparedNativeNotes, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { stageNativeEditions } from './stage-native-editions.mjs';

const [goArgument, rustArgument, ...options] = process.argv.slice(2);
assert.ok(goArgument && rustArgument && (options.length === 0 || options.length === 1 && options[0] === '--packaged'));
const packaged = options.includes('--packaged');
const go = resolve(goArgument);
const rust = resolve(rustArgument);
const typescript = fileURLToPath(new URL('..', import.meta.url));
const creator = resolve(typescript, 'packages/create/bin/create.mjs');
const installedApp = process.env.DB3_NOTES_TEST_TYPESCRIPT_APP;
const tsGuide = installedApp
	? createRequire(join(installedApp, 'package.json')).resolve('@db3.ai/app/agent-instructions')
	: resolve(typescript, 'packages/app/agent-instructions.md');
const tsCLI = resolve(dirname(tsGuide), 'bin/db3-agents.mjs');
const fixture = JSON.parse(await readFile(new URL('fixtures/agent-instruction-scaffold-v1.json', import.meta.url), 'utf8'));
const sections = Object.values(JSON.parse(await readFile(new URL('sections.json', import.meta.url), 'utf8')));
const root = await realpath(await mkdtemp(join(tmpdir(), 'db3-agent-guidance-')));
const target = resolve(rust, process.env.CARGO_TARGET_DIR || 'target');
const env = {
	...process.env, GOWORK: 'off', CARGO_TARGET_DIR: target, APP_ORIGIN: 'invalid',
	GOFLAGS: [process.env.GOFLAGS, '-modcacherw'].filter(Boolean).join(' '),
	DATABASE_URL: 'invalid', DB3_DEMO_DATABASE_URL: 'invalid', DB3_DATABASE_DSN: 'invalid',
	OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '',
};
const { start, end } = fixture;
const caseId = 'ai.agent-instructions.v1';

/** Runs the same arguments through the selected edition's real command. */
function call(command, args, cwd) {
	const result = spawnSync(command[0], [...command.slice(1), ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 });
	assert.ifError(result.error);
	return result;
}

/** Requires success and returns stdout for comparisons with installed files. */
function output(result) {
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

/** Returns the verified managed region with the markers counted exactly once. */
function managed(text, title) {
	assert.equal(text.indexOf(start), text.lastIndexOf(start));
	assert.equal(text.indexOf(end), text.lastIndexOf(end));
	const first = text.indexOf(start);
	const last = text.indexOf(end);
	assert.ok(first >= 0 && last > first);
	const block = text.slice(first, last + end.length);
	assert.ok(block.includes(title));
	return block;
}

/** Checks one executable's add, update, check and refusal paths in an isolated project. */
async function verify(edition, command, expectedGuide) {
	const cwd = join(root, 'cases-' + edition);
	await mkdir(cwd);
	const path = join(cwd, fixture.file);
	const title = fixture.editionTitles[edition];
	const run = (...args) => call(command, args, cwd);
	assert.match(output(run('--help')), /--check/);
	assert.equal(run('--check').status, 1);
	assert.equal(run('--update', '--check').status, 1);
	assert.equal(run('--target', '--check').status, 1);
	assert.equal(output(run('--instructions')), expectedGuide);
	await assert.rejects(stat(path), { code: 'ENOENT' });

	output(run());
	const created = await readFile(path, 'utf8');
	managed(created, title);
	output(run('--check'));
	output(run());
	assert.equal(await readFile(path, 'utf8'), created);

	const custom = join(cwd, 'Coding instructions.md');
	await writeFile(custom, fixture.prefix);
	output(run('--target', 'Coding instructions.md'));
	const appended = await readFile(custom, 'utf8');
	assert.ok(appended.startsWith(fixture.prefix));
	assert.equal(appended.replaceAll('\r\n', '').includes('\n'), false);
	managed(appended, title);
	assert.equal(await readFile(path, 'utf8'), created);

	const stale = fixture.prefix + start + '\r\n' + fixture.oldBlock + '\r\n' + end + fixture.suffix;
	await writeFile(custom, stale);
	if (process.platform !== 'win32') await chmod(custom, 0o640);
	output(run('--target', custom, '--check'));
	output(run('--target', custom));
	assert.equal(await readFile(custom, 'utf8'), stale);
	output(run('--target', custom, '--update'));
	const refreshed = await readFile(custom, 'utf8');
	const block = managed(refreshed, title);
	assert.equal(refreshed, fixture.prefix + block + fixture.suffix);
	assert.equal(block.replaceAll('\r\n', '').includes('\n'), false);
	assert.ok(!block.includes(fixture.oldBlock));
	if (process.platform !== 'win32') assert.equal((await stat(custom)).mode & 0o777, 0o640);

	for (const malformed of [start, end, end + '\n' + start, start + '\n' + start + '\n' + end]) {
		await writeFile(custom, malformed);
		for (const action of ['--update', '--check']) assert.equal(run('--target', custom, action).status, 1);
		assert.equal(await readFile(custom, 'utf8'), malformed);
	}
	if (process.platform !== 'win32') {
		const alias = join(cwd, 'alias.md');
		await symlink(custom, alias);
		assert.equal(run('--target', alias, '--update').status, 1);
		assert.equal(await readFile(custom, 'utf8'), start + '\n' + start + '\n' + end);
		await rm(alias);
	}
	const racing = join(cwd, 'race.md');
	const execute = promisify(execFile);
	const concurrent = await Promise.allSettled([0, 1].map(() => execute(command[0],
		[...command.slice(1), '--target', racing], { cwd, env, timeout: 15_000 })));
	assert.ok(concurrent.some(result => result.status === 'fulfilled'));
	assert.equal(await readFile(racing, 'utf8'), created);
	assert.ok((await readdir(cwd)).every(name => !name.startsWith('.db3-agents-')));
	console.log(edition + ' scaffold preserved application text, refreshed the managed block, and refused malformed targets.');
	return created;
}

/** Builds the native commands against source or from the selected preview's installed packages. */
async function nativeCommands(release) {
	const prepared = preparedNativeNotes();
	if (prepared) {
		const goNotes = [prepared.go, 'db3-agents'];
		const rustNotes = [prepared.rust, 'db3-agents'];
		return { goProject: go, rustProject: rust, goCLI: goNotes, goNotes, rustNotes };
	}
	const goProject = release ? join(root, 'instructions-go') : go;
	const rustProject = release ? join(root, 'instructions-rust') : rust;
	if (release) {
		for (const edition of ['go', 'rust']) {
			prepare('Generate ' + edition + ' Notes', process.execPath,
				[creator, 'instructions-' + edition, '--edition', edition, '--release', release], root, env);
		}
	}
	const goCLI = join(root, 'db3-agents');
	const goNotes = join(root, 'db3-notes');
	const rustNotes = join(root, 'db3-demo');
	const build = ['build', '-mod=readonly'];
	if (release) {
		prepare('Build installed Go instruction tool', 'sh',
			['scripts/go.sh', ...build, '-o', goCLI, 'github.com/db3ai/framework-go/cmd/db3-agents'], goProject, env);
		prepare('Build Go Notes', 'sh', ['scripts/go.sh', ...build, '-o', goNotes, './cmd/db3-notes'], goProject, env);
	} else {
		prepare('Build source Go instruction tool', 'go', [...build, '-o', goCLI, './cmd/db3-agents'], goProject, env);
	}
	const cargo = ['build', '--locked', '--no-default-features'];
	prepare('Build Rust Notes', 'cargo', release ? cargo : [...cargo, '-p', 'db3-demo'], rustProject, env);
	await copyFile(join(target, 'debug/db3-demo'), rustNotes);
	return { goProject, rustProject, goCLI: [goCLI], goNotes: [goNotes, 'db3-agents'], rustNotes: [rustNotes, 'db3-agents'] };
}

/** Switches the same managed block between editions and checks the application text. */
async function switchEdition(edition, command, path) {
	output(call(command, ['--target', path, '--update'], root));
	const text = await readFile(path, 'utf8');
	assert.ok(text.startsWith(fixture.prefix));
	managed(text, fixture.editionTitles[edition]);
}

try {
	const release = packaged
		? process.env.DB3_TEST_AGENT_GUIDANCE_RELEASE || await stageNativeEditions(go, rust, join(root, 'release'))
		: undefined;
	const switching = join(root, 'switch-edition.md');
	await writeFile(switching, fixture.prefix);
	const ts = [process.execPath, tsCLI];
	await verifyCompatibilityCase(caseId, 'TypeScript', async () => {
		const expected = await readFile(tsGuide, 'utf8');
		const block = await verify('typescript', ts, expected);
		if (installedApp) {
			assert.equal(await readFile(join(installedApp, fixture.file), 'utf8'), block);
			output(call(ts, ['--check'], installedApp));
		}
		await switchEdition('typescript', ts, switching);
	});
	const native = await nativeCommands(release);
	for (const [edition, label, command, notes, cwd, path] of [
		['go', 'Go', native.goCLI, native.goNotes, native.goProject, join(go, 'agentguide', 'agent-instructions.md')],
		['rust', 'Rust', native.rustNotes, native.rustNotes, native.rustProject, join(rust, 'packages/app/src/cli/agent_guide/agent-instructions.md')],
	]) {
		await verifyCompatibilityCase(caseId, label, async () => {
			const installedGuide = join(cwd, 'framework-preview/agent-instructions.md');
			const expected = await readFile(installedApp ? installedGuide : path, 'utf8');
			assert.deepEqual([...expected.matchAll(/^## (.+)$/gm)].map(match => match[1]), sections.slice(1).map(section => section.label));
			const block = await verify(edition, command, expected);
			if (release || installedApp) {
				assert.equal(await readFile(join(cwd, fixture.file), 'utf8'), block);
				assert.equal(await readFile(installedGuide, 'utf8'), expected);
				output(call(notes, ['--check'], cwd));
				assert.equal(output(call(notes, ['--instructions'], cwd)), expected);
				console.log(label + ' packaged Notes shipped the same guidance exposed by its executable.');
			}
			await switchEdition(edition, command, switching);
		});
	}
} finally {
	await rm(root, { recursive: true, force: true });
}
