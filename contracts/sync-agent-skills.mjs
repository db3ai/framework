import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BUILT_IN_SKILL_FILES } from '../packages/app/src/ai/skills/builtInSkills.generated.ts';
import { WORKSPACE_SKILL_COMMAND } from '../packages/app/src/ai/skills/workspaceSkillCommand.generated.ts';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (!options.length || options.join() === '--check'),
	'Usage: node --import tsx contracts/sync-agent-skills.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
for (const directory of [resolve(go, 'ai'), resolve(rust, 'packages/app/src/ai')]) {
	for (const [name, buffer] of [
		['built-in-skills.json', Buffer.from(JSON.stringify(BUILT_IN_SKILL_FILES, null, '\t') + '\n')],
		['workspace-skills.sh', Buffer.from(WORKSPACE_SKILL_COMMAND)],
	]) {
		const target = resolve(directory, name);
		if (options.length) assert.ok((await readFile(target)).equals(buffer), 'Regenerate the native skill asset at ' + target);
		else await writeFile(target, buffer);
	}
}
