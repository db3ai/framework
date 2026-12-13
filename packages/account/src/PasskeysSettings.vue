<script setup lang="ts">
import { ref } from 'vue';
import SettingsRow from './SettingsRow.vue';
import { sessionTime } from './sessions';
import type { PasskeySummary } from './passkeys';

/**
 * The "Passkeys" settings row: every passkey on the account with where it lives, when it was
 * added and last used, and Rename / Remove; plus "Add a passkey". The host owns the routes:
 * it handles `add` (usually with `addPasskey`), `rename` and `remove`, then passes new `passkeys`.
 */
defineProps<{ passkeys: PasskeySummary[]; busy?: boolean; supported?: boolean }>();
const emit = defineEmits<{ add: []; rename: [passkey: PasskeySummary, name: string]; remove: [passkey: PasskeySummary] }>();

const renaming = ref<string | null>(null);
const name = ref('');

function startRename(passkey: PasskeySummary): void {
	renaming.value = passkey.id; name.value = passkey.name;
}

function saveRename(passkey: PasskeySummary): void {
	if (name.value.trim() && name.value.trim() !== passkey.name) emit('rename', passkey, name.value.trim());
	renaming.value = null;
}
</script>

<template>
	<SettingsRow label="Passkeys" :description="passkeys.length ? 'Sign in with Face ID, Touch ID, Windows Hello or your phone. No password or code needed.' : 'Sign in with Face ID, Touch ID, Windows Hello or your phone instead of a password. Passkeys in iCloud Keychain, Google Password Manager or 1Password reach your other devices too.'" data-account-passkeys>
		<button v-if="supported !== false" type="button" class="min-h-9 rounded-lg bg-muted px-3 font-medium text-canvas-fg hover:bg-muted/70 disabled:opacity-50" :disabled="busy" data-passkey-add @click="emit('add')">Add a passkey</button>
		<span v-else class="text-muted-fg">This browser can't use passkeys.</span>
		<template v-if="passkeys.length" #details>
			<ul class="divide-y divide-border rounded-lg border border-border">
				<li v-for="passkey in passkeys" :key="passkey.id" class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-3" data-passkey>
					<form v-if="renaming === passkey.id" class="flex min-w-0 flex-1 items-center gap-2" @submit.prevent="saveRename(passkey)">
						<input v-model="name" class="min-h-9 min-w-0 flex-1 rounded-lg border border-border bg-canvas px-3 text-canvas-fg" maxlength="120" aria-label="Passkey name" required data-passkey-name-input>
						<button type="submit" class="rounded px-1 text-canvas-fg">Save</button>
						<button type="button" class="rounded px-1 text-muted-fg hover:text-canvas-fg" @click="renaming = null">Cancel</button>
					</form>
					<div v-else class="min-w-0">
						<p class="flex min-w-0 items-center gap-2">
							<span class="truncate text-canvas-fg" data-passkey-name>{{ passkey.name }}</span>
							<span class="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-fg">{{ passkey.synced ? 'Synced' : 'This device only' }}</span>
						</p>
						<p class="text-xs text-muted-fg">Added {{ sessionTime(passkey.createdAt) }} · {{ passkey.lastUsedAt ? `Last used ${sessionTime(passkey.lastUsedAt)}` : 'Not used yet' }}</p>
					</div>
					<span v-if="renaming !== passkey.id" class="flex shrink-0 gap-3">
						<button type="button" class="rounded px-1 text-muted-fg hover:text-canvas-fg disabled:opacity-50" :disabled="busy" data-passkey-rename @click="startRename(passkey)">Rename</button>
						<button type="button" class="rounded px-1 text-muted-fg hover:text-canvas-fg disabled:opacity-50" :disabled="busy" data-passkey-remove @click="emit('remove', passkey)">Remove</button>
					</span>
				</li>
			</ul>
		</template>
	</SettingsRow>
</template>
