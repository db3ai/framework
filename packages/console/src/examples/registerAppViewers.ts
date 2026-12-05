/** Docs example: run once when the app's browser code starts, to show its own config files. */
import { defineAsyncComponent } from 'vue';
import { registerFileViewer } from '@db3.ai/console';

export const removeAppConfigViewer = registerFileViewer({
	name: 'app-config',
	filenames: ['db3.app.json', /^db3\..+\.json$/],
	component: defineAsyncComponent(() => import('./AppConfigViewer.vue')),
});
