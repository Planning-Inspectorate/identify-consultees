/**
 * A hard refresh of an environment's reference data: every file in its blob container deleted, and
 * every quarter's consultee areas and the load log emptied - optionally its case boundaries too.
 * The quarters' tables stay, empty, so the consultee_area synonym the app reads through still
 * resolves. Load the data again afterwards (the Load reference data pipeline, or Dev's and Test's
 * admin pages). Run by .azure/pipelines/reset-reference-data.yml:
 *
 *   npm run reset-reference-data -- --environment=Test --confirm=Test
 *   npm run reset-reference-data -- --environment=Test --confirm=Test --case-boundaries
 *
 * --confirm must repeat the environment's name, so a run can't empty the wrong one by mistake.
 * Needs SQL_CONNECTION_STRING, BLOB_STORE_HOST and BLOB_STORE_CONTAINER, and an Azure identity with
 * Storage Blob Data Contributor on that container.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrismaClient } from '../client/client.ts';
import { loadConfig } from '../configuration/config.ts';
import { listDatasets } from '../geospatial/consultee-areas.ts';
import { BULK_REQUEST_TIMEOUT_MS, newDatabaseClient, withExtendedTimeout } from '../index.ts';
import { clearConsulteeAreas } from './consultee-area-groups.ts';
import { clearExistingRows } from './geojson-import.ts';
import { listBlobs, referenceDataContainer } from './import-from-blob.ts';

/** A reset refused - its message says why. */
export class ResetError extends Error {}

/** The environment's database, as a reset needs it. Stands in for it in tests. */
export interface ResetDatabase {
	quarters(): Promise<string[]>;
	clearQuarter(quarter: string): Promise<number>;
	clearLoadLog(): Promise<number>;
	clearCaseBoundaries(): Promise<number>;
}

/** The environment's blob container. Stands in for it in tests. */
export interface ResetFiles {
	list(): Promise<{ name: string }[]>;
	remove(name: string): Promise<void>;
}

export function sqlResetDatabase(dbClient: PrismaClient): ResetDatabase {
	return {
		quarters: async () => (await listDatasets(dbClient)).map((dataset) => dataset.quarter),
		clearQuarter: (quarter) => clearConsulteeAreas(dbClient, quarter),
		clearLoadLog: () => dbClient.$executeRaw`DELETE FROM reference_data_load`,
		clearCaseBoundaries: () => clearExistingRows(dbClient, 'case-boundaries')
	};
}

export const BLOB_RESET_FILES: ResetFiles = {
	list: listBlobs,
	remove: async (name) => {
		await referenceDataContainer().deleteBlob(name);
	}
};

export interface ResetArgs {
	environment: string;
	caseBoundaries: boolean;
}

export function parseResetArgs(argv: string[]): ResetArgs {
	let environment = '';
	let confirm = '';
	let caseBoundaries = false;
	for (const arg of argv) {
		const match = /^--(environment|confirm)=(.*)$/.exec(arg);
		if (match?.[1] === 'environment') {
			environment = match[2].trim();
		} else if (match) {
			confirm = match[2].trim();
		} else if (arg === '--case-boundaries') {
			caseBoundaries = true;
		} else {
			throw new ResetError(`"${arg}" isn't an option - use --environment=, --confirm= and --case-boundaries`);
		}
	}
	if (!environment) {
		throw new ResetError('Say which environment with --environment=');
	}
	if (confirm.toLowerCase() !== environment.toLowerCase()) {
		throw new ResetError(`Type the environment's name, ${environment}, to confirm - nothing was deleted`);
	}
	return { environment, caseBoundaries };
}

/** Delete every file in the container, then empty every quarter and the load log - and the case boundaries if asked. */
export async function resetReferenceData(
	db: ResetDatabase,
	files: ResetFiles,
	args: ResetArgs,
	log: (line: string) => void = console.log
): Promise<void> {
	log(`Resetting ${args.environment}'s reference data`);
	const blobs = await files.list();
	for (const blob of blobs) {
		await files.remove(blob.name);
	}
	log(`Deleted ${blobs.length} files from blob storage`);
	for (const quarter of await db.quarters()) {
		log(`Emptied ${quarter}: ${await db.clearQuarter(quarter)} consultee areas`);
	}
	log(`Cleared the load log: ${await db.clearLoadLog()} loads`);
	if (args.caseBoundaries) {
		log(`Deleted ${await db.clearCaseBoundaries()} case boundaries - CBOS's next import brings them back`);
	}
	log('Done. Load the reference data again to use the environment.');
}

/** The script: `argv`'s options, against the database `connect` opens and the blob container. */
export async function main(
	argv: string[],
	connect: () => PrismaClient = () => newDatabaseClient(withExtendedTimeout(loadConfig().db, BULK_REQUEST_TIMEOUT_MS)),
	files: ResetFiles = BLOB_RESET_FILES,
	log: (line: string) => void = console.log
): Promise<void> {
	const args = parseResetArgs(argv);
	const dbClient = connect();
	try {
		await resetReferenceData(sqlResetDatabase(dbClient), files, args, log);
	} finally {
		await dbClient.$disconnect();
	}
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	await main(process.argv.slice(2)).catch((error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	});
}
