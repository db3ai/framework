<script setup lang="ts">
/**
 * The db3 logo: the ink tile with the red 3, followed by the wordmark and an optional product name.
 * The public website header and Cloud use the same brand mark.
 */
defineProps<{
	/** Product shown after the wordmark, such as "Cloud". */
	product?: string;
	/** Link target; the homepage by default. */
	href?: string;
	/** Shows just the brand tile in compact navigation. */
	iconOnly?: boolean;
}>();
</script>

<template>
	<a :href="href ?? 'https://db3.ai/'" class="brand-mark" :aria-label="product ? `db3 ${product}` : 'db3.ai homepage'">
		<svg class="brand-mark__tile" viewBox="0 0 64 64" aria-hidden="true">
			<rect width="64" height="64" style="fill: var(--brand-tile)" />
			<path fill="currentColor" d="M21.34 50.37L16.96 50.37L16.96 46.41Q15.88 48.69 14.41 49.83Q12.94 50.97 11.39 50.97Q8.42 50.97 6.21 47.28Q4.00 43.59 4.00 36.73Q4.00 29.83 6.16 26.31Q8.32 22.80 11.48 22.80Q12.96 22.80 14.26 23.74Q15.55 24.68 16.63 26.56L16.63 13.15L21.34 13.15ZM8.81 36.30Q8.81 39.96 9.31 41.75Q9.81 43.54 10.73 44.44Q11.66 45.34 12.82 45.34Q14.37 45.34 15.51 43.26Q16.65 41.18 16.65 36.99Q16.65 32.34 15.54 30.30Q14.43 28.26 12.72 28.26Q11.09 28.26 9.95 30.26Q8.81 32.27 8.81 36.30Z" />
			<path fill="currentColor" d="M24.76 50.37L24.76 13.15L29.46 13.15L29.46 26.56Q30.54 24.68 31.84 23.74Q33.13 22.80 34.62 22.80Q37.75 22.80 39.92 26.33Q42.09 29.86 42.09 36.73Q42.09 43.59 39.87 47.28Q37.65 50.97 34.66 50.97Q33.13 50.97 31.64 49.81Q30.16 48.64 29.12 46.41L29.12 50.37ZM29.42 36.30Q29.42 39.78 29.95 41.61Q30.48 43.44 31.46 44.39Q32.44 45.34 33.52 45.34Q35.07 45.34 36.17 43.32Q37.27 41.30 37.27 36.94Q37.27 32.34 36.16 30.30Q35.05 28.26 33.33 28.26Q31.70 28.26 30.56 30.24Q29.42 32.22 29.42 36.30Z" />
			<path style="fill: var(--brand-three)" d="M43.72 40.49L48.27 39.65Q48.45 42.29 49.43 43.69Q50.41 45.09 51.73 45.09Q53.18 45.09 54.17 43.44Q55.17 41.79 55.17 38.87Q55.17 36.15 54.21 34.60Q53.26 33.05 51.89 33.05Q51.00 33.05 49.75 33.59L50.26 27.77Q52.08 27.82 53.13 26.56Q54.17 25.29 54.17 22.98Q54.17 21.05 53.42 19.96Q52.67 18.86 51.48 18.86Q50.30 18.86 49.44 20.12Q48.57 21.38 48.41 23.84L44.07 22.72Q44.74 17.62 46.70 15.31Q48.65 13.00 51.63 13.00Q54.97 13.00 56.93 15.97Q58.90 18.94 58.90 22.54Q58.90 24.98 58.01 26.94Q57.13 28.89 55.36 30.36Q57.41 31.05 58.71 33.38Q60.00 35.72 60.00 39.22Q60.00 44.32 57.57 47.66Q55.13 51.00 51.77 51.00Q48.55 51.00 46.32 48.18Q44.09 45.36 43.72 40.49Z" />
		</svg>
		<span v-if="!iconOnly">db3<span v-if="product" class="brand-mark__product">{{ product }}</span></span>
	</a>
</template>

<style scoped>
.brand-mark {
	display: inline-flex;
	align-items: center;
	gap: 0.625rem;
	color: var(--canvas-fg);
	font-size: 1.125rem;
	font-weight: 700;
	line-height: 1.75rem;
	letter-spacing: -0.03em;
}

.brand-mark__tile {
	--brand-tile: oklch(0.19 0.018 258);
	--brand-three: #ff3b30;
	flex-shrink: 0;
	width: 1.75rem;
	height: 1.75rem;
	border-radius: 7px;
	color: #ffffff;
	box-shadow: 0 0 0 1px color-mix(in oklch, var(--canvas-fg) 10%, transparent);
}

.brand-mark__product {
	margin-inline-start: 0.375rem;
	color: var(--muted-fg);
	font-weight: 600;
	letter-spacing: -0.01em;
}
</style>
