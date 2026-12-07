import { BUILT_IN_SKILL_FILES } from './builtInSkills.generated.js';
import { skillFromFiles, type AgentSkill } from './agentSkills';

let cached: AgentSkill[] | undefined;

/**
 * The skills that ship with the framework: db3 Cloud, the framework itself, design and
 * common screens. Their source is `packages/app/skills/<name>/`; `npm run skills:build`
 * regenerates the module they are read from.
 */
export function builtInSkills(): AgentSkill[] {
	cached ??= Object.entries(BUILT_IN_SKILL_FILES).map(([folder, files]) => skillFromFiles(folder, files));
	return cached;
}
