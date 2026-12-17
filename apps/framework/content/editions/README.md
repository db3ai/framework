# 0.1 Developer Preview guides

These snapshots describe the editions tested together in the 0.1 local
preview. The source revisions are `fe50903d` for TypeScript, `bbd4ae96` for Go
and `7f068d45` for Rust. The guide compiler checks the source digests and the
order of shared sections and topics. The website publishes the same guides in
HTML and Markdown.

When updating the preview, take the three guide sources, section registry and
public contract reference from the same verified candidate. Regenerate with
`npm run docs:generate` and run `npm run docs:build`. Keep the current TypeScript
API reference available alongside the preview guide.
