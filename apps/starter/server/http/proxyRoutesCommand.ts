import { readFileSync } from 'node:fs';
import { defineCommand } from '@db3.ai/app/cli';
import { parseNginxRoutes, upstreamRole } from '@db3.ai/pure/nginx';

/** Exposes route inspection for configuration text on standard input without starting Notes. */
export const proxyRoutesCommand = defineCommand({
	name: 'notes:proxy-routes',
	description: 'Inspect Nginx configuration from standard input.',
	needsApp: false,
	/** Uses the public parser and includes the inferred role of each named upstream. */
	handle() {
		const { upstreams, proxyPasses, servers } = parseNginxRoutes(readFileSync(0, 'utf8'));
		return {
			routes: { upstreams: Object.fromEntries(upstreams), proxyPasses, servers },
			roles: Object.fromEntries(Array.from(upstreams.keys(), name => [name, upstreamRole(name)])),
		};
	},
});
