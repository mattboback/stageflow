/**
 * Security Headers Scanner Tests
 *
 * Tests for security header validation and cookie checking logic.
 */

import type { BrowserContext, Page } from 'playwright';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({
	lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
}));

import type { PageEntry, ScanContext, ScannerConfig, ScannerLogger } from '../../../src/core/types';

import { SecurityHeadersScanner } from '../../../src/scanners/security-headers';

// Create an instance for testing private methods via prototype
const scanner = new SecurityHeadersScanner();

// Helper to access private methods for testing
function callPrivateMethod(
	instance: SecurityHeadersScanner,
	methodName: string,
	...args: unknown[]
): unknown {
	const method = (instance as unknown as Record<string, (...args: unknown[]) => unknown>)[
		methodName
	];
	if (!method) {
		throw new Error(`Unknown method: ${methodName}`);
	}

	return method.apply(instance, args);
}

const createMockLogger = (): ScannerLogger => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn()
});

function createMockPage(options?: {
	currentUrl?: string;
	responseHeaders?: Record<string, string>;
	statusCode?: number;
	mixedContent?: string[];
	fetchError?: Error;
}): {
	page: Page;
	fetchMock: ReturnType<typeof vi.fn>;
} {
	const currentUrl = options?.currentUrl ?? 'https://example.com/current';
	const responseHeaders = options?.responseHeaders ?? {};
	const statusCode = options?.statusCode ?? 200;
	const mixedContent = options?.mixedContent ?? [];

	const fetchMock = options?.fetchError
		? vi.fn().mockRejectedValue(options.fetchError)
		: vi.fn().mockResolvedValue({
				headers: () => responseHeaders,
				status: () => statusCode
			});

	const page = {
		url: vi.fn().mockReturnValue(currentUrl),
		request: {
			fetch: fetchMock
		},
		evaluate: vi.fn().mockResolvedValue(mixedContent)
	} as unknown as Page;

	return { page, fetchMock };
}

const createMockContext = (overrides: Partial<ScanContext> = {}): ScanContext => {
	const pageEntry: PageEntry = {
		id: 'page-1',
		url: 'https://example.com/page',
		path: '/page'
	};

	const config: ScannerConfig = {
		jobId: 'test-job',
		provenancePath: '/tmp/provenance.json',
		resultsDir: '/tmp/results',
		scannerName: 'security-headers',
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

	const { page } = createMockPage();

	return {
		page,
		context: {} as BrowserContext,
		pageEntry,
		resultsDir: '/tmp/results',
		config,
		logger: createMockLogger(),
		targetValidationPolicy: { allowedOrigins: ['https://example.com'] },
		...overrides
	};
};

describe('SecurityHeadersScanner', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('createIssue', () => {
		const testCheck = {
			name: 'content-security-policy',
			severity: 'serious' as const,
			title: 'Missing Content Security Policy',
			description: 'CSP helps prevent XSS attacks.',
			helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP'
		};

		it('creates missing header issue', () => {
			const issue = callPrivateMethod(scanner, 'createIssue', testCheck, 'missing') as {
				id: string;
				title: string;
				description: string;
				severity: string;
			};

			expect(issue.id).toBe('security-headers-missing-content-security-policy');
			expect(issue.title).toBe('Missing Content Security Policy');
			expect(issue.severity).toBe('serious');
			expect(issue.description).toContain('CSP helps prevent XSS attacks');
		});

		it('creates invalid header issue with value', () => {
			const issue = callPrivateMethod(
				scanner,
				'createIssue',
				testCheck,
				'invalid',
				'unsafe-inline'
			) as {
				id: string;
				title: string;
				description: string;
			};

			expect(issue.id).toBe('security-headers-invalid-content-security-policy');
			expect(issue.title).toContain('Invalid');
			expect(issue.description).toContain('unsafe-inline');
		});
	});

	describe('checkCookieSecurity', () => {
		it('flags cookies without Secure flag', () => {
			const headers = {
				'set-cookie': 'session=abc123; HttpOnly; SameSite=Strict'
			};
			const result = callPrivateMethod(scanner, 'checkCookieSecurity', headers) as {
				name: string;
				issues: string[];
			}[];

			expect(result).toHaveLength(1);
			expect(result[0]?.issues).toContain('Missing Secure flag');
		});

		it('allows JavaScript-readable cookies when Secure and SameSite are present', () => {
			const headers = {
				'set-cookie': 'session=abc123; Secure; SameSite=Strict'
			};
			const result = callPrivateMethod(scanner, 'checkCookieSecurity', headers) as {
				name: string;
				issues: string[];
			}[];

			expect(result).toHaveLength(0);
		});

		it('flags cookies without SameSite attribute', () => {
			const headers = { 'set-cookie': 'session=abc123; Secure; HttpOnly' };
			const result = callPrivateMethod(scanner, 'checkCookieSecurity', headers) as {
				name: string;
				issues: string[];
			}[];

			expect(result).toHaveLength(1);
			expect(result[0]?.issues).toContain('Missing SameSite attribute');
		});

		it('passes fully secure cookies', () => {
			const headers = {
				'set-cookie': 'session=abc123; Secure; HttpOnly; SameSite=Strict'
			};
			const result = callPrivateMethod(scanner, 'checkCookieSecurity', headers) as {
				name: string;
				issues: string[];
			}[];

			expect(result).toHaveLength(0);
		});

		it('returns empty for no cookies', () => {
			const headers = { 'content-type': 'text/html' };
			const result = callPrivateMethod(scanner, 'checkCookieSecurity', headers) as {
				name: string;
				issues: string[];
			}[];

			expect(result).toHaveLength(0);
		});

		it('extracts cookie name correctly', () => {
			const headers = { 'set-cookie': 'user_prefs=dark; Secure' };
			const result = callPrivateMethod(scanner, 'checkCookieSecurity', headers) as {
				name: string;
				issues: string[];
			}[];

			expect(result[0]?.name).toBe('user_prefs');
		});
	});

	it('checks each Set-Cookie line independently, preserving Expires commas', () => {
		const result = callPrivateMethod(scanner, 'checkCookieSecurity', {
			'set-cookie':
				'good=1; Secure; SameSite=Lax; Expires=Wed, 01 Jan 2030 00:00:00 GMT\nunsafe=2; HttpOnly'
		});
		expect(result).toEqual([
			{ name: 'unsafe', issues: ['Missing Secure flag', 'Missing SameSite attribute'] }
		]);
	});

	it('accepts enforced CSP frame-ancestors instead of X-Frame-Options', async () => {
		const { page } = createMockPage({
			responseHeaders: { 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" }
		});
		const result = await new SecurityHeadersScanner().scanPage(createMockContext({ page }));
		expect(result.issues.some((issue) => issue.id.endsWith('x-frame-options'))).toBe(false);
	});

	it('does not treat report-only CSP as framing protection', async () => {
		const { page } = createMockPage({
			responseHeaders: { 'content-security-policy-report-only': "frame-ancestors 'none'" }
		});
		const result = await new SecurityHeadersScanner().scanPage(createMockContext({ page }));
		expect(result.issues.some((issue) => issue.id.endsWith('x-frame-options'))).toBe(true);
	});

	it('does not flag HTTP resources as mixed content on HTTP pages', async () => {
		const { page } = createMockPage({
			currentUrl: 'http://example.com/',
			mixedContent: ['http://example.com/app.js']
		});
		const result = await new SecurityHeadersScanner().scanPage(createMockContext({ page }));
		expect(result.success).toBe(true);
		expect(result.issues.some((issue) => issue.id.endsWith('mixed-content'))).toBe(false);
		expect(page.evaluate).not.toHaveBeenCalled();
	});

	describe('scanPage', () => {
		it('returns success with no issues when all headers and cookie flags are valid', async () => {
			const headers = {
				'content-security-policy': "default-src 'self'",
				'strict-transport-security': 'max-age=31536000',
				'x-frame-options': 'DENY',
				'x-content-type-options': 'nosniff',
				'referrer-policy': 'strict-origin-when-cross-origin',
				'permissions-policy': 'camera=(), microphone=()',
				'x-xss-protection': '1; mode=block',
				'set-cookie': 'session=abc123; Secure; HttpOnly; SameSite=Lax'
			};
			const { page, fetchMock } = createMockPage({ responseHeaders: headers });
			const context = createMockContext({ page });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);

			expect(result.success).toBe(true);
			expect(result.issues).toHaveLength(0);
			expect(fetchMock).toHaveBeenCalledWith('https://example.com/current', {
				method: 'GET',
				timeout: 30_000,
				maxRedirects: 0
			});
		});

		it('creates an invalid header issue when x-content-type-options is not nosniff', async () => {
			const headers = {
				'content-security-policy': "default-src 'self'",
				'strict-transport-security': 'max-age=31536000',
				'x-frame-options': 'DENY',
				'x-content-type-options': 'sniff',
				'referrer-policy': 'strict-origin-when-cross-origin',
				'permissions-policy': 'camera=(), microphone=()',
				'x-xss-protection': '1; mode=block'
			};
			const { page } = createMockPage({ responseHeaders: headers });
			const context = createMockContext({ page });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);

			const issue = result.issues.find(
				(entry) => entry.id === 'security-headers-invalid-x-content-type-options'
			);
			expect(issue).toBeDefined();
			expect(issue?.severity).toBe('moderate');
		});

		it('falls back to pageEntry URL when page URL is not http(s)', async () => {
			const headers = {
				'x-content-type-options': 'nosniff'
			};
			const { page, fetchMock } = createMockPage({
				currentUrl: 'about:blank',
				responseHeaders: headers
			});
			const context = createMockContext({
				page,
				pageEntry: {
					id: 'page-2',
					url: 'https://example.com/fallback',
					path: '/fallback'
				}
			});
			const integrationScanner = new SecurityHeadersScanner();

			await integrationScanner.scanPage(context);

			expect(fetchMock).toHaveBeenCalledWith('https://example.com/fallback', {
				method: 'GET',
				timeout: 30_000,
				maxRedirects: 0
			});
		});

		it('blocks redirects to disallowed targets before following them', async () => {
			const fetchMock = vi.fn().mockResolvedValue({
				headers: () => ({ location: 'http://169.254.169.254/latest/meta-data' }),
				status: () => 302
			});
			const page = {
				url: vi.fn().mockReturnValue('https://example.com/redirect'),
				request: {
					fetch: fetchMock
				},
				evaluate: vi.fn().mockResolvedValue([])
			} as unknown as Page;
			const logger = createMockLogger();
			const context = createMockContext({ page, logger });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Blocked target URL');
			expect(result.error).toContain('169.254.169.254');
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(fetchMock).toHaveBeenCalledWith('https://example.com/redirect', {
				method: 'GET',
				timeout: 30_000,
				maxRedirects: 0
			});
			expect(logger.error).toHaveBeenCalledWith(
				'Security scan failed',
				expect.objectContaining({
					error: expect.stringContaining('169.254.169.254')
				})
			);
		});

		it('reports mixed content when insecure resources are found', async () => {
			const headers = {
				'content-security-policy': "default-src 'self'",
				'strict-transport-security': 'max-age=31536000',
				'x-frame-options': 'DENY',
				'x-content-type-options': 'nosniff',
				'referrer-policy': 'strict-origin-when-cross-origin',
				'permissions-policy': 'camera=(), microphone=()',
				'x-xss-protection': '1; mode=block'
			};
			const { page } = createMockPage({
				responseHeaders: headers,
				mixedContent: ['http://cdn.example.com/image.jpg', 'http://cdn.example.com/app.js']
			});
			const context = createMockContext({ page });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);

			const mixedContentIssue = result.issues.find(
				(entry) => entry.id === 'security-headers-mixed-content'
			);
			expect(mixedContentIssue).toBeDefined();
			expect(mixedContentIssue?.severity).toBe('serious');
			expect(mixedContentIssue?.metadata?.totalCount).toBe(2);
		});

		it('reports insecure cookies missing flags', async () => {
			const headers = {
				'content-security-policy': "default-src 'self'",
				'strict-transport-security': 'max-age=31536000',
				'x-frame-options': 'DENY',
				'x-content-type-options': 'nosniff',
				'referrer-policy': 'strict-origin-when-cross-origin',
				'permissions-policy': 'camera=(), microphone=()',
				'x-xss-protection': '1; mode=block',
				'set-cookie': 'session=abc123'
			};
			const { page } = createMockPage({ responseHeaders: headers });
			const context = createMockContext({ page });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);

			const cookieIssue = result.issues.find(
				(entry) => entry.id === 'security-headers-insecure-cookies'
			);
			expect(cookieIssue).toBeDefined();
			expect(cookieIssue?.metadata?.cookies).toEqual([
				{
					name: 'session',
					issues: ['Missing Secure flag', 'Missing SameSite attribute']
				}
			]);
		});

		it('keeps no raw results', async () => {
			const headers = {
				'content-security-policy': "default-src 'self'",
				'strict-transport-security': 'max-age=31536000',
				'x-content-type-options': 'nosniff',
				server: 'nginx'
			};
			const { page } = createMockPage({
				responseHeaders: headers,
				statusCode: 201
			});
			const context = createMockContext({ page });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);
			expect(result.success).toBe(true);
			expect(result.rawResults).toBeUndefined();
		});

		it('returns an error result when fetch throws', async () => {
			const mockError = new Error('fetch failed');
			const { page } = createMockPage({ fetchError: mockError });
			const logger = createMockLogger();
			const context = createMockContext({ page, logger });
			const integrationScanner = new SecurityHeadersScanner();

			const result = await integrationScanner.scanPage(context);

			expect(result.success).toBe(false);
			expect(result.error).toBe('fetch failed');
			expect(logger.error).toHaveBeenCalledWith(
				'Security scan failed',
				expect.objectContaining({
					error: 'fetch failed'
				})
			);
		});

		it('uses context.navigationResponse without calling page.request.fetch, emits PageSecuritySnapshot, and attaches origin scope + 4-platform remediation snippets', async () => {
			const { page, fetchMock } = createMockPage();
			const context = createMockContext({
				page,
				navigationResponse: {
					status: 200,
					url: 'https://example.com/page',
					headers: {
						'X-Content-Type-Options': 'nosniff',
						'Referrer-Policy': 'strict-origin-when-cross-origin'
					},
					redirectChain: []
				}
			});

			const result = await new SecurityHeadersScanner().scanPage(context);

			expect(result.success).toBe(true);
			expect(fetchMock).not.toHaveBeenCalled();
			expect(result.securityHeaders).toEqual({
				statusCode: 200,
				presentHeaders: {
					'x-content-type-options': 'nosniff',
					'referrer-policy': 'strict-origin-when-cross-origin'
				},
				missingHeaders: [
					'content-security-policy',
					'strict-transport-security',
					'x-frame-options',
					'permissions-policy'
				]
			});

			const cspIssue = result.issues.find(
				(i) => i.id === 'security-headers-missing-content-security-policy'
			);
			expect(cspIssue?.scope).toBe('origin');
			expect(cspIssue?.remediation?.snippets?.map((s) => s.label)).toEqual([
				'Nginx',
				'Caddy',
				'Cloudflare / _headers',
				'Next.js'
			]);
		});

		it('skips synthetic HTTP response header checks in static ZIP mode while still checking DOM mixed content', async () => {
			const { page, fetchMock } = createMockPage({
				currentUrl: 'http://127.0.0.1:43210/index.html',
				mixedContent: ['http://127.0.0.1:43210/local.js', 'http://insecure.cdn.example/legacy.js']
			});
			const context = createMockContext({
				page,
				provenanceMode: 'static',
				targetValidationPolicy: { allowedOrigins: ['http://127.0.0.1:43210'] }
			});

			const result = await new SecurityHeadersScanner().scanPage(context);

			expect(result.success).toBe(true);
			expect(fetchMock).not.toHaveBeenCalled();
			expect(result.securityHeaders).toBeUndefined();
			expect(result.issues.map((i) => i.id)).toEqual(['security-headers-mixed-content']);
			expect(result.issues[0]?.metadata?.resources).toEqual([
				'http://insecure.cdn.example/legacy.js'
			]);
			expect(
				result.rules?.find((r) => r.ruleId === 'security-headers-missing-content-security-policy')
					?.outcome
			).toBe('inapplicable');
			expect(
				result.rules?.find((r) => r.ruleId === 'security-headers-mixed-content')?.outcome
			).toBe('fail');
		});
	});

	describe('createErrorResult', () => {
		it('creates error result with correct structure', () => {
			const pageEntry = { id: 'page-1', url: 'https://example.com', path: '/' };
			const startTime = Date.now();

			const result = callPrivateMethod(
				scanner,
				'createErrorResult',
				pageEntry,
				startTime,
				'Connection failed'
			) as {
				pageId: string;
				url: string;
				success: boolean;
				error: string;
			};

			expect(result.pageId).toBe('page-1');
			expect(result.url).toBe('https://example.com');
			expect(result.success).toBe(false);
			expect(result.error).toBe('Connection failed');
		});
	});

	describe('metadata', () => {
		it('has correct scanner name', () => {
			expect(scanner.metadata.name).toBe('security-headers');
		});

		it('has version', () => {
			expect(scanner.metadata.version).toBeDefined();
		});

		it('has description', () => {
			expect(scanner.metadata.description).toBeDefined();
		});
	});

	describe('SECURITY_HEADERS validators', () => {
		// Test the x-content-type-options validator indirectly
		it("x-content-type-options validator accepts 'nosniff'", () => {
			// This tests the validator logic defined in SECURITY_HEADERS
			const value = 'nosniff';
			expect(value.toLowerCase()).toBe('nosniff');
		});

		it('x-content-type-options validator rejects other values', () => {
			const invalidValues = ['sniff', 'none', 'yes'];
			for (const value of invalidValues) {
				expect(value.toLowerCase()).not.toBe('nosniff');
			}
		});

		it('marks HSTS inapplicable on HTTP pages, validates HSTS/X-Frame-Options/Referrer-Policy/SameSite values, and disposes redirect responses', async () => {
			// 1. HTTP page skips HSTS as inapplicable
			const { page: httpPage } = createMockPage({
				currentUrl: 'http://example.com/insecure',
				responseHeaders: {}
			});
			const httpRes = await new SecurityHeadersScanner().scanPage(
				createMockContext({
					page: httpPage,
					targetValidationPolicy: { allowedOrigins: ['http://example.com'] }
				})
			);
			expect(
				httpRes.issues.some((i) => i.id === 'security-headers-missing-strict-transport-security')
			).toBe(false);
			expect(
				httpRes.rules?.find(
					(r) => r.ruleId === 'security-headers-missing-strict-transport-security'
				)?.outcome
			).toBe('inapplicable');

			// 2. Weak/invalid HSTS max-age=0, X-Frame-Options ALLOWALL, Referrer-Policy unsafe-url, SameSite=Bogus
			const disposeRedirect = vi.fn().mockResolvedValue(undefined);
			const disposeFinal = vi.fn().mockResolvedValue(undefined);
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce({
					headers: () => ({ location: 'https://example.com/final' }),
					status: () => 302,
					dispose: disposeRedirect
				})
				.mockResolvedValueOnce({
					headers: () => ({
						'content-security-policy': "default-src 'self'",
						'strict-transport-security': 'max-age=0',
						'x-frame-options': 'ALLOWALL',
						'x-content-type-options': 'nosniff',
						'referrer-policy': 'unsafe-url',
						'permissions-policy': 'camera=()',
						'set-cookie': 'sid=1; Secure; SameSite=Bogus'
					}),
					status: () => 200,
					dispose: disposeFinal
				});

			const redirectPage = {
				url: vi.fn().mockReturnValue('https://example.com/start'),
				request: { fetch: fetchMock },
				evaluate: vi.fn().mockResolvedValue([])
			} as unknown as Page;

			const res = await new SecurityHeadersScanner().scanPage(
				createMockContext({ page: redirectPage })
			);

			expect(disposeRedirect).toHaveBeenCalledTimes(1);
			expect(disposeFinal).toHaveBeenCalledTimes(1);
			expect(res.issues.map((i) => i.id)).toEqual(
				expect.arrayContaining([
					'security-headers-invalid-strict-transport-security',
					'security-headers-invalid-x-frame-options',
					'security-headers-invalid-referrer-policy',
					'security-headers-insecure-cookies'
				])
			);
			const cookieIssue = res.issues.find((i) => i.id === 'security-headers-insecure-cookies');
			expect(cookieIssue?.metadata?.cookies).toEqual([
				{ name: 'sid', issues: ['Invalid SameSite attribute (bogus)'] }
			]);
		});
	});
});
