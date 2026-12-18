# 0.1 Developer Preview guides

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
