/**
 * Shared-Browser DOM Suite Runner (`SCANNER_TYPE=dom-suite`)
 *
 * Launches a single Playwright Chromium instance, hydrates authentication once,
 * navigates and settles each page once (`concurrency: 4` default), executes all
 * requested DOM scanners (`axe`, `seo`, `schema-seo`, `marketing-seo`,
 * `sitemap-seo`, `security-headers`, `link-checker`) in isolated `try/catch`
 * blocks BEFORE screenshot style mutations, captures a single full-page WebP screenshot per page while resolving all scanners' element bounding
 * boxes in one batched `page.evaluate`, and writes isolated `progress.jsonl`,
 * `results.json`, and `outcome.json` directories for every constituent scanner.
 */

import type { BrowserContext, Page } from 'playwright';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import sharp from 'sharp';

import type { AxeScanner } from '../scanners/axe';
import type { ContentSEOScanner } from '../scanners/content-seo';
import type { LinkCheckerScanner } from '../scanners/link-checker';
import type { LinkCheckResult } from '../scanners/link-checker/types';
import type { MarketingSEOScanner } from '../scanners/marketing-seo';
import type { SchemaSEOScanner } from '../scanners/schema-seo';
import type { SecurityHeadersScanner } from '../scanners/security-headers';
import type { SEOScanner } from '../scanners/seo';
import type { FetchedBoundedResource } from '../scanners/seo/shared/crawler-http';
import type { SitemapSEOScanner } from '../scanners/sitemap-seo';
import { loadAxeScreenshotConfig } from '../screenshots/axe/config';
import { saveScreenshot } from '../screenshots/axe/image';
import {
	collectPageOverviewTargets,
	loadPageOverviewConfig,
	projectTargetsToOverviewElements,
	resolveElementBoundingBoxes,
	type PageOverviewTarget
} from '../screenshots/axe/page-overview';
import {
	expandScrollableContainersForOverview,
	preparePageForOverview,
	stabilizePageForScreenshot,
	waitForStablePaint,
	waitInPage
} from '../screenshots/axe/page-preparation';
import type { PageOverviewViolation } from '../screenshots/axe/types';
import { issuesToPageOverviewViolations } from '../screenshots/page-overview-from-issues';
import { ensureDir, writeJson } from '../utils/fs';
import { createLogger } from '../utils/logger';
import {
	AuthHydrationError,
	defaultStorageStatePath,
	hydrateForm,
	hydrateStorageState
} from './auth-hydrator';
import { detectAuthWall } from './auth-wall';
import { BrowserManager } from './browser-manager';
import { enforceOutputBudget, MAX_DOM_SUITE_OUTPUT_BYTES } from './output-budget';
import { PageIterator } from './page-iterator';
import {
	createLiteralRedactor,
	createRedactedLogger,
	redactPageScanResult
} from './page-iterator-redaction';
import { waitForPageSettled } from './page-settle';
import { createScanContext } from './scan-context';
import { buildScanTiming } from './scan-lifecycle';
import type { ScannerBase } from './scanner-base';
import { ScannerFiles } from './scanner-files';
import {
	buildTargetValidationPolicy,
	redactURLUserInfo,
	type TargetValidationPolicy
} from './target-validation';
import {
	DEFAULT_WAIT_STRATEGY,
	type Issue,
	type IssueSeverity,
	type PageEntry,
	type PageScanResult,
	type Provenance,
	type ProvenanceAuth,
	type ScanContext,
	type ScanResults,
	type ScanSummary,
	type ScannerConfig,
	type ScannerLogger,
	type WaitStrategy
} from './types';
import { WebServerFormatter } from './web-server-formatter';

export const DOM_SUITE_SCANNER_IDS = [
	'axe',
	'content-seo',
	'link-checker',
	'marketing-seo',
	'schema-seo',
	'security-headers',
	'seo',
	'sitemap-seo'
] as const;

export type DomSuiteScannerId = (typeof DOM_SUITE_SCANNER_IDS)[number];

const VALID_DOM_SUITE_SET = new Set<string>(DOM_SUITE_SCANNER_IDS);

export function parseDomSuiteScanners(raw: string | undefined): DomSuiteScannerId[] {
	if (!raw?.trim()) {
		throw new Error('DOM_SUITE_SCANNERS must specify at least one DOM scanner');
	}

	const result: DomSuiteScannerId[] = [];
	const seen = new Set<DomSuiteScannerId>();
	for (const part of raw.split(',')) {
		const id = part.trim().toLowerCase();
		if (!id) {
			continue;
		}
		if (!VALID_DOM_SUITE_SET.has(id)) {
			throw new Error(
				`Invalid DOM suite scanner "${part.trim()}". Supported DOM suite scanners: ${DOM_SUITE_SCANNER_IDS.join(', ')}`
			);
		}
		const typed = id as DomSuiteScannerId;
		if (!seen.has(typed)) {
			seen.add(typed);
			result.push(typed);
		}
	}

	if (result.length === 0) {
		throw new Error('DOM_SUITE_SCANNERS must specify at least one DOM scanner');
	}

	return result;
}

export function parseDomSuiteOptionsJson(
	raw: string | undefined
): Record<string, Record<string, unknown>> {
	if (!raw?.trim()) {
		return {};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse DOM_SUITE_OPTIONS_JSON as JSON: ${msg}`, { cause: err });
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(
			'DOM_SUITE_OPTIONS_JSON must be a JSON object mapping scanner IDs to option objects'
		);
	}

	const output: Record<string, Record<string, unknown>> = {};
	for (const [key, val] of Object.entries(parsed)) {
		if (val === undefined || val === null) {
			continue;
		}
		if (typeof val !== 'object' || Array.isArray(val)) {
			throw new Error(`DOM_SUITE_OPTIONS_JSON["${key}"] must be a JSON object`);
		}
		output[key.trim().toLowerCase()] = val as Record<string, unknown>;
	}

	return output;
}

export interface DomSuiteConstituent {
	id: DomSuiteScannerId;
	scanner: ScannerBase;
	options?: Record<string, unknown>;
}

export interface DomSuiteRunResult {
	resultsByScanner: Record<string, ScanResults>;
	durationMs: number;
}

interface ActiveScannerState {
	id: DomSuiteScannerId;
	scanner: ScannerBase;
	config: ScannerConfig;
	outputDir: string;
	files: ScannerFiles;
	pageResults: PageScanResult[];
}

export class DomSuiteRunner {
	private readonly logger: ScannerLogger;
	private readonly createBrowserManager: (
		browserConfig: ScannerConfig['browser'],
		logger: ScannerLogger
	) => BrowserManager;

	constructor(options?: {
		logger?: ScannerLogger;
		createBrowserManager?: (
			browserConfig: ScannerConfig['browser'],
			logger: ScannerLogger
		) => BrowserManager;
	}) {
		this.logger = options?.logger ?? createLogger('DomSuiteRunner');
		this.createBrowserManager =
			options?.createBrowserManager ?? ((cfg, log) => new BrowserManager(cfg, log));
	}

	async run(params: {
		baseConfig: ScannerConfig;
		constituents: DomSuiteConstituent[];
	}): Promise<DomSuiteRunResult> {
		const { baseConfig, constituents } = params;
		const firstConstituent = constituents[0];
		if (!firstConstituent) {
			throw new Error('DomSuiteRunner requires at least one constituent scanner');
		}

		const runStartedMs = Date.now();
		const scanStartedAt = new Date().toISOString();
		const screenshotsCfg = loadAxeScreenshotConfig();
		const screenshotsEnabled = screenshotsCfg.screenshotsEnabled;
		const hasAxe = constituents.some((c) => c.id === 'axe');
		const requiresImages = constituents.some(
			(c) => c.id === 'content-seo' || c.id === 'marketing-seo' || c.id === 'seo'
		);
		const primaryScannerId = hasAxe ? 'axe' : firstConstituent.id;

		const browserConfig: ScannerConfig['browser'] = {
			...baseConfig.browser,
			deviceScaleFactor: screenshotsEnabled ? 1.5 : 1,
			blockNonVisualAssets: !requiresImages && (!hasAxe || !screenshotsEnabled)
		};

		const suiteConfig: ScannerConfig = {
			...baseConfig,
			concurrency: baseConfig.concurrency > 0 ? baseConfig.concurrency : 4,
			browser: browserConfig
		};

		const sharedLinkCache = new Map<string, Promise<LinkCheckResult>>();
		const sharedCrawlerFileCache = new Map<string, Promise<FetchedBoundedResource>>();
		const states = new Map<DomSuiteScannerId, ActiveScannerState>();

		for (const item of constituents) {
			const outputDir = join(suiteConfig.resultsDir, item.id);
			await ensureDir(outputDir);
			const scannerConfig: ScannerConfig = {
				...suiteConfig,
				scannerName: item.id,
				resultsDir: outputDir,
				...(item.options !== undefined ? { options: item.options } : {})
			};

			if (item.id === 'axe') {
				(item.scanner as AxeScanner).configureOptions(item.options);
			} else if (item.id === 'content-seo') {
				const contentScanner = item.scanner as ContentSEOScanner;
				contentScanner.resetState();
				contentScanner.setSharedLinkCache(sharedLinkCache);
			} else if (item.id === 'link-checker') {
				const linkScanner = item.scanner as LinkCheckerScanner;
				if (typeof linkScanner.resetState === 'function') {
					linkScanner.resetState();
				}
				linkScanner.setSharedLinkCache(sharedLinkCache);
			} else if (item.id === 'seo') {
				const seoScanner = item.scanner as SEOScanner;
				seoScanner.resetState();
				seoScanner.setSharedLinkCache(sharedLinkCache);
				if (typeof seoScanner.setSharedCrawlerFileCache === 'function') {
					seoScanner.setSharedCrawlerFileCache(sharedCrawlerFileCache);
				}
			} else if (item.id === 'schema-seo') {
				(item.scanner as SchemaSEOScanner).resetState();
			} else if (item.id === 'marketing-seo') {
				(item.scanner as MarketingSEOScanner).resetState();
			} else if (item.id === 'sitemap-seo') {
				const sitemapScanner = item.scanner as SitemapSEOScanner;
				sitemapScanner.resetState();
				sitemapScanner.setSharedLinkCache(sharedLinkCache);
				if (typeof sitemapScanner.setSharedCrawlerFileCache === 'function') {
					sitemapScanner.setSharedCrawlerFileCache(sharedCrawlerFileCache);
				}
			}

			states.set(item.id, {
				id: item.id,
				scanner: item.scanner,
				config: scannerConfig,
				outputDir,
				files: new ScannerFiles(outputDir, this.logger),
				pageResults: []
			});
		}

		let browserManager: BrowserManager | null = null;
		let redactError: (value: string) => string = (v) => v;

		try {
			await ensureDir(suiteConfig.resultsDir);
			browserManager = this.createBrowserManager(browserConfig, this.logger);
			const pageIterator = new PageIterator(browserManager, suiteConfig, this.logger);

			const provenance = await pageIterator.loadProvenance();
			redactError = createLiteralRedactor(provenance);
			this.validateProvenance(provenance);

			const pageIterStart = Date.now();
			await this.iterateSuitePages({
				provenance,
				suiteConfig,
				browserManager,
				states,
				primaryScannerId,
				screenshotsEnabled,
				screenshotsCfg,
				redact: redactError
			});
			const pageIterationMs = Date.now() - pageIterStart;

			// Post-page hooks (cross-page entity graphs, social cards, canonical probes, crawler/sitemap files, fragment anchors)
			const finalizableIds = [
				'seo',
				'content-seo',
				'schema-seo',
				'marketing-seo',
				'sitemap-seo',
				'link-checker'
			] as const;
			await Promise.all(
				finalizableIds.map(async (id) => {
					const state = states.get(id);
					if (!state) {
						return;
					}
					const finalizer = state.scanner as unknown as {
						finalizePageResults?: (
							prov: Provenance,
							pages: PageScanResult[]
						) => Promise<PageScanResult[]>;
					};
					if (typeof finalizer.finalizePageResults !== 'function') {
						return;
					}
					try {
						state.pageResults = await finalizer.finalizePageResults(provenance, state.pageResults);
					} catch (err) {
						this.logger.warn(`${id} post-page finalization failed; keeping per-page results`, {
							scanner: id,
							error: redactError(err instanceof Error ? err.message : String(err))
						});
					}
				})
			);

			const writeStart = Date.now();
			const resultsByScanner: Record<string, ScanResults> = {};

			for (const state of states.values()) {
				const completedAt = new Date().toISOString();
				const scanResults: ScanResults = {
					jobId: state.config.jobId,
					scanner: state.id,
					version: state.scanner.metadata.version,
					totalPages: provenance.pages.length,
					context: createScanContext(state.config, provenance),
					pages: state.pageResults,
					summary: buildSuiteScannerSummary(state.pageResults),
					startedAt: scanStartedAt,
					completedAt,
					durationMs: new Date(completedAt).getTime() - new Date(scanStartedAt).getTime()
				};
				resultsByScanner[state.id] = scanResults;

				const formatted = new WebServerFormatter().format(
					provenance,
					scanResults,
					state.scanner.metadata
				);
				await writeJson(join(state.outputDir, 'results.json'), formatted, { spaces: 2 });
			}
			const writeResultsMs = Date.now() - writeStart;

			await enforceOutputBudget(suiteConfig.resultsDir, { maxBytes: MAX_DOM_SUITE_OUTPUT_BYTES });

			const timing = buildScanTiming({
				totalMs: Date.now() - runStartedMs,
				pageIterationMs,
				writeResultsMs
			});

			for (const state of states.values()) {
				const scanResults = resultsByScanner[state.id];
				if (scanResults) {
					await state.files.writeCompleted(scanResults, timing);
				}
			}

			return {
				resultsByScanner,
				durationMs: Date.now() - runStartedMs
			};
		} catch (err) {
			const safeMsg = redactError(err instanceof Error ? err.message : String(err));
			this.logger.error('DOM suite failed', { error: safeMsg });
			for (const state of states.values()) {
				await state.files.writeFailed(safeMsg).catch(() => undefined);
			}
			throw err;
		} finally {
			if (browserManager) {
				await browserManager.close().catch(() => undefined);
			}
			for (const state of states.values()) {
				await state.files.close().catch(() => undefined);
			}
		}
	}

	private validateProvenance(provenance: Provenance): void {
		if (!provenance.version) {
			throw new Error('Provenance version is required');
		}
		if (!provenance.job_id) {
			throw new Error('Provenance job_id is required');
		}
		if (!Array.isArray(provenance.pages) || provenance.pages.length === 0) {
			throw new Error('Provenance does not contain any pages to scan');
		}
		const allPagesHaveUrls = provenance.pages.every(
			(page) => page.url && /^https?:\/\//i.test(page.url)
		);
		if (!provenance.base_url && !allPagesHaveUrls) {
			throw new Error("Provenance base_url is required when pages don't have full URLs");
		}
	}

	private async iterateSuitePages(params: {
		provenance: Provenance;
		suiteConfig: ScannerConfig;
		browserManager: BrowserManager;
		states: Map<DomSuiteScannerId, ActiveScannerState>;
		primaryScannerId: DomSuiteScannerId;
		screenshotsEnabled: boolean;
		screenshotsCfg: ReturnType<typeof loadAxeScreenshotConfig>;
		redact: (value: string) => string;
	}): Promise<void> {
		const {
			provenance,
			suiteConfig,
			browserManager,
			states,
			primaryScannerId,
			screenshotsEnabled,
			screenshotsCfg,
			redact
		} = params;

		const pages = provenance.pages.filter((p) => !p.skip);
		const targetValidationPolicy = buildTargetValidationPolicy(provenance);

		let authHydrated = false;
		let storageStatePath: string | undefined;

		if (provenance.auth?.mode === 'storage_state') {
			try {
				const hydrated = await hydrateStorageState({
					auth: provenance.auth,
					destPath: defaultStorageStatePath(suiteConfig.resultsDir),
					logger: this.logger
				});
				storageStatePath = hydrated.storageStatePath;
				authHydrated = true;
			} catch (err) {
				await this.recordAuthFailureAcrossSuite(pages, err, provenance.auth, states, redact);
				return;
			}
		}

		const context = await browserManager.createContext(provenance.default_viewport, {
			targetValidationPolicy,
			redact,
			...(storageStatePath !== undefined ? { storageStatePath } : {})
		});

		try {
			if (provenance.auth?.mode === 'form') {
				try {
					await hydrateForm({
						auth: provenance.auth,
						context,
						browserManager,
						targetValidationPolicy,
						redact,
						logger: this.logger
					});
					authHydrated = true;
					await this.exportSharedFormStorageState(context);
				} catch (err) {
					await this.recordAuthFailureAcrossSuite(pages, err, provenance.auth, states, redact);
					return;
				}
			}

			const perPageResultsByIndex = new Map<number, Map<DomSuiteScannerId, PageScanResult>>();
			const activePromises = new Set<Promise<void>>();

			for (const [index, pageEntry] of pages.entries()) {
				const task = this.processSharedPage({
					context,
					browserManager,
					pageEntry,
					index,
					total: pages.length,
					provenance,
					suiteConfig,
					states,
					primaryScannerId,
					screenshotsEnabled,
					screenshotsCfg,
					authHydrated,
					targetValidationPolicy,
					redact
				}).then(async (scannerMap) => {
					perPageResultsByIndex.set(index, scannerMap);
					await enforceOutputBudget(suiteConfig.resultsDir, {
						minIntervalMs: 1_000,
						maxBytes: MAX_DOM_SUITE_OUTPUT_BYTES
					});
					for (const [scannerId, state] of states) {
						const res = scannerMap.get(scannerId);
						if (res) {
							await state.files.recordPage(res, index + 1, pages.length);
						}
					}
					activePromises.delete(task);
				});

				activePromises.add(task);
				if (activePromises.size >= suiteConfig.concurrency) {
					await Promise.race(activePromises);
				}
			}

			await Promise.all(activePromises);

			// Preserve provenance page ordering in each scanner's pageResults.
			for (let i = 0; i < pages.length; i++) {
				const scannerMap = perPageResultsByIndex.get(i);
				if (!scannerMap) {
					continue;
				}
				for (const [scannerId, state] of states) {
					const res = scannerMap.get(scannerId);
					if (res) {
						state.pageResults.push(res);
					}
				}
			}
		} finally {
			await context.close().catch(() => undefined);
		}
	}

	private async exportSharedFormStorageState(context: BrowserContext): Promise<void> {
		if (typeof context.storageState !== 'function') {
			return;
		}
		try {
			const envDest = process.env.SHARED_AUTH_STATE_PATH?.trim();
			const dest =
				envDest && envDest.length > 0 ? envDest : '/run/stageflow/shared/storage-state.json';
			const parentDir = dirname(dest);
			try {
				await access(parentDir, fsConstants.W_OK);
			} catch {
				// Only export when the dedicated non-artifact shared auth directory is mounted.
				return;
			}
			const state = await context.storageState();
			const serialized = JSON.stringify(state);
			const tmpPath = join(parentDir, `.${basename(dest)}.${randomBytes(6).toString('hex')}.tmp`);
			try {
				await writeFile(tmpPath, serialized, { mode: 0o600 });
				await chmod(tmpPath, 0o600);
				await rename(tmpPath, dest);
			} catch (writeErr) {
				await unlink(tmpPath).catch(() => undefined);
				throw writeErr;
			}
		} catch {
			// Ignore storageState export errors
		}
	}

	private async recordAuthFailureAcrossSuite(
		pages: PageEntry[],
		error: unknown,
		auth: ProvenanceAuth,
		states: Map<DomSuiteScannerId, ActiveScannerState>,
		redact: (value: string) => string
	): Promise<void> {
		const rawError =
			error instanceof AuthHydrationError
				? error
				: new AuthHydrationError(
						`Auth hydration failed: ${error instanceof Error ? error.message : String(error)}`,
						{
							mode: auth.mode,
							...(auth.mode === 'form' ? { loginUrl: auth.login_url } : {}),
							cause: error
						}
					);

		const message = redact(rawError.message);
		const now = new Date().toISOString();
		const metadata: Record<string, unknown> = { mode: rawError.mode };
		if (rawError.loginUrl !== undefined) {
			metadata.loginUrl = redact(redactURLUserInfo(rawError.loginUrl));
		}
		if (rawError.postLoginUrl !== undefined) {
			metadata.postLoginUrl = redact(redactURLUserInfo(rawError.postLoginUrl));
		}

		for (const state of states.values()) {
			for (const [index, pageEntry] of pages.entries()) {
				const result: PageScanResult = {
					pageId: redact(pageEntry.id),
					url: redact(pageEntry.url),
					path: redact(pageEntry.path),
					success: false,
					issues: [
						{
							id: 'auth-hydration-failed',
							scanner: state.id,
							severity: 'critical',
							category: 'auth',
							title: 'Authentication hydration failed',
							description: message,
							metadata
						}
					],
					durationMs: 0,
					startedAt: now,
					finishedAt: now,
					error: message,
					retryable: false
				};
				state.pageResults.push(result);
				await state.files.recordPage(result, index + 1, pages.length);
			}
		}
	}

	private async processSharedPage(params: {
		context: BrowserContext;
		browserManager: BrowserManager;
		pageEntry: PageEntry;
		index: number;
		total: number;
		provenance: Provenance;
		suiteConfig: ScannerConfig;
		states: Map<DomSuiteScannerId, ActiveScannerState>;
		primaryScannerId: DomSuiteScannerId;
		screenshotsEnabled: boolean;
		screenshotsCfg: ReturnType<typeof loadAxeScreenshotConfig>;
		authHydrated: boolean;
		targetValidationPolicy: TargetValidationPolicy;
		redact: (value: string) => string;
	}): Promise<Map<DomSuiteScannerId, PageScanResult>> {
		const {
			context,
			browserManager,
			pageEntry,
			index,
			total,
			provenance,
			suiteConfig,
			states,
			primaryScannerId,
			screenshotsEnabled,
			screenshotsCfg,
			authHydrated,
			targetValidationPolicy,
			redact
		} = params;

		const redactedLogger = createRedactedLogger(this.logger, redact);
		redactedLogger.info(`Scanning suite page ${index + 1}/${total}`, {
			pageId: pageEntry.id,
			url: pageEntry.url
		});

		const maxAttempts = Math.max(1, suiteConfig.maxRetries);
		let lastNavErrorMessage: string | undefined;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			let page: Page | null = null;
			const pageStartedAt = new Date().toISOString();
			const pageHrStart = process.hrtime.bigint();

			try {
				const activePage = await context.newPage();
				page = activePage;
				if (pageEntry.viewport) {
					await activePage.setViewportSize(pageEntry.viewport);
				}

				const waitStrategy: WaitStrategy =
					pageEntry.wait_for ?? provenance.default_wait_for ?? DEFAULT_WAIT_STRATEGY;

				await browserManager.navigateToPage(
					page,
					pageEntry.url,
					waitStrategy,
					targetValidationPolicy,
					redact
				);

				const baseAuthWallIssue = await detectAuthWall({
					page,
					requestedUrl: pageEntry.url,
					scannerName: primaryScannerId,
					authConfigured: provenance.auth !== undefined,
					authHydrated,
					...(provenance.auth?.mode !== undefined ? { authMode: provenance.auth.mode } : {})
				});

				if (pageEntry.pre_scan_actions?.length) {
					await browserManager.executePreScanActions(page, pageEntry.pre_scan_actions, {
						maskInputValues: true
					});
				}

				await waitForPageSettled(page);

				const navigationResponse =
					typeof browserManager.getNavigationResponse === 'function'
						? browserManager.getNavigationResponse(page)
						: undefined;
				const navigationStatus =
					typeof browserManager.getNavigationStatus === 'function'
						? browserManager.getNavigationStatus(page)
						: undefined;

				const scannerResults = new Map<DomSuiteScannerId, PageScanResult>();
				const scannerViolations = new Map<DomSuiteScannerId, PageOverviewViolation[]>();

				// Run all active DOM scanners in isolated try/catch blocks BEFORE screenshot style mutations!
				// Axe runs first so axe-core analyses the untouched DOM exclusively; remaining read-only
				// DOM/header/link passes execute concurrently on the shared settled page.
				const axeState = states.get('axe');
				if (axeState) {
					await this.runScannerModuleOnPage({
						scannerId: 'axe',
						state: axeState,
						page,
						context,
						pageEntry,
						provenanceMode: provenance.mode,
						navigationResponse,
						navigationStatus,
						baseAuthWallIssue,
						targetValidationPolicy,
						redactedLogger,
						redact,
						scannerResults,
						scannerViolations
					});
				}

				const concurrentPassIds: DomSuiteScannerId[] = [
					'seo',
					'content-seo',
					'schema-seo',
					'marketing-seo',
					'sitemap-seo',
					'security-headers',
					'link-checker'
				];

				await Promise.all(
					concurrentPassIds.map(async (scannerId) => {
						const state = states.get(scannerId);
						if (!state) {
							return;
						}
						await this.runScannerModuleOnPage({
							scannerId,
							state,
							page: activePage,
							context,
							pageEntry,
							provenanceMode: provenance.mode,
							navigationResponse,
							navigationStatus,
							baseAuthWallIssue,
							targetValidationPolicy,
							redactedLogger,
							redact,
							scannerResults,
							scannerViolations
						});
					})
				);

				// Capture 1 shared WebP screenshot and resolve ALL scanners' element bounding boxes in 1 evaluate!
				const anyModuleSucceeded = [...scannerResults.values()].some((r) => r.success);
				if (screenshotsEnabled && anyModuleSucceeded) {
					await this.captureSharedScreenshotAndOverlays({
						page,
						pageEntry,
						primaryScannerId,
						states,
						scannerResults,
						scannerViolations,
						screenshotsCfg,
						logger: redactedLogger
					});
				}

				browserManager.assertPageHealthy(activePage);

				const closingPage = activePage;
				page = null;
				await browserManager.closePage(closingPage);

				const finalMap = new Map<DomSuiteScannerId, PageScanResult>();
				for (const [scannerId, res] of scannerResults) {
					finalMap.set(scannerId, redactPageScanResult(res, redact));
				}

				return finalMap;
			} catch (navErr) {
				lastNavErrorMessage = redact(navErr instanceof Error ? navErr.message : String(navErr));
				redactedLogger.warn(`Shared page navigation failed (attempt ${attempt}/${maxAttempts})`, {
					pageId: pageEntry.id,
					error: lastNavErrorMessage
				});
			} finally {
				if (page) {
					await browserManager.closePage(page).catch((closeErr: unknown) => {
						lastNavErrorMessage = redact(
							closeErr instanceof Error ? closeErr.message : String(closeErr)
						);
					});
				}
			}

			if (attempt === maxAttempts) {
				const finishedAt = new Date().toISOString();
				const durationMs =
					Math.round((Number(process.hrtime.bigint() - pageHrStart) / 1e6) * 100) / 100;
				const failedMap = new Map<DomSuiteScannerId, PageScanResult>();
				for (const scannerId of states.keys()) {
					failedMap.set(
						scannerId,
						redactPageScanResult(
							{
								pageId: pageEntry.id,
								url: pageEntry.url,
								path: pageEntry.path,
								success: false,
								issues: [],
								durationMs,
								startedAt: pageStartedAt,
								finishedAt,
								error: lastNavErrorMessage
							},
							redact
						)
					);
				}
				return failedMap;
			}
		}

		return new Map();
	}

	private async runScannerModuleOnPage(params: {
		scannerId: DomSuiteScannerId;
		state: ActiveScannerState;
		page: Page;
		context: BrowserContext;
		pageEntry: PageEntry;
		provenanceMode: Provenance['mode'] | undefined;
		navigationResponse: ScanContext['navigationResponse'];
		navigationStatus: number | undefined;
		baseAuthWallIssue: Issue | null;
		targetValidationPolicy: TargetValidationPolicy;
		redactedLogger: ScannerLogger;
		redact: (value: string) => string;
		scannerResults: Map<DomSuiteScannerId, PageScanResult>;
		scannerViolations: Map<DomSuiteScannerId, PageOverviewViolation[]>;
	}): Promise<void> {
		const {
			scannerId,
			state,
			page,
			context,
			pageEntry,
			provenanceMode,
			navigationResponse,
			navigationStatus,
			baseAuthWallIssue,
			targetValidationPolicy,
			redactedLogger,
			redact,
			scannerResults,
			scannerViolations
		} = params;

		const pageResultsDir = join(state.outputDir, pageEntry.id);
		await ensureDir(pageResultsDir);

		const scanContext: ScanContext = {
			page,
			context,
			pageEntry,
			resultsDir: pageResultsDir,
			config: state.config,
			logger: redactedLogger,
			redact,
			targetValidationPolicy,
			...(navigationResponse !== undefined ? { navigationResponse } : {}),
			...(provenanceMode !== undefined ? { provenanceMode } : {})
		};

		const moduleStartedAt = new Date().toISOString();
		const moduleHrStart = process.hrtime.bigint();

		try {
			let res: PageScanResult;
			if (scannerId === 'axe') {
				const axeOut = await (state.scanner as AxeScanner).scanPageWithViolations(scanContext, {
					skipSettle: true,
					skipScreenshots: true
				});
				res = axeOut.result;
				scannerViolations.set('axe', axeOut.overviewViolations);
			} else if (scannerId === 'seo') {
				res = await (state.scanner as SEOScanner).scanPage(scanContext, {
					skipSettle: true
				});
				scannerViolations.set('seo', issuesToPageOverviewViolations(res.issues));
			} else if (scannerId === 'content-seo') {
				res = await (state.scanner as ContentSEOScanner).scanPage(scanContext, {
					skipSettle: true
				});
				scannerViolations.set('content-seo', issuesToPageOverviewViolations(res.issues));
			} else if (scannerId === 'schema-seo') {
				res = await (state.scanner as SchemaSEOScanner).scanPage(scanContext, {
					skipSettle: true
				});
				scannerViolations.set('schema-seo', issuesToPageOverviewViolations(res.issues));
			} else if (scannerId === 'marketing-seo') {
				res = await (state.scanner as MarketingSEOScanner).scanPage(scanContext, {
					skipSettle: true
				});
				scannerViolations.set('marketing-seo', issuesToPageOverviewViolations(res.issues));
			} else if (scannerId === 'sitemap-seo') {
				res = await (state.scanner as SitemapSEOScanner).scanPage(scanContext, {
					skipSettle: true
				});
				scannerViolations.set('sitemap-seo', issuesToPageOverviewViolations(res.issues));
			} else if (scannerId === 'security-headers') {
				res = await (state.scanner as SecurityHeadersScanner).scanPage(scanContext);
				scannerViolations.set('security-headers', issuesToPageOverviewViolations(res.issues));
			} else {
				res = await (state.scanner as LinkCheckerScanner).scanPage(scanContext, {
					skipSettle: true,
					skipScreenshots: true
				});
				scannerViolations.set('link-checker', issuesToPageOverviewViolations(res.issues));
			}

			if (navigationStatus !== undefined && navigationStatus >= 400) {
				res.success = false;
				res.error = `The intended page returned HTTP ${navigationStatus}.`;
				res.retryable = false;
				if (res.rules) {
					res.rules = res.rules.map((rule) => ({ ...rule, outcome: 'error' as const }));
				}
			}

			if (baseAuthWallIssue) {
				res.issues = [...res.issues, { ...baseAuthWallIssue, scanner: scannerId }];
			}

			scannerResults.set(scannerId, res);
		} catch (moduleErr) {
			const errMsg = redact(moduleErr instanceof Error ? moduleErr.message : String(moduleErr));
			redactedLogger.warn(`Scanner "${scannerId}" threw on page; isolating failure`, {
				pageId: pageEntry.id,
				error: errMsg
			});
			const modDuration =
				Math.round((Number(process.hrtime.bigint() - moduleHrStart) / 1e6) * 100) / 100;
			scannerResults.set(scannerId, {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: false,
				issues: [],
				durationMs: modDuration,
				startedAt: moduleStartedAt,
				finishedAt: new Date().toISOString(),
				error: errMsg
			});
		}
	}

	private async captureSharedScreenshotAndOverlays(params: {
		page: Page;
		pageEntry: PageEntry;
		primaryScannerId: DomSuiteScannerId;
		states: Map<DomSuiteScannerId, ActiveScannerState>;
		scannerResults: Map<DomSuiteScannerId, PageScanResult>;
		scannerViolations: Map<DomSuiteScannerId, PageOverviewViolation[]>;
		screenshotsCfg: ReturnType<typeof loadAxeScreenshotConfig>;
		logger: ScannerLogger;
	}): Promise<void> {
		const {
			page,
			pageEntry,
			primaryScannerId,
			states,
			scannerResults,
			scannerViolations,
			screenshotsCfg,
			logger
		} = params;

		const overviewCfg = loadPageOverviewConfig();
		if (!overviewCfg.enabled || !screenshotsCfg.screenshotsEnabled) {
			return;
		}

		const primaryState = states.get(primaryScannerId);
		if (!primaryState) {
			return;
		}

		const screenshotsDir = join(primaryState.outputDir, pageEntry.id, 'screenshots');
		const ext = screenshotsCfg.outputFormat === 'webp' ? '.webp' : '.png';
		const screenshotFilename = `page-overview-${pageEntry.id}${ext}`;
		const screenshotPath = join(screenshotsDir, screenshotFilename);

		try {
			await ensureDir(screenshotsDir);

			await preparePageForOverview(page, overviewCfg);
			await expandScrollableContainersForOverview(page);
			await stabilizePageForScreenshot(page, overviewCfg);
			await waitInPage(page, 50);
			await waitForStablePaint(page);

			const pageInfo = (await page.evaluate(() => {
				const doc = document.documentElement;
				const body = document.body as HTMLElement | null;
				return {
					width: Math.max(
						doc.scrollWidth,
						doc.clientWidth,
						body ? body.scrollWidth : 0,
						body ? body.clientWidth : 0
					),
					height: Math.max(
						doc.scrollHeight,
						doc.clientHeight,
						body ? body.scrollHeight : 0,
						body ? body.clientHeight : 0
					)
				};
			})) as { width?: number; height?: number } | undefined;

			const cssWidth = pageInfo?.width && pageInfo.width > 0 ? pageInfo.width : 1280;
			const cssHeight = pageInfo?.height && pageInfo.height > 0 ? pageInfo.height : 720;
			const captureHeight =
				overviewCfg.maxHeight > 0 ? Math.min(cssHeight, overviewCfg.maxHeight) : cssHeight;
			const wasClipped = overviewCfg.maxHeight > 0 && captureHeight < cssHeight;

			// Collect targets across ALL active scanners and resolve in 1 single batched page.evaluate!
			const combinedTargets: PageOverviewTarget[] = [];
			const slicesByScanner = new Map<
				DomSuiteScannerId,
				{ targets: PageOverviewTarget[]; start: number; end: number }
			>();

			for (const scannerId of states.keys()) {
				const violations = scannerViolations.get(scannerId) ?? [];
				const targets = collectPageOverviewTargets(violations, overviewCfg.maxElements, {
					pageId: pageEntry.id,
					scanner: scannerId
				});
				const start = combinedTargets.length;
				combinedTargets.push(...targets);
				slicesByScanner.set(scannerId, { targets, start, end: combinedTargets.length });
			}

			const allBoxes = await resolveElementBoundingBoxes(
				page,
				combinedTargets.map((t) => t.selector)
			);

			const clip = wasClipped ? { x: 0, y: 0, width: cssWidth, height: captureHeight } : undefined;
			const rawBuffer = await page.screenshot({
				fullPage: true,
				...(clip !== undefined ? { clip } : {})
			});
			const screenshotBuffer = Buffer.from(rawBuffer);

			const meta = await sharp(screenshotBuffer).metadata();
			const screenshotWidth = meta.width || cssWidth;
			const screenshotHeight = meta.height || captureHeight;

			await saveScreenshot(screenshotBuffer, screenshotPath, screenshotsCfg);

			for (const [scannerId, res] of scannerResults) {
				if (!res.success) {
					continue;
				}
				const slice = slicesByScanner.get(scannerId);
				const elements = slice
					? projectTargetsToOverviewElements({
							targets: slice.targets,
							boxes: allBoxes.slice(slice.start, slice.end),
							cssWidth,
							captureHeight,
							screenshotWidth,
							screenshotHeight
						})
					: [];

				const existingRaw =
					res.rawResults && typeof res.rawResults === 'object' && !Array.isArray(res.rawResults)
						? res.rawResults
						: {};
				if (scannerId === primaryScannerId) {
					res.artifacts = [screenshotPath];
					res.rawResults = {
						...existingRaw,
						pageOverview: {
							screenshotFilename,
							pageWidth: screenshotWidth,
							pageHeight: screenshotHeight,
							elements
						}
					};
				} else if (elements.length > 0) {
					res.artifacts = [];
					res.rawResults = {
						...existingRaw,
						pageOverview: {
							screenshotFilename: '',
							pageWidth: screenshotWidth,
							pageHeight: screenshotHeight,
							elements
						}
					};
				}
			}
		} catch (shotErr) {
			logger.warn('Shared page overview screenshot failed; continuing without screenshot', {
				pageId: pageEntry.id,
				error: shotErr instanceof Error ? shotErr.message : String(shotErr)
			});
		}
	}
}

function buildSuiteScannerSummary(pageResults: PageScanResult[]): ScanSummary {
	const allIssues = pageResults.flatMap((p) => p.issues);
	const successfulPages = pageResults.filter((p) => p.success);

	const bySeverity: Record<IssueSeverity, number> = {
		critical: 0,
		serious: 0,
		moderate: 0,
		minor: 0,
		info: 0
	};
	const byCategory: Record<string, number> = {};

	for (const issue of allIssues) {
		bySeverity[issue.severity] += 1;
		byCategory[issue.category] = (byCategory[issue.category] ?? 0) + 1;
	}

	const durations = successfulPages.map((p) => p.durationMs);
	const avgDurationMs =
		durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;

	return {
		totalIssues: allIssues.length,
		bySeverity,
		byCategory,
		pagesScanned: pageResults.length,
		pagesFailed: pageResults.filter((p) => !p.success).length,
		pagesWithIssues: pageResults.filter((p) => p.issues.length > 0).length,
		avgDurationMs
	};
}
