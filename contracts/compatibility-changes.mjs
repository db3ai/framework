import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const editions = ['typescript', 'go', 'rust', 'cloud'];
const cloudSources = ['apps/deployments/agent/', 'workspaces/studio/sandbox/'];
const intercomSources = {
	typescript: ['packages/notifications-intercom/', 'apps/starter/server/notifications/intercomCommand.ts'],
	go: ['intercom/', 'apps/notes/launcher/intercom_command.go'],
	rust: ['packages/app/src/intercom/', 'apps/demo/src/intercom_command.rs'],
};

/** Reads one edition-qualified argument while preserving the contents after its first colon. */
function editionArgument(value) {
	const colon = value.indexOf(':');
	const edition = value.slice(0, colon);
	const argument = value.slice(colon + 1);
	assert.ok(colon > 0 && editions.includes(edition) && argument, 'Use EDITION:VALUE with typescript, go, rust or cloud.');
	return { edition, argument };
}

/** Runs a local Git query without invoking a shell or using an enclosing checkout as the edition root. */
function git(cwd, args) {
	return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 15_000 });
}

/** Collects additions and both sides of renames across committed, staged and working tree files. */
async function pathsSince(edition, suppliedRoot, ref) {
	assert.ok(suppliedRoot, `Supply the ${edition} checkout to use --base ${edition}:REF.`);
	const root = await realpath(suppliedRoot);
	const gitRoot = await realpath(git(root, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
	assert.equal(root, gitRoot, `${edition} is a source export. Use --change ${edition}:PATH to describe its edits.`);
	const base = git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
	const revision = git(root, ['rev-parse', 'HEAD']).trim();
	const diff = git(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, '--']);
	const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
	return { base, revision, files: (diff + untracked).split('\0').filter(Boolean) };
}

/** Records changed paths and resolved bases without assuming that all editions own Git histories. */
export async function describeChanges({ base = [], change = [] }, roots) {
	const bases = {};
	const files = new Set();
	for (const entry of change) {
		const { edition, argument } = editionArgument(entry);
		assert.ok(!isAbsolute(argument) && !argument.includes('\\') && !argument.includes('\0')
			&& argument.split('/').every(part => part && part !== '.' && part !== '..'), 'Use an edition-relative file path.');
		files.add(`${edition}:${argument}`);
	}
	for (const entry of base) {
		const { edition, argument } = editionArgument(entry);
		assert.ok(!Object.hasOwn(bases, edition), `Supply one base for ${edition}.`);
		const { base: sha, revision, files: changed } = await pathsSince(edition, roots[edition], argument);
		bases[edition] = { base: sha, revision };
		for (const path of changed) files.add(`${edition}:${path}`);
	}
	return { bases, files: [...files].sort() };
}

/** Selects directly owned probes and widens changes with unknown or shared effects to the full registry. */
export function casesForChanges(sections, files) {
	const selected = new Set();
	const allCases = sections.flatMap(suite => suite.cases);
	for (const file of files) {
		const { edition, argument: path } = editionArgument(file);
		let matched = [];
		if (intercomSources[edition]?.some(source => source.endsWith('/') ? path.startsWith(source) : path === source)) {
			matched = allCases.filter(item => item.id === 'realtime.intercom-notifications.v1');
		} else if (edition === 'typescript') {
			matched = sections.flatMap(suite => suite.catalogue.path === path ? suite.cases
				: suite.cases.filter(item => `contracts/${item.runner}` === path));
		} else if (edition === 'cloud' && path === 'apps/deployments/server/database.mjs') {
			matched = sections.flatMap(suite => suite.name === 'cloud' ? suite.cases
				: suite.cases.filter(item => item.requires === 'cloud-checkout'));
		} else if (edition === 'cloud' && cloudSources.some(prefix => path.startsWith(prefix))) {
			matched = sections.find(suite => suite.name === 'cloud')?.cases ?? [];
		}
		if (!matched.length) return allCases.map(item => item.id);
		for (const { id } of matched) selected.add(id);
	}
	return allCases.filter(item => selected.has(item.id)).map(item => item.id);
}
