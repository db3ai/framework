<script setup lang="ts">
import { ArrowLeft, ChevronLeft, ChevronRight, List, Printer } from '@lucide/vue';
import { useBookReader } from '../useBookReader';
import ServicePanel from './ServicePanel.vue';
import { bookChapters, type BookSource } from '../book';
import { guidePath } from '../guideNavigation';
import DocsInlineText from './DocsInlineText.vue';
import '../book.css';

const props = defineProps<{ source: BookSource }>();
const chapters = bookChapters(props.source);
const { flow, ready, page, columns, starts, title, total, last, folio, turn, beginSwipe, endSwipe, onFocus, reflow } =
	useBookReader(chapters.map(chapter => chapter.label));

/** Use the browser print dialog for paper copies and searchable PDFs. */
function printBook(): void {
	window.print();
}
</script>

<template>
	<main class="framework-book" :class="{ 'is-paged': ready }">
		<nav class="book-tools" aria-label="Book controls">
			<a :href="chapters[0]!.topics[0]!.href" aria-label="Return to docs"><ArrowLeft :size="17" /> Docs</a>
			<a href="#contents"><List :size="18" /> Contents</a>
			<span class="book-running-title">{{ source.label }} · {{ title }}</span>
			<button type="button" aria-label="Print or save PDF" @click="printBook"><Printer :size="17" /><span>Print or save PDF</span></button>
		</nav>
		<div class="book-paper">
			<div ref="flow" class="book-flow" @focusin="onFocus" @touchstart.passive="beginSwipe" @touchend.passive="endSwipe" @load.capture="reflow">
				<header id="cover">
					<div class="book-cover">
						<div class="book-kicker">Developer guide · {{ source.version }}</div>
						<h1>db3 Framework<br /><em>{{ source.label }}</em></h1>
						<p>Follow a request from your first application through its services, data and background work to deployment.</p>
						<a href="#chapter-1" class="book-start">Start reading <ChevronRight :size="17" /></a>
					</div>
					<nav id="contents" aria-label="Table of contents">
						<h2>Contents</h2>
						<ol>
							<li v-for="chapter in chapters" :key="chapter.number">
								<a :href="'#chapter-' + chapter.number">
									<span>{{ String(chapter.number).padStart(2, '0') }}</span>{{ chapter.label }}
									<span class="book-folio">{{ (starts[chapter.number - 1] ?? 0) + 1 }}</span>
								</a>
							</li>
						</ol>
					</nav>
				</header>
				<section v-once v-for="chapter in chapters" :id="'chapter-' + chapter.number" :key="chapter.label" class="book-chapter">
					<div class="book-kicker">Chapter {{ chapter.number }} · {{ source.label }}</div>
					<h2>{{ chapter.label }}</h2>
					<nav class="book-links" :aria-label="chapter.label">
						<a v-for="topic in chapter.topics" :key="topic.id" :href="topic.title ? '#page-' + topic.id : topic.href">{{ topic.label }}</a>
					</nav>
					<article v-for="page in chapter.pages" :id="'page-' + page.id" :key="page.id">
						<h3 v-if="page.title?.toLowerCase() !== chapter.label.toLowerCase()"><a :href="page.href">{{ page.title }}</a></h3>
						<p><DocsInlineText :text="page.description ?? ''" /></p>
						<ServicePanel v-if="page.id === 'public-contracts'" :id="page.id" :language="source.language" :version="source.version" />
						<div v-if="page.html" class="edition-markdown" v-html="page.html" />
						<template v-if="page.article">
							<ol v-if="page.article.steps?.length">
								<li v-for="step in page.article.steps" :key="step.title"><strong>{{ step.title }}. </strong><DocsInlineText :text="step.description" /></li>
							</ol>
							<section v-for="section in page.sections" :id="page.id + '-' + section.id" :key="section.id">
								<h4>{{ section.title }}</h4>
								<p v-for="paragraph in section.paragraphs" :key="paragraph"><DocsInlineText :text="paragraph" /></p>
								<img v-if="section.image" :src="section.image.src" :alt="section.image.caption" />
								<nav v-if="section.links?.length" class="book-links">
									<a v-for="link in section.links" :key="link.label"
										:href="link.href ?? guidePath(source.language, source.version, link.articleId!, link.sectionId)">{{ link.label }}</a>
								</nav>
								<template v-if="section.sample">
									<h5>{{ section.sample.title }}</h5>
									<pre>{{ section.sample.code }}</pre>
									<template v-if="section.sample.output"><h5>Tested output</h5><pre>{{ section.sample.output }}</pre></template>
									<p v-for="line in section.sample.explanation" :key="line"><DocsInlineText :text="line" /></p>
								</template>
							</section>
							<section v-if="page.article.verifiedExample">
								<h4>Verify the example</h4>
								<p>{{ page.article.verifiedExample.description }} {{ page.article.verifiedExample.environment }}</p>
								<h5>From the framework checkout</h5>
								<pre>{{ page.article.verifiedExample.command }}</pre>
								<p>{{ page.article.verifiedExample.expectedOutput }}</p>
							</section>
						</template>
					</article>
					<a class="book-back" href="#contents">Back to contents ↑</a>
				</section>
				<div class="book-end" aria-hidden="true"></div>
			</div>
		</div>
		<nav v-if="ready" class="book-controls" aria-label="Turn pages">
			<button type="button" :disabled="!page" aria-label="Previous page" @click="turn(page - columns)">
				<ChevronLeft :size="20" /><span>Previous</span>
			</button>
			<div class="book-progress">
				<span aria-live="polite" aria-atomic="true">{{ title }} · {{ folio }}</span>
				<input type="range" min="1" :max="total" :value="page + 1" :step="columns" :aria-valuetext="folio"
					aria-label="Page" @input="turn(Number(($event.target as HTMLInputElement).value) - 1)" />
			</div>
			<button type="button" :disabled="last === total" aria-label="Next page" @click="turn(page + columns)">
				<span>Next</span><ChevronRight :size="20" />
			</button>
		</nav>
	</main>
</template>
