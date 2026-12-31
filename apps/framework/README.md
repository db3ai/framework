# Framework documentation website

[db3.ai website](https://db3.ai/) · [Live framework documentation](https://db3.ai/framework) · [Dock guides](https://db3.ai/framework/docs/dock)

This directory owns `https://db3.ai/framework`. Its root `index.ts` starts the
framework SSR adapter and documentation router. The landing page is `/framework`;
guides are `/framework/docs/...`. The learning catalogue and planned course
outlines are `/framework/learn` and `/framework/learn/...`; videos are not yet
published. Assets, health, Markdown feeds and the sitemap
also live under `/framework`. The company homepage and Cloud portal live in the
separate private `db3.ai` repository.

`client/` owns the Vue frontend, articles and generated documentation. `server/`
owns the HTTP and SSR host; `scripts/` generates source evidence, and `tests/`
verifies the documentation and runtime.

From the framework repository root, with Node.js 24 or newer:

```sh
npm ci
npm run docs:dev
npm run docs:build
```

Development listens at `http://127.0.0.1:8300/framework`. Set `DOCS_PORT` to use
another port. `DOCS_SITE_URL` controls the trusted canonical **origin** and defaults
to `https://db3.ai`; do not include `/framework` in that setting. `DOCS_HOST`
defaults to loopback. Vite serves its modules under `/framework/` too.

The domain router must send both `/framework` and `/framework/*` to this runtime,
**preserving the prefix**, and send other paths to the company host. The private
`db3.ai` repository owns the shared Caddy snippet in `operations/site.Caddyfile`
and its local setup instructions in `operations/README.md`. That host redirects
legacy `/docs/...` and root Markdown feeds and publishes root `robots.txt`.
This runtime intentionally does not serve the company homepage or root assets.

The build regenerates source and API evidence, runs documentation and SSR tests,
checks TypeScript, and builds client, renderer and server runtime. From this
directory `npm start` serves the production build on port 8791. The readiness URL
is `/framework/healthz`. These source changes do not deploy or switch production.

Deploy the built site with its required runtime dependencies. Run the production
runtime test before promotion:

```sh
npm run test:runtime --workspace @db3.ai/docs
```

Content belongs in `client/articles/` and the registry in `client/docs.ts`. Use supported
public APIs and service-owned examples. Run `npm run docs:generate` after changing
framework APIs, examples, guide text or source registrations. Generated files are
committed and must match the exact framework source in this checkout.

## Chapters and service guides

The chapter list in `client/guideNavigation.ts` drives the table of contents,
search results, neighbouring pages, book view and Markdown indexes. The four
language guides share topic IDs. The TypeScript source and tagged reference
catalogues retain their own sets of published articles.

Write shared guides in `packages/app/src/<service>/docs/<topic>.md`. Use one
level-one title, a one-paragraph summary and level-two sections with paragraphs
and inline code. Put navigation links on their own line separated by ` · `.
Links such as `[Queue](/framework/docs/queue-overview)` follow the reader's
edition. Use an explicit versioned path for a language-specific example.
Register the filename stem in the chapter list and regenerate. The generator
discovers the service files and rejects unsupported blocks.

Keep executable examples in the service's `examples/` directory and import them
from its tests. Register source files in `scripts/generate-doc-sources.ts` and
attach the generated source and test to the article, as in
`client/articles/serviceGuides.ts`. The docs build runs the portable examples
in `test:service-examples`. Database and external integration suites stay in
their owning service. Only import browser-safe examples in `RunExample.vue`.

Describe a service in `packages/app/src/<owner>/docs/services.json`. Each entry
names a guide, its inputs, the work the service does, what the application must
decide, and the terms readers use for that task. The directory pairs each guide
with its published API and uses the same profiles for search. An edition without
the operation retains its availability note.

`npm run docs:generate` also builds disposable per-edition search indexes. The
db3 AI service's `chunkEmbeddingText` splits examples and prose at build time.
The browser loads the selected index on demand and ranks names, headings, code
and task vocabulary locally. No queries go to a provider. Edit the service's
terms or its examples to improve matches, then run the docs build to test them.

For a print proof, open `/framework/docs/book` or the selected edition's
`book` page. The edition book prints each original guide once and links to the
topic selections that share its examples. The TypeScript reference book uses
the complete article catalogue. Check long lines and chapter breaks on A4.
