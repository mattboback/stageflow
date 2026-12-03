/**
 * Scanner Worker
 *
 * Entry point for running scanners in worker mode (both individual scanners
 * and the shared-browser `dom-suite` runner).
 */

import type { ManifestConfigSchema } from '@stageflow/contracts-scanner-manifest';

import {
	DomSuiteRunner,
	type DomSuiteConstituent,
	type ScannerBase,
	loadConfigFromEnv,
	parseDomSuiteOptionsJson,
	parseDomSuiteScanners,
	validateConfig
} from './core';
import {
	BUILTIN_SCANNER_IDS,
	type BuiltinScannerRegistry,
	loadBuiltinScannerRegistry
} from './scanners/registry';
import { createLogger } from './utils/logger';
import {
	assertScannerIdMatchesManifest,
	assertScannerOptionsMatchSchema
} from './worker/worker-validation';

const logger = createLogger('Worker');

function getScanner(
	scannerType: string,
	registry: BuiltinScannerRegistry
): {
	scanner: ScannerBase;
	manifestId: string;
	manifestConfigSchema?: ManifestConfigSchema;
	manifestMaxConcurrency?: number;
} {
	const resolved = registry.resolve(scannerType);

	logger.info('Using built-in scanner', {
		id: resolved.manifestId,
		requested: scannerType
	});

	assertScannerIdMatchesManifest({
		manifestId: resolved.manifestId,
		scannerId: resolved.scanner.metadata.name,
		strict: registry.strictValidation,
		logger
	});

	return resolved;
}

async function runDomSuiteWorkerMode(): Promise<void> {
	let requestedIds: ReturnType<typeof parseDomSuiteScanners>;
	let suiteOptionsByScanner: Record<string, Record<string, unknown>>;

	try {
		requestedIds = parseDomSuiteScanners(process.env.DOM_SUITE_SCANNERS);
		suiteOptionsByScanner = parseDomSuiteOptionsJson(process.env.DOM_SUITE_OPTIONS_JSON);
	} catch (err) {
		logger.error('Invalid DOM suite environment configuration', {
			error: err instanceof Error ? err.message : String(err)
		});
		process.exit(1);
	}

	let scannerRegistry: BuiltinScannerRegistry;
	try {
		scannerRegistry = await loadBuiltinScannerRegistry({
			strictValidation: process.env.NODE_ENV === 'production',
			onlyIds: requestedIds,
			logger
		});
		logger.info('DOM suite scanner manifests loaded', {
			scanners: scannerRegistry.listIds()
		});
	} catch (err) {
		logger.error('Failed to initialize DOM suite scanner registry', {
			error: err instanceof Error ? err.message : String(err)
		});
		process.exit(1);
	}

	const baseConfig = loadConfigFromEnv({
		scannerName: 'dom-suite',
		defaults: { concurrency: 4 }
	});

	try {
		validateConfig(baseConfig);
	} catch (err) {
		logger.error('Invalid DOM suite configuration', {
			error: err instanceof Error ? err.message : String(err)
		});
		process.exit(1);
	}

	const constituents: DomSuiteConstituent[] = [];
	for (const scannerId of requestedIds) {
		try {
			const resolved = getScanner(scannerId, scannerRegistry);
			const scannerOptions = suiteOptionsByScanner[scannerId];

			if (resolved.manifestConfigSchema !== undefined) {
				assertScannerOptionsMatchSchema({
					manifestId: resolved.manifestId,
					schema: resolved.manifestConfigSchema,
					options: scannerOptions,
					strict: scannerRegistry.strictValidation,
					logger
				});
			}

			constituents.push({
				id: scannerId,
				scanner: resolved.scanner,
				...(scannerOptions !== undefined ? { options: scannerOptions } : {})
			});
		} catch (err) {
			logger.error('Failed to prepare constituent DOM scanner', {
				scanner: scannerId,
				error: err instanceof Error ? err.message : String(err)
			});
			if (
				scannerRegistry.strictValidation ||
				!(err instanceof Error && err.message.includes('configSchema'))
			) {
				process.exit(1);
			}
		}
	}

	logger.info('Starting shared-browser DOM suite', {
		jobId: baseConfig.jobId,
		scanners: constituents.map((c) => c.id),
		concurrency: baseConfig.concurrency,
		provenancePath: baseConfig.provenancePath,
		resultsDir: baseConfig.resultsDir
	});

	try {
		const runner = new DomSuiteRunner({ logger });
		const suiteResult = await runner.run({
			baseConfig,
			constituents
		});

		logger.info('DOM suite completed successfully', {
			jobId: baseConfig.jobId,
			scanners: Object.keys(suiteResult.resultsByScanner),
			durationMs: suiteResult.durationMs
		});

		process.exit(0);
	} catch (err) {
		logger.error('DOM suite failed', {
			jobId: baseConfig.jobId,
			error: err instanceof Error ? err.message : String(err),
			stack: err instanceof Error ? err.stack : undefined
		});
		process.exit(1);
	}
}

export async function runWorkerMode(): Promise<void> {
	const scannerType = process.env.SCANNER_TYPE?.trim() ?? 'axe';

	logger.info('Starting worker', {
		scannerType,
		nodeEnv: process.env.NODE_ENV
	});

	if (scannerType.toLowerCase() === 'dom-suite') {
		await runDomSuiteWorkerMode();
		return;
	}

	const normalizedType = scannerType.toLowerCase();
	const isDirectBuiltinId = (BUILTIN_SCANNER_IDS as readonly string[]).includes(normalizedType);

	let scannerRegistry: BuiltinScannerRegistry;
	try {
		scannerRegistry = await loadBuiltinScannerRegistry({
			strictValidation: process.env.NODE_ENV === 'production',
			...(isDirectBuiltinId ? { onlyIds: [normalizedType] } : {}),
			logger
		});
		logger.info('Built-in scanner registry loaded', {
			scanners: scannerRegistry.listIds()
		});
	} catch (err) {
		logger.error('Failed to initialize scanner registry', {
			error: err instanceof Error ? err.message : String(err)
		});
		process.exit(1);
	}

	let scanner: ScannerBase;
	let manifestId = '';
	let manifestConfigSchema: ManifestConfigSchema | undefined;
	let manifestMaxConcurrency: number | undefined;
	try {
		const resolved = getScanner(scannerType, scannerRegistry);
		scanner = resolved.scanner;
		manifestId = resolved.manifestId;
		manifestConfigSchema = resolved.manifestConfigSchema;
		manifestMaxConcurrency = resolved.manifestMaxConcurrency;
	} catch (err) {
		logger.error('Failed to get scanner', {
			type: scannerType,
			error: err instanceof Error ? err.message : String(err)
		});
		process.exit(1);
	}

	const config = loadConfigFromEnv({
		scannerName: scanner.metadata.name,
		...(manifestMaxConcurrency !== undefined
			? { defaults: { concurrency: manifestMaxConcurrency } }
			: {})
	});

	try {
		validateConfig(config);
	} catch (err) {
		logger.error('Invalid configuration', {
			error: err instanceof Error ? err.message : String(err)
		});
		process.exit(1);
	}

	if (manifestConfigSchema !== undefined) {
		try {
			assertScannerOptionsMatchSchema({
				manifestId,
				schema: manifestConfigSchema,
				options: config.options,
				strict: scannerRegistry.strictValidation,
				logger
			});
		} catch (err) {
			logger.error('Failed to validate SCANNER_OPTIONS against manifest configSchema', {
				scanner: manifestId,
				error: err instanceof Error ? err.message : String(err)
			});

			if (scannerRegistry.strictValidation) {
				process.exit(1);
			}
		}
	}

	logger.info('Configuration loaded', {
		jobId: config.jobId,
		scanner: scanner.metadata.name,
		version: scanner.metadata.version,
		concurrency: config.concurrency,
		provenancePath: config.provenancePath,
		resultsDir: config.resultsDir
	});

	try {
		const results = await scanner.run(config);

		logger.info('Scan completed successfully', {
			jobId: config.jobId,
			pagesScanned: results.pages.length,
			pagesFailed: results.summary.pagesFailed,
			totalIssues: results.summary.totalIssues,
			durationMs: results.durationMs,
			bySeverity: results.summary.bySeverity
		});

		process.exit(0);
	} catch (err) {
		logger.error('Scan failed', {
			jobId: config.jobId,
			error: err instanceof Error ? err.message : String(err),
			stack: err instanceof Error ? err.stack : undefined
		});
		process.exit(1);
	}
}
