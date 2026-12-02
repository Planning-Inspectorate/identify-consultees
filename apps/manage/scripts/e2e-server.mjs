#!/usr/bin/env node
/**
 * Lightweight HTTP server for Playwright e2e / a11y / visual tests.
 * Uses the same auth-disabled app factory as the manage integration tests.
 */
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createManageTestApp, createManageTestService } from '../src/app/testing/create-test-app.ts';

/**
 * @param {{ env: NodeJS.ProcessEnv, createServer: typeof createServer, createService: () => { db: { $disconnect: () => Promise<void> } }, createApp: (service: { db: { $disconnect: () => Promise<void> } }) => unknown, on: (signal: NodeJS.Signals, listener: () => void) => void, exit: (code: number) => void, log: (message: string) => void }} deps
 */
export function startE2eServer({ env, createServer: listen, createService, createApp, on, exit, log }) {
	const port = Number.parseInt(env.E2E_PORT || '8091', 10);
	const service = createService();
	const app = createApp(service);
	const server = listen(app);
	const shutdown = async () => {
		await new Promise((resolve) => {
			server.close(resolve);
		});
		await service.db.$disconnect().catch(() => undefined);
		exit(0);
	};
	on('SIGINT', () => shutdown());
	on('SIGTERM', () => shutdown());
	server.listen(port, '127.0.0.1', () => {
		log(`e2e server listening on http://127.0.0.1:${port}`);
		// The coverage run starts the real server on an ephemeral port and leaves once it is up.
		if (env.E2E_EXIT_AFTER_LISTEN === '1') {
			shutdown();
		}
	});
	return shutdown;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	startE2eServer({
		env: process.env,
		createServer,
		createService: () => createManageTestService(true),
		createApp: createManageTestApp,
		on: process.on.bind(process),
		exit: process.exit,
		log: console.log
	});
}
