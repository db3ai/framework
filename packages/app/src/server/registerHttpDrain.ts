import type { FastifyInstance } from 'fastify';

/**
 * Installs graceful shutdown before a Node HTTP server starts listening.
 * Fastify drains active responses. As each response finishes, close sockets
 * that became idle after the initial close pass.
 */
export function registerHttpDrain(server: FastifyInstance): () => Promise<void> {
	let closing: Promise<void> | undefined;
	server.addHook('onResponse', (_request, _reply, done) => {
		if (closing && !server.server.listening) server.server.closeIdleConnections();
		done();
	});
	return () => closing ??= server.close();
}
