# Versioned framework guides

## 0.2.0

The shared walkthrough in `guides-0.2.0.json` stores the versioned Markdown
and SHA-256 digest of each guide. Use the TypeScript starter README from
`framework-v0.2.0`, the Go README from `v0.2.0` and the Rust
`docs/EDITION.md` from `v0.2.0`. Retain the original line endings when
comparing each digest with its source. Check the three files before publishing
the website. An API reference snapshot is a separate step, described below.

The 0.2.0 reference is `contracts-0.2.0.md`. It matches `contracts/README.md`
in both native repositories. The generation step checks the links in each guide.
The 0.1.0 reference keeps its historical filename and content address. Each
release index links to the same contract snapshot as its guide pages.

When adding a version, capture all three documents together, register the version
in the guide generator and reader, and extend navigation and runtime tests.
Keep previous files unchanged so that existing links continue to resolve.
Verify both HTML and Markdown for the selected release.

## 0.1 Developer Preview guides

The Go and Rust snapshots use the published v0.1.0 guides from
[Go](https://github.com/db3ai/framework-go/blob/1b9dd8a6189c3fe05b63815be6faa661fd058dcb/README.md)
and [Rust](https://github.com/db3ai/framework-rust/blob/b481d6d7d1239448cd30026a0d172c5f09b339c8/docs/EDITION.md).
TypeScript remains at the local preview revision `fe50903d`. The guide compiler checks the source digests and the
order of shared sections and topics. The website publishes the same guides in
HTML and Markdown.

When updating the preview, take the three guide sources, section registry and
public contract reference from the same verified candidate. Regenerate with
`npm run docs:generate` and run `npm run docs:build`. Keep the current TypeScript
API reference available alongside the preview guide.

## How to add a topic

The framework repository owns the reader, the release catalogue and the mapping.
db3.ai serves the built static package. The language selector follows the same
concept across editions, as in [Playwright](https://playwright.dev/docs/intro).
The release picker separates development from snapshots, following
[Docusaurus versioning](https://docusaurus.io/docs/versioning).

1. Pick a stable article ID. Keep it independent of the display title and package name.
   Register the TypeScript article in `client/docs.ts` with its service source and tests.
2. Add the ID once to a chapter in `client/guideNavigation.ts`. Use `client/guideMap.ts` to select the matching examples. API pages inherit their
   service's mapping. Map the ID to complete headings from the Notes guides.
   If the available workflow only illustrates part of the article, mark it in
   `isRelatedGuide`. Never generate an API by translating a method name.
3. Start with what the service owns, then show setup, a working request, the
   failure or access boundary, cleanup and a test. Keep language-specific
   syntax and imports with the owning example. Link the shared contract.
4. Run `npm run docs:generate` and `npm run docs:build` from the repository root.
   Check that the HTML, Markdown, source link and tests agree. The build
   walks every linked page and fails on missing destinations. Commit generated
   files with the source.

For a first tour, open `/framework/docs/app` and follow a request from boot to a
worker. Coding agents should start from `/framework/llms.txt`, select the
language and version index, then fetch the service's Markdown and cited tests.
The main TypeScript reference follows the deployed framework commit, so an
unreleased service may only exist on main.

## Capture a TypeScript release

Use a trusted checkout with the reviewed release tag available locally. From
`apps/framework`, run `node --import tsx scripts/snapshot-release.mjs 0.1.1`
for a new tag, substituting its version. This executes the tag's documentation
registry in a temporary archive. It records the tag, commit and article digest
and refuses to overwrite an existing snapshot. Review the diff, then import
the file in `client/tagged.ts` and prepend it to the catalogue. Keep older tags.
Regenerate and run the build above. Confirm the emitted version and commit
against the publisher's tag before releasing the static site.

- `/framework/docs/app` follows TypeScript main.
- `/framework/docs/typescript/v0.1.1/app` uses the registry from `framework-v0.1.1`.
- `/framework/docs/typescript/0.1.0/app` uses the original Notes preview.
- `/framework/docs/go/0.1.0/app` and `/framework/docs/rust/0.1.0/app` use each
  repository's v0.1.0 guide. Future native releases need separate pinned guide
  records and version links. Preserve old snapshots and URLs.

Each article has a sibling `.md` file. Each version has its own `llms.txt`.
Reader navigation and onboarding are shared across releases. The archived
article bodies and examples come from the selected tag. Unavailable pages are
disabled in the release picker and direct requests return 404.

## Python preview

The Python guide has a separate release line. Copy `docs/EDITION.md` from the public Python tag to `python-<version>.md` and verify the guide and wheel SHA-256 values in `scripts/python-preview.ts`. The generator adapts checkout commands for the released wheel. Language switches keep the page ID. Map tested examples in `client/guideSections.ts`. A known topic without a Python example explains the preview scope and links to the TypeScript guide. Unknown IDs and releases still return 404.
