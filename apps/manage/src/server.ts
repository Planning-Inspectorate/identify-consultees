import { ManageService } from '#service';
import { sleep } from '@planning-inspectorate/core/util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, prepareStaticAssetServing } from './app/app.ts';
import { startScheduledCbosImport } from './app/cbos/scheduled-import.ts';
import { startCbosSubscriber } from './app/cbos/subscriber.ts';
import { loadConfig, type Config } from './app/config.ts';

const REDIS_WAIT_MS = 15_000;

type StartupLogger = {
	info: (message: string) => void;
	warn: (messageOrFields: string | { error: unknown }, message?: string) => void;
};

type StartupService = {
	redisClient?: { fullClient?: { isReady: boolean } } | null;
	logger: StartupLogger;
};

type ListenApp = {
	set: (setting: string, value: unknown) => unknown;
	get: (setting: string) => unknown;
	listen: (port: number, listeningListener: () => void) => unknown;
};

type ListenHooks = {
	startScheduledCbosImport: (service: StartupService) => (() => void) | undefined;
	startCbosSubscriber: (
		service: StartupService,
		settings: NonNullable<Config['cbosSubscriber']>
	) => {
		close: () => Promise<void>;
	};
	onSignal: (signal: NodeJS.Signals, listener: () => void) => void;
};

/**
 * @planning-inspectorate/core's Redis client connects in the background. Serving before that
 * finishes crashes the first session save and the container never stays up for /health.
 */
export async function waitForRedisReady(
	service: StartupService,
	pause: (ms: number) => Promise<void>,
	now: () => number = Date.now
): Promise<void> {
	const client = service.redisClient?.fullClient;
	if (!client || client.isReady) {
		return;
	}
	const deadline = now() + REDIS_WAIT_MS;
	while (!client.isReady && now() < deadline) {
		await pause(100);
	}
	if (!client.isReady) {
		service.logger.warn('Redis was not ready after 15s waiting at startup - starting anyway');
	}
}

/**
 * Trust one proxy hop (Azure App Service ARR in front of the Node process). Front Door terminates
 * TLS and forwards to App Service; App Service then presents a single reverse-proxy hop to this
 * origin. Use a hop count — not `true` — so express-rate-limit can trust req.ip
 * (ERR_ERL_PERMISSIVE_TRUST_PROXY). Also required for secure session cookies via X-Forwarded-Proto.
 * see https://expressjs.com/en/guide/behind-proxies.html
 * see https://express-rate-limit.github.io/ERR_ERL_PERMISSIVE_TRUST_PROXY/
 *
 * HTTP/1.1 origin listener by design. Azure Front Door terminates client HTTP/2 (and eventually
 * HTTP/3/QUIC when enabled on the CDN) and forwards to App Service over HTTP/1.1. Do not attach
 * experimental node:quic / HTTP/3 here — see AGENTS.md "HTTP protocols and Azure Front Door" and
 * infrastructure/front-door.tf.
 */
export function startListening(
	app: ListenApp,
	service: StartupService,
	config: Pick<Config, 'httpPort' | 'cbosSubscriber'>,
	hooks: ListenHooks
): void {
	app.set('trust proxy', 1);
	app.set('http-port', config.httpPort);
	const port = app.get('http-port');
	app.listen(typeof port === 'number' ? port : config.httpPort, () => {
		service.logger.info(`Server is running at http://localhost:${app.get('http-port')} in ${app.get('env')} mode`);
	});

	// import CBOS's boundaries at set hours - only where they're set (the live app, not the staging
	// slot or a local run; see config.ts)
	const stopCbosImport = hooks.startScheduledCbosImport(service);
	if (stopCbosImport) {
		hooks.onSignal('SIGTERM', stopCbosImport);
	}

	// keep case boundaries in step with CBOS's document events - only where it's turned on (the live
	// app, not the staging slot or a local run; see config.ts)
	if (config.cbosSubscriber) {
		const subscriber = hooks.startCbosSubscriber(service, config.cbosSubscriber);
		// stop taking messages on shutdown - one being imported goes back on the subscription when its
		// lock runs out, to be taken again
		hooks.onSignal('SIGTERM', () => {
			subscriber.close().catch((error: unknown) => {
				service.logger.warn({ error }, 'Could not close the CBOS subscriber');
			});
		});
	}
}

export function bindProcessSignal(signal: NodeJS.Signals, listener: () => void): void {
	process.once(signal, listener);
}

export function realBootDeps() {
	return {
		loadConfig,
		Service: ManageService,
		sleep,
		prepareStaticAssetServing,
		createApp,
		startScheduledCbosImport,
		startCbosSubscriber,
		onSignal: bindProcessSignal
	};
}

export async function boot(deps: ReturnType<typeof realBootDeps> = realBootDeps()): Promise<void> {
	const config = deps.loadConfig();
	const service = new deps.Service(config);
	await waitForRedisReady(service, deps.sleep);
	await deps.prepareStaticAssetServing(service);
	const app = deps.createApp(service);
	startListening(app, service, config, {
		startScheduledCbosImport: deps.startScheduledCbosImport as ListenHooks['startScheduledCbosImport'],
		startCbosSubscriber: deps.startCbosSubscriber as ListenHooks['startCbosSubscriber'],
		onSignal: deps.onSignal
	});
}

/** Resolves to the process status for a boot, including one that stops while reading configuration. */
export async function finishBoot(entry: () => Promise<void> = () => boot()): Promise<number> {
	try {
		await entry();
		return 0;
	} catch (error) {
		console.error(error);
		return 1;
	}
}

/**
 * Leave the process after a failed boot. Setting `process.exitCode` alone is not enough: the service
 * is already built by then, and core's Redis client holds the event loop open, so the process would
 * sit there not listening until App Service's container start limit restarts it. A successful boot
 * must not exit - the listener keeps the process up.
 */
export function exitOnFailure(status: number, exit: (code: number) => void = process.exit): void {
	if (status !== 0) {
		exit(status);
	}
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	exitOnFailure(await finishBoot());
}
