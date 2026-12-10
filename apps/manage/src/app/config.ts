import type { BaseConfig } from '@planning-inspectorate/core/app';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { loadNearbyConsultees } from './nearby-consultees.ts';
import { loadScreeningConfig } from './screening-config.ts';

export interface Config extends BaseConfig {
	appHostname: string;
	// the URL of the Python function app's consultee-areas endpoint - see apps/function-python
	// undefined if not configured - the screening pages degrade to a setup note, so its absence
	// shouldn't crash the whole app at boot (see its controller for the fallback behaviour)
	pythonFunctionUrl: string | undefined;
	// shared secret the Python function requires on its data route (sent as x-api-key) - see
	// apps/function-python/function_app.py; Key Vault-wired in infrastructure. Optional so local
	// setups without the function running keep working.
	pythonFunctionApiKey: string | undefined;
	// the app's own blob storage container (infrastructure/storage.tf) - Entra/managed-identity
	// auth only, no connection string/key (shared_access_key_enabled = false on the storage
	// account). Optional so local setups without a configured storage account keep working.
	blobStore:
		| {
				host: string;
				container: string;
		  }
		| undefined;
	// how far around a site the maps show consultees the ruleset didn't identify: the default, and a
	// distance per category - from config/nearby-consultees.yaml (see nearby-consultees.ts)
	nearbyConsulteeRadiusMetres: number;
	nearbyRadiusMetresByCategory?: Record<string, number>;
	// how far from the site another case is a Nearby NSIP - the same file's nsipRadiusKm; unset or 0
	// looks for none
	nearbyNsipRadiusMetres?: number;
	// screen a site whose simplified outline has more points than this against its bounding box -
	// config/screening.yaml (see screening-config.ts); unset or 0 never does up front
	boundingBoxAbovePoints?: number;
	// how long a ruleset run may take, in seconds: the web app waits this long for the screening
	// function, which stops its queries 10s sooner (ruleset-runner.ts). RULESET_TIMEOUT_SECONDS
	// (Terraform's ruleset_timeout_seconds), 60 unless set. Front Door must wait longer than this,
	// or it ends the page first while the run carries on
	rulesetTimeoutSeconds: number;
	// listen for CBOS's document events (its nsip-document Service Bus topic) and import a case's
	// boundaries when one changes - see cbos/subscriber.ts. Undefined - off - unless
	// CBOS_SUBSCRIBER_ENABLED=true and the namespace and subscription are set: the staging slot has
	// it off (infrastructure/app-web.tf), so only the live app takes the messages
	cbosSubscriber?: CbosSubscriberSettings;
	// whether the admin pages can change the reference data - upload files, load them, clear a
	// quarter - or only report what's there. On for Dev and Test (REFERENCE_DATA_CHANGES_ENABLED,
	// reference_data_changes_enabled in their tfvars) and locally; Training and Prod are loaded by
	// the Load and Promote reference data pipelines instead (see the "Data model and loading" Confluence page)
	referenceDataChanges: boolean;
	// whether the QA-only test hooks answer: /error-test, ?test-fail=, and the ruleset
	// picker's failRuleset param (see the "Development and testing" Confluence page, error pages section).
	// Dev and Test only, plus a local process. Training and Prod refuse them, and QA_TOOLS_ENABLED cannot turn them on.
	qaTools: boolean;
	// the hours of the day, UK time, the app imports every CBOS boundary on its own - as the admin
	// page's button does (admin/import-from-cbos/scheduled-import.ts). From CBOS_IMPORT_HOURS
	// ("7,10,13,16,19"); empty - off - unless set, and the staging slot has it off
	// (infrastructure/app-web.tf), so only the live app imports
	cbosImportHours: number[];
	auth: {
		authority: string;
		clientId: string;
		clientSecret: string;
		disabled: boolean;
		groups: {
			// group ID for accessing the application
			applicationAccess: string;
			// group ID for the admin section (/admin) - from AUTH_GROUP_ADMIN. Empty - unset - leaves it
			// open to everyone with application access, as before there was one (admin/access.ts)
			admin: string;
		};
		redirectUri: string;
		signoutUrl: string;
	};
}

/** CBOS_IMPORT_HOURS's hours, in order: whole hours 0 to 23, comma separated. Unset or empty is none. */
export function parseImportHours(value: string | undefined): number[] {
	const parts = (value ?? '')
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean);
	const hours = parts.map(Number);
	if (hours.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 23)) {
		throw new Error(`CBOS_IMPORT_HOURS must be whole hours from 0 to 23, comma separated, not "${value}"`);
	}
	return [...new Set(hours)].toSorted((a, b) => a - b);
}

export const DEFAULT_RULESET_TIMEOUT_SECONDS = 60;

/**
 * RULESET_TIMEOUT_SECONDS: whole seconds from 20 (the function stops 10s sooner, so less leaves it
 * no time) to 220 (App Service ends any request at 230s). Unset or empty is the default.
 */
export function parseRulesetTimeout(value: string | undefined): number {
	if (value === undefined || value.trim() === '') {
		return DEFAULT_RULESET_TIMEOUT_SECONDS;
	}
	const seconds = Number(value);
	if (!Number.isInteger(seconds) || seconds < 20 || seconds > 220) {
		throw new Error(`RULESET_TIMEOUT_SECONDS must be whole seconds from 20 to 220, not "${value}"`);
	}
	return seconds;
}

/** Where CBOS's document events are taken from: CBOS's Service Bus namespace, its topic, and our subscription. */
export interface CbosSubscriberSettings {
	/** Fully qualified, as pins-sb-back-office-dev-ukw-001.servicebus.windows.net. */
	namespace: string;
	topic: string;
	subscription: string;
}

/** The CBOS subscriber's settings when it's turned on and set up, else undefined (off). */
export function cbosSubscriberSettings(env: NodeJS.ProcessEnv): CbosSubscriberSettings | undefined {
	const namespace = env.CBOS_SERVICE_BUS_NAMESPACE?.trim();
	const subscription = env.CBOS_SERVICE_BUS_SUBSCRIPTION?.trim();
	if (env.CBOS_SUBSCRIBER_ENABLED !== 'true' || !namespace || !subscription) {
		return undefined;
	}
	return { namespace, topic: env.CBOS_SERVICE_BUS_TOPIC?.trim() || 'nsip-document', subscription };
}

/** Connection-string hosts on the machine itself - no network hop for a man in the middle to sit on. */
const LOOPBACK_DATABASE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * The one way a production boot may keep a TLS-skipping SQL_CONNECTION_STRING. It exists for the
 * CI image smoke test (.azure/pipelines/pr.yml, 'Smoke-test the built Docker image'), which runs
 * the built image with NODE_ENV=production against the same throwaway Docker SQL Server local
 * development uses - a connection string that needs trustServerCertificate=true. The flag only
 * counts alongside a loopback host, so a deployed environment can't set ALLOW_INSECURE_DB_TLS to
 * reach a remote database insecurely.
 */
export function insecureDbTlsAllowed(env: NodeJS.ProcessEnv): boolean {
	if (env.ALLOW_INSECURE_DB_TLS !== 'true') {
		return false;
	}
	// String() as in the guard itself: keeps this total when the variable is unset
	const match = /^sqlserver:\/\/([^;:]+)/i.exec(String(env.SQL_CONNECTION_STRING));
	return LOOPBACK_DATABASE_HOSTS.has(match ? match[1].toLowerCase() : '');
}

// cache the config
let config: Config | undefined;

/**
 * Clear cached config. Used by unit tests when mutating process.env between cases.
 */
export function resetConfigCache(): void {
	config = undefined;
}

const QA_TOOL_ENVIRONMENTS = new Set(['dev', 'test']);
const QA_TOOLS_REFUSED_ENVIRONMENTS = new Set(['prod', 'production', 'training']);

/**
 * QA error triggers (/error-test, ?test-fail=, ?failRuleset=) answer on Dev and Test when
 * QA_TOOLS_ENABLED=true, and on a local process. Training and Prod never answer: the deployed
 * environment name closes them, and the flag cannot open them.
 */
export function qaToolsEnabled(input: {
	nodeEnv: string | undefined;
	environment: string | undefined;
	flag: string | undefined;
}): boolean {
	const environment = input.environment?.trim().toLowerCase() ?? '';
	if (QA_TOOLS_REFUSED_ENVIRONMENTS.has(environment)) {
		return false;
	}
	if (QA_TOOL_ENVIRONMENTS.has(environment)) {
		return input.flag === 'true';
	}
	return input.nodeEnv !== 'production';
}

/**
 * Load configuration from the environment
 */
export function loadConfig(): Config {
	if (config) {
		return config;
	}
	// load configuration from .env file into process.env
	// prettier-ignore
	try {loadEnvFile()} catch {/* ignore errors*/}

	// get values from the environment
	const {
		APP_HOSTNAME,
		AUTH_CLIENT_ID,
		AUTH_CLIENT_SECRET,
		AUTH_DISABLED,
		AUTH_GROUP_ADMIN,
		AUTH_GROUP_APPLICATION_ACCESS,
		AUTH_TENANT_ID,
		BLOB_STORE_HOST,
		CBOS_IMPORT_HOURS,
		REFERENCE_DATA_CHANGES_ENABLED,
		RULESET_TIMEOUT_SECONDS,
		BLOB_STORE_CONTAINER,
		CACHE_CONTROL_MAX_AGE,
		GIT_SHA,
		LOG_LEVEL,
		PORT,
		MANAGED_REDIS_URL,
		ENVIRONMENT,
		NODE_ENV,
		PYTHON_FUNCTION_URL,
		PYTHON_FUNCTION_API_KEY,
		QA_TOOLS_ENABLED,
		SESSION_SECRET,
		SQL_CONNECTION_STRING
	} = process.env;

	const buildConfig = loadBuildConfig();

	if (!SESSION_SECRET) {
		throw new Error('SESSION_SECRET is required');
	}

	let httpPort = 8090;
	if (PORT) {
		// PORT is set by App Service
		const port = parseInt(PORT);
		if (isNaN(port)) {
			throw new Error('PORT must be an integer');
		}
		httpPort = port;
	}

	const nearbyConsultees = loadNearbyConsultees();
	const screening = loadScreeningConfig();

	const isProduction = NODE_ENV === 'production';

	// a production database connection must validate SQL Server's TLS certificate; skipping
	// validation or dropping encryption leaves the channel open to a man in the middle. The
	// local Docker SQL Server is the reason trustServerCertificate exists at all - it must
	// never appear in a deployed connection string
	// String() rather than ?? '' keeps the check total when the variable is unset
	if (
		isProduction &&
		/(trustservercertificate\s*=\s*true|encrypt\s*=\s*false)/i.test(String(SQL_CONNECTION_STRING)) &&
		!insecureDbTlsAllowed(process.env)
	) {
		throw new Error('SQL_CONNECTION_STRING must not set trustServerCertificate=true or encrypt=false in production');
	}

	const authDisabled = AUTH_DISABLED === 'true' && !isProduction;
	if (!authDisabled) {
		const props = {
			AUTH_CLIENT_ID,
			AUTH_CLIENT_SECRET,
			AUTH_GROUP_APPLICATION_ACCESS,
			AUTH_TENANT_ID
		};
		for (const [k, v] of Object.entries(props)) {
			if (v === undefined || v === '') {
				throw new Error(k + ' must be a non-empty string');
			}
		}
	}

	const protocol = APP_HOSTNAME?.startsWith('localhost') ? 'http://' : 'https://';

	config = {
		appHostname: APP_HOSTNAME || '',
		pythonFunctionUrl: PYTHON_FUNCTION_URL || undefined,
		pythonFunctionApiKey: PYTHON_FUNCTION_API_KEY || undefined,
		blobStore:
			BLOB_STORE_HOST && BLOB_STORE_CONTAINER ? { host: BLOB_STORE_HOST, container: BLOB_STORE_CONTAINER } : undefined,
		nearbyConsulteeRadiusMetres: nearbyConsultees.defaultRadiusMetres,
		nearbyRadiusMetresByCategory: nearbyConsultees.radiusMetresByCategory,
		nearbyNsipRadiusMetres: nearbyConsultees.nsipRadiusMetres,
		boundingBoxAbovePoints: screening.boundingBoxAbovePoints,
		rulesetTimeoutSeconds: parseRulesetTimeout(RULESET_TIMEOUT_SECONDS),
		cbosImportHours: parseImportHours(CBOS_IMPORT_HOURS),
		cbosSubscriber: cbosSubscriberSettings(process.env),
		referenceDataChanges: !isProduction || REFERENCE_DATA_CHANGES_ENABLED === 'true',
		qaTools: qaToolsEnabled({ nodeEnv: NODE_ENV, environment: ENVIRONMENT, flag: QA_TOOLS_ENABLED }),
		auth: {
			authority: `https://login.microsoftonline.com/${AUTH_TENANT_ID}`,
			clientId: AUTH_CLIENT_ID || '',
			clientSecret: AUTH_CLIENT_SECRET || '',
			disabled: authDisabled,
			groups: {
				applicationAccess: AUTH_GROUP_APPLICATION_ACCESS || '',
				admin: AUTH_GROUP_ADMIN?.trim() || ''
			},
			redirectUri: `${protocol}${APP_HOSTNAME}/auth/redirect`,
			signoutUrl: `https://login.microsoftonline.com/common/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(`${protocol}${APP_HOSTNAME}/signed-out`)}`
		},
		cacheControl: {
			maxAge: CACHE_CONTROL_MAX_AGE || '1d'
		},
		database: {
			connectionString: SQL_CONNECTION_STRING
		},
		gitSha: GIT_SHA,
		// the log level to use
		logLevel: LOG_LEVEL || 'info',
		NODE_ENV: NODE_ENV || 'development',
		// the HTTP port to listen on
		httpPort: httpPort,
		// the src directory
		srcDir: buildConfig.srcDir,
		session: {
			redisPrefix: 'manage:',
			redis: MANAGED_REDIS_URL,
			secret: SESSION_SECRET
		},
		// the static directory to serve assets from (images, css, etc..)
		staticDir: buildConfig.staticDir
	};

	return config;
}

export interface BuildConfig {
	srcDir: string;
	staticDir: string;
}

/**
 * Config required for the build script
 */
export function loadBuildConfig(): BuildConfig {
	// get the file path for the src directory
	const srcDir = path.join(import.meta.dirname, '..');
	// get the file path for the .static directory
	const staticDir = path.join(srcDir, '.static');

	return {
		srcDir,
		staticDir
	};
}
