import { lighthouseRuleEvaluations } from './rule-evaluations';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	chromium,
	type Browser,
	type BrowserContext as PlaywrightBrowserContext,
	type Page
} from 'playwright';

import {
	type Issue,
	type LighthouseCategorySummary,
	type PageEntry,
	type PageScanResult,
	type Provenance,
	type ProvenanceAuth,
	type ScanContext,
	ScannerBase,
	type ScannerMetadata
} from '../../core';
import {
	AuthHydrationError,
	defaultStorageStatePath,
	hydrateForm,
	hydrateStorageState
} from '../../core/auth-hydrator';
import { enforceOutputBudget } from '../../core/output-budget';
import {
	createLiteralRedactor,
	createRedactedLogger,
	redactPageEntry,
	redactPageScanResult
} from '../../core/page-iterator-redaction';
import {
	BlockedTargetError,
	buildTargetValidationPolicy,
	redactURLUserInfo,
	validateTargetURLForPolicy,
	type TargetValidationPolicy
} from '../../core/target-validation';
import type { ScannerLogger } from '../../core/types';
import { pathExists } from '../../utils/fs';
import { loadAxeScreenshotConfig } from '../../screenshots/axe/config';
import {
	AxeScreenshotService,
	type PageOverviewViolation
} from '../../screenshots/axe-screenshot-service';
import { SCANNER_VERSION } from '../version';
import {
	closeLaunchedChrome,
	launchChromeForLighthouse,
	resolveChromePath as resolveChromePathFn
} from './chrome-lifecycle';
import {
	enrichIssuesWithContext as enrichIssuesWithContextFn,
	extractIssuesFromResult
} from './issue-mapper';
import {
	loadLighthouseModule as loadLighthouseModuleFn,
	runLighthouseInvocation
} from './lighthouse-invoker';
import { extractPageCoreWebVitals } from './result-parser';
import { startLighthouseSsrfProxy, type LighthouseSsrfProxy } from './ssrf-proxy';
import {
	DEFAULT_LIGHTHOUSE_CATEGORIES,
	type LaunchedChrome,
	type LighthouseCategory,
	type LighthouseIssueNode,
	type LighthouseModule,
	type LighthouseOptions,
	type LighthouseResult,
	parseLighthouseOptions
} from './types';

export type { LighthouseOptions } from './types';

type BrowserStorageState = Awaited<ReturnType<PlaywrightBrowserContext['storageState']>>;

function hasStorageStateEntries(storageState: BrowserStorageState): boolean {
	return (
		storageState.cookies.length > 0 ||
		storageState.origins.some((origin) => origin.localStorage.length > 0)
	);
}

function extractPageLighthouseCategories(
	lhResult: LighthouseResult
): LighthouseCategorySummary[] | undefined {
	const entries = Object.values(lhResult.categories ?? {}).filter(
		(cat): cat is LighthouseCategory & { score: number } => cat.score != null
	);
	if (entries.length === 0) {
		return undefined;
	}
	return entries.map((cat) => ({
		id: cat.id as LighthouseCategorySummary['id'],
		title: cat.title,
		avgScore: Math.round(cat.score * 100) / 100
	}));
}

export class LighthouseScanner extends ScannerBase {
	readonly metadata: ScannerMetadata = {
		name: 'lighthouse',
		version: SCANNER_VERSION,
		description: 'Web quality scanner powered by Google Lighthouse'
	};

	private chrome: LaunchedChrome | null = null;
	private chromePromise: Promise<LaunchedChrome> | null = null;
	private ssrfProxy: LighthouseSsrfProxy | null = null;
	private activeTargetValidationPolicy: TargetValidationPolicy | null = null;
	private chromeHydrated = false;
	private chromeHasAuthState = false;
	private preparedStorageState: BrowserStorageState | null = null;
	private lighthouseModulePromise: Promise<LighthouseModule> | null = null;
	private lighthouseQueue: Promise<void> = Promise.resolve();
	private screenshotService: AxeScreenshotService;
	private options: LighthouseOptions = {
		categories: DEFAULT_LIGHTHOUSE_CATEGORIES
	};

	constructor() {
		super();
		this.screenshotService = new AxeScreenshotService();
	}

	protected override async initialize(): Promise<void> {
		await super.initialize();
		this.options = parseLighthouseOptions(this.config.options);
		this.logger.info('Lighthouse options', {
			categories: this.options.categories
		});
	}

	/**
	 * Overrides ScannerBase.iteratePages so Lighthouse drives `this.chrome`
	 * (`chrome-launcher`) directly without navigating a second Playwright browser
	 * to every page before and after each Lighthouse run.
	 */
	protected override async iteratePages(
		provenance: Provenance
	): Promise<{ pageResults: PageScanResult[]; pageIterationMs: number }> {
		const phaseStartedAt = Date.now();
		const pages = provenance.pages.filter((p) => !p.skip);
		const targetValidationPolicy = buildTargetValidationPolicy(provenance);
		const redact = createLiteralRedactor(provenance);
		const redactedLogger = createRedactedLogger(this.logger, redact);

		this.preparedStorageState = null;
		this.chromeHydrated = false;
		this.chromeHasAuthState = false;
		this.activeTargetValidationPolicy = targetValidationPolicy;

		let fallbackStorageStatePath: string | undefined;
		if (provenance.auth) {
			try {
				const resolved = await this.prepareAuthStateOnce(
					provenance,
					targetValidationPolicy,
					redact,
					redactedLogger
				);
				this.preparedStorageState = resolved.storageState;
				fallbackStorageStatePath = resolved.storageStatePath;
			} catch (err) {
				const failureResults = await this.buildAuthFailureResults(
					pages,
					err,
					provenance.auth,
					redact
				);
				return {
					pageResults: failureResults,
					pageIterationMs: Date.now() - phaseStartedAt
				};
			}
		}

		const scanHasAxe = process.env.SCAN_HAS_AXE === 'true';
		const needFallbackScreenshots =
			!scanHasAxe && loadAxeScreenshotConfig().screenshotsEnabled && Boolean(this.browserManager);

		let fallbackContext: PlaywrightBrowserContext | null = null;
		let tempFallbackAuthDir: string | null = null;
		if (needFallbackScreenshots && this.browserManager) {
			let contextStorageStatePath = fallbackStorageStatePath;
			if (
				contextStorageStatePath === undefined &&
				this.preparedStorageState &&
				hasStorageStateEntries(this.preparedStorageState)
			) {
				tempFallbackAuthDir = await mkdtemp(join(tmpdir(), 'stageflow-lh-auth-'));
				const tempStatePath = join(tempFallbackAuthDir, 'storage-state.json');
				await writeFile(tempStatePath, JSON.stringify(this.preparedStorageState), {
					mode: 0o600
				});
				await chmod(tempStatePath, 0o600);
				contextStorageStatePath = tempStatePath;
			}
			fallbackContext = await this.browserManager.createContext(provenance.default_viewport, {
				targetValidationPolicy,
				redact,
				...(contextStorageStatePath !== undefined
					? { storageStatePath: contextStorageStatePath }
					: {})
			});
		}

		const results: PageScanResult[] = [];
		try {
			for (const [index, pageEntry] of pages.entries()) {
				const safePageEntry = redactPageEntry(pageEntry, redact);
				await this.hooks.onPageStart?.(safePageEntry);

				const result = await this.auditSinglePageWithRetries({
					pageEntry,
					index,
					total: pages.length,
					targetValidationPolicy,
					redact,
					logger: redactedLogger,
					fallbackContext,
					scanHasAxe
				});

				results.push(result);
				await enforceOutputBudget(this.config.resultsDir, { minIntervalMs: 1_000 });
				await this.files.recordPage(result, index + 1, pages.length);
				await this.hooks.onPageEnd?.(result);
			}
		} finally {
			if (fallbackContext) {
				await fallbackContext.close().catch(() => undefined);
			}
			if (tempFallbackAuthDir) {
				await rm(tempFallbackAuthDir, { recursive: true, force: true }).catch(() => undefined);
			}
		}

		const pageIterationMs = Date.now() - phaseStartedAt;
		this.logger.info('Phase complete', {
			phase: 'pageIteration',
			durationMs: pageIterationMs,
			jobId: this.config.jobId
		});

		return { pageResults: results, pageIterationMs };
	}

	private async prepareAuthStateOnce(
		provenance: Provenance,
		targetValidationPolicy: TargetValidationPolicy,
		redact: (value: string) => string,
		logger: ScannerLogger
	): Promise<{ storageState: BrowserStorageState | null; storageStatePath?: string }> {
		const auth = provenance.auth;
		if (!auth) {
			return { storageState: null };
		}

		if (auth.mode === 'storage_state') {
			const hydrated = await hydrateStorageState({
				auth,
				destPath: defaultStorageStatePath(this.config.resultsDir),
				logger: this.logger
			});
			const parsed = JSON.parse(
				await readFile(hydrated.storageStatePath, 'utf8')
			) as BrowserStorageState;
			return { storageState: parsed, storageStatePath: hydrated.storageStatePath };
		}

		// Form auth: check shared storage-state written by sibling dom-suite first.
		const sharedCandidates = [
			process.env.SHARED_AUTH_STATE_PATH?.trim(),
			'/run/stageflow/shared/storage-state.json',
			'/job/.shared/storage-state.json'
		].filter((candidate): candidate is string => Boolean(candidate));
		for (const candidate of sharedCandidates) {
			if (await pathExists(candidate)) {
				try {
					const parsed = JSON.parse(await readFile(candidate, 'utf8')) as BrowserStorageState;
					if (Array.isArray(parsed.cookies) && Array.isArray(parsed.origins)) {
						logger.info('Loaded shared form-auth storage state for Lighthouse', {
							path: candidate
						});
						return { storageState: parsed, storageStatePath: candidate };
					}
				} catch {
					// Fall back to replaying the form recipe via Playwright once.
				}
			}
		}

		if (!this.browserManager) {
			throw new Error('BrowserManager unavailable for Lighthouse form auth hydration');
		}

		const authContext = await this.browserManager.createContext(provenance.default_viewport, {
			targetValidationPolicy,
			redact
		});
		try {
			await hydrateForm({
				auth,
				context: authContext,
				browserManager: this.browserManager,
				targetValidationPolicy,
				redact,
				logger: this.logger
			});
			const storageState = await authContext.storageState();
			return { storageState };
		} finally {
			await authContext.close().catch(() => undefined);
			await this.browserManager.close().catch(() => undefined);
		}
	}

	private async buildAuthFailureResults(
		pages: PageEntry[],
		error: unknown,
		auth: ProvenanceAuth,
		redact: (value: string) => string
	): Promise<PageScanResult[]> {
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

		const results: PageScanResult[] = [];
		for (const [index, pageEntry] of pages.entries()) {
			const result: PageScanResult = {
				pageId: redact(pageEntry.id),
				url: redact(pageEntry.url),
				path: redact(pageEntry.path),
				success: false,
				issues: [
					{
						id: 'auth-hydration-failed',
						scanner: this.metadata.name,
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
			await enforceOutputBudget(this.config.resultsDir, { minIntervalMs: 1_000 });
			await this.files.recordPage(result, index + 1, pages.length);
			await this.hooks.onPageEnd?.(result);
			results.push(result);
		}
		return results;
	}

	private async auditSinglePageWithRetries(params: {
		pageEntry: PageEntry;
		index: number;
		total: number;
		targetValidationPolicy: TargetValidationPolicy;
		redact: (value: string) => string;
		logger: ScannerLogger;
		fallbackContext: PlaywrightBrowserContext | null;
		scanHasAxe: boolean;
	}): Promise<PageScanResult> {
		const {
			pageEntry,
			index,
			total,
			targetValidationPolicy,
			redact,
			logger,
			fallbackContext,
			scanHasAxe
		} = params;
		const startedAt = new Date().toISOString();
		const hrStart = process.hrtime.bigint();
		const safePageEntry = redactPageEntry(pageEntry, redact);
		const maxAttempts = Math.max(1, this.config.maxRetries);
		let lastError: Error | null = null;

		logger.info(`Scanning page ${index + 1}/${total}`, {
			pageId: pageEntry.id,
			url: pageEntry.url
		});

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			let fallbackPage: Page | null = null;
			this.ssrfProxy?.clearBlockedError();
			try {
				await validateTargetURLForPolicy(pageEntry.url, targetValidationPolicy);
				const lhResult = await this.runLighthouse(undefined, pageEntry.url, logger);
				if (lhResult.finalUrl && lhResult.finalUrl !== pageEntry.url) {
					await validateTargetURLForPolicy(lhResult.finalUrl, targetValidationPolicy);
				}

				const issues = this.extractIssues(lhResult, logger);
				const pageResultsDir = join(this.config.resultsDir, pageEntry.id);
				let pageOverview: Awaited<
					ReturnType<typeof this.screenshotService.capturePageOverview>
				> | null = null;

				if (!scanHasAxe && fallbackContext && this.browserManager) {
					await mkdir(pageResultsDir, { recursive: true });
					const screenshotsDir = join(pageResultsDir, 'screenshots');
					await mkdir(screenshotsDir, { recursive: true });

					fallbackPage = await fallbackContext.newPage();
					if (pageEntry.viewport) {
						await fallbackPage.setViewportSize(pageEntry.viewport);
					}
					try {
						await this.browserManager.navigateToPage(
							fallbackPage,
							lhResult.finalUrl || pageEntry.url,
							{ type: 'domcontentloaded' },
							targetValidationPolicy,
							redact
						);
						await this.enrichWithTimeout(fallbackPage, issues, logger);
						pageOverview = await this.captureScreenshotWithTimeout(
							fallbackPage,
							issues,
							screenshotsDir,
							pageEntry.id,
							logger
						);
					} catch (fallbackErr) {
						logger.warn('Fallback screenshot navigation failed after Lighthouse', {
							url: pageEntry.url,
							error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
						});
					}
				}

				const finishedAt = new Date().toISOString();
				const durationMs =
					Math.round((Number(process.hrtime.bigint() - hrStart) / 1e6) * 100) / 100;
				const lighthouseCategories = extractPageLighthouseCategories(lhResult);
				const coreWebVitals = extractPageCoreWebVitals(lhResult);

				return redactPageScanResult(
					{
						pageId: pageEntry.id,
						url: pageEntry.url,
						path: pageEntry.path,
						success: true,
						finalUrl: lhResult.finalUrl,
						rules: lighthouseRuleEvaluations(lhResult, pageEntry.id),
						issues,
						durationMs,
						startedAt,
						finishedAt,
						artifacts: pageOverview ? [pageOverview.screenshotPath] : [],
						...(lighthouseCategories !== undefined ? { lighthouseCategories } : {}),
						...(coreWebVitals !== undefined ? { coreWebVitals } : {}),
						rawResults: {
							categories: lhResult.categories,
							pageOverview: pageOverview
								? {
										screenshotFilename: pageOverview.screenshotFilename,
										pageWidth: pageOverview.pageWidth,
										pageHeight: pageOverview.pageHeight,
										elements: pageOverview.elements
									}
								: null
						}
					},
					redact
				);
			} catch (err) {
				const blockedErr =
					err instanceof BlockedTargetError ? err : (this.ssrfProxy?.getLastBlockedError() ?? null);
				const effectiveErr = blockedErr ?? err;
				lastError = new Error(
					redact(effectiveErr instanceof Error ? effectiveErr.message : String(effectiveErr))
				);
				logger.warn(`Page scan failed (attempt ${attempt}/${maxAttempts})`, {
					pageId: pageEntry.id,
					error: lastError.message
				});
				await this.hooks.onError?.(lastError, { pageEntry: safePageEntry });
				if (blockedErr) {
					break;
				}
				if (attempt < maxAttempts) {
					await this.resetChromeProcess();
				}
			} finally {
				if (fallbackPage && this.browserManager) {
					await this.browserManager.closePage(fallbackPage).catch(() => undefined);
				}
			}
		}

		const finishedAt = new Date().toISOString();
		const durationMs = Math.round((Number(process.hrtime.bigint() - hrStart) / 1e6) * 100) / 100;
		return redactPageScanResult(
			{
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: false,
				issues: [],
				durationMs,
				startedAt,
				finishedAt,
				error: lastError?.message ?? 'Unknown error'
			},
			redact
		);
	}

	async scanPage(context: ScanContext): Promise<PageScanResult> {
		const { page, pageEntry, resultsDir } = context;
		const redact = context.redact ?? ((value: string) => value);
		const logger = createRedactedLogger(this.logger, redact);
		const startedAt = new Date().toISOString();
		const hrStart = process.hrtime.bigint();
		const scanHasAxe = process.env.SCAN_HAS_AXE === 'true';
		const targetValidationPolicy = context.targetValidationPolicy ?? { allowedOrigins: [] };
		this.activeTargetValidationPolicy = targetValidationPolicy;
		this.ssrfProxy?.clearBlockedError();

		try {
			await validateTargetURLForPolicy(pageEntry.url, targetValidationPolicy);
			const lhResult = await this.runLighthouse(page, pageEntry.url, logger);
			if (lhResult.finalUrl && lhResult.finalUrl !== pageEntry.url) {
				await validateTargetURLForPolicy(lhResult.finalUrl, targetValidationPolicy);
			}
			const issues = this.extractIssues(lhResult, logger);

			const issuesToEnrich = scanHasAxe
				? issues.filter((issue) => issue.category !== 'accessibility')
				: issues;
			if (issuesToEnrich.length > 0) {
				await this.enrichWithTimeout(page, issuesToEnrich, logger);
			}

			let pageOverview: Awaited<
				ReturnType<typeof this.screenshotService.capturePageOverview>
			> | null = null;
			if (!scanHasAxe) {
				await mkdir(resultsDir, { recursive: true });
				const screenshotsDir = join(resultsDir, 'screenshots');
				await mkdir(screenshotsDir, { recursive: true });
				pageOverview = await this.captureScreenshotWithTimeout(
					page,
					issues,
					screenshotsDir,
					pageEntry.id,
					logger
				);
			}

			const finishedAt = new Date().toISOString();
			const durationMs = Number(process.hrtime.bigint() - hrStart) / 1e6;
			const lighthouseCategories = extractPageLighthouseCategories(lhResult);
			const coreWebVitals = extractPageCoreWebVitals(lhResult);

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: true,
				finalUrl: lhResult.finalUrl,
				rules: lighthouseRuleEvaluations(lhResult, pageEntry.id),
				issues,
				durationMs: Math.round(durationMs * 100) / 100,
				startedAt,
				finishedAt,
				artifacts: pageOverview ? [pageOverview.screenshotPath] : [],
				...(lighthouseCategories !== undefined ? { lighthouseCategories } : {}),
				...(coreWebVitals !== undefined ? { coreWebVitals } : {}),
				rawResults: {
					categories: lhResult.categories,
					pageOverview: pageOverview
						? {
								screenshotFilename: pageOverview.screenshotFilename,
								pageWidth: pageOverview.pageWidth,
								pageHeight: pageOverview.pageHeight,
								elements: pageOverview.elements
							}
						: null
				}
			};
		} catch (error) {
			const blockedErr =
				error instanceof BlockedTargetError
					? error
					: (this.ssrfProxy?.getLastBlockedError() ?? null);
			const effectiveError = blockedErr ?? error;
			const finishedAt = new Date().toISOString();
			const durationMs = Number(process.hrtime.bigint() - hrStart) / 1e6;

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: false,
				issues: [],
				durationMs: Math.round(durationMs * 100) / 100,
				startedAt,
				finishedAt,
				error: redact(
					effectiveError instanceof Error ? effectiveError.message : String(effectiveError)
				)
			};
		}
	}

	// --- scanPage helpers ---

	private async enrichWithTimeout(
		page: Page,
		issues: Issue[],
		logger: ScannerLogger = this.logger
	): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				enrichIssuesWithContextFn(page, issues),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						reject(new Error('Context enrichment timed out'));
					}, 15_000);
				})
			]);
		} catch (enrichError) {
			logger.warn('Context enrichment failed or timed out, continuing without enrichment', {
				error: enrichError instanceof Error ? enrichError.message : String(enrichError)
			});
		} finally {
			clearTimeout(timer);
		}
	}

	private async captureScreenshotWithTimeout(
		page: Page,
		issues: Issue[],
		screenshotsDir: string,
		pageId: string,
		logger: ScannerLogger = this.logger
	): Promise<Awaited<ReturnType<typeof this.screenshotService.capturePageOverview>> | null> {
		const violations: PageOverviewViolation[] = issues.map((issue) => {
			const issueNodes = (issue.metadata?.nodes as LighthouseIssueNode[] | undefined)?.map((n) => ({
				...(n.target !== undefined ? { target: n.target } : {})
			}));
			return {
				id: issue.id,
				impact: issue.severity,
				...(issueNodes !== undefined ? { nodes: issueNodes } : {})
			};
		});

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				this.screenshotService.capturePageOverview(page, violations, screenshotsDir, pageId, {
					scannerId: this.metadata.name
				}),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						reject(new Error('Screenshot capture timed out'));
					}, 30_000);
				})
			]);
		} catch (screenshotError) {
			logger.warn('Screenshot capture failed or timed out, continuing without screenshot', {
				error: screenshotError instanceof Error ? screenshotError.message : String(screenshotError)
			});
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	// --- Chrome and Lighthouse lifecycle ---

	private async runLighthouse(
		page: Page | undefined,
		url: string,
		logger: ScannerLogger = this.logger
	): Promise<LighthouseResult> {
		const lighthouseModule = await this.loadLighthouseModule();
		const lighthouse = lighthouseModule.default;

		return this.runSerialized(async () => {
			const chrome = await this.ensureChrome();
			const categories = this.options.categories ?? DEFAULT_LIGHTHOUSE_CATEGORIES;

			if (!this.chromeHydrated) {
				const storageState = await this.resolveStorageStateForChrome(page);
				if (storageState && hasStorageStateEntries(storageState)) {
					await this.hydrateChromeStorageStateOnce(storageState, chrome.port, logger);
					this.chromeHasAuthState = true;
				} else {
					this.chromeHasAuthState = false;
				}
				this.chromeHydrated = true;
			}

			try {
				return await runLighthouseInvocation({
					url,
					port: chrome.port,
					categories,
					disableStorageReset: this.chromeHasAuthState,
					lighthouse,
					logger
				});
			} catch (err) {
				await this.resetChromeProcess();
				throw err;
			}
		});
	}

	private async resolveStorageStateForChrome(
		page: Page | undefined
	): Promise<BrowserStorageState | null> {
		if (this.preparedStorageState) {
			return this.preparedStorageState;
		}
		if (page && typeof page.context === 'function') {
			const ctx = page.context();
			if (typeof ctx.storageState === 'function') {
				return ctx.storageState();
			}
		}
		return null;
	}

	private async hydrateChromeStorageStateOnce(
		storageState: BrowserStorageState,
		port: number,
		logger: ScannerLogger = this.logger
	): Promise<void> {
		const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
			timeout: 10_000
		});
		try {
			const [defaultContext] = browser.contexts();
			if (!defaultContext) {
				throw new Error(
					'Unable to hydrate Lighthouse auth state: CDP browser has no default context'
				);
			}

			await defaultContext.setStorageState(storageState);
			logger.debug('Hydrated Lighthouse browser state once via CDP', {
				cookies: storageState.cookies.length,
				origins: storageState.origins.length
			});
		} finally {
			await this.closeCdpConnection(browser, logger);
		}
	}

	private async closeCdpConnection(
		browser: Browser,
		logger: ScannerLogger = this.logger
	): Promise<void> {
		try {
			await browser.close({ reason: 'Lighthouse auth state hydration complete' });
		} catch (error) {
			logger.warn('Failed to close Lighthouse CDP connection', {
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}

	protected override async cleanup(): Promise<void> {
		await this.closeChrome();
		await super.cleanup();
	}

	private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
		const previous = this.lighthouseQueue;
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.lighthouseQueue = previous.then(() => current);

		await previous;
		try {
			return await fn();
		} finally {
			release();
		}
	}

	private resolveChromePath(): string {
		return resolveChromePathFn();
	}

	private async ensureChrome(): Promise<LaunchedChrome> {
		if (this.chrome) {
			return this.chrome;
		}

		if (this.chromePromise) {
			return this.chromePromise;
		}

		this.chromePromise = this.launchChrome();

		try {
			const chrome = await this.chromePromise;
			this.chrome = chrome;
			this.chromeHydrated = false;
			this.chromeHasAuthState = false;

			return chrome;
		} catch (error) {
			this.chromePromise = null;
			throw error;
		}
	}

	private async launchChrome(): Promise<LaunchedChrome> {
		const chromePath = this.resolveChromePath();
		const policy = this.activeTargetValidationPolicy ?? { allowedOrigins: [] };
		this.ssrfProxy ??= await startLighthouseSsrfProxy({
			policy,
			logger: this.logger
		});
		return launchChromeForLighthouse({
			chromePath,
			logger: this.logger,
			proxyServerUrl: this.ssrfProxy.url
		});
	}

	private loadLighthouseModule(): Promise<LighthouseModule> {
		this.lighthouseModulePromise ??= loadLighthouseModuleFn();

		return this.lighthouseModulePromise;
	}

	private async resetChromeProcess(): Promise<void> {
		this.chromeHydrated = false;
		this.chromeHasAuthState = false;

		if (!this.chrome) {
			this.chromePromise = null;
			return;
		}

		const chrome = this.chrome;
		this.chrome = null;
		this.chromePromise = null;

		await closeLaunchedChrome({
			chrome,
			logger: this.logger
		});
	}

	private async closeChrome(): Promise<void> {
		this.preparedStorageState = null;
		this.activeTargetValidationPolicy = null;

		await this.resetChromeProcess();

		if (this.ssrfProxy) {
			const proxy = this.ssrfProxy;
			this.ssrfProxy = null;
			await proxy.close().catch(() => undefined);
		}
	}

	private extractIssues(lhResult: LighthouseResult, logger: ScannerLogger = this.logger): Issue[] {
		return extractIssuesFromResult({
			lhResult,
			scannerName: this.metadata.name,
			logger
		});
	}
}
