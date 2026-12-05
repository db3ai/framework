/**
 * Bundles each viewer's sandbox frame script (`src/views/file/viewers/*Frame.ts`, such as the Word and Excel readers)
 * into one self-contained classic script in `frames/`. A sandbox frame has no origin, so it can
 * load only a single plain script by URL: no module imports, which any bundler's dev server
 * would otherwise hand it. Runs before packing; viewers point at `frames/<name>.js`.
 */
import { build } from 'esbuild';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewers = join(root, 'src/views/file/viewers');
const entries = (await readdir(viewers)).filter(name => name.endsWith('Frame.ts')).map(name => join(viewers, name));
await rm(join(root, 'frames'), { recursive: true, force: true });
await build({ entryPoints: entries, bundle: true, format: 'iife', minify: true, target: 'es2022', outdir: join(root, 'frames'), entryNames: '[name]', legalComments: 'none', logLevel: 'warning' });
