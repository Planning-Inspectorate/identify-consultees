import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../configuration/config.ts';
import { newDatabaseClient, withExtendedTimeout } from '../index.ts';
import { defaultSeedIo, seedDev } from './data-dev.ts';

// 2 minutes - the small batch size in data-dev.ts already keeps most round trips fast, but a
// single large/complex real geometry can still exceed the driver's default ~15s request timeout
// (confirmed against the real Dev database)
const SEED_REQUEST_TIMEOUT_MS = 120_000;

type SeedClient = { $disconnect: () => Promise<void> };

type SeedDeps = {
	loadConfig: () => { db: string };
	newDatabaseClient: (connection: string) => SeedClient;
	withExtendedTimeout: (connection: string, timeoutMs: number) => string;
	seedDev: (dbClient: SeedClient, io: ReturnType<typeof defaultSeedIo>) => Promise<void>;
	sampleIo: () => ReturnType<typeof defaultSeedIo>;
	error: (error: unknown) => void;
};

export function realSeedDeps(): SeedDeps {
	return {
		loadConfig,
		newDatabaseClient,
		withExtendedTimeout,
		seedDev: seedDev as SeedDeps['seedDev'],
		sampleIo: defaultSeedIo,
		error: console.error
	};
}

export async function runSeed(deps: SeedDeps): Promise<void> {
	const config = deps.loadConfig();
	const dbClient = deps.newDatabaseClient(deps.withExtendedTimeout(config.db, SEED_REQUEST_TIMEOUT_MS));

	try {
		await deps.seedDev(dbClient, deps.sampleIo());
	} catch (error) {
		deps.error(error);
		throw error;
	} finally {
		await dbClient.$disconnect();
	}
}

/** Resolves to the process status for a dev seed, including one that stops before connecting. */
export async function finishSeed(entry: () => Promise<void> = () => runSeed(realSeedDeps())): Promise<number> {
	try {
		await entry();
		return 0;
	} catch (error) {
		console.error(error);
		return 1;
	}
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exitCode = await finishSeed();
}
