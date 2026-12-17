<script setup lang="ts">
/** The full db3.ai name or its product and compact db3 variants. */
defineProps<{
	/** Product name following the short db3 mark, such as "Cloud". */
	product?: string;
	/** Link target, defaulting to the canonical company homepage. */
	href?: string;
	/** Show a small db3 wordmark without the product label, retaining its accessible name. */
	iconOnly?: boolean;
}>();

// The docs package serves these at the same public URLs in both Vite applications.
const wordmarkUrl = '/framework/images/db3-wordmark.svg';
</script>

<template>
	<a :href="href ?? 'https://db3.ai/'" class="brand-mark" :aria-label="product ? `db3 ${product}` : 'db3.ai homepage'">
		<svg :viewBox="iconOnly || product ? '0 0 766 346' : '0 0 1144 346'" class="brand-mark__wordmark" :class="{ 'brand-mark__wordmark--compact': iconOnly }" aria-hidden="true">
			<use :href="wordmarkUrl + (iconOnly || product ? '#product' : '#wordmark')" />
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
.brand-mark__wordmark--compact { height: 1rem; }
.brand-mark__wordmark:has(+ .brand-mark__product) { height: 1.375rem; }

.brand-mark__product {
	color: var(--muted-fg);
	font-size: 1.125rem;
	font-weight: 600;
	line-height: 1.75rem;
	letter-spacing: -0.025em;
}
</style>
