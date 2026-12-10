import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
	cbosSubscriberSettings,
	loadConfig,
	parseImportHours,
	parseRulesetTimeout,
	qaToolsEnabled,
	resetConfigCache
} from './config.ts';
import { loadNearbyConsultees } from './nearby-consultees.ts';
import { loadScreeningConfig } from './screening-config.ts';

const requiredAuthEnv = {
	AUTH_CLIENT_ID: 'client-id',
	AUTH_CLIENT_SECRET: 'client-secret',
	AUTH_GROUP_APPLICATION_ACCESS: 'group-id',
	AUTH_TENANT_ID: 'tenant-id'
};

/** Keys this suite mutates — restored after each test. */
const managedKeys = [
	'ALLOW_INSECURE_DB_TLS',
	'APP_HOSTNAME',
	'AUTH_CLIENT_ID',
	'AUTH_CLIENT_SECRET',
	'AUTH_DISABLED',
	'AUTH_GROUP_ADMIN',
	'AUTH_GROUP_APPLICATION_ACCESS',
	'AUTH_TENANT_ID',
	'BLOB_STORE_CONTAINER',
	'BLOB_STORE_HOST',
	'CBOS_IMPORT_HOURS',
	'LOG_LEVEL',
	'CACHE_CONTROL_MAX_AGE',
	'NODE_ENV',
	'PORT',
	'PYTHON_FUNCTION_URL',
	'ENVIRONMENT',
	'QA_TOOLS_ENABLED',
	'REFERENCE_DATA_CHANGES_ENABLED',
	'SESSION_SECRET',
	'SQL_CONNECTION_STRING'
] as const;

const originalEnv: Record<string, string | undefined> = {};
for (const key of managedKeys) {
	originalEnv[key] = process.env[key];
}

afterEach(() => {
	for (const key of managedKeys) {
		const value = originalEnv[key];
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	resetConfigCache();
});

function setBaseEnv(overrides: Record<string, string | undefined> = {}) {
	process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars';
	process.env.NODE_ENV = 'development';
	process.env.APP_HOSTNAME = 'localhost';
	process.env.SQL_CONNECTION_STRING = 'sqlserver://localhost:1434;database=test';
	process.env.PYTHON_FUNCTION_URL = 'http://localhost:7071/api/consultee-areas';
	for (const [key, value] of Object.entries({ ...requiredAuthEnv, ...overrides })) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
}

describe('manage loadConfig', () => {
	test('throws when SESSION_SECRET is missing', () => {
		setBaseEnv({ SESSION_SECRET: '' });
		assert.throws(() => loadConfig(), /SESSION_SECRET is required/);
	});

	test('does not throw when PYTHON_FUNCTION_URL or PYTHON_FUNCTION_API_KEY is missing', () => {
		// the screening pages degrade to a setup note - its absence shouldn't crash the app at boot
		// Empty string (not delete): loadEnvFile must not restore values from a local .env
		setBaseEnv({ PYTHON_FUNCTION_URL: '', PYTHON_FUNCTION_API_KEY: '' });
		const config = loadConfig();
		assert.strictEqual(config.pythonFunctionUrl, undefined);
		assert.strictEqual(config.pythonFunctionApiKey, undefined);
	});

	test('leaves blobStore undefined when BLOB_STORE_HOST/CONTAINER are missing', () => {
		setBaseEnv({ BLOB_STORE_HOST: '', BLOB_STORE_CONTAINER: '' });
		const config = loadConfig();
		assert.strictEqual(config.blobStore, undefined);
	});

	test('populates blobStore when both BLOB_STORE_HOST and BLOB_STORE_CONTAINER are set', () => {
		setBaseEnv({ BLOB_STORE_HOST: 'https://example.blob.core.windows.net/', BLOB_STORE_CONTAINER: 'consultees-data' });
		const config = loadConfig();
		assert.deepEqual(config.blobStore, {
			host: 'https://example.blob.core.windows.net/',
			container: 'consultees-data'
		});
	});

	test('throws when PORT is not an integer', () => {
		setBaseEnv({ PORT: 'not-a-number' });
		assert.throws(() => loadConfig(), /PORT must be an integer/);
	});

	test('reads the nearby distances from config/nearby-consultees.yaml', () => {
		setBaseEnv({});
		const config = loadConfig();
		const shipped = loadNearbyConsultees();
		assert.strictEqual(config.nearbyConsulteeRadiusMetres, shipped.defaultRadiusMetres);
		assert.deepStrictEqual(config.nearbyRadiusMetresByCategory, shipped.radiusMetresByCategory);
		assert.strictEqual(config.nearbyNsipRadiusMetres, shipped.nsipRadiusMetres);
		assert.strictEqual(config.boundingBoxAbovePoints, loadScreeningConfig().boundingBoxAbovePoints);
	});

	test('allows AUTH_DISABLED outside production', () => {
		setBaseEnv({
			AUTH_DISABLED: 'true',
			NODE_ENV: 'development',
			// Empty strings (not delete): loadEnvFile must not restore values from a local .env
			AUTH_CLIENT_ID: '',
			AUTH_CLIENT_SECRET: '',
			AUTH_GROUP_APPLICATION_ACCESS: '',
			AUTH_TENANT_ID: ''
		});
		const config = loadConfig();
		assert.equal(config.auth.disabled, true);
		assert.equal(config.auth.clientId, '');
		assert.equal(config.auth.clientSecret, '');
		assert.equal(config.auth.groups.applicationAccess, '');
	});

	test('refuses a production database connection that trusts any certificate', () => {
		setBaseEnv({
			NODE_ENV: 'production',
			SQL_CONNECTION_STRING: 'sqlserver://db.example.net;database=app;trustServerCertificate=true'
		});
		assert.throws(() => loadConfig(), /trustServerCertificate=true or encrypt=false/);
	});

	test('refuses a production database connection that drops encryption', () => {
		setBaseEnv({
			NODE_ENV: 'production',
			SQL_CONNECTION_STRING: 'sqlserver://db.example.net;database=app;encrypt=false'
		});
		assert.throws(() => loadConfig(), /trustServerCertificate=true or encrypt=false/);
	});

	test('leaves the local Docker connection string alone outside production', () => {
		setBaseEnv({
			NODE_ENV: 'development',
			SQL_CONNECTION_STRING: 'sqlserver://localhost:1434;database=app;trustServerCertificate=true'
		});
		const config = loadConfig();
		assert.match(config.database.connectionString, /trustServerCertificate=true/);
	});

	test('allows ALLOW_INSECURE_DB_TLS on a loopback production connection', () => {
		// the CI image smoke test boots NODE_ENV=production against the Docker SQL Server
		setBaseEnv({
			NODE_ENV: 'production',
			ALLOW_INSECURE_DB_TLS: 'true',
			SQL_CONNECTION_STRING: 'sqlserver://localhost:1434;database=app;trustServerCertificate=true'
		});
		const config = loadConfig();
		assert.match(config.database.connectionString, /trustServerCertificate=true/);
	});

	test('keeps refusing a remote production connection even with ALLOW_INSECURE_DB_TLS', () => {
		setBaseEnv({
			NODE_ENV: 'production',
			ALLOW_INSECURE_DB_TLS: 'true',
			SQL_CONNECTION_STRING: 'sqlserver://db.example.net;database=app;trustServerCertificate=true'
		});
		assert.throws(() => loadConfig(), /trustServerCertificate=true or encrypt=false/);
	});

	test('keeps refusing a connection without the sqlserver:// scheme even with ALLOW_INSECURE_DB_TLS', () => {
		setBaseEnv({
			NODE_ENV: 'production',
			ALLOW_INSECURE_DB_TLS: 'true',
			SQL_CONNECTION_STRING: 'localhost:1434;database=app;trustServerCertificate=true'
		});
		assert.throws(() => loadConfig(), /trustServerCertificate=true or encrypt=false/);
	});

	test('does not allow AUTH_DISABLED in production', () => {
		setBaseEnv({
			AUTH_DISABLED: 'true',
			NODE_ENV: 'production',
			// Empty string (not delete): loadEnvFile must not restore values from a local .env
			AUTH_CLIENT_ID: ''
		});
		assert.throws(() => loadConfig(), /AUTH_CLIENT_ID must be a non-empty string/);
	});

	test('requires auth fields when auth is enabled', () => {
		setBaseEnv({
			AUTH_DISABLED: 'false',
			AUTH_CLIENT_ID: ''
		});
		assert.throws(() => loadConfig(), /AUTH_CLIENT_ID must be a non-empty string/);
	});

	test('loads successfully with required auth fields', () => {
		setBaseEnv({ AUTH_DISABLED: 'false' });
		const config = loadConfig();
		assert.equal(config.auth.disabled, false);
		assert.equal(config.auth.clientId, 'client-id');
		assert.equal(config.httpPort, 8090);
	});

	test('reads the hours CBOS is imported at, off unless they are set', () => {
		setBaseEnv({ AUTH_DISABLED: 'true', CBOS_IMPORT_HOURS: '' });
		assert.deepEqual(loadConfig().cbosImportHours, []);

		resetConfigCache();
		setBaseEnv({ AUTH_DISABLED: 'true', CBOS_IMPORT_HOURS: ' 19,7, 13,7 ' });
		assert.deepEqual(loadConfig().cbosImportHours, [7, 13, 19]);

		resetConfigCache();
		setBaseEnv({ AUTH_DISABLED: 'true', CBOS_IMPORT_HOURS: '7,24' });
		assert.throws(() => loadConfig(), /CBOS_IMPORT_HOURS must be whole hours from 0 to 23/);
		assert.throws(() => parseImportHours('7am'), /not "7am"/);
	});

	test('reads how long a ruleset run may take, 60 seconds unless set', () => {
		setBaseEnv({ AUTH_DISABLED: 'true', RULESET_TIMEOUT_SECONDS: '' });
		assert.equal(loadConfig().rulesetTimeoutSeconds, 60);

		resetConfigCache();
		setBaseEnv({ AUTH_DISABLED: 'true', RULESET_TIMEOUT_SECONDS: ' 120 ' });
		assert.equal(loadConfig().rulesetTimeoutSeconds, 120);

		resetConfigCache();
		setBaseEnv({ AUTH_DISABLED: 'true', RULESET_TIMEOUT_SECONDS: '600' });
		assert.throws(() => loadConfig(), /RULESET_TIMEOUT_SECONDS must be whole seconds from 20 to 220/);
		resetConfigCache();
		setBaseEnv({ AUTH_DISABLED: 'true', RULESET_TIMEOUT_SECONDS: '' });
	});

	test('accepts whole seconds from 20 to 220 for a ruleset run, and nothing else', () => {
		assert.equal(parseRulesetTimeout(undefined), 60);
		assert.equal(parseRulesetTimeout('20'), 20);
		assert.equal(parseRulesetTimeout('220'), 220);
		for (const bad of ['19', '221', '90.5', 'two minutes', '-60']) {
			assert.throws(() => parseRulesetTimeout(bad), new RegExp(`not "${bad}"`));
		}
	});

	test('returns cached config on subsequent calls', () => {
		setBaseEnv({ AUTH_DISABLED: 'true', PORT: '8111' });
		const first = loadConfig();
		process.env.PORT = '8222';
		const second = loadConfig();
		assert.equal(first, second);
		assert.equal(second.httpPort, 8111);
	});

	test('parses a valid PORT override', () => {
		setBaseEnv({ AUTH_DISABLED: 'true', PORT: '9001' });
		const config = loadConfig();
		assert.equal(config.httpPort, 9001);
	});

	test('uses https when APP_HOSTNAME is not localhost', () => {
		setBaseEnv({ AUTH_DISABLED: 'true', APP_HOSTNAME: 'manage.example.gov.uk' });
		const config = loadConfig();
		assert.equal(config.appHostname, 'manage.example.gov.uk');
		assert.equal(config.auth.redirectUri, 'https://manage.example.gov.uk/auth/redirect');
	});

	test('defaults hostname and protocol when APP_HOSTNAME is missing', () => {
		// Empty string (not delete): loadEnvFile must not restore values from a local .env
		setBaseEnv({ AUTH_DISABLED: 'true', APP_HOSTNAME: '' });
		const config = loadConfig();
		assert.equal(config.appHostname, '');
		assert.equal(config.auth.redirectUri, 'https:///auth/redirect');
	});

	test('honours LOG_LEVEL and defaults NODE_ENV when unset', () => {
		setBaseEnv({
			AUTH_DISABLED: 'true',
			LOG_LEVEL: 'debug',
			CACHE_CONTROL_MAX_AGE: '2d',
			NODE_ENV: undefined
		});
		// Empty string would be falsy for NODE_ENV || 'development'; delete so loadEnvFile
		// cannot restore a local value either — chdir below covers the catch path.
		const previousCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), 'manage-config-'));
		try {
			process.chdir(emptyDir);
			resetConfigCache();
			const config = loadConfig();
			assert.equal(config.logLevel, 'debug');
			assert.equal(config.cacheControl.maxAge, '2d');
			assert.equal(config.NODE_ENV, 'development');
		} finally {
			process.chdir(previousCwd);
		}
	});

	test('defaults LOG_LEVEL to info when unset', () => {
		// Empty string (not delete): loadEnvFile must not restore values from a local .env
		setBaseEnv({ AUTH_DISABLED: 'true', LOG_LEVEL: '' });
		const config = loadConfig();
		assert.equal(config.logLevel, 'info');
	});

	test('maps auth field values when auth is enabled', () => {
		setBaseEnv({ AUTH_DISABLED: 'false' });
		const config = loadConfig();
		assert.equal(config.auth.clientId, 'client-id');
		assert.equal(config.auth.clientSecret, 'client-secret');
		assert.equal(config.auth.groups.applicationAccess, 'group-id');
	});

	test("reads the admin section's group, none when it isn't set", () => {
		setBaseEnv({ AUTH_DISABLED: 'false', AUTH_GROUP_ADMIN: ' admin-group-id ' });
		assert.equal(loadConfig().auth.groups.admin, 'admin-group-id');
		resetConfigCache();
		setBaseEnv({ AUTH_DISABLED: 'false' });
		delete process.env.AUTH_GROUP_ADMIN;
		assert.equal(loadConfig().auth.groups.admin, '');
	});
});

describe('the CBOS subscriber settings', () => {
	const ON = {
		CBOS_SUBSCRIBER_ENABLED: 'true',
		CBOS_SERVICE_BUS_NAMESPACE: ' pins-sb-back-office-dev-ukw-001.servicebus.windows.net ',
		CBOS_SERVICE_BUS_SUBSCRIPTION: 'identify-consultees-nsip-document'
	};

	test('are the namespace, topic and subscription when it is turned on - nsip-document by default', () => {
		assert.deepEqual(cbosSubscriberSettings(ON), {
			namespace: 'pins-sb-back-office-dev-ukw-001.servicebus.windows.net',
			topic: 'nsip-document',
			subscription: 'identify-consultees-nsip-document'
		});
		assert.equal(cbosSubscriberSettings({ ...ON, CBOS_SERVICE_BUS_TOPIC: 'other-topic' })?.topic, 'other-topic');
	});

	test('are none - it is off - unless it is turned on and set up', () => {
		assert.equal(cbosSubscriberSettings({}), undefined);
		// the staging slot sets it off (infrastructure/app-web.tf)
		assert.equal(cbosSubscriberSettings({ ...ON, CBOS_SUBSCRIBER_ENABLED: 'false' }), undefined);
		assert.equal(cbosSubscriberSettings({ ...ON, CBOS_SERVICE_BUS_NAMESPACE: ' ' }), undefined);
		assert.equal(cbosSubscriberSettings({ ...ON, CBOS_SERVICE_BUS_SUBSCRIPTION: undefined }), undefined);
	});
});

describe('reference data changes on the admin pages', () => {
	test('are on locally, and in production only where turned on - Dev and Test', () => {
		// empty strings (not delete): loadEnvFile must not restore values from a local .env
		setBaseEnv({ REFERENCE_DATA_CHANGES_ENABLED: '' });
		assert.equal(loadConfig().referenceDataChanges, true);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'production', REFERENCE_DATA_CHANGES_ENABLED: '' });
		assert.equal(loadConfig().referenceDataChanges, false);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'production', REFERENCE_DATA_CHANGES_ENABLED: 'true' });
		assert.equal(loadConfig().referenceDataChanges, true);
	});
});

describe('QA test tools', () => {
	test('answer locally and on dev and test, and stay closed on training and prod', () => {
		// empty strings (not delete): loadEnvFile must not restore values from a local .env
		setBaseEnv({ QA_TOOLS_ENABLED: '', ENVIRONMENT: '' });
		assert.equal(loadConfig().qaTools, true);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'production', QA_TOOLS_ENABLED: 'true', ENVIRONMENT: '' });
		assert.equal(loadConfig().qaTools, false);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'production', ENVIRONMENT: 'test', QA_TOOLS_ENABLED: 'true' });
		assert.equal(loadConfig().qaTools, true);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'production', ENVIRONMENT: 'test', QA_TOOLS_ENABLED: '' });
		assert.equal(loadConfig().qaTools, false);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'production', ENVIRONMENT: ' Prod ', QA_TOOLS_ENABLED: 'true' });
		assert.equal(loadConfig().qaTools, false);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'development', ENVIRONMENT: 'training', QA_TOOLS_ENABLED: 'true' });
		assert.equal(loadConfig().qaTools, false);

		resetConfigCache();
		setBaseEnv({ NODE_ENV: 'development', ENVIRONMENT: 'dev', QA_TOOLS_ENABLED: '' });
		assert.equal(loadConfig().qaTools, false);

		assert.equal(qaToolsEnabled({ nodeEnv: 'production', environment: 'production', flag: 'true' }), false);
		assert.equal(qaToolsEnabled({ nodeEnv: 'production', environment: 'dev', flag: 'true' }), true);
		assert.equal(qaToolsEnabled({ nodeEnv: undefined, environment: undefined, flag: undefined }), true);
	});
});
