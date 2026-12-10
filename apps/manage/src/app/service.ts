import {
	BULK_REQUEST_TIMEOUT_MS,
	initDatabaseClient,
	newDatabaseClient,
	withExtendedTimeout
} from '@pins/identify-consultees-database';
import type { PrismaClient } from '@pins/identify-consultees-database/src/client/client.ts';
import { BaseService } from '@planning-inspectorate/core/app';
import path from 'node:path';
import type { Config } from './config.ts';
import { searchRadiusMetres } from './nearby-consultees.ts';
import type { RulesetRunner } from './ruleset-runner.ts';
import { buildPythonRulesetRunner } from './ruleset-runner.ts';

/**
 * This class encapsulates all the services and clients for the application
 */
export class ManageService extends BaseService<PrismaClient> {
	/**
	 * @private
	 */
	#config: Config;
	#rulesetRunner: RulesetRunner;
	#bulkDb: PrismaClient | undefined;

	/**
	 * @param rulesetRunner - stands in for the Python function in tests; defaults to calling it
	 */
	constructor(config: Config, rulesetRunner?: RulesetRunner) {
		super(config, initDatabaseClient);
		this.#config = config;
		this.#rulesetRunner =
			rulesetRunner ??
			buildPythonRulesetRunner({
				pythonFunctionUrl: config.pythonFunctionUrl,
				apiKey: config.pythonFunctionApiKey,
				nearbyRadiusMetresByCategory: config.nearbyRadiusMetresByCategory,
				boundingBoxAbovePoints: config.boundingBoxAbovePoints,
				timeoutSeconds: config.rulesetTimeoutSeconds
			});
	}

	/**
	 * A database client for the admin pages' bulk loads, whose statements can run for minutes on
	 * Dev's tier - see BULK_REQUEST_TIMEOUT_MS. Made the first time it's needed.
	 */
	get bulkDb(): PrismaClient {
		// the connection string is set - the app doesn't start without one (initDatabaseClient)
		this.#bulkDb ??= newDatabaseClient(
			withExtendedTimeout(this.#config.database.connectionString!, BULK_REQUEST_TIMEOUT_MS)
		);
		return this.#bulkDb;
	}

	get authConfig(): Config['auth'] {
		return this.#config.auth;
	}

	get authDisabled(): boolean {
		return this.#config.auth.disabled;
	}

	get pythonFunctionUrl(): string | undefined {
		return this.#config.pythonFunctionUrl;
	}

	get pythonFunctionApiKey(): string | undefined {
		return this.#config.pythonFunctionApiKey;
	}

	/** The hours, UK time, CBOS is imported on its own - none unless it's turned on (config.ts). */
	get cbosImportHours(): number[] {
		return this.#config.cbosImportHours;
	}

	/** Runs a ruleset's intersection logic - in the Python function (see ruleset-runner.ts). */
	get rulesetRunner(): RulesetRunner {
		return this.#rulesetRunner;
	}

	/**
	 * The prefix this app's Redis keys live under ('manage:', config.ts) - core stores the
	 * sessions at `${prefix}sess:`, and keys of our own (a session's ruleset run,
	 * run-ruleset.ts) take the same prefix so they sit alongside them in a shared Redis.
	 */
	get redisPrefix(): string {
		return this.#config.session.redisPrefix;
	}

	/** Whether the admin pages can change the reference data, or only report it - see config.ts. */
	get referenceDataChanges(): boolean {
		return this.#config.referenceDataChanges;
	}

	/** Whether the QA-only test hooks answer, or are ignored - see config.ts. */
	get qaTools(): boolean {
		return this.#config.qaTools;
	}

	get blobStoreConfig(): Config['blobStore'] {
		return this.#config.blobStore;
	}

	/** The default nearby distance - see config/nearby-consultees.yaml. */
	get nearbyConsulteeRadiusMetres(): number {
		return this.#config.nearbyConsulteeRadiusMetres;
	}

	/** How far from the site another case is a Nearby NSIP - 0 when none are looked for. */
	get nearbyNsipRadiusMetres(): number {
		return this.#config.nearbyNsipRadiusMetres ?? 0;
	}

	/**
	 * How far the maps' search area reaches: the largest nearby distance, default or per category,
	 * or the Nearby NSIPs distance if that's further.
	 */
	get nearbySearchRadiusMetres(): number {
		return searchRadiusMetres({
			defaultRadiusMetres: this.#config.nearbyConsulteeRadiusMetres,
			radiusMetresByCategory: this.#config.nearbyRadiusMetresByCategory ?? {},
			nsipRadiusMetres: this.nearbyNsipRadiusMetres
		});
	}

	/**
	 * Built asset root (fingerprinted + Brotli sidecars). Used by our static middleware.
	 */
	get assetsStaticDir(): string {
		return this.#config.staticDir;
	}

	/**
	 * Empty mount used by `@planning-inspectorate/core` `createBaseApp` `express.static`
	 * so asset responses are owned by {@link createStaticAssetsMiddleware} instead.
	 */
	override get staticDir(): string {
		return path.join(this.#config.staticDir, '.core-static-noop');
	}
}
