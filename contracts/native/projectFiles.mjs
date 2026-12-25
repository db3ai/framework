import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const notesGoModule = 'db3.local/notes';
export const goNotesExamples = {
	'notes-redis': { module: 'redis', adapters: ['cache/redis', 'queue/redis'] },
	'notes-s3': { module: 's3', adapters: ['storage/s3'] },
};

/** Ships the same instructions embedded in the selected native framework package. */
export async function writeAgentGuidance(packageGuide, template) {
	const preview = join(template, 'framework-preview');
	await mkdir(preview, { recursive: true });
	await Promise.all([
		copyFile(join(packageGuide, 'AGENTS.template.md'), join(template, 'AGENTS.md')),
		copyFile(join(packageGuide, 'agent-instructions.md'), join(preview, 'agent-instructions.md')),
	]);
}

/** Prepares editable Go sources, the local proxy entry point and the Cloud profile. */
export async function writeGoProjectFiles(source, template, files, dependency, version) {
	const requiredGo = (await readFile(join(source, 'go.mod'), 'utf8')).match(/^go\s+([0-9.]+)$/m)?.[1];
	if (!requiredGo) throw new Error('The Go framework must declare its Go version.');
	await writeFile(join(template, 'go.mod'), `module ${notesGoModule}\n\ngo ${requiredGo}\n\nrequire ${dependency} v${version}\n`);
	for (const sourceFile of files.filter(file => file.endsWith('.go'))) {
		const path = join(template, sourceFile);
		const text = await readFile(path, 'utf8');
		await writeFile(path, text.replaceAll(`"${dependency}/apps/notes`, `"${notesGoModule}/apps/notes`));
	}
	const s3Guide = join(template, 'examples/notes-s3/README.md');
	const s3Text = (await readFile(s3Guide, 'utf8'))
		.replace('adapter. Build it from the Go edition checkout, then run it from the same\nworking directory as the local Notes executable.',
			'adapter. Build it from the generated Notes project, then run it from its root.')
		.replace('go -C examples/notes-s3 build -o', 'sh scripts/go.sh -C examples/notes-s3 build -mod=readonly -o')
		.replace('../../README.md#choose-a-disk-for-notes-attachments', '../../README.md#use-s3-compatible-storage');
	await writeFile(s3Guide, s3Text);
	await mkdir(join(template, 'scripts'));
	await writeFile(join(template, 'scripts/go.sh'), `#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

# Encodes a local module proxy path for the Go tool.
module_proxy() {
	printf 'file://'
	printf '%s' "$1" | sed -e 's/%/%25/g' -e 's/ /%20/g' -e 's/#/%23/g' -e 's/?/%3F/g' -e 's/,/%2C/g' -e 's/|/%7C/g'
}

export GOWORK=off
cd "$root"
upstream=$(go env GOPROXY)
sumdb=$(go env GONOSUMDB)
shared_cache=$(go env GOMODCACHE)
# Distinct preview archives can share a module version. Keep this project's copy isolated.
export GOMODCACHE="$root/.db3/go-modules"
mkdir -p "$GOMODCACHE"
printf '%s\\n' 'Signature: 8a477f597d28d172789f06886806bc55' > "$GOMODCACHE/CACHEDIR.TAG"
export GOPROXY="$(module_proxy "$root/framework-preview/go-proxy"),$(module_proxy "$shared_cache/cache/download"),$upstream"
export GONOSUMDB="\${sumdb:+$sumdb,}${dependency}"
export DB3_CONTRACTS_DIR="\${DB3_CONTRACTS_DIR:-$root/framework-preview/contracts}"
exec go "$@"
`);
	const profilePath = join(template, 'db3.app.json');
	const profile = JSON.parse(await readFile(profilePath, 'utf8'));
	profile.local.build = ['sh', './scripts/go.sh', ...profile.local.build.slice(1)];
	profile.local.test = ['sh', './scripts/go.sh', ...profile.local.test.slice(1)];
	await writeFile(profilePath, `${JSON.stringify(profile, null, '\t')}\n`);
	const docker = await readFile(join(source, 'Dockerfile'), 'utf8');
	await writeFile(join(template, 'Dockerfile'), docker.replace('COPY go.mod go.sum ./',
		'COPY framework-preview/go-proxy /framework-preview/go-proxy\nENV GOPROXY=file:///framework-preview/go-proxy,https://proxy.golang.org\nCOPY go.mod go.sum ./'));
	await writeDevelopmentFiles(source, template, {
		language: 'Go',
		setup: 'sh scripts/go.sh build -mod=readonly -o bin/db3-notes ./cmd/db3-notes\n./bin/db3-notes -migrate\n./bin/db3-notes -role=web',
		worker: './bin/db3-notes -role=worker',
		binary: './bin/db3-notes',
		summaryWorker: '-workspace-summary-once',
		summarySetup: 'After migration, stop the Notes roles and run `./bin/db3-notes apps:install workspace-summary`. Start the web process again and save a note.',
		provider: 'Set `OPENAI_API_KEY` and `OPENAI_MODEL` in both processes to enable the Notes assistant.',
		redisBuild: 'mkdir -p bin\nsh scripts/go.sh -C examples/notes-redis build -mod=readonly -o ../../bin/db3-notes-redis .',
		redisBinary: './bin/db3-notes-redis',
		s3Build: 'mkdir -p bin\nsh scripts/go.sh -C examples/notes-s3 build -mod=readonly -o ../../bin/db3-notes-s3 .',
		test: 'sh scripts/go.sh test ./...',
		testDatabase: 'DB3_TEST_DSN',
	});
}

/** Binds the editable Rust app to the extracted candidate crates and a reproducible lock. */
export async function writeRustProjectFiles(source, template, files, crates, version, workspace) {
	const clientApp = join(template, 'client/app.js');
	const clientSource = await readFile(clientApp, 'utf8');
	const workspaceImport = '../../../packages/app/src/websocket/client.js';
	if (!clientSource.includes(workspaceImport)) throw new Error('Review the frontend WebSocket client location before packaging.');
	await copyFile(join(source, 'packages/app/src/websocket/client.js'), join(template, 'framework-preview/client.js'));
	await writeFile(clientApp, clientSource.replace(workspaceImport, '../framework-preview/client.js'));
	const original = await readFile(join(source, 'apps/demo/Cargo.toml'), 'utf8');
	let manifest = original.replace(/^description\s*=\s*"[^"\n]*"\s*$/m, '');
	for (const field of ['edition', 'license', 'version']) {
		const entry = workspace.match(new RegExp(`^${field}\\s*=\\s*("[^"]+")$`, 'm'))?.[1];
		if (!entry || !new RegExp(`^${field}\\.workspace\\s*=\\s*true$`, 'm').test(manifest)) {
			throw new Error(`Review how the Rust starter inherits ${field} before packaging.`);
		}
		manifest = manifest.replace(new RegExp(`^${field}\\.workspace\\s*=\\s*true$`, 'm'), `${field} = ${entry}`);
	}
	for (const name of ['app', 'http-axum', 'ssr-vue']) {
		const path = `"../../packages/${name}"`;
		const dependency = new RegExp(`path\\s*=\\s*${path.replaceAll('.', '\\.').replaceAll('/', '\\/')}`);
		if (!dependency.test(manifest)) throw new Error(`Review the Rust starter dependency ${name} before packaging.`);
		manifest = manifest.replace(dependency, `version = "=${version}"`);
	}
	const overrides = Object.values(crates).map(name => `${name} = { path = "framework-preview/crates/${name}-${version}" }`);
	await writeFile(join(template, 'Cargo.toml'), `${manifest.trimEnd()}\n\n[patch.crates-io]\n${overrides.join('\n')}\n`);
	await mkdir(join(template, '.cargo'));
	await writeFile(join(template, '.cargo/config.toml'), '[env]\nDB3_CONTRACTS_DIR = { value = "framework-preview/contracts", relative = true }\n');
	const crateSource = join(source, 'packages/app/src');
	const packagedSource = join(template, 'framework-preview/crates', `${crates.app}-${version}`, 'src');
	for (const file of files.filter(file => file.startsWith('tests/') && file.endsWith('.rs'))) {
		const path = join(template, file);
		const test = await readFile(path, 'utf8');
		const originalDirectory = dirname(join(source, 'apps/demo', file));
		const rewritten = test.replace(/(#\[path\s*=\s*")([^"\r\n]+)("\])/g, (match, before, imported, after) => {
			const cratePath = relative(crateSource, resolve(originalDirectory, imported));
			if (isAbsolute(cratePath) || cratePath === '..' || cratePath.startsWith('..' + sep)) return match;
			const stagedPath = relative(dirname(path), join(packagedSource, cratePath)).split(sep).join('/');
			return before + stagedPath + after;
		}).replace('join("../../db3/agents")', 'join("db3/agents")');
		if (rewritten !== test) await writeFile(path, rewritten);
	}
	const docker = await readFile(join(source, 'Dockerfile'), 'utf8');
	await writeFile(join(template, 'Dockerfile'), docker.replace('COPY packages ./packages\nCOPY apps ./apps',
		'COPY framework-preview/crates ./framework-preview/crates\nCOPY src ./src\nCOPY assets ./assets\nCOPY tests ./tests'));
	await writeDevelopmentFiles(source, template, {
		language: 'Rust',
		setup: 'cargo build --locked --jobs 2\n./target/debug/db3-demo --migrate\n./target/debug/db3-demo --web',
		worker: './target/debug/db3-demo --worker',
		binary: './target/debug/db3-demo',
		summaryWorker: '--workspace-summary-once',
		summarySetup: 'Set `DB3_NOTES_WORKSPACE_SUMMARY=1` for migration, web, console and worker. Migrate the schema and save a note.',
		provider: 'The Notes assistant uses simulated responses by default. Set `DB3_DEMO_AI_MODE=live`, `DB3_AI_BASE_URL`, `DB3_AI_MODEL` and `DB3_AI_API_KEY` in both processes to use a configured provider.',
		redisBuild: 'cargo build --locked --no-default-features --features redis-queue --bin db3-demo',
		redisBinary: './target/debug/db3-demo',
		s3Build: 'cargo build --locked --no-default-features --features s3-storage --bin db3-demo',
		test: 'cargo test --locked --jobs 2',
		testDatabase: 'DB3_TEST_DATABASE_URL',
	});
}

/** Writes the local setup guide and a credentials-free environment template. */
async function writeDevelopmentFiles(source, template, {
	language, setup, worker, binary, summaryWorker, summarySetup, provider, redisBuild, redisBinary, s3Build, test, testDatabase,
}) {
	await copyFile(join(source, '.dockerignore'), join(template, '.dockerignore'));
	await copyFile(join(source, '.gitignore'), join(template, '.gitignore'));
	await writeFile(join(template, '.env.example'),
		`APP_ORIGIN=http://127.0.0.1:3000\nDB_CONNECTION=mariadb\nDATABASE_URL=\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=\nDB_USER=root\nDB_PASSWORD=\nDB_POOL_MIN=0\nDB_POOL_MAX=10\nAPP_KEY=\n${language === 'Rust' ? '# DB3_NOTES_WORKSPACE_SUMMARY=1\n' : ''}`);
	await writeFile(join(template, 'README.md'), `# db3 Notes for ${language}

This project contains the editable Notes app and a pinned local framework release.
The files in \`framework-preview\` travel with this project.

## Getting Started

Create a fresh MariaDB database. Supply \`DATABASE_URL\` or the \`DB_*\` fields in
\`.env.example\` through the process environment.
Set \`APP_ORIGIN=http://127.0.0.1:3000\` and an app-owned \`APP_KEY\`
when using encrypted account features. The example settings contain blank secrets.
After building the executable, run \`${binary} security:ensure-key\` to prepare the
local \`.env\` before enabling those features.

\`\`\`sh
${setup}
\`\`\`

Open http://127.0.0.1:3000 and create an account. The portable \`db3.app.json\`
describes the local and Cloud launch commands.

### Configure coding tools

Read the [installed framework instructions](framework-preview/agent-instructions.md)
before using framework APIs. Run \`${binary} db3-agents --update\` to refresh the
managed block in \`AGENTS.md\`, or use \`--check\` to verify the block is present.

### Develop with live browser assets

Build and migrate with the commands above and stop the standalone web process.
On macOS or Linux use Node.js 24 and run \`npm ci\` once for the frontend tooling.
Start the app and Vite on one browser origin with \`APP_ORIGIN=http://127.0.0.1:5173 npm run dev\`.
Open http://127.0.0.1:5173. Edits to the browser assets take effect through Vite.
Edits to native source rebuild the web role with the project's local build
command. The launcher keeps the previous preview during a compile failure and
restores its last ready binary if a replacement fails to start. Use
\`npm run dev -- --prebuilt\` for browser edits with an existing native binary.

### Generate a background job

Run \`${binary} queue:make-job ReviewSavedNoteJob\`. Implement the handler,
register it in your app and rebuild before dispatch. The generated source
includes a message decoder and the handler to fill in.

### Run a background worker

${provider}

Set a private random \`DB3_NOTES_REALTIME_TOKEN\` on both processes and set
\`DB3_NOTES_REALTIME_URL=http://127.0.0.1:3000/_internal/realtime/publish\` on
the worker. Start the web process with those shared settings, then run
\`${worker}\` with the same database and app settings.

### Test the app

Run \`${test}\`. Set \`${testDatabase}\` to a disposable MariaDB test database
for database cases. The preview includes the shared contract fixture files.

## Handle Data

### Use S3-compatible storage

Build the optional S3 profile and configure the named bucket in
\`DB3_STORAGE_DISKS\`. Choose its name with \`DB3_NOTES_DISK\` for new uploads.
Saved attachments retain their original disk binding.

\`\`\`sh
${s3Build}
\`\`\`

## Workflows

### Run a Redis-backed queue

Optional Redis workers use an application-owned prefix. Set \`QUEUE_DRIVER=redis\`,
\`QUEUE_REDIS_URL\` and \`QUEUE_REDIS_PREFIX\` in the producer and worker environments.
Build the Redis profile and run the worker with the existing Notes database.

\`\`\`sh
${redisBuild}
${redisBinary} queue:work
\`\`\`

### Operate the Notes schedule

${summarySetup}
The worker prints the number of saved notes and keeps the next hourly run.

\`\`\`sh
${binary} scheduler:list
${binary} scheduler:run demo.workspace-summary
${binary} ${summaryWorker}
${binary} scheduler:history --limit=1 --status=succeeded
\`\`\`

## Framework documentation

[db3 Framework](https://db3.ai/framework) describes the common sections and
service contracts. The release digest recorded during creation identifies the
contract fixtures bundled with this starter.
`);
}
