import { readFile, readdir, writeFile } from 'node:fs/promises';
import { readServiceGuides } from './service-guides';

const guides = await readServiceGuides(new URL('../../../', import.meta.url));
await writeFile(new URL('../client/generated/service-guides.ts', import.meta.url),
	'/** Generated from service docs by npm run docs:generate. */\nimport type { DocArticle } from "../docs";\n\n'
	+ 'export const serviceGuides: DocArticle[] = ' + JSON.stringify(guides, null, '\t') + ';\n');


const root = new URL('../../../packages/app/src/', import.meta.url);
const profiles = [];
for (const folder of (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory())) {
	const source = new URL(folder.name + '/docs/services.json', root);
	if (!(await readdir(new URL(folder.name + '/', root))).includes('docs')) continue;
	if (!(await readdir(new URL('./', source))).includes('services.json')) continue;
	for (const profile of JSON.parse(await readFile(source, 'utf8'))) {
		for (const key of ['guide', 'name', 'input', 'action', 'policy', 'terms']) {
			if (typeof profile[key] !== 'string' || !profile[key].trim()) throw new Error('Missing ' + key + ' in ' + source);
		}
		profiles.push({ ...profile, owner: folder.name });
	}
}
await writeFile(new URL('../client/generated/service-profiles.ts', import.meta.url),
	'/** Generated from service-owned docs/services.json files. */\nexport const serviceProfiles = ' + JSON.stringify(profiles, null, '\t') + ';\n');
