<script setup lang="ts">
/** The public db3.ai wordmark, short product signature or compact red 3. */
defineProps<{
	/** Product name following the short db3 mark, such as "Cloud". */
	product?: string;
	/** Link target, defaulting to the canonical company homepage. */
	href?: string;
	/** Use the favicon alone in compact navigation, preserving the accessible name. */
	iconOnly?: boolean;
}>();

// The docs package serves these at the same public URLs in both Vite applications.
const iconUrl = '/framework/images/db3-icon.svg';
const wordmarkUrl = '/framework/images/db3-wordmark.svg';
</script>

<template>
	<a :href="href ?? 'https://db3.ai/'" class="brand-mark" :aria-label="product ? `db3 ${product}` : 'db3.ai homepage'">
		<img v-if="iconOnly" :src="iconUrl" width="28" height="28" alt="">
		<svg v-else :viewBox="product ? '0 0 766 346' : '0 0 1144 346'" class="brand-mark__wordmark" aria-hidden="true">
			<use :href="wordmarkUrl + (product ? '#product' : '#wordmark')" />
		</svg>
		<span v-if="product && !iconOnly" class="brand-mark__product">{{ product }}</span>
	</a>
</template>

<style scoped>
.brand-mark {
	display: inline-flex;
	align-items: center;
	gap: 0.375rem;
	color: var(--canvas-fg);
	vertical-align: middle;
}

.brand-mark__wordmark { width: auto; height: clamp(1.375rem, 7vw, 1.75rem); flex: none; }
.brand-mark__wordmark:has(+ .brand-mark__product) { height: 1.375rem; }

.brand-mark__product {
	color: var(--muted-fg);
	font-size: 1.125rem;
	font-weight: 600;
	line-height: 1.75rem;
	letter-spacing: -0.025em;
}
</style>
