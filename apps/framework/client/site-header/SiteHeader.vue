<script setup lang="ts">
import { DomIconButton, useTheme } from '@getdom/studio/vue';
import { ArrowRight, Moon, Sun } from '@lucide/vue';
import BrandMark from './BrandMark.vue';

defineProps<{
	/** Marks the section currently open in the public site navigation. */
	section?: 'framework';
}>();

const { resolvedTheme, setMode } = useTheme();
</script>

<template>
	<header class="db3-site-header">
		<BrandMark />
		<nav class="db3-site-navigation" aria-label="Main navigation">
			<a href="/#studio">Studio</a>
			<a href="/#ai">AI</a>
			<a href="/#cloud">Cloud</a>
			<a href="/framework" :aria-current="section === 'framework' ? 'location' : undefined" data-docs-navigation>Framework</a>
			<a href="/#humans">Humans</a>
			<a href="https://blog.db3.ai">Blog</a>
		</nav>
		<div class="db3-site-actions">
			<div class="db3-site-theme" role="group" aria-label="Color theme">
				<DomIconButton :active="resolvedTheme === 'light'" :icon="Sun" label="Use light mode" size="sm" variant="ghost" @click="setMode('light')" />
				<DomIconButton :active="resolvedTheme === 'dark'" :icon="Moon" label="Use dark mode" size="sm" variant="ghost" @click="setMode('dark')" />
			</div>
			<a class="db3-site-sign-in" href="/cloud">Sign in</a>
			<a class="db3-site-sign-up" href="/signup">Sign up <ArrowRight :size="15" aria-hidden="true" /></a>
		</div>
	</header>
</template>

<style scoped>
.db3-site-header {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 1.25rem 1.5rem;
	max-width: 1320px;
	margin-inline: auto;
	padding: 1.5rem;
	color: var(--canvas-fg);
	font-family: "Plus Jakarta Sans Variable", ui-sans-serif, system-ui, sans-serif;
}

.db3-site-navigation {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 0.75rem 1rem;
	order: 3;
	width: 100%;
	font-size: 0.75rem;
	font-weight: 500;
	line-height: 1rem;
}

.db3-site-actions,
.db3-site-theme,
.db3-site-sign-in {
	display: flex;
	align-items: center;
}

.db3-site-actions { gap: 1rem; }
.db3-site-sign-in { gap: 0.5rem; font-size: 0.875rem; font-weight: 600; line-height: 1.25rem; }
.db3-site-sign-up {
	display: flex;
	align-items: center;
	gap: 0.5rem;
	padding: 0.5rem 0.875rem;
	border-radius: 0.5rem;
	/* Ink, never the brand red: red is kept for errors. */
	background: var(--canvas-fg);
	color: var(--canvas);
	font-size: 0.875rem;
	font-weight: 600;
	line-height: 1.25rem;
	transition: opacity 150ms;
}
.db3-site-sign-up:hover { opacity: 0.85; }
.db3-site-navigation a:hover,
.db3-site-navigation a[aria-current],
.db3-site-sign-in:hover { color: var(--brand-fg, var(--accent-fg)); }

.db3-site-header a:focus-visible {
	border-radius: 0.125rem;
	outline: 2px solid var(--ring);
	outline-offset: 4px;
}

@media (max-width: 26rem) {
	.db3-site-header { padding-inline: 1rem; column-gap: 0.5rem; }
	.db3-site-actions { gap: 0.5rem; }
	.db3-site-sign-up { padding-inline: 0.625rem; }
	.db3-site-sign-up svg { display: none; }
	.db3-site-navigation { column-gap: 0.75rem; }
}

@media (min-width: 40rem) {
	.db3-site-navigation { column-gap: 1.5rem; font-size: 0.875rem; line-height: 1.25rem; }
}

@media (min-width: 64rem) {
	.db3-site-header { padding-inline: 3rem; }
	.db3-site-navigation { order: 0; width: auto; column-gap: 1.75rem; }
}
</style>
