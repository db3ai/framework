import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const clientRoot = fileURLToPath(new URL('./client', import.meta.url));

/**
 * Preserves DOM Studio's headless custom elements during Vue template compilation.
 *
 * @param tag - Template element name being classified by Vue.
 * @returns Whether the element belongs to DOM Studio's custom-element runtime.
 */
function isDomStudioCustomElement(tag: string): boolean {
	return tag.startsWith('dom-');
}

export default defineConfig(({ command }) => ({
	base: '/framework/',
	build: {
		/** Keeps the header font on the same origin under the documentation content security policy. */
		assetsInlineLimit: file => file.endsWith('.woff2') ? false : undefined,
	},
	plugins: [
		{
			name: 'docs-font-preloads',
			apply: 'build',
			generateBundle: {
				order: 'post',
				/** Let CSS unicode ranges load additional font subsets only when their glyphs appear. */
				handler(_options, bundle) {
					const asset = bundle['.vite/ssr-manifest.json'];

					if (asset?.type !== 'asset') return;
					const manifest: Record<string, string[]> = JSON.parse(Buffer.from(asset.source).toString());

					for (const [id, paths] of Object.entries(manifest)) {
						manifest[id] = paths.filter(path => !/plus-jakarta-sans-(?:latin-ext|cyrillic-ext|vietnamese)-/.test(path));
					}
					asset.source = JSON.stringify(manifest);
				},
			},
		},
		tailwindcss(),
		vue({
			template: {
				compilerOptions: {
					isCustomElement: isDomStudioCustomElement,
				},
			},
		}),
	],
	resolve: {
		dedupe: ['vue'],
		alias: {
			'@': clientRoot,
		},
	},
	ssr: {
		// Use Node interop for the CommonJS core in dev and bundle it into the isolated production reader.
		noExternal: ['@getdom/studio', '@db3.ai/app', ...(command === 'build' ? ['highlight.js'] : [])],
	},
	server: {
		port: 8300,
		strictPort: true,
		allowedHosts: ['local.db3.ai'],
		fs: {
			allow: [repoRoot],
		},
	},
}));
