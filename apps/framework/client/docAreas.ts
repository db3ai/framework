import type { DocArea } from './docs';

/** Reader navigation shared by current and archived articles. */
export const docAreas: DocArea[] = [
	{ id: 'start', label: 'Start', description: 'Install the framework and build a first application.' },
	{ id: 'ai', label: 'AI', description: 'Build AI features inside your application.' },
	{ id: 'guides', label: 'Guides', description: 'Follow complete workflows from request to result.' },
	{ id: 'services', label: 'Services', description: 'Explore every reusable framework service.' },
	{ id: 'cookbook', label: 'Cookbook', description: 'Solve common application and operations problems.' },
	{ id: 'examples', label: 'Examples', description: 'Inspect tested, source-backed framework examples.' },
	{ id: 'dock', label: 'Dock', description: 'Run local projects and inspect Docker servers with Dock.' },
	{ id: 'api', label: 'API', description: 'Browse package contracts and public exports.' },
];
