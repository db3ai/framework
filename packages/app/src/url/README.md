# Application URLs

## Runnable links and tests

Copy the installed `src/url/examples/` into `examples/` and run
`npx tsx examples/runApplicationLinks.ts`. Extend it with
`tests/examples/runApplicationLinks.test.ts`. The lab uses local inputs to check
resolution, invalid settings, same-origin redirects and recovery.

Use `app().url` to build browser-facing links from server code, workers and
console commands. Set `url.baseUrl`, `APP_URL` or `PUBLIC_APP_URL` in that
order. For local development, pass the browser application's port.

```ts
const application = new App({
	url: {
		localPort: 8888,
	},
});

application.url.baseUrl;
// http://localhost:8888

application.url.to('/api/oauth/callback');
// http://localhost:8888/api/oauth/callback
```

Use trusted startup settings for email links, OAuth callbacks and billing
returns. `to()` also resolves absolute references. Authorize destinations at
the application boundary when using the result for a redirect or fetch.
