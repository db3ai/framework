import { appsPlugin } from '@db3.ai/app/apps/vite';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { accountPageHeaders } from './server/http/accountPageHeaders';

const apiPort = process.env.DB3_ENVIRONMENT_MODE === 'development' ? Number(process.env.DB3_DEV_API_PORT || 3001) : 3001;

export default defineConfig({
	plugins: [appsPlugin(), vue(), tailwindcss(), {
		name: 'notes-account-pages',
		/** Applies the same top-level account page policy in development and production. */
		configureServer(server) {
			for (const [path, headers] of Object.entries(accountPageHeaders)) {
				server.middlewares.use(path, (_request, reply, next) => {
					for (const [name, value] of Object.entries(headers)) reply.setHeader(name, value);
					next();
				});
			}
		},
	}],
	// Resolve shared runtimes from this app when npm nests DOM Studio dependencies.
	resolve: { dedupe: ['vue', '@tiptap/core', '@tiptap/pm'] },
	server: {
		host: '127.0.0.1', port: 5173, strictPort: true,
		proxy: {
			'/api': `http://127.0.0.1:${apiPort}`,
			'^/notes/[^/]+/view(?:\\?|$)': `http://127.0.0.1:${apiPort}`,
			'^/guide(?:[/?]|$)': `http://127.0.0.1:${apiPort}`,
			'^/assets/notes-guide/': `http://127.0.0.1:${apiPort}`,
			'/ws': { target: `ws://127.0.0.1:${apiPort}`, ws: true },
		},
	},
});
