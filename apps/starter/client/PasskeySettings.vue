<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { DomButton } from '@getdom/studio/vue';
import type { PasskeySummary } from '@db3.ai/app/auth';
import { api } from './api';
import { addNotesPasskey, supportsPasskeys } from './passkeys';

const passkeys = ref<PasskeySummary[]>([]);
const names = ref<Record<string, string>>({});
const busy = ref(false);
const loaded = ref(false);
const error = ref('');
const supported = supportsPasskeys();
const lifetime = new AbortController();
const path = '/account/passkeys';

/** Reads the current public credential list and initializes the editable labels. */
async function load() {
	const result = await api<{ passkeys: PasskeySummary[] }>(path);
	passkeys.value = result.passkeys;
	names.value = Object.fromEntries(passkeys.value.map(passkey => [passkey.id, passkey.name]));
	loaded.value = true;
}

/** Serializes settings actions and refreshes saved state after each successful write. */
async function perform(action?: () => Promise<unknown>) {
	if (busy.value) return;
	busy.value = true;
	error.value = '';
	try {
		await action?.();
		if (!lifetime.signal.aborted) await load();
	} catch (cause) {
		if (!lifetime.signal.aborted) error.value = cause instanceof Error ? cause.message : 'Passkey settings could not be updated.';
	} finally {
		busy.value = false;
	}
}

/** Refreshes the account view after the browser has enrolled a passkey. */
function add() { return perform(() => addNotesPasskey(lifetime.signal)); }

/** Saves the name for this credential through its ownership-checked route. */
function rename(id: string) { return perform(() => api(`${path}/${id}/rename`, { name: names.value[id] })); }

/** Confirms removal of the chosen passkey before changing account access. */
function remove(passkey: PasskeySummary) {
	if (window.confirm(`Remove “${passkey.name}” from this account?`)) return perform(() => api(`${path}/${passkey.id}/remove`, {}));
}

onMounted(() => perform());
onUnmounted(() => lifetime.abort());
</script>

<template>
	<section class="mx-auto max-w-2xl space-y-6" aria-labelledby="passkeys-heading">
		<h1 id="passkeys-heading" class="text-3xl font-semibold tracking-tight">Passkeys</h1>
		<p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
		<p v-if="!supported" class="text-sm text-muted-fg">Use a browser with WebAuthn support to add a passkey.</p>
		<DomButton v-else :disabled="busy" @click="add">Add passkey</DomButton>
		<p v-if="loaded && !passkeys.length" role="status" class="text-sm text-muted-fg">This account has no passkeys.</p>
		<ul v-else-if="passkeys.length" aria-label="Saved passkeys" class="divide-y divide-border">
			<li v-for="passkey in passkeys" :key="passkey.id" class="space-y-3 py-5">
				<h2 class="font-medium">{{ passkey.name }}</h2>
				<form class="flex flex-wrap items-end gap-3" @submit.prevent="rename(passkey.id)">
					<label class="block min-w-36 flex-1 text-sm">Passkey name
						<input v-model="names[passkey.id]" class="form-input mt-2" maxlength="120" required>
					</label>
					<DomButton type="submit" variant="secondary" :disabled="busy || names[passkey.id]?.trim() === passkey.name">Save name</DomButton>
					<DomButton type="button" variant="ghost" :disabled="busy" :aria-label="`Remove ${passkey.name}`" @click="remove(passkey)">Remove</DomButton>
				</form>
			</li>
		</ul>
	</section>
</template>
