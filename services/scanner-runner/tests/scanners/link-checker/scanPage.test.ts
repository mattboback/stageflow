/**
 * Link Checker scanPage Integration Tests
 *
 * Tests for the scanPage method with mocked Playwright Page.
 */

import type { BrowserContext, Page } from 'playwright';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PageEntry, ScanContext, ScannerConfig, ScannerLogger } from '../../../src/core/types';

import { LinkCheckerScanner } from '../../../src/scanners/link-checker';

// Settling waits on real time; it has its own tests.
vi.mock('../../../src/core/page-settle', () => ({
	waitForPageSettled: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('node:dns/promises', () => ({
	lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
}));

// Helper to create mock logger
const createMockLogger = (): ScannerLogger => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn()
});

// Helper to create mock page
const createMockPage = (overrides: Partial<Page> = {}): Page => {
	const mockPage = {
		goto: vi.fn().mockResolvedValue(null),
		evaluate: vi.fn(),
		url: vi.fn().mockReturnValue('https://example.com'),
		...overrides
	} as unknown as Page;
	return mockPage;
};

// Helper to create mock context
const createMockContext = (overrides: Partial<ScanContext> = {}): ScanContext => {
	const pageEntry: PageEntry = {
		id: 'test-page-1',
		url: 'https://example.com',
		path: '/'
	};

	const config: ScannerConfig = {
		jobId: 'test-job',
		provenancePath: '/tmp/provenance.json',
		resultsDir: '/tmp/results',
		scannerName: 'link-checker',
		concurrency: 1,
		maxRetries: 0,
		browser: {
			headless: true,
			args: [],
			defaultViewport: { width: 1280, height: 720 },
			deviceScaleFactor: 1,
			defaultTimeout: 30000,
			pageLoadTimeout: 30000
		}
	};

	return {
		page: createMockPage(),
		context: {} as BrowserContext,
		pageEntry,
		resultsDir: '/tmp/results',
		config,
		logger: createMockLogger(),
		targetValidationPolicy: { allowedOrigins: ['https://example.com'] },
		...overrides
	};
};

describe('LinkCheckerScanner.scanPage', () => {
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.useRealTimers();
	});

	it('caches repeated destinations across pages, scoped to job and session', async () => {
		const fetchMock = vi.fn().mockResolvedValue({ status: 200, headers: new Headers() });
		globalThis.fetch = fetchMock;
		const scanner = new LinkCheckerScanner();
		let session = 'one';
		const context = createMockContext({
			context: {
				cookies: vi.fn(() => Promise.resolve([{ name: 'session', value: session }]))
			} as unknown as BrowserContext
		});
		const run = async () => {
			context.page = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/about',
							text: 'About',
							isInternal: true,
							element: 'a',
							selector: '#one'
						},
						{
							href: 'https://example.com/about',
							text: 'About again',
							isInternal: true,
							element: 'a',
							selector: '#two'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});
			expect((await scanner.scanPage(context)).success).toBe(true);
		};
		await run();
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		session = 'two';
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		context.config.jobId = 'another-job';
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	describe('success path', () => {
		it('returns a valid PageScanResult on successful scan', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 200,
				redirected: false,
				url: 'https://example.com/page'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/about',
							text: 'About',
							isInternal: true,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.pageId).toBe('test-page-1');
			expect(result.url).toBe('https://example.com');
			expect(result.path).toBe('/');
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(result.startedAt).toBeDefined();
			expect(result.finishedAt).toBeDefined();
		});

		it('keeps only the page overview in rawResults', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 200,
				redirected: false,
				url: 'https://example.com'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/page1',
							text: 'Page 1',
							isInternal: true,
							element: 'a'
						},
						{
							href: 'https://example.com/page2',
							text: 'Page 2',
							isInternal: true,
							element: 'a'
						},
						{
							href: 'https://external.com',
							text: 'External',
							isInternal: false,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(500);
			const result = await resultPromise;

			expect(result.rawResults).toEqual({ pageOverview: null });
		});

		it('logs extraction and completion info', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 200,
				redirected: false,
				url: 'https://example.com'
			});

			const mockLogger = createMockLogger();
			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/test',
							text: 'Test',
							isInternal: true,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage, logger: mockLogger });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			await resultPromise;

			expect(mockLogger.info).toHaveBeenCalledWith(
				'Extracted links',
				expect.objectContaining({
					count: 1,
					url: 'https://example.com'
				})
			);
			expect(mockLogger.info).toHaveBeenCalledWith(
				'Link check complete',
				expect.objectContaining({
					url: 'https://example.com',
					totalLinks: 1
				})
			);
		});
	});

	describe('issue detection', () => {
		it('detects broken links (404 status)', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 404,
				redirected: false,
				url: 'https://example.com/missing'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/missing',
							text: 'Missing',
							isInternal: true,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				id: 'link-checker-broken',
				scanner: 'link-checker',
				severity: 'serious',
				category: 'links',
				description: expect.stringContaining('HTTP 404')
			});
		});

		it('detects server errors (5xx status) as critical', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 500,
				redirected: false,
				url: 'https://example.com/error'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/error',
							text: 'Error',
							isInternal: true,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				id: 'link-checker-broken',
				severity: 'critical',
				description: expect.stringContaining('HTTP 500')
			});
		});

		it('detects connection errors as serious', async () => {
			globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://unreachable.example',
							text: 'Unreachable',
							isInternal: false,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				id: 'link-checker-broken',
				severity: 'serious',
				description: expect.stringContaining('connection error')
			});
		});

		it('retries with GET when the server rejects HEAD, and trusts the GET answer', async () => {
			globalThis.fetch = vi
				.fn()
				.mockImplementation((_url: string, init: { method: string }) =>
					Promise.resolve({ status: init.method === 'HEAD' ? 405 : 200 })
				);

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/get-only',
							text: 'Get only',
							isInternal: true,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const resultPromise = new LinkCheckerScanner().scanPage(
				createMockContext({ page: mockPage })
			);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(0);
		});

		it('reports bot-wall statuses as unverified info, not broken', async () => {
			globalThis.fetch = vi
				.fn()
				.mockImplementation((_url: string, init: { method: string }) =>
					Promise.resolve({ status: init.method === 'HEAD' ? 405 : 999 })
				);

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://www.linkedin.com/in/someone/',
							text: 'LinkedIn',
							isInternal: false,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const resultPromise = new LinkCheckerScanner().scanPage(
				createMockContext({ page: mockPage })
			);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				id: 'link-checker-unverified',
				severity: 'info'
			});
		});

		it('keeps the HEAD status when the GET retry fails, so a bot wall stays unverified', async () => {
			globalThis.fetch = vi
				.fn()
				.mockImplementation((_url: string, init: { method: string }) =>
					init.method === 'HEAD'
						? Promise.resolve({ status: 403 })
						: Promise.reject(new Error('socket hang up'))
				);

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://www.linkedin.com/in/stalled/',
							text: 'Profile',
							isInternal: false,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const resultPromise = new LinkCheckerScanner().scanPage(
				createMockContext({ page: mockPage })
			);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues.map((issue) => issue.id)).toEqual(['link-checker-unverified']);
		});

		it('reports each broken link as its own issue, and an internal 403 as broken', async () => {
			globalThis.fetch = vi
				.fn()
				.mockImplementation((url: string) =>
					Promise.resolve({ status: url.includes('forbidden') ? 403 : 404 })
				);

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/forbidden',
							text: 'Forbidden',
							isInternal: true,
							element: 'a',
							selector: 'nav > a:nth-of-type(1)'
						},
						{
							href: 'https://example.com/missing',
							text: 'Missing',
							isInternal: true,
							element: 'a',
							selector: 'nav > a:nth-of-type(2)'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const resultPromise = new LinkCheckerScanner().scanPage(
				createMockContext({ page: mockPage })
			);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues.map((issue) => issue.id)).toEqual([
				'link-checker-broken',
				'link-checker-broken'
			]);
			expect(result.issues[0]?.description).toContain('https://example.com/forbidden');
			expect(result.issues[0]?.description).toContain('HTTP 403');
			expect(result.issues[1]?.metadata).toMatchObject({
				nodes: [{ selector: 'nav > a:nth-of-type(2)' }]
			});
		});

		it('detects empty/placeholder links', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 200,
				redirected: false,
				url: 'https://example.com'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([
						'<a href="#">Click here</a>',
						'<a href="javascript:void(0)">Do nothing</a>'
					])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				id: 'link-checker-empty-links',
				severity: 'moderate',
				category: 'links',
				title: 'Empty or Placeholder Links',
				description: expect.stringContaining('2 link(s)')
			});
		});

		it('detects links without accessible text', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 200,
				redirected: false,
				url: 'https://example.com'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([
						'<a href="/page"><span class="icon"></span></a>',
						'<a href="/other"></a>'
					])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				id: 'link-checker-no-text-links',
				severity: 'serious',
				category: 'accessibility',
				title: 'Links Without Accessible Text'
			});
			expect(result.issues[0]?.helpUrl).toContain('WCAG');
		});
	});

	describe('error handling', () => {
		it('returns success:false when link extraction fails', async () => {
			const mockPage = createMockPage({
				evaluate: vi.fn().mockRejectedValue(new Error('Evaluation timeout'))
			});

			const mockLogger = createMockLogger();
			const context = createMockContext({ page: mockPage, logger: mockLogger });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(100);
			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(result.error).toBe('Evaluation timeout');
			expect(result.issues).toHaveLength(0);
			expect(mockLogger.error).toHaveBeenCalledWith(
				'Link check failed',
				expect.objectContaining({
					error: 'Evaluation timeout'
				})
			);
		});

		it('returns valid PageScanResult structure even on error', async () => {
			const mockPage = createMockPage({
				evaluate: vi.fn().mockRejectedValue(new Error('Network error'))
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(100);
			const result = await resultPromise;

			expect(result).toMatchObject({
				pageId: 'test-page-1',
				url: 'https://example.com',
				path: '/',
				success: false,
				issues: [],
				durationMs: expect.any(Number),
				startedAt: expect.any(String),
				finishedAt: expect.any(String),
				error: 'Network error'
			});
		});

		it('handles non-Error thrown values', async () => {
			const mockPage = createMockPage({
				evaluate: vi.fn().mockRejectedValue('String error')
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(100);
			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(result.error).toBe('String error');
		});
	});

	describe('link extraction behavior', () => {
		it('handles page with no links gracefully', async () => {
			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(100);
			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.issues).toHaveLength(0);
			expect(result.rawResults).toEqual({ pageOverview: null });
		});
	});

	describe('issue metadata', () => {
		it('includes link URLs in broken link issue metadata', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 404,
				redirected: false,
				url: 'https://example.com/broken'
			});

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce([
						{
							href: 'https://example.com/broken',
							text: 'Broken',
							isInternal: true,
							element: 'a'
						}
					])
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(200);
			const result = await resultPromise;

			const metadata = result.issues[0]?.metadata as {
				links: { url: string }[];
				totalCount: number;
			};
			expect(metadata).toMatchObject({
				links: expect.arrayContaining([
					expect.objectContaining({ url: 'https://example.com/broken' })
				]),
				totalCount: 1
			});
		});

		it('does not cap the number of broken-link issues', async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				status: 404,
				redirected: false,
				url: 'https://example.com/broken'
			});

			const brokenLinks = Array.from({ length: 15 }, (_, i) => ({
				href: `https://example.com/broken${i}`,
				text: `Broken ${i}`,
				isInternal: true,
				element: 'a'
			}));

			const mockPage = createMockPage({
				evaluate: vi
					.fn()
					.mockResolvedValueOnce(brokenLinks)
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([])
			});

			const context = createMockContext({ page: mockPage });
			const scanner = new LinkCheckerScanner();

			const resultPromise = scanner.scanPage(context);
			await vi.advanceTimersByTimeAsync(1000);
			const result = await resultPromise;

			expect(result.issues).toHaveLength(15);
			expect(result.issues.every((issue) => issue.id === 'link-checker-broken')).toBe(true);
		});

		it('extracts links in 1 page.evaluate with real <a> outerHTML, reads cookies once per origin, caps external concurrency at 3, and computes lightweight pageOverview when SCAN_HAS_AXE=true', async () => {
			const prevHasAxe = process.env.SCAN_HAS_AXE;
			process.env.SCAN_HAS_AXE = 'true';

			try {
				let inFlightExternal = 0;
				let maxObservedExternal = 0;
				const delayedNotFound = () =>
					new Promise((resolve) => {
						setTimeout(() => {
							inFlightExternal -= 1;
							resolve({ status: 404, headers: new Headers() });
						}, 20);
					});
				globalThis.fetch = vi.fn().mockImplementation((url: string) => {
					if (url.startsWith('https://ext.example')) {
						inFlightExternal += 1;
						maxObservedExternal = Math.max(maxObservedExternal, inFlightExternal);
						return delayedNotFound();
					}
					return Promise.resolve({ status: 200, headers: new Headers() });
				});

				const cookiesMock = vi.fn().mockResolvedValue([{ name: 'sid', value: 'abc' }]);
				const screenshotSpy = vi.fn();
				const evaluateMock = vi
					.fn()
					// 1st evaluate: combined link extraction
					.mockResolvedValueOnce({
						links: Array.from({ length: 8 }, (_, idx) => ({
							href: `https://ext.example/broken-${idx}`,
							text: `Ext ${idx}`,
							isInternal: false,
							element: 'a',
							selector: `#ext-${idx}`,
							html: `<a id="ext-${idx}" href="https://ext.example/broken-${idx}">Ext ${idx}</a>`
						})),
						emptyLinks: [{ selector: '#empty', html: '<a id="empty" href="#">Empty</a>' }],
						noTextLinks: []
					})
					// 2nd evaluate: lightweight pageOverview bounding boxes
					.mockResolvedValueOnce({
						width: 1280,
						height: 1000,
						boxes: Array.from({ length: 9 }, (_, i) => ({
							x: 10,
							y: i * 40,
							width: 100,
							height: 20
						}))
					});

				const mockPage = createMockPage({
					evaluate: evaluateMock,
					screenshot: screenshotSpy as never
				});
				const context = createMockContext({
					page: mockPage,
					context: { cookies: cookiesMock } as unknown as BrowserContext,
					targetValidationPolicy: {
						allowedOrigins: ['https://example.com', 'https://ext.example']
					}
				});

				const resultPromise = new LinkCheckerScanner().scanPage(context);
				await vi.advanceTimersByTimeAsync(200);
				const result = await resultPromise;

				expect(result.success).toBe(true);
				expect(maxObservedExternal).toBeLessThanOrEqual(3);
				// Cookies read once for https://ext.example instead of 8 times!
				expect(cookiesMock).toHaveBeenCalledTimes(1);
				expect(screenshotSpy).not.toHaveBeenCalled();

				const firstBrokenNodes = result.issues[0]?.metadata?.nodes as
					{ html?: string }[] | undefined;
				expect(firstBrokenNodes?.[0]?.html).toBe(
					'<a id="ext-0" href="https://ext.example/broken-0">Ext 0</a>'
				);

				const raw = result.rawResults as {
					pageOverview: { screenshotFilename: string; elements: unknown[] } | null;
				};
				expect(result.artifacts).toEqual([]);
				expect(raw.pageOverview?.screenshotFilename).toBe('');
				expect(raw.pageOverview?.elements.length).toBeGreaterThan(0);
			} finally {
				if (prevHasAxe === undefined) {
					delete process.env.SCAN_HAS_AXE;
				} else {
					process.env.SCAN_HAS_AXE = prevHasAxe;
				}
			}
		});

		it('matches path-scoped and domain-scoped cookies per target URL and enforces external concurrency cap across parallel scanPage calls', async () => {
			let inFlightExternal = 0;
			let maxObservedExternal = 0;
			const sentCookieByUrl = new Map<string, string | undefined>();
			const delayedOk = () =>
				new Promise((resolve) => {
					setTimeout(() => {
						inFlightExternal -= 1;
						resolve({ status: 200, headers: new Headers() });
					}, 20);
				});

			globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
				const headers = init?.headers as Record<string, string> | undefined;
				sentCookieByUrl.set(url, headers?.Cookie);
				if (url.startsWith('https://ext.example')) {
					inFlightExternal += 1;
					maxObservedExternal = Math.max(maxObservedExternal, inFlightExternal);
					return delayedOk();
				}
				return Promise.resolve({ status: 200, headers: new Headers() });
			});

			const cookiesMock = vi.fn().mockResolvedValue([
				{
					name: 'admin_tok',
					value: 'secret',
					domain: 'example.com',
					path: '/admin',
					secure: true,
					expires: -1
				},
				{
					name: 'site_sid',
					value: 'pub',
					domain: '.example.com',
					path: '/',
					secure: false,
					expires: -1
				}
			]);

			const scanner = new LinkCheckerScanner();
			const makeConcurrentCtx = (pageId: string, links: { href: string; isInternal: boolean }[]) =>
				createMockContext({
					pageEntry: { id: pageId, url: `https://example.com/${pageId}`, path: `/${pageId}` },
					page: createMockPage({
						evaluate: vi.fn().mockResolvedValue({
							links: links.map((l, i) => ({
								href: l.href,
								text: `Link ${i}`,
								isInternal: l.isInternal,
								element: 'a',
								selector: `#l-${i}`
							})),
							emptyLinks: [],
							noTextLinks: []
						})
					}),
					context: { cookies: cookiesMock } as unknown as BrowserContext,
					targetValidationPolicy: {
						allowedOrigins: ['https://example.com', 'https://ext.example']
					}
				});

			const p1 = scanner.scanPage(
				makeConcurrentCtx('p1', [
					{ href: 'https://example.com/admin/users', isInternal: true },
					{ href: 'https://example.com/about', isInternal: true },
					{ href: 'https://ext.example/a1', isInternal: false },
					{ href: 'https://ext.example/a2', isInternal: false },
					{ href: 'https://ext.example/a3', isInternal: false }
				]),
				{ skipSettle: true, skipScreenshots: true }
			);
			const p2 = scanner.scanPage(
				makeConcurrentCtx('p2', [
					{ href: 'https://ext.example/b1', isInternal: false },
					{ href: 'https://ext.example/b2', isInternal: false },
					{ href: 'https://ext.example/b3', isInternal: false }
				]),
				{ skipSettle: true, skipScreenshots: true }
			);

			await vi.advanceTimersByTimeAsync(200);
			const [r1, r2] = await Promise.all([p1, p2]);

			expect(r1.success).toBe(true);
			expect(r2.success).toBe(true);
			expect(maxObservedExternal).toBeLessThanOrEqual(3);
			expect(sentCookieByUrl.get('https://example.com/admin/users')).toBe(
				'admin_tok=secret; site_sid=pub'
			);
			expect(sentCookieByUrl.get('https://example.com/about')).toBe('site_sid=pub');
			expect(sentCookieByUrl.get('https://ext.example/a1')).toBeUndefined();
		});
	});
});
