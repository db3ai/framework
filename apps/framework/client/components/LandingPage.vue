<script setup lang="ts">
import { ArrowRight, Bot, Braces, ServerCog, Workflow } from '@lucide/vue';
import { markRaw } from 'vue';
import { landingCapabilities, landingUseCases } from '../landing';
import { documentationPath, editionPath } from '../siteRoutes';
import { editionLinks } from '../generated/edition-links';
import FrameworkDiagram from './FrameworkDiagram.vue';

const useCaseIcons = [markRaw(Braces), markRaw(Bot), markRaw(ServerCog), markRaw(Workflow)];

</script>

<template>
	<main id="main" tabindex="-1" class="landing-page">
		<section class="landing-hero" aria-labelledby="landing-title">
			<div class="landing-hero-copy">
				<h1 id="landing-title">One framework for TypeScript, Go, Rust and Python.</h1>
				<p class="landing-hero-summary">Build agents that call your functions, remember conversations and work with your data. Add images, embeddings and background jobs through the same framework.</p>
				<div class="landing-hero-actions">
					<a class="landing-primary-action" :href="documentationPath('welcome')" data-docs-navigation>
						Read the docs
						<ArrowRight :size="18" aria-hidden="true" />
					</a>
					<a class="landing-secondary-action" :href="documentationPath('ai')" data-docs-navigation>Explore AI</a>
					<a class="landing-secondary-action" href="/framework/learn" data-docs-navigation>Explore courses</a>
				</div>
				<nav aria-label="Framework guides" class="mt-6 flex flex-wrap items-center gap-2">
					<span class="text-muted-fg">Framework guides</span>
					<a v-for="edition in editionLinks" :key="edition.language"
						:href="editionPath(edition.language, edition.version, 'getting-started')"
						class="landing-secondary-action">{{ edition.label }}</a>
				</nav>
			</div>

			<FrameworkDiagram />
		</section>

		<section class="landing-languages" aria-labelledby="languages-title">
			<h2 id="languages-title">Choosing a language</h2>
			<dl class="mt-8 grid gap-x-10 gap-y-7 sm:grid-cols-2 xl:grid-cols-4">
				<div>
					<dt>TypeScript &amp; JavaScript</dt>
					<dd>JavaScript is the language of the browser. TypeScript lets you share types between the browser and your Node.js server. Rename a field in an API response and your editor can show you which screens need updating.</dd>
				</div>
				<div>
					<dt>Go</dt>
					<dd>Go is a good fit for services that spend much of their time waiting on the network. Lightweight goroutines let one worker check many websites at once, and you can deploy it as a single binary.</dd>
				</div>
				<div>
					<dt>Rust</dt>
					<dd>Rust gives you control over memory without a garbage collector. Choose it for CPU-intensive jobs like resizing thousands of images, where you want predictable memory use as the workload grows.</dd>
				</div>
				<div>
					<dt>Python <span class="landing-section-label ml-2">Developer preview</span></dt>
					<dd>Python connects db3 to the AI ecosystem. A Python worker can load a Hugging Face model once and turn web pages into embeddings for semantic search, even when your app is written in another language.</dd>
				</div>
			</dl>
		</section>

		<section class="landing-capabilities" aria-labelledby="capabilities-title">
			<div class="landing-capabilities-intro">
				<h2 id="capabilities-title">Everything your product needs</h2>
			</div>

			<div class="landing-capability-list">
				<a
					v-for="capability in landingCapabilities"
					:key="capability.title"
					class="landing-capability-row"
					:href="documentationPath(capability.target)"
					data-docs-navigation
				>
					<component :is="capability.icon" :size="25" :stroke-width="1.7" aria-hidden="true" />
					<strong>{{ capability.title }}</strong>
					<span>{{ capability.description }}</span>
					<small>Learn more <ArrowRight :size="15" aria-hidden="true" /></small>
				</a>
			</div>
		</section>

		<section class="landing-use-cases" aria-labelledby="use-cases-title">
			<div class="landing-use-cases-header">
				<p class="landing-section-label">Built for real product work</p>
				<h2 id="use-cases-title">One framework, many product shapes.</h2>
				<p>Start with the services your product needs today and keep the same application model as it grows.</p>
			</div>

			<div class="landing-use-case-grid">
				<a
					v-for="(useCase, index) in landingUseCases"
					:key="useCase.title"
					class="landing-use-case"
					:href="documentationPath(useCase.target)"
					data-docs-navigation
				>
					<component :is="useCaseIcons[index]" :size="24" :stroke-width="1.6" aria-hidden="true" />
					<strong>{{ useCase.title }}</strong>
					<span>{{ useCase.description }}</span>
					<small>Explore this path <ArrowRight :size="15" aria-hidden="true" /></small>
				</a>
			</div>
		</section>

		<section class="landing-final-cta" aria-labelledby="landing-cta-title">
			<p class="landing-section-label">Start with the framework</p>
			<h2 id="landing-cta-title">Build the product, not another runtime.</h2>
			<p>Follow the first application guide, then explore each service through source-backed documentation and verified examples.</p>
			<div class="landing-hero-actions">
				<a class="landing-primary-action" :href="documentationPath('starter-app')" data-docs-navigation>Create your first app <ArrowRight :size="18" aria-hidden="true" /></a>
				<a class="landing-secondary-action" :href="documentationPath('api-reference')" data-docs-navigation>Browse the API</a>
			</div>
		</section>
	</main>
</template>
