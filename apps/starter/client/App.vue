<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { DomButton } from '@getdom/studio/vue';
import ThemeToggle from './ThemeToggle.vue';
import NotificationInbox from './NotificationInbox.vue';
import CollaborationDemo from './CollaborationDemo.vue';
import AppWorkspace from './AppWorkspace.vue';
import PasskeySettings from './PasskeySettings.vue';
import { api } from './api';
import { useNotesLogin } from './useNotesLogin';
import { supportsPasskeys } from './passkeys';

/** Public, deliberately limited account view. */
interface User { id: string; name: string; email: string }
/** Note JSON returned through the model's field serialization. */
interface Note { id: string; title: string; body: string }
const config = ref({ name: 'My DB3 app', aiEnabled: false, passwordRecoveryEnabled: false, accountMergeEnabled: false, webPushEnabled: false, passkeyEnabled: false });
const user = ref<User | null>(null);
const notes = ref<Note[]>([]);
const page = ref('home');
const appRoute = ref('apps');
const { name, email, password, challenge, code, clearChallenge, signIn, signInWithPasskey } = useNotesLogin();
const passkeyBrowser = supportsPasskeys();

/** Restores explicit app destinations after refresh and browser back/forward navigation. */
function readRoute() {
	clearChallenge();
	const route = location.hash.slice(1);
	if (route === 'apps' || route.startsWith('apps/')) { appRoute.value = route; page.value = 'apps'; }
	else if (route === 'collaboration') page.value = 'collaboration';
	else if (route === 'passkeys' && config.value.passkeyEnabled) page.value = user.value ? 'passkeys' : 'login';
	else if (route === 'notes' || route === 'login') page.value = user.value ? 'notes' : 'login';
	else page.value = user.value ? 'notes' : 'home';
}
const ready = ref(false);
const busy = ref(false);
const error = ref('');
const title = ref('');
const body = ref('');
const summaries = ref<Record<string, string>>({});
const summarising = ref('');

/** Opens the public playground and preserves its location across refreshes. */
function openCollaboration() { page.value = 'collaboration'; location.hash = 'collaboration'; }

/** Opens credential entry and drops any pending sign-in from a previous account form. */
function openAccount(target: 'login' | 'register') {
	clearChallenge();
	error.value = '';
	page.value = target;
}

/** Runs UI work with a visible failure state and reliable busy cleanup. */
async function perform(work: () => Promise<void>) {
	error.value = '';
	busy.value = true;
	try { await work(); } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Something went wrong.'; } finally { busy.value = false; }
}

/** Loads private notes only after a verified authenticated session. */
async function loadNotes() { notes.value = (await api<{ notes: Note[] }>('/notes')).notes; }

/** Refreshes authentication from the server, not local storage or an optimistic flag. */
async function refreshSession() {
	user.value = (await api<{ user: User | null }>('/me')).user;
	if (user.value) { await loadNotes(); page.value = 'notes'; } else { notes.value = []; summaries.value = {}; }
}

/** Registers or signs in; passwords are cleared once the attempt finishes. */
async function authenticate() {
	if (busy.value) return;
	await perform(async () => {
		if (!await signIn(page.value === 'register')) return;
		await refreshSession();
		readRoute();
	});
}

/** Opens the browser passkey prompt and reads the newly issued Notes session. */
async function authenticateWithPasskey() {
	if (busy.value) return;
	await perform(async () => {
		if (!await signInWithPasskey()) return;
		await refreshSession();
		readRoute();
	});
}

/** Saves a note with server-assigned ownership and refreshes persisted results. */
async function saveNote() {
	await perform(async () => { await api('/notes', { title: title.value, body: body.value }); title.value = ''; body.value = ''; await loadNotes(); });
}

/** Requests AI only after an explicit click and never replaces the source note. */
async function summarise(note: Note) {
	summarising.value = note.id;
	await perform(async () => { const result = await api<{ text: string }>(`/notes/${note.id}/summarise`, {}); summaries.value[note.id] = result.text; });
	summarising.value = '';
}

/** Removes a persisted note following the user's explicit confirmation. */
async function deleteNote(note: Note) {
	if (!window.confirm(`Delete “${note.title}”?`)) return;
	await perform(async () => { await api(`/notes/${note.id}`, undefined, 'DELETE'); delete summaries.value[note.id]; await loadNotes(); });
}

/** Revokes the server session before clearing the private screen. */
async function logout() {
	await perform(async () => { await api('/logout', {}); user.value = null; notes.value = []; summaries.value = {}; page.value = 'home'; });
}

onMounted(async () => {
	window.addEventListener('hashchange', readRoute);
	await perform(async () => { config.value = await api('/config'); document.title = config.value.name; await refreshSession(); });
	ready.value = true;
	readRoute();
});
onUnmounted(() => {
	clearChallenge();
	window.removeEventListener('hashchange', readRoute);
});
</script>

<template>
	<div class="min-h-screen">
		<header class="border-b border-border">
			<nav aria-label="Main navigation" class="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 py-5">
				<a href="/" class="text-lg font-semibold tracking-tight">{{ config.name }}</a>
				<div class="flex items-center gap-3">
					<template v-if="user"><a href="#notes" class="text-sm underline">Notebook</a><a href="#apps" class="text-sm underline">Apps</a></template>
					<a v-if="user" href="/notes/workspaces.html" class="text-sm underline">Workspaces</a>
					<a v-if="user" href="/auth/sessions.html" class="text-sm underline">Signed-in devices</a>
					<a v-if="user && config.passkeyEnabled" href="#passkeys" class="text-sm underline">Passkeys</a>
					<a v-if="user && config.accountMergeEnabled" href="/auth/merge.html" class="text-sm underline">Merge accounts</a>
					<a v-if="user && config.webPushEnabled" href="/notes/push.html" class="text-sm underline">Device notifications</a>
					<button class="text-sm underline" @click="openCollaboration">Live rooms</button>
					<ThemeToggle />
					<template v-if="user"><span class="hidden text-sm text-muted-fg sm:inline">{{ user.name }}</span><DomButton variant="ghost" :disabled="busy" @click="logout">Sign out</DomButton></template>
					<template v-else><DomButton variant="ghost" :disabled="busy" @click="openAccount('login')">Sign in</DomButton><DomButton :disabled="busy" @click="openAccount('register')">Get started</DomButton></template>
				</div>
			</nav>
		</header>
		<main class="mx-auto max-w-6xl px-6 py-10 sm:py-16">
			<NotificationInbox v-if="user" :key="user.id" />
			<p v-if="error" role="alert" class="mb-6 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm">{{ error }}</p>
			<p v-if="!ready" role="status">Loading your app…</p>
			<CollaborationDemo v-else-if="page === 'collaboration'" :user="user" />
			<AppWorkspace v-else-if="user && page === 'apps'" :key="user.id" :route="appRoute" />
			<PasskeySettings v-else-if="user && page === 'passkeys'" :key="user.id" />
			<section v-else-if="page === 'home' && !user" class="max-w-3xl py-12 sm:py-20">
				<p class="mb-6 text-sm font-medium uppercase tracking-widest text-muted-fg">Built with DB3</p>
				<h1 class="text-5xl font-semibold leading-tight tracking-tight sm:text-7xl">Your app starts here.</h1>
				<p class="mt-6 max-w-xl text-lg leading-relaxed text-muted-fg">Sign in. Save a note. Put AI to work. A small, working app you can make your own.</p>
				<div class="mt-9 flex flex-wrap gap-3"><DomButton size="lg" @click="page = 'register'">Create your account</DomButton><DomButton as="a" variant="secondary" href="https://db3.ai/framework" size="lg">Explore the framework</DomButton></div>
				<div class="mt-16 grid gap-8 border-t border-border pt-8 sm:grid-cols-3"><div><h2 class="font-semibold">Your account</h2><p class="mt-2 text-sm text-muted-fg">Password login and private sessions.</p></div><div><h2 class="font-semibold">Your notes</h2><p class="mt-2 text-sm text-muted-fg">Real records saved in your database.</p></div><div><h2 class="font-semibold">Your AI key</h2><p class="mt-2 text-sm text-muted-fg">Optional AI, configured on your server.</p></div></div>
			</section>
			<section v-else-if="!user" class="mx-auto max-w-md py-8">
				<h1 id="account-heading" class="text-3xl font-semibold tracking-tight">{{ challenge ? 'Verify your sign-in' : page === 'register' ? 'Make yourself at home.' : 'Welcome back.' }}</h1>
				<form aria-labelledby="account-heading" class="mt-8 space-y-5" @submit.prevent="authenticate">
					<label v-if="challenge" class="block text-sm">Authenticator or recovery code<input v-model="code" class="form-input mt-2" name="code" autocomplete="one-time-code" required minlength="6" maxlength="20"></label>
					<template v-else>
						<label v-if="page === 'register'" class="block text-sm">Name<input v-model="name" class="form-input mt-2" autocomplete="name" required maxlength="120"></label>
						<label class="block text-sm">Email<input id="email" v-model="email" class="form-input mt-2" name="email" type="email" autocomplete="username" inputmode="email" required maxlength="255"></label>
						<label class="block text-sm">Password<input id="password" v-model="password" class="form-input mt-2" name="password" type="password" :autocomplete="page === 'register' ? 'new-password' : 'current-password'" :aria-describedby="page === 'register' ? 'account-password-length' : undefined" required minlength="12" maxlength="128"></label>
						<p v-if="page === 'register'" id="account-password-length" class="text-xs text-muted-fg">At least 12 characters.</p>
					</template>
					<DomButton type="submit" class="w-full" :loading="busy">{{ challenge ? 'Verify your sign-in' : page === 'register' ? 'Create account' : 'Sign in' }}</DomButton>
				</form>
				<DomButton v-if="!challenge && page === 'login' && config.passkeyEnabled && passkeyBrowser" variant="secondary" class="mt-4 w-full" :disabled="busy" @click="authenticateWithPasskey">Sign in with a passkey</DomButton>
				<button v-if="challenge" type="button" :disabled="busy" class="mt-5 text-sm underline underline-offset-4" @click="openAccount('login')">Use password again</button>
				<a v-else-if="page === 'login' && config.passwordRecoveryEnabled" class="mt-5 inline-block text-sm underline underline-offset-4" href="/auth/recovery.html">Forgot password?</a>
			</section>
			<section v-else id="notebook" class="grid gap-10 lg:grid-cols-[200px_1fr]">
				<aside><p class="text-xs font-medium uppercase tracking-widest text-muted-fg">Your workspace</p><h1 class="mt-4 text-2xl font-semibold tracking-tight">Notebook</h1><p class="mt-3 text-sm leading-relaxed text-muted-fg">A working example of Auth, ActiveRecord and AI.</p><a class="mt-6 inline-block text-sm underline underline-offset-4" href="https://db3.ai/framework/docs/active-record">Build your next feature</a></aside>
				<div class="min-w-0">
					<form class="space-y-4 border-b border-border pb-8" @submit.prevent="saveNote">
						<h2 class="text-xl font-semibold">Create a note</h2>
						<label class="block text-sm">Title<input v-model="title" class="form-input mt-2" placeholder="What are you working on?" required maxlength="120"></label>
						<label class="block text-sm">Note<textarea v-model="body" class="form-input mt-2 min-h-36" placeholder="Write something worth keeping…" required maxlength="20000" /></label>
						<DomButton type="submit" :loading="busy && !summarising">Save note</DomButton>
					</form>
					<p v-if="!config.aiEnabled" class="my-6 text-sm leading-relaxed text-muted-fg">AI is optional. Add your own <code class="font-mono">OPENAI_API_KEY</code> to the server’s <code class="font-mono">.env</code> file and restart to enable summaries. Never put the key in browser code.</p>
					<p v-else class="my-6 text-sm text-muted-fg">Summarising sends that saved note to OpenAI using the app owner’s API key. Provider charges apply. Review AI output before using it.</p>
					<p v-if="!notes.length" class="py-8 text-muted-fg">Your first note will appear here once you save it.</p>
					<article v-for="note in notes" :key="note.id" class="border-b border-border py-7">
						<h2 class="break-words text-lg font-semibold">{{ note.title }}</h2><p class="mt-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-fg">{{ note.body }}</p>
						<div class="mt-5 flex flex-wrap items-center gap-3">
							<a :href="'/notes/assistant.html?note=' + encodeURIComponent(note.id)" class="text-sm font-medium text-primary underline underline-offset-4">Ask about this note</a>
							<DomButton variant="secondary" size="sm" :disabled="!config.aiEnabled || busy" :loading="summarising === note.id" @click="summarise(note)">Summarise with AI</DomButton>
							<DomButton variant="ghost" size="sm" :disabled="busy" @click="deleteNote(note)">Delete</DomButton>
						</div>
						<div v-if="summaries[note.id]" class="mt-5 border-l-2 border-primary pl-4" role="status"><h3 class="text-sm font-medium">AI summary</h3><p class="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed">{{ summaries[note.id] }}</p></div>
					</article>
				</div>
			</section>
		</main>
	</div>
</template>
