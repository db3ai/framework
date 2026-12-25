# Health

`app().health` has a built-in `application` check. Register other components
under stable names:

```ts
import { databaseHealthCheck } from '@db3.ai/app/health';

application.health
	.register('database', databaseHealthCheck(application.db))
	.register('search-provider', async () => ({
		status: providerConfigured ? 'ok' : 'degraded',
		message: providerConfigured ? undefined : 'Optional search features are unavailable.',
	}));
```

Checks run concurrently with a three-second default deadline each. Thrown
errors produce a generic unhealthy result. Log private details inside the check.

## Fastify

Register the canonical endpoint from `@db3.ai/app/health/fastify`:

```ts
import { registerHealthRoute } from '@db3.ai/app/health/fastify';

registerHealthRoute(server, {
	app: application,
	path: '/health',
	aliases: ['/healthz'],
});
```

The endpoint returns `200` for `ok` or `degraded`, `503` for `unhealthy`, and
sends `Cache-Control: no-store`. Use aliases for existing monitors.
