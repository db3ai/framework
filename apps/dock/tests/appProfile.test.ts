import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { missingProfileScripts, parseAppProfile } from '../shared/appProfile.js';
import { ProjectStore } from '../server/projects/ProjectStore.js';
import { createFixtureProject, type FixtureProject } from './fixtures/createFixtureProject.js';

describe('parseAppProfile', () => {
	it('runs the file as written and leaves a Cloud environments block alone', () => {
		const profile = parseAppProfile({ version: 1, name: 'demo-app', processes: [{ name: 'web', script: 'start' }], environments: { production: { processes: { web: { replicas: 3 }, worker: { kind: 'worker' } } } } });
		expect(profile.processes.map(process => process.name)).toEqual(['web']);
		expect(profile).not.toHaveProperty('environments');
	});

	it('fills in defaults and infers missing kinds from the name', () => {
		const profile = parseAppProfile({ version: 1, name: 'demo-app', processes: [{ name: 'web', script: 'start', dev: 'dev' }, { name: 'queue', script: 'queue', args: ['queue:work'] }] });
		expect(profile).toEqual({
			version: 1,
			name: 'demo-app',
			processes: [
				{ name: 'web', kind: 'web', script: 'start', dev: 'dev', args: [] },
				{ name: 'queue', kind: 'queue', script: 'queue', args: ['queue:work'] },
			],
			env: { required: [], optional: [] },
		});
	});

	it('reads the starter profile', async () => {
		const profile = parseAppProfile(JSON.parse(await readFile(new URL('../../starter/db3.app.json', import.meta.url), 'utf8')));
		expect(profile.processes.map(process => [process.name, process.kind, process.dev ?? process.script])).toEqual([
			['web', 'web', 'dev'],
		]);
		expect(profile.database).toEqual({ engine: 'mariadb', migrate: 'db:migrate' });
		const starter = JSON.parse(await readFile(new URL('../../starter/package.json', import.meta.url), 'utf8'));
		expect(missingProfileScripts(profile, Object.keys(starter.scripts))).toEqual([]);
	});

	it('names the field at fault', () => {
		expect(() => parseAppProfile({ version: 2 })).toThrow('db3.app.json: "version" must be 1.');
		expect(() => parseAppProfile({ version: 1, name: 'Demo', processes: [] })).toThrow(/"name" must be lower-case/);
		expect(() => parseAppProfile({ version: 1, name: 'demo', processes: [] })).toThrow(/at least one process/);
		expect(() => parseAppProfile({ version: 1, name: 'demo', processes: [{ name: 'web', script: 'start', port: 0 }] })).toThrow(/"processes\[0\].port"/);
		expect(() => parseAppProfile({ version: 1, name: 'demo', processes: [{ name: 'web', script: 'a' }, { name: 'web', script: 'b' }] })).toThrow(/used twice/);
		expect(() => parseAppProfile({ version: 1, name: 'demo', processes: [{ name: 'web', script: 'a' }], env: { required: ['api key'] } })).toThrow(/"env.required"/);
	});

	it('lists scripts the project does not define', () => {
		const profile = parseAppProfile({ version: 1, name: 'demo', build: { script: 'build' }, processes: [{ name: 'web', script: 'start', dev: 'dev' }] });
		expect(missingProfileScripts(profile, ['dev'])).toEqual(['"build.script" runs script "build"', 'process "web" runs script "start"']);
	});

	it('selects only host-side argv from a native Cloud profile', () => {
		const profile = parseAppProfile({ version: 1, name: 'notes', build: { dockerfile: 'Dockerfile' },
			processes: [{ name: 'web', kind: 'web', command: ['/app/notes'], port: 3000 }, { name: 'worker', kind: 'worker', command: ['/app/notes', '--worker'] }],
			database: { engine: 'mariadb', migrate: ['/app/notes', '--migrate'] }, agents: ['/app/notes', '--agents-list'],
			local: { processes: { web: ['./bin/notes'], worker: ['./bin/notes', '--worker'] }, agents: { list: ['./bin/notes', '--agents-list'], run: ['./bin/notes', 'agents:run'] } },
		});
		expect(profile.processes.map(process => [process.kind, process.command])).toEqual([
			['web', ['./bin/notes']], ['queue', ['./bin/notes', '--worker']],
		]);
		expect(profile.agentCommands?.run).toEqual(['./bin/notes', 'agents:run']);
		expect(missingProfileScripts(profile, [])).toEqual([]);
	});

	it('rejects absent or malformed local launchers with the profile field', () => {
		const cloud = { version: 1, name: 'notes', processes: [{ name: 'web', kind: 'web', command: ['/app/notes'], port: 3000 }] };
		expect(() => parseAppProfile(cloud)).toThrow(/local\.processes\.web/);
		expect(() => parseAppProfile({ ...cloud, local: { processes: { web: ['./bin/notes', 123] } } })).toThrow(/local\.processes\.web/);
		expect(() => parseAppProfile({ ...cloud, local: { processes: { web: ['./bin/notes'], worker: ['./bin/notes'] } } })).toThrow(/unknown process/);
		expect(() => parseAppProfile({ ...cloud, local: { processes: { web: ['./bin/notes'] }, agents: { list: [] } } })).toThrow(/local\.agents\.list/);
	});
});

describe('ProjectStore with db3.app.json', () => {
	let fixture: FixtureProject;

	beforeEach(async () => {
		fixture = await createFixtureProject();
	});

	afterEach(async () => {
		await fixture.dispose();
	});

	it('takes processes from the profile instead of script names', async () => {
		await writeFile(join(fixture.path, 'db3.app.json'), JSON.stringify({
			version: 1,
			name: 'demo-app',
			processes: [
				{ name: 'web', script: 'dev', args: ['node', '--inspect'] },
				{ name: 'emails', kind: 'queue', script: 'queue', args: ['queue:work', '--queues=emails'] },
				{ name: 'scheduler', kind: 'scheduler', script: 'scheduler', args: ['scheduler:work'] },
			],
		}));
		const store = new ProjectStore(fixture.configFile);
		const project = await store.addProject(fixture.path);
		expect(project.processes.map(process => [process.name, process.script, process.kind, process.args])).toEqual([
			// Only console commands are dropped when the script names them, so a web
			// process keeps its arguments even though `dev` runs `node dev.mjs`.
			['web', 'dev', 'web', ['node', '--inspect']],
			['emails', 'queue', 'queue', ['queue:work', '--queues=emails']],
			// The fixture's scheduler script already runs scheduler:work.
			['scheduler', 'scheduler', 'scheduler', []],
		]);
	});

	it('rejects a profile that names a missing script', async () => {
		await writeFile(join(fixture.path, 'db3.app.json'), JSON.stringify({ version: 1, name: 'demo-app', processes: [{ name: 'web', script: 'start' }] }));
		await expect(new ProjectStore(fixture.configFile).addProject(fixture.path)).rejects.toThrow('db3.app.json: process "web" runs script "start", which package.json does not define.');
	});

	it('registers a native folder without package.json and reloads the saved argv', async () => {
		await rm(join(fixture.path, 'package.json'));
		await writeFile(join(fixture.path, 'db3.app.json'), JSON.stringify({
			version: 1, name: 'native-notes', processes: [{ name: 'web', command: ['/app/notes'] }],
			local: { processes: { web: ['./bin/notes', '--web'] } },
		}));
		const store = new ProjectStore(fixture.configFile);
		const added = await store.addProject(fixture.path);
		const reloaded = new ProjectStore(fixture.configFile);
		await reloaded.load();
		expect(reloaded.get(added.id).processes).toMatchObject([{ command: ['./bin/notes', '--web'], script: '', saved: true, projectEnvironment: true }]);
	});

	it('rejects a profile that is not JSON', async () => {
		await writeFile(join(fixture.path, 'db3.app.json'), '{');
		await expect(new ProjectStore(fixture.configFile).addProject(fixture.path)).rejects.toThrow('db3.app.json: not valid JSON.');
	});
});
