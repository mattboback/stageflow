import type { BrowserContext, Page } from 'playwright';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserManager } from '../../src/core/browser-manager';
import {
	DOM_SUITE_SCANNER_IDS,
	DomSuiteRunner,
	parseDomSuiteOptionsJson,
	parseDomSuiteScanners
} from '../../src/core/dom-suite-runner';
import { ScannerBase } from '../../src/core/scanner-base';
import type {
	PageScanResult,
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../src/core/types';
import { writeJson } from '../../src/utils/fs';

vi.mock('../../src/core/page-settle', () => ({
	waitForPageSettled: vi.fn().mockResolvedValue(undefined)
}));

const createMockLogger = (): ScannerLogger => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn()
});

class StubScanner extends ScannerBase {
	readonly metadata: { name: string; version: string };
	private readonly handler: (context: ScanContext) => Promise<PageScanResult>;

	constructor(name: string, handler: (context: ScanContext) => Promise<PageScanResult>) {
		super();
		this.metadata = { name, version: '0.2.0' };
		this.handler = handler;
	}

	configureOptions(): void {
		// no-op for stub
	}

	setSharedLinkCache(): void {
		// no-op for stub
	}

	setSharedCrawlerFileCache(): void {
		// no-op for stub
	}

	resetState(): void {
		// no-op for stub
	}

	finalizePageResults(_provenance: Provenance, pages: PageScanResult[]): Promise<PageScanResult[]> {
		return Promise.resolve(pages);
	}

	async scanPageWithViolations(context: ScanContext) {
		const result = await this.scanPage(context);
		return {
			result,
			overviewViolations: [
				{
					id: 'image-alt',
					impact: 'critical',
					nodes: [{ target: ['#hero-img'] }]
				}
			]
		};
	}

	scanPage(context: ScanContext): Promise<PageScanResult> {
		return this.handler(context);
	}
}

describe('DomSuiteRunner', () => {
	let tempDir: string;
	let tinyPngBuffer: Buffer;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'dom-suite-test-'));
		tinyPngBuffer = await sharp({
			create: {
				width: 400,
				height: 300,
				channels: 3,
				background: { r: 255, g: 255, b: 255 }
			}
		})
			.png()
			.toBuffer();
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
		vi.clearAllMocks();
	});

	it('parses DOM_SUITE_SCANNERS and DOM_SUITE_OPTIONS_JSON strictly', () => {
		expect(DOM_SUITE_SCANNER_IDS).toEqual([
			'axe',
			'content-seo',
			'link-checker',
			'marketing-seo',
			'schema-seo',
			'security-headers',
			'seo',
			'sitemap-seo'
		]);
		expect(
			parseDomSuiteScanners('axe, seo, schema-seo, marketing-seo, sitemap-seo, link-checker, axe')
		).toEqual(['axe', 'seo', 'schema-seo', 'marketing-seo', 'sitemap-seo', 'link-checker']);
		expect(() => parseDomSuiteScanners('')).toThrow(/at least one/i);
		expect(() => parseDomSuiteScanners('axe,lighthouse')).toThrow(/Invalid DOM suite scanner/i);

		expect(parseDomSuiteOptionsJson(undefined)).toEqual({});
		expect(parseDomSuiteOptionsJson('{"axe":{"dynamicContentWaitMs":25}}')).toEqual({
			axe: { dynamicContentWaitMs: 25 }
		});
		expect(() => parseDomSuiteOptionsJson('not-json')).toThrow(/Failed to parse/i);
	});

	it('navigates each page ONCE across multiple scanners, captures 1 shared WebP screenshot, resolves all bounding boxes in 1 batched evaluate, and isolates module throws', async () => {
		const provenancePath = join(tempDir, 'provenance.json');
		const resultsDir = join(tempDir, 'out');
		const provenance: Provenance = {
			version: '1.0.0',
			job_id: 'job-suite-1',
			base_url: 'http://localhost:8080',
			mode: 'static',
			pages: [
				{ id: 'page-1', url: 'http://localhost:8080/', path: '/' },
				{ id: 'page-2', url: 'http://localhost:8080/about', path: '/about' }
			]
		};
		await writeJson(provenancePath, provenance);

		const navigateSpy = vi.fn().mockResolvedValue(undefined);
		const screenshotSpy = vi.fn().mockResolvedValue(tinyPngBuffer);
		let currentPageUrl = 'http://localhost:8080/';

		const mockPage = {
			url: vi.fn(() => currentPageUrl),
			setViewportSize: vi.fn().mockResolvedValue(undefined),
			emulateMedia: vi.fn().mockResolvedValue(undefined),
			addStyleTag: vi.fn().mockResolvedValue(undefined),
			waitForTimeout: vi.fn().mockResolvedValue(undefined),
			screenshot: screenshotSpy,
			evaluate: vi.fn((fn: unknown, arg?: unknown) => {
				// Batched bounding-box lookup receives string[] of selectors!
				if (Array.isArray(arg)) {
					return Promise.resolve(
						arg.map(() => ({
							status: 'ok',
							box: { x: 20, y: 30, width: 100, height: 50 }
						}))
					);
				}
				const src = String(fn);
				if (src.includes('devicePixelRatio') || src.includes('scrollWidth')) {
					return Promise.resolve({ width: 400, height: 300 });
				}
				return Promise.resolve({});
			})
		} as unknown as Page;

		const mockContext = {
			newPage: vi.fn().mockResolvedValue(mockPage),
			close: vi.fn().mockResolvedValue(undefined)
		} as unknown as BrowserContext;

		let createdBrowserCfg: ScannerConfig['browser'] | undefined;
		const mockBrowserManager = {
			createContext: vi.fn().mockResolvedValue(mockContext),
			navigateToPage: vi.fn((_p: Page, url: string) => {
				currentPageUrl = url;
				return navigateSpy(url);
			}),
			getNavigationResponse: vi.fn().mockReturnValue({
				status: 200,
				url: currentPageUrl,
				headers: { 'x-content-type-options': 'nosniff' },
				redirectChain: []
			}),
			getNavigationStatus: vi.fn().mockReturnValue(200),
			assertPageHealthy: vi.fn(),
			closePage: vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined)
		} as unknown as BrowserManager;

		const axeScanner = new StubScanner('axe', (ctx) =>
			Promise.resolve({
				pageId: ctx.pageEntry.id,
				url: ctx.pageEntry.url,
				path: ctx.pageEntry.path,
				success: true,
				issues: [
					{
						id: 'image-alt',
						scanner: 'axe',
						severity: 'critical',
						category: 'accessibility',
						title: 'Image missing alt',
						description: 'Add alt text',
						metadata: { nodes: [{ target: ['#hero-img'], selector: '#hero-img' }] }
					}
				],
				durationMs: 10,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString()
			})
		);

		// SEO throws on page-2 to verify fault isolation!
		const seoScanner = new StubScanner('seo', (ctx) => {
			if (ctx.pageEntry.url.endsWith('/about')) {
				return Promise.reject(new Error('Simulated SEO crash on /about'));
			}
			return Promise.resolve({
				pageId: ctx.pageEntry.id,
				url: ctx.pageEntry.url,
				path: ctx.pageEntry.path,
				success: true,
				seo: { title: 'Home', wordCount: 200 },
				issues: [
					{
						id: 'seo-images-missing-alt',
						scanner: 'seo',
						severity: 'serious',
						category: 'images',
						title: 'SEO Image Alt',
						description: 'Missing alt',
						metadata: { nodes: [{ target: ['#seo-img'], selector: '#seo-img' }] }
					}
				],
				durationMs: 5,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString()
			});
		});

		const linkScanner = new StubScanner('link-checker', (ctx) =>
			Promise.resolve({
				pageId: ctx.pageEntry.id,
				url: ctx.pageEntry.url,
				path: ctx.pageEntry.path,
				success: true,
				issues: [
					{
						id: 'link-checker-broken',
						scanner: 'link-checker',
						severity: 'serious',
						category: 'links',
						title: 'Broken link',
						description: '404',
						metadata: { nodes: [{ target: ['#broken-a'], selector: '#broken-a' }] }
					}
				],
				durationMs: 8,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString()
			})
		);

		const runner = new DomSuiteRunner({
			logger: createMockLogger(),
			createBrowserManager: (cfg) => {
				createdBrowserCfg = cfg;
				return mockBrowserManager;
			}
		});

		const suiteOut = await runner.run({
			baseConfig: {
				jobId: 'job-suite-1',
				provenancePath,
				resultsDir,
				scannerName: 'dom-suite',
				concurrency: 1,
				maxRetries: 1,
				browser: {
					headless: true,
					args: [],
					defaultViewport: { width: 1280, height: 720 },
					deviceScaleFactor: 2,
					defaultTimeout: 30_000,
					pageLoadTimeout: 15_000
				}
			},
			constituents: [
				{ id: 'axe', scanner: axeScanner },
				{ id: 'seo', scanner: seoScanner },
				{ id: 'link-checker', scanner: linkScanner }
			]
		});

		// 1. Browser configured with DPR 1.5 and non-visual assets NOT blocked since axe + screenshots enabled
		expect(createdBrowserCfg?.deviceScaleFactor).toBe(1.5);
		expect(createdBrowserCfg?.blockNonVisualAssets).toBe(false);

		// 2. Navigated ONCE per page (2 pages total, NOT 2 * 3 = 6!) and 1 screenshot per page (2 total!)
		expect(navigateSpy).toHaveBeenCalledTimes(2);
		expect(screenshotSpy).toHaveBeenCalledTimes(2);

		// 3. Shared WebP screenshot saved under ${RESULTS_DIR}/axe/${pageId}/screenshots/
		const axeShotStat = await stat(
			join(resultsDir, 'axe', 'page-v2-af976e20ad880597', 'screenshots')
		).catch(() => null);
		const firstAxePageId = suiteOut.resultsByScanner.axe!.pages[0]!.pageId;
		const savedShotPath = join(
			resultsDir,
			'axe',
			firstAxePageId,
			'screenshots',
			`page-overview-${firstAxePageId}.webp`
		);
		expect((await stat(savedShotPath)).isFile() || Boolean(axeShotStat)).toBe(true);

		// 4. Every constituent scanner wrote isolated progress.jsonl, results.json (v2.3.0), and outcome.json
		for (const id of ['axe', 'seo', 'link-checker']) {
			const progressText = await readFile(join(resultsDir, id, 'progress.jsonl'), 'utf8');
			expect(progressText.trim().split('\n')).toHaveLength(2);

			const resultsDoc = JSON.parse(
				await readFile(join(resultsDir, id, 'results.json'), 'utf8')
			) as {
				version: string;
				pages: { pageOverview?: { screenshotFilename: string; elements: unknown[] } }[];
			};
			expect(resultsDoc.version).toBe('2.3.0');
			expect(resultsDoc.pages).toHaveLength(2);

			const outcomeDoc = JSON.parse(
				await readFile(join(resultsDir, id, 'outcome.json'), 'utf8')
			) as { status: string; pages_scanned: number };
			expect(outcomeDoc.pages_scanned).toBe(2);
			// Fault isolation: SEO failed on page 2 -> partial, while axe & link-checker succeeded!
			expect(outcomeDoc.status).toBe(id === 'seo' ? 'partial' : 'success');
		}

		// 5. Primary scanner (axe) has screenshotFilename, secondary scanner (link-checker) has lightweight elements with screenshotFilename === ''
		const axeDoc = JSON.parse(await readFile(join(resultsDir, 'axe', 'results.json'), 'utf8')) as {
			pages: { pageOverview?: { screenshotFilename: string; elements: unknown[] } }[];
			artifacts: unknown[];
		};
		const linkDoc = JSON.parse(
			await readFile(join(resultsDir, 'link-checker', 'results.json'), 'utf8')
		) as {
			pages: { pageOverview?: { screenshotFilename: string; elements: unknown[] } }[];
			artifacts: unknown[];
		};

		expect(axeDoc.pages[0]?.pageOverview?.screenshotFilename).toMatch(/^page-overview-.*\.webp$/);
		expect(axeDoc.pages[0]?.pageOverview?.elements).toHaveLength(1);
		expect(axeDoc.artifacts).toHaveLength(2);

		expect(linkDoc.pages[0]?.pageOverview?.screenshotFilename).toBe('');
		expect(linkDoc.pages[0]?.pageOverview?.elements).toHaveLength(1);
		expect(linkDoc.artifacts).toEqual([]);
	});

	it('runs schema-seo, marketing-seo, and sitemap-seo passes concurrently, shares linkCache, projects nodes, and runs finalizePageResults hooks', async () => {
		const provenancePath = join(tempDir, 'provenance-seo-suite.json');
		const resultsDir = join(tempDir, 'out-seo-suite');
		const provenance: Provenance = {
			version: '1.0.0',
			job_id: 'job-seo-suite-1',
			base_url: 'http://localhost:8080',
			mode: 'static',
			pages: [{ id: 'page-1', url: 'http://localhost:8080/', path: '/' }]
		};
		await writeJson(provenancePath, provenance);

		const mockPage = {
			url: vi.fn(() => 'http://localhost:8080/'),
			setViewportSize: vi.fn().mockResolvedValue(undefined),
			emulateMedia: vi.fn().mockResolvedValue(undefined),
			addStyleTag: vi.fn().mockResolvedValue(undefined),
			waitForTimeout: vi.fn().mockResolvedValue(undefined),
			screenshot: vi.fn().mockResolvedValue(tinyPngBuffer),
			evaluate: vi.fn((_fn: unknown, arg?: unknown) => {
				if (Array.isArray(arg)) {
					return Promise.resolve(
						arg.map(() => ({
							status: 'ok',
							box: { x: 10, y: 20, width: 120, height: 60 }
						}))
					);
				}
				return Promise.resolve({ width: 400, height: 300 });
			})
		} as unknown as Page;

		const mockContext = {
			newPage: vi.fn().mockResolvedValue(mockPage),
			close: vi.fn().mockResolvedValue(undefined)
		} as unknown as BrowserContext;

		const mockBrowserManager = {
			createContext: vi.fn().mockResolvedValue(mockContext),
			navigateToPage: vi.fn().mockResolvedValue(undefined),
			getNavigationResponse: vi.fn().mockReturnValue({
				status: 200,
				url: 'http://localhost:8080/',
				headers: {},
				redirectChain: []
			}),
			getNavigationStatus: vi.fn().mockReturnValue(200),
			assertPageHealthy: vi.fn(),
			closePage: vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined)
		} as unknown as BrowserManager;

		const finalizeOrder: string[] = [];
		const receivedCaches: unknown[] = [];

		const makeSeoSuiteStub = (id: 'schema-seo' | 'marketing-seo' | 'sitemap-seo') => {
			const stub = new StubScanner(id, (ctx) =>
				Promise.resolve({
					pageId: ctx.pageEntry.id,
					url: ctx.pageEntry.url,
					path: ctx.pageEntry.path,
					success: true,
					issues: [
						{
							id: `${id}-sample-rule`,
							scanner: id,
							severity: 'moderate',
							category: 'structured-data',
							title: `${id} issue`,
							description: 'Sample description',
							metadata: { nodes: [{ target: [`#${id}-el`], selector: `#${id}-el` }] }
						}
					],
					durationMs: 4,
					startedAt: new Date().toISOString(),
					finishedAt: new Date().toISOString()
				})
			);
			vi.spyOn(stub, 'setSharedLinkCache').mockImplementation((cache?: unknown) => {
				receivedCaches.push(cache);
			});
			vi.spyOn(stub, 'finalizePageResults').mockImplementation((_prov, pages) => {
				finalizeOrder.push(id);
				return Promise.resolve(pages);
			});
			return stub;
		};

		const schemaStub = makeSeoSuiteStub('schema-seo');
		const marketingStub = makeSeoSuiteStub('marketing-seo');
		const sitemapStub = makeSeoSuiteStub('sitemap-seo');
		const linkStub = new StubScanner('link-checker', (ctx) =>
			Promise.resolve({
				pageId: ctx.pageEntry.id,
				url: ctx.pageEntry.url,
				path: ctx.pageEntry.path,
				success: true,
				issues: [],
				durationMs: 2,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString()
			})
		);
		vi.spyOn(linkStub, 'setSharedLinkCache').mockImplementation((cache?: unknown) => {
			receivedCaches.push(cache);
		});

		let seoOnlyBrowserCfg: ScannerConfig['browser'] | undefined;
		const runner = new DomSuiteRunner({
			logger: createMockLogger(),
			createBrowserManager: (cfg) => {
				seoOnlyBrowserCfg = cfg;
				return mockBrowserManager;
			}
		});

		const contentStub = new StubScanner('content-seo', (ctx) =>
			Promise.resolve({
				pageId: ctx.pageEntry.id,
				url: ctx.pageEntry.url,
				path: ctx.pageEntry.path,
				success: true,
				issues: [],
				durationMs: 3,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString()
			})
		);
		vi.spyOn(contentStub, 'setSharedLinkCache').mockImplementation((cache?: unknown) => {
			receivedCaches.push(cache);
		});
		vi.spyOn(contentStub, 'finalizePageResults').mockImplementation((_prov, pages) => {
			finalizeOrder.push('content-seo');
			return Promise.resolve(pages);
		});
		vi.spyOn(linkStub, 'finalizePageResults').mockImplementation((_prov, pages) => {
			finalizeOrder.push('link-checker');
			return Promise.resolve(pages);
		});

		const out = await runner.run({
			baseConfig: {
				jobId: 'job-seo-suite-1',
				provenancePath,
				resultsDir,
				scannerName: 'dom-suite',
				concurrency: 2,
				maxRetries: 1,
				browser: {
					headless: true,
					args: [],
					defaultViewport: { width: 1280, height: 720 },
					deviceScaleFactor: 1,
					defaultTimeout: 30_000,
					pageLoadTimeout: 15_000
				}
			},
			constituents: [
				{ id: 'content-seo', scanner: contentStub },
				{ id: 'schema-seo', scanner: schemaStub },
				{ id: 'marketing-seo', scanner: marketingStub },
				{ id: 'sitemap-seo', scanner: sitemapStub },
				{ id: 'link-checker', scanner: linkStub }
			]
		});

		// Images remain loaded when marketing-seo / content-seo run even without axe!
		expect(seoOnlyBrowserCfg?.blockNonVisualAssets).toBe(false);

		expect(Object.keys(out.resultsByScanner).sort()).toEqual([
			'content-seo',
			'link-checker',
			'marketing-seo',
			'schema-seo',
			'sitemap-seo'
		]);
		expect(finalizeOrder.sort()).toEqual([
			'content-seo',
			'link-checker',
			'marketing-seo',
			'schema-seo',
			'sitemap-seo'
		]);
		// content-seo, sitemap-seo, and link-checker received the exact same shared Map instance
		expect(receivedCaches).toHaveLength(3);
		expect(receivedCaches[0]).toBe(receivedCaches[1]);
		expect(receivedCaches[1]).toBe(receivedCaches[2]);

		const marketingDoc = JSON.parse(
			await readFile(join(resultsDir, 'marketing-seo', 'results.json'), 'utf8')
		) as {
			pages: { pageOverview?: { elements: unknown[] } }[];
		};
		expect(marketingDoc.pages[0]?.pageOverview?.elements).toHaveLength(1);
	});

	it('shares crawlerFileCache between seo and sitemap-seo, surfaces closePage route errors, and writes shared form auth state atomically only to SHARED_AUTH_STATE_PATH', async () => {
		const { mkdir, readdir } = await import('node:fs/promises');
		const provenancePath = join(tempDir, 'provenance-hardening.json');
		const resultsDir = join(tempDir, 'out-hardening');
		const sharedAuthDir = join(tempDir, 'non-artifact-shared');
		await mkdir(sharedAuthDir, { recursive: true });
		const sharedAuthFile = join(sharedAuthDir, 'storage-state.json');
		const prevSharedEnv = process.env.SHARED_AUTH_STATE_PATH;
		process.env.SHARED_AUTH_STATE_PATH = sharedAuthFile;

		try {
			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'job-hardening-1',
				base_url: 'http://localhost:8080',
				mode: 'static',
				pages: [{ id: 'page-1', url: 'http://localhost:8080/', path: '/' }]
			};
			await writeJson(provenancePath, provenance);

			const mockPage = {
				url: vi.fn(() => 'http://localhost:8080/'),
				setViewportSize: vi.fn().mockResolvedValue(undefined),
				screenshot: vi.fn().mockResolvedValue(tinyPngBuffer),
				evaluate: vi.fn().mockResolvedValue({ width: 400, height: 300 })
			} as unknown as Page;

			const mockContext = {
				newPage: vi.fn().mockResolvedValue(mockPage),
				close: vi.fn().mockResolvedValue(undefined),
				storageState: vi
					.fn()
					.mockResolvedValue({ cookies: [{ name: 'sid', value: 'v' }], origins: [] })
			} as unknown as BrowserContext;

			// Simulate a route-drain failure during closePage on attempt 1 (and maxRetries=1 -> page must fail, not return stale success!)
			const mockBrowserManager = {
				createContext: vi.fn().mockResolvedValue(mockContext),
				navigateToPage: vi.fn().mockResolvedValue(undefined),
				getNavigationResponse: vi.fn().mockReturnValue({
					status: 200,
					url: 'http://localhost:8080/',
					headers: {},
					redirectChain: []
				}),
				getNavigationStatus: vi.fn().mockReturnValue(200),
				assertPageHealthy: vi.fn(),
				closePage: vi.fn().mockRejectedValue(new Error('Route drain protocol failure')),
				close: vi.fn().mockResolvedValue(undefined)
			} as unknown as BrowserManager;

			const receivedCrawlerCaches: unknown[] = [];
			const seoStub = new StubScanner('seo', (ctx) =>
				Promise.resolve({
					pageId: ctx.pageEntry.id,
					url: ctx.pageEntry.url,
					path: ctx.pageEntry.path,
					success: true,
					issues: [],
					durationMs: 2,
					startedAt: new Date().toISOString(),
					finishedAt: new Date().toISOString()
				})
			);
			const sitemapStub = new StubScanner('sitemap-seo', (ctx) =>
				Promise.resolve({
					pageId: ctx.pageEntry.id,
					url: ctx.pageEntry.url,
					path: ctx.pageEntry.path,
					success: true,
					issues: [],
					durationMs: 2,
					startedAt: new Date().toISOString(),
					finishedAt: new Date().toISOString()
				})
			);
			vi.spyOn(seoStub, 'setSharedCrawlerFileCache').mockImplementation((c?: unknown) => {
				receivedCrawlerCaches.push(c);
			});
			vi.spyOn(sitemapStub, 'setSharedCrawlerFileCache').mockImplementation((c?: unknown) => {
				receivedCrawlerCaches.push(c);
			});

			const runner = new DomSuiteRunner({
				logger: createMockLogger(),
				createBrowserManager: () => mockBrowserManager
			});

			// Verify exportSharedFormStorageState writes atomically (mode 0600, zero .tmp leftovers) ONLY to SHARED_AUTH_STATE_PATH
			await (
				runner as unknown as {
					exportSharedFormStorageState: (ctx: BrowserContext) => Promise<void>;
				}
			).exportSharedFormStorageState(mockContext);
			expect(JSON.parse(await readFile(sharedAuthFile, 'utf8'))).toEqual({
				cookies: [{ name: 'sid', value: 'v' }],
				origins: []
			});
			const fileStat = await stat(sharedAuthFile);
			expect(fileStat.mode & 0o777).toBe(0o600);
			expect(await readdir(sharedAuthDir)).toEqual(['storage-state.json']);
			await expect(stat(join(resultsDir, '.shared'))).rejects.toThrow();

			// Verify failed atomic rename cleans up the temporary sibling file
			const failingSharedDir = join(tempDir, 'failing-shared');
			const collidingTargetDir = join(failingSharedDir, 'storage-state.json');
			await mkdir(collidingTargetDir, { recursive: true });
			process.env.SHARED_AUTH_STATE_PATH = collidingTargetDir;
			await (
				runner as unknown as {
					exportSharedFormStorageState: (ctx: BrowserContext) => Promise<void>;
				}
			).exportSharedFormStorageState(mockContext);
			expect(await readdir(failingSharedDir)).toEqual(['storage-state.json']);
			process.env.SHARED_AUTH_STATE_PATH = sharedAuthFile;

			// Run suite: closePage error must surface as failed page rather than swallowed success
			const out = await runner.run({
				baseConfig: {
					jobId: 'job-hardening-1',
					provenancePath,
					resultsDir,
					scannerName: 'dom-suite',
					concurrency: 1,
					maxRetries: 1,
					browser: {
						headless: true,
						args: [],
						defaultViewport: { width: 1280, height: 720 },
						deviceScaleFactor: 1,
						defaultTimeout: 30_000,
						pageLoadTimeout: 15_000
					}
				},
				constituents: [
					{ id: 'seo', scanner: seoStub },
					{ id: 'sitemap-seo', scanner: sitemapStub }
				]
			});

			expect(receivedCrawlerCaches).toHaveLength(2);
			expect(receivedCrawlerCaches[0]).toBeInstanceOf(Map);
			expect(receivedCrawlerCaches[0]).toBe(receivedCrawlerCaches[1]);

			expect(out.resultsByScanner.seo?.pages[0]?.success).toBe(false);
			expect(out.resultsByScanner.seo?.pages[0]?.error).toContain('Route drain protocol failure');
			expect(out.resultsByScanner['sitemap-seo']?.pages[0]?.success).toBe(false);
		} finally {
			if (prevSharedEnv === undefined) {
				delete process.env.SHARED_AUTH_STATE_PATH;
			} else {
				process.env.SHARED_AUTH_STATE_PATH = prevSharedEnv;
			}
		}
	});
});
