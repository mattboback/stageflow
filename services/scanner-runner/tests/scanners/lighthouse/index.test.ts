/**
 * Lighthouse Scanner Tests
 *
 * Tests for pure helper functions in the Lighthouse scanner.
 * The actual Lighthouse integration requires browser/CDP and is not unit-tested.
 */

import fs from 'node:fs';
import { type BrowserContext, type Page, chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
	Issue,
	PageEntry,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';

import { ScannerBase } from '../../../src/core/scanner-base';
import { LighthouseScanner } from '../../../src/scanners/lighthouse';
import { getHelpUrl } from '../../../src/scanners/lighthouse/issue-mapper';
import {
	extractAuditNodes,
	extractPageCoreWebVitals,
	getAuditCategory,
	mapScoreToSeverity
} from '../../../src/scanners/lighthouse/result-parser';
import { WebServerFormatter } from '../../../src/core/web-server-formatter';

const scanner = new LighthouseScanner();

// Helper to access private methods for testing
function callPrivateMethod(
	instance: LighthouseScanner,
	methodName: string,
	...args: unknown[]
): unknown {
	const extractedHelpers: Record<string, (...args: never[]) => unknown> = {
		extractAuditNodes: extractAuditNodes,
		getAuditCategory: getAuditCategory,
		getHelpUrl: getHelpUrl,
		mapScoreToSeverity: mapScoreToSeverity
	};

	const extracted = extractedHelpers[methodName];
	if (extracted) {
		return extracted(...(args as never[]));
	}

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

const createScannerConfig = (options?: unknown): ScannerConfig => ({
	jobId: 'test-job',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'lighthouse',
	concurrency: 1,
	maxRetries: 0,
	browser: {
		headless: true,
		args: [],
		defaultViewport: { width: 1280, height: 720 },
		deviceScaleFactor: 1,
		defaultTimeout: 30000,
		pageLoadTimeout: 30000
	},
	...(options !== undefined ? { options: options as unknown as Record<string, unknown> } : {})
});

const createMockPage = (overrides: Partial<Page> = {}): Page =>
	({
		goto: vi.fn().mockResolvedValue(null),
		...overrides
	}) as unknown as Page;

const createMockContext = (overrides: Partial<ScanContext> = {}): ScanContext => {
	const pageEntry: PageEntry = {
		id: 'page-1',
		url: 'https://example.com/page',
		path: '/page'
	};

	return {
		page: createMockPage(),
		context: {} as BrowserContext,
		pageEntry,
		resultsDir: '/tmp/results',
		config: createScannerConfig(),
		logger: createMockLogger(),
		targetValidationPolicy: { allowedOrigins: ['https://example.com'] },
		...overrides
	};
};

describe('LighthouseScanner', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe('metadata', () => {
		it('has correct scanner name', () => {
			expect(scanner.metadata.name).toBe('lighthouse');
		});

		it('has version', () => {
			expect(scanner.metadata.version).toBeDefined();
		});

		it('has description', () => {
			expect(scanner.metadata.description).toContain('Lighthouse');
		});
	});

	describe('mapScoreToSeverity', () => {
		it("returns 'info' for null score", () => {
			const result = callPrivateMethod(scanner, 'mapScoreToSeverity', null) as string;
			expect(result).toBe('info');
		});

		it("returns 'serious' for score of 0 (never auto-criticals)", () => {
			const result = callPrivateMethod(scanner, 'mapScoreToSeverity', 0) as string;
			expect(result).toBe('serious');
		});

		it("returns 'serious' for score below 0.5", () => {
			const result = callPrivateMethod(scanner, 'mapScoreToSeverity', 0.3) as string;
			expect(result).toBe('serious');

			const result2 = callPrivateMethod(scanner, 'mapScoreToSeverity', 0.49) as string;
			expect(result2).toBe('serious');
		});

		it("returns 'moderate' for score between 0.5 and 0.9", () => {
			const result = callPrivateMethod(scanner, 'mapScoreToSeverity', 0.5) as string;
			expect(result).toBe('moderate');

			const result2 = callPrivateMethod(scanner, 'mapScoreToSeverity', 0.89) as string;
			expect(result2).toBe('moderate');
		});

		it("returns 'minor' for score 0.9 or above", () => {
			const result = callPrivateMethod(scanner, 'mapScoreToSeverity', 0.9) as string;
			expect(result).toBe('minor');

			const result2 = callPrivateMethod(scanner, 'mapScoreToSeverity', 0.95) as string;
			expect(result2).toBe('minor');
		});
	});

	describe('getAuditCategory', () => {
		const mockCategories = {
			accessibility: {
				id: 'accessibility',
				title: 'Accessibility',
				score: 0.9,
				auditRefs: [
					{ id: 'color-contrast', weight: 3 },
					{ id: 'image-alt', weight: 2 }
				]
			},
			performance: {
				id: 'performance',
				title: 'Performance',
				score: 0.8,
				auditRefs: [
					{ id: 'first-contentful-paint', weight: 10 },
					{ id: 'speed-index', weight: 10 }
				]
			},
			seo: {
				id: 'seo',
				title: 'SEO',
				score: 0.85,
				auditRefs: [{ id: 'document-title', weight: 2 }]
			}
		};

		it('returns correct category for accessibility audit', () => {
			const result = callPrivateMethod(
				scanner,
				'getAuditCategory',
				'color-contrast',
				mockCategories
			) as string | null;
			expect(result).toBe('accessibility');
		});

		it('returns correct category for performance audit', () => {
			const result = callPrivateMethod(
				scanner,
				'getAuditCategory',
				'first-contentful-paint',
				mockCategories
			) as string | null;
			expect(result).toBe('performance');
		});

		it('returns correct category for SEO audit', () => {
			const result = callPrivateMethod(
				scanner,
				'getAuditCategory',
				'document-title',
				mockCategories
			) as string | null;
			expect(result).toBe('seo');
		});

		it('returns null for unknown audit', () => {
			const result = callPrivateMethod(
				scanner,
				'getAuditCategory',
				'unknown-audit',
				mockCategories
			) as string | null;
			expect(result).toBeNull();
		});
	});

	describe('getHelpUrl', () => {
		it('returns specific URL for known accessibility audits', () => {
			const result = callPrivateMethod(scanner, 'getHelpUrl', 'color-contrast') as string;
			expect(result).toContain('color-contrast');
			expect(result).toContain('developer.chrome.com');
		});

		it('returns specific URL for image-alt audit', () => {
			const result = callPrivateMethod(scanner, 'getHelpUrl', 'image-alt') as string;
			expect(result).toContain('image-alt');
		});

		it('returns specific URL for button-name audit', () => {
			const result = callPrivateMethod(scanner, 'getHelpUrl', 'button-name') as string;
			expect(result).toContain('button-name');
		});

		it('uses the audit description link when the audit is not in the table', () => {
			const result = callPrivateMethod(
				scanner,
				'getHelpUrl',
				'robots-txt',
				'Malformed robots.txt. [Learn more about robots.txt](https://developer.chrome.com/docs/lighthouse/seo/invalid-robots-txt/).'
			) as string;
			expect(result).toBe('https://developer.chrome.com/docs/lighthouse/seo/invalid-robots-txt/');
		});

		it('returns overview URL for unknown audits', () => {
			const result = callPrivateMethod(scanner, 'getHelpUrl', 'unknown-audit') as string;
			expect(result).toContain('overview');
		});
	});

	describe('extractIssues', () => {
		const createMockLighthouseResult = (audits: Record<string, unknown>) => ({
			requestedUrl: 'https://example.com',
			finalUrl: 'https://example.com',
			fetchTime: new Date().toISOString(),
			categories: {
				accessibility: {
					id: 'accessibility',
					title: 'Accessibility',
					score: 0.8,
					auditRefs: Object.keys(audits).map((id) => ({ id, weight: 1 }))
				}
			},
			audits
		});

		it('reports a CSP violation once, not as both a console error and an inspector issue', () => {
			const failing = { score: 0, scoreDisplayMode: 'binary', description: '' };
			const consoleAudit = {
				...failing,
				id: 'errors-in-console',
				title: 'Browser errors were logged to the console',
				details: {
					items: [
						{
							source: 'security',
							description:
								"Executing inline script violates the following Content Security Policy directive 'script-src 'self''."
						}
					]
				}
			};
			const inspector = (issueTypes: string[]) => ({
				...failing,
				id: 'inspector-issues',
				title: 'Issues were logged in the Issues panel',
				details: { items: issueTypes.map((issueType) => ({ issueType })) }
			});
			const ids = (audits: Record<string, unknown>) =>
				(
					callPrivateMethod(scanner, 'extractIssues', createMockLighthouseResult(audits)) as {
						id: string;
					}[]
				).map((issue) => issue.id);

			expect(
				ids({
					'errors-in-console': consoleAudit,
					'inspector-issues': inspector(['Content security policy'])
				})
			).toEqual(['errors-in-console']);

			// Other inspector issues are not duplicates and must survive.
			expect(
				ids({
					'errors-in-console': consoleAudit,
					'inspector-issues': inspector(['Content security policy', 'Mixed content'])
				})
			).toEqual(['errors-in-console', 'inspector-issues']);
		});

		it('extracts issues from failing audits', () => {
			const lhResult = createMockLighthouseResult({
				'color-contrast': {
					id: 'color-contrast',
					title: 'Background and foreground colors have sufficient contrast ratio',
					description: 'Low-contrast text is difficult to read.',
					score: 0.5,
					scoreDisplayMode: 'numeric'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as {
				id: string;
				title: string;
				severity: string;
				category: string;
			}[];

			expect(issues).toHaveLength(1);
			expect(issues[0]!.id).toBe('color-contrast');
			expect(issues[0]!.title).toContain('contrast');
			expect(issues[0]!.severity).toBe('moderate');
			expect(issues[0]!.category).toBe('accessibility');
		});

		it('skips passing audits (score === 1)', () => {
			const lhResult = createMockLighthouseResult({
				'image-alt': {
					id: 'image-alt',
					title: 'Image elements have alt attributes',
					description: 'Images need alt text.',
					score: 1,
					scoreDisplayMode: 'binary'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as unknown[];
			expect(issues).toHaveLength(0);
		});

		it('skips audits with null score', () => {
			const lhResult = createMockLighthouseResult({
				'skip-link': {
					id: 'skip-link',
					title: 'Skip link',
					description: 'Page has a skip link.',
					score: null,
					scoreDisplayMode: 'notApplicable'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as unknown[];
			expect(issues).toHaveLength(0);
		});

		it('skips informative audits', () => {
			const lhResult = createMockLighthouseResult({
				'total-byte-weight': {
					id: 'total-byte-weight',
					title: 'Avoids enormous network payloads',
					description: 'Network size info.',
					score: 0.5,
					scoreDisplayMode: 'informative'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as unknown[];
			expect(issues).toHaveLength(0);
		});

		it('surfaces manual audits as info findings', () => {
			const lhResult = createMockLighthouseResult({
				'focus-traps': {
					id: 'focus-traps',
					title: 'Focus is not trapped in an interactive element',
					description: 'Manual check required.',
					score: null,
					scoreDisplayMode: 'manual'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as Issue[];
			expect(issues).toHaveLength(1);
			expect(issues[0]!.id).toBe('focus-traps');
			expect(issues[0]!.severity).toBe('info');
			expect(issues[0]!.metadata?.lighthouseManual).toBe(true);
			expect(issues[0]!.description).toContain('Manual verification required');
		});

		it('maps a hard-fail score (0) to serious, not critical', () => {
			const lhResult = createMockLighthouseResult({
				'html-has-lang': {
					id: 'html-has-lang',
					title: 'HTML element has a lang attribute',
					description: 'No lang attribute found.',
					score: 0,
					scoreDisplayMode: 'binary'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as {
				severity: string;
			}[];

			expect(issues).toHaveLength(1);
			expect(issues[0]!.severity).toBe('serious');
		});

		it('includes metadata from audit details', () => {
			const lhResult = createMockLighthouseResult({
				'color-contrast': {
					id: 'color-contrast',
					title: 'Color contrast',
					description: 'Low contrast.',
					score: 0.3,
					scoreDisplayMode: 'numeric',
					displayValue: '5 failing elements',
					numericValue: 5,
					details: {
						type: 'table',
						items: [{ element: '<p>Low contrast</p>' }]
					}
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as {
				metadata: Record<string, unknown>;
			}[];

			expect(issues).toHaveLength(1);
			expect(issues[0]!.metadata.score).toBe(0.3);
			expect(issues[0]!.metadata.displayValue).toBe('5 failing elements');
			expect(issues[0]!.metadata.numericValue).toBe(5);
			expect(issues[0]!.metadata.details).toBeDefined();
		});

		it("uses 'general' category when audit not in any category", () => {
			const lhResult = {
				requestedUrl: 'https://example.com',
				finalUrl: 'https://example.com',
				fetchTime: new Date().toISOString(),
				categories: {},
				audits: {
					'orphan-audit': {
						id: 'orphan-audit',
						title: 'Orphan audit',
						description: 'Not in any category.',
						score: 0.5,
						scoreDisplayMode: 'numeric'
					}
				}
			};

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as {
				category: string;
			}[];

			expect(issues).toHaveLength(1);
			expect(issues[0]!.category).toBe('general');
		});

		it('handles multiple failing audits', () => {
			const lhResult = createMockLighthouseResult({
				'color-contrast': {
					id: 'color-contrast',
					title: 'Color contrast',
					description: 'Low contrast.',
					score: 0.5,
					scoreDisplayMode: 'numeric'
				},
				'image-alt': {
					id: 'image-alt',
					title: 'Image alt',
					description: 'Missing alt.',
					score: 0.3,
					scoreDisplayMode: 'binary'
				},
				'button-name': {
					id: 'button-name',
					title: 'Button name',
					description: 'Missing name.',
					score: 0,
					scoreDisplayMode: 'binary'
				}
			});

			const issues = callPrivateMethod(scanner, 'extractIssues', lhResult) as unknown[];
			expect(issues).toHaveLength(3);
		});
	});

	describe('extractAuditNodes', () => {
		const createMockAudit = (
			items: Record<string, unknown>[]
		): {
			id: string;
			title: string;
			description: string;
			score: number;
			scoreDisplayMode: string;
			displayValue?: string;
			details?: { type: string; items: Record<string, unknown>[] };
		} => ({
			id: 'test-audit',
			title: 'Test Audit',
			description: 'Test description',
			score: 0.5,
			scoreDisplayMode: 'numeric',
			details: { type: 'table', items }
		});

		it('returns empty array when no items in details', () => {
			const audit = createMockAudit([]);
			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as unknown[];
			expect(nodes).toEqual([]);
		});

		it('returns empty array when details is undefined', () => {
			const audit = {
				id: 'test-audit',
				title: 'Test Audit',
				description: 'Test',
				score: 0.5,
				scoreDisplayMode: 'numeric'
			};
			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as unknown[];
			expect(nodes).toEqual([]);
		});

		it('extracts selector from item.node.selector (accessibility audit format)', () => {
			const audit = createMockAudit([
				{
					node: {
						selector: 'button.submit-btn',
						snippet: '<button class="submit-btn">Submit</button>',
						path: '1,HTML,1,BODY,3,MAIN,1,FORM,2,BUTTON'
					}
				}
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
				target: string[];
				html?: string;
				ancestorPath?: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('button.submit-btn');
			expect(nodes[0]!.target).toEqual(['button.submit-btn']);
			expect(nodes[0]!.html).toBe('<button class="submit-btn">Submit</button>');
			expect(nodes[0]!.ancestorPath).toBe('1,HTML,1,BODY,3,MAIN,1,FORM,2,BUTTON');
		});

		it('extracts selector from item.selector (direct selector format)', () => {
			const audit = createMockAudit([
				{
					selector: '#main-content',
					snippet: '<div id="main-content"></div>'
				}
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
				target: string[];
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('#main-content');
			expect(nodes[0]!.target).toEqual(['#main-content']);
		});

		it('extracts selector from item.element.selector', () => {
			const audit = createMockAudit([
				{
					element: {
						selector: 'img.hero-image',
						snippet: '<img class="hero-image" src="hero.jpg">'
					}
				}
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
				html?: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('img.hero-image');
			expect(nodes[0]!.html).toBe('<img class="hero-image" src="hero.jpg">');
		});

		it('extracts selector from item.source.selector', () => {
			const audit = createMockAudit([
				{
					source: {
						selector: "link[rel='stylesheet']",
						snippet: '<link rel="stylesheet" href="styles.css">'
					}
				}
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe("link[rel='stylesheet']");
		});

		it('extracts selector from item.relatedNode.selector', () => {
			const audit = createMockAudit([
				{
					relatedNode: {
						selector: "label[for='email']",
						snippet: '<label for="email">Email</label>'
					}
				}
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe("label[for='email']");
		});

		it('prioritizes node.selector over other selector locations', () => {
			const audit = createMockAudit([
				{
					node: { selector: 'node-selector' },
					selector: 'direct-selector',
					element: { selector: 'element-selector' },
					source: { selector: 'source-selector' },
					relatedNode: { selector: 'related-selector' }
				}
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('node-selector');
		});

		it('falls back through selector priority chain correctly', () => {
			// Test fallback to direct selector when node.selector is missing
			const audit1 = createMockAudit([
				{
					node: {}, // no selector
					selector: 'direct-selector',
					element: { selector: 'element-selector' }
				}
			]);
			const nodes1 = callPrivateMethod(scanner, 'extractAuditNodes', audit1) as {
				selector: string;
			}[];
			expect(nodes1[0]!.selector).toBe('direct-selector');

			// Test fallback to element.selector when node and direct are missing
			const audit2 = createMockAudit([
				{
					element: { selector: 'element-selector' },
					source: { selector: 'source-selector' }
				}
			]);
			const nodes2 = callPrivateMethod(scanner, 'extractAuditNodes', audit2) as {
				selector: string;
			}[];
			expect(nodes2[0]!.selector).toBe('element-selector');

			// Test fallback to source.selector
			const audit3 = createMockAudit([
				{
					source: { selector: 'source-selector' },
					relatedNode: { selector: 'related-selector' }
				}
			]);
			const nodes3 = callPrivateMethod(scanner, 'extractAuditNodes', audit3) as {
				selector: string;
			}[];
			expect(nodes3[0]!.selector).toBe('source-selector');

			// Test fallback to relatedNode.selector
			const audit4 = createMockAudit([
				{
					relatedNode: { selector: 'related-selector' }
				}
			]);
			const nodes4 = callPrivateMethod(scanner, 'extractAuditNodes', audit4) as {
				selector: string;
			}[];
			expect(nodes4[0]!.selector).toBe('related-selector');
		});

		it('skips items with no selector in any location', () => {
			const audit = createMockAudit([
				{ node: {}, element: {}, source: {} }, // no selectors
				{ description: 'Some other field' }, // no selectors
				{ node: { selector: 'valid-selector' } } // has selector
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('valid-selector');
		});

		it('skips items with empty or whitespace-only selectors', () => {
			const audit = createMockAudit([
				{ node: { selector: '' } },
				{ node: { selector: '   ' } },
				{ selector: '' },
				{ element: { selector: '   \n\t  ' } },
				{ node: { selector: 'valid-selector' } }
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('valid-selector');
		});

		it('trims whitespace from selectors', () => {
			const audit = createMockAudit([{ node: { selector: '  .padded-selector  ' } }]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('.padded-selector');
		});

		it('deduplicates items with the same selector', () => {
			const audit = createMockAudit([
				{ node: { selector: '#duplicate' } },
				{ node: { selector: '#duplicate' } },
				{ selector: '#duplicate' },
				{ node: { selector: '#unique' } }
			]);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(2);
			expect(nodes[0]!.selector).toBe('#duplicate');
			expect(nodes[1]!.selector).toBe('#unique');
		});

		it('retains every selector for occurrence comparisons', () => {
			const items = Array.from({ length: 10 }, (_, i) => ({
				node: { selector: `#element-${i}` }
			}));
			const audit = createMockAudit(items);

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(10);
			expect(nodes[9]!.selector).toBe('#element-9');
		});

		it('extracts HTML snippet from multiple locations', () => {
			// From node.snippet
			const audit1 = createMockAudit([
				{ node: { selector: '#a', snippet: '<div>Node snippet</div>' } }
			]);
			const nodes1 = callPrivateMethod(scanner, 'extractAuditNodes', audit1) as {
				html?: string;
			}[];
			expect(nodes1[0]!.html).toBe('<div>Node snippet</div>');

			// From item.snippet when node.snippet is missing
			const audit2 = createMockAudit([
				{ node: { selector: '#b' }, snippet: '<div>Item snippet</div>' }
			]);
			const nodes2 = callPrivateMethod(scanner, 'extractAuditNodes', audit2) as {
				html?: string;
			}[];
			expect(nodes2[0]!.html).toBe('<div>Item snippet</div>');

			// From element.snippet as fallback
			const audit3 = createMockAudit([
				{
					selector: '#c',
					element: { snippet: '<div>Element snippet</div>' }
				}
			]);
			const nodes3 = callPrivateMethod(scanner, 'extractAuditNodes', audit3) as {
				html?: string;
			}[];
			expect(nodes3[0]!.html).toBe('<div>Element snippet</div>');
		});

		it('extracts ancestor path from node.path or item.path', () => {
			// From node.path
			const audit1 = createMockAudit([{ node: { selector: '#a', path: '1,HTML,1,BODY,0,DIV' } }]);
			const nodes1 = callPrivateMethod(scanner, 'extractAuditNodes', audit1) as {
				ancestorPath?: string;
			}[];
			expect(nodes1[0]!.ancestorPath).toBe('1,HTML,1,BODY,0,DIV');

			// From item.path when node.path is missing
			const audit2 = createMockAudit([{ node: { selector: '#b' }, path: '1,HTML,1,BODY,1,MAIN' }]);
			const nodes2 = callPrivateMethod(scanner, 'extractAuditNodes', audit2) as {
				ancestorPath?: string;
			}[];
			expect(nodes2[0]!.ancestorPath).toBe('1,HTML,1,BODY,1,MAIN');
		});

		it('extracts failure summary from item.explanation or item.displayValue', () => {
			// From item.explanation
			const audit1 = createMockAudit([
				{
					node: { selector: '#a' },
					explanation: 'Element has insufficient contrast ratio'
				}
			]);
			const nodes1 = callPrivateMethod(scanner, 'extractAuditNodes', audit1) as {
				failureSummary?: string;
			}[];
			expect(nodes1[0]!.failureSummary).toBe('Element has insufficient contrast ratio');

			// From item.displayValue when explanation is missing
			const audit2 = createMockAudit([
				{
					node: { selector: '#b' },
					displayValue: 'Contrast ratio: 2.5:1'
				}
			]);
			const nodes2 = callPrivateMethod(scanner, 'extractAuditNodes', audit2) as {
				failureSummary?: string;
			}[];
			expect(nodes2[0]!.failureSummary).toBe('Contrast ratio: 2.5:1');
		});

		it('falls back to audit.displayValue for failure summary', () => {
			const audit = {
				id: 'test-audit',
				title: 'Test Audit',
				description: 'Test description',
				score: 0.5,
				scoreDisplayMode: 'numeric',
				displayValue: '5 elements fail this audit',
				details: {
					type: 'table',
					items: [{ node: { selector: '#a' } }]
				}
			};

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				failureSummary?: string;
			}[];

			expect(nodes[0]!.failureSummary).toBe('5 elements fail this audit');
		});

		it('skips null or non-object items', () => {
			const audit = {
				id: 'test-audit',
				title: 'Test Audit',
				description: 'Test description',
				score: 0.5,
				scoreDisplayMode: 'numeric',
				details: {
					type: 'table',
					items: [null, undefined, 'string-item', 123, true, { node: { selector: 'valid' } }]
				}
			};

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
			}[];

			expect(nodes).toHaveLength(1);
			expect(nodes[0]!.selector).toBe('valid');
		});

		it('handles real-world Lighthouse accessibility audit structure', () => {
			const audit = {
				id: 'color-contrast',
				title: 'Background and foreground colors have sufficient contrast ratio',
				description: 'Low-contrast text is difficult to read',
				score: 0.5,
				scoreDisplayMode: 'numeric',
				displayValue: '3 failing elements',
				details: {
					type: 'table',
					items: [
						{
							node: {
								selector: '.low-contrast-text',
								snippet: '<p class="low-contrast-text">Hard to read</p>',
								path: '1,HTML,1,BODY,0,MAIN,2,P'
							}
						},
						{
							node: {
								selector: '.faded-link',
								snippet: '<a class="faded-link" href="/">Link</a>',
								path: '1,HTML,1,BODY,0,MAIN,3,A'
							}
						}
					]
				}
			};

			const nodes = callPrivateMethod(scanner, 'extractAuditNodes', audit) as {
				selector: string;
				target: string[];
				html?: string;
				ancestorPath?: string;
				failureSummary?: string;
			}[];

			expect(nodes).toHaveLength(2);
			expect(nodes[0]).toEqual({
				selector: '.low-contrast-text',
				target: ['.low-contrast-text'],
				html: '<p class="low-contrast-text">Hard to read</p>',
				ancestorPath: '1,HTML,1,BODY,0,MAIN,2,P',
				failureSummary: '3 failing elements'
			});
			expect(nodes[1]).toEqual({
				selector: '.faded-link',
				target: ['.faded-link'],
				html: '<a class="faded-link" href="/">Link</a>',
				ancestorPath: '1,HTML,1,BODY,0,MAIN,3,A',
				failureSummary: '3 failing elements'
			});
		});
	});

	describe('initialize option parsing', () => {
		it('defaults categories when options are missing', async () => {
			const testScanner = new LighthouseScanner();
			const logger = createMockLogger();

			vi.spyOn(
				ScannerBase.prototype as unknown as { initialize: () => Promise<void> },
				'initialize'
			).mockResolvedValue(undefined);

			(testScanner as unknown as { config: ScannerConfig }).config = createScannerConfig();
			(testScanner as unknown as { logger: ScannerLogger }).logger = logger;

			await callPrivateMethod(testScanner, 'initialize');

			const options = (testScanner as unknown as { options: { categories?: string[] } }).options;
			expect(options.categories).toEqual(['performance', 'accessibility', 'best-practices', 'seo']);
		});

		it('falls back to defaults when category list has no valid values', async () => {
			const testScanner = new LighthouseScanner();

			vi.spyOn(
				ScannerBase.prototype as unknown as { initialize: () => Promise<void> },
				'initialize'
			).mockResolvedValue(undefined);

			(testScanner as unknown as { config: ScannerConfig }).config = createScannerConfig({
				categories: ['not-valid', 42]
			});

			await callPrivateMethod(testScanner, 'initialize');

			const options = (testScanner as unknown as { options: { categories?: string[] } }).options;
			expect(options.categories).toEqual(['performance', 'accessibility', 'best-practices', 'seo']);
		});

		it('retains only supported categories from mixed input', async () => {
			const testScanner = new LighthouseScanner();

			vi.spyOn(
				ScannerBase.prototype as unknown as { initialize: () => Promise<void> },
				'initialize'
			).mockResolvedValue(undefined);

			(testScanner as unknown as { config: ScannerConfig }).config = createScannerConfig({
				categories: ['performance', 'seo', 'invalid-category']
			});

			await callPrivateMethod(testScanner, 'initialize');

			const options = (testScanner as unknown as { options: { categories?: string[] } }).options;
			expect(options.categories).toEqual(['performance', 'seo']);
		});

		it('extracts and rounds Core Web Vitals and forwards them through WebServerFormatter', () => {
			const cwv = extractPageCoreWebVitals({
				requestedUrl: 'https://example.com',
				finalUrl: 'https://example.com',
				fetchTime: new Date().toISOString(),
				audits: {
					'largest-contentful-paint': {
						id: 'largest-contentful-paint',
						title: 'LCP',
						description: 'LCP',
						score: 0.92,
						scoreDisplayMode: 'numeric',
						numericValue: 1842.37
					},
					'cumulative-layout-shift': {
						id: 'cumulative-layout-shift',
						title: 'CLS',
						description: 'CLS',
						score: 0.99,
						scoreDisplayMode: 'numeric',
						numericValue: 0.041289
					},
					'total-blocking-time': {
						id: 'total-blocking-time',
						title: 'TBT',
						description: 'TBT',
						score: 0.95,
						scoreDisplayMode: 'numeric',
						numericValue: 85.44
					},
					'first-contentful-paint': {
						id: 'first-contentful-paint',
						title: 'FCP',
						description: 'FCP',
						score: 0.98,
						scoreDisplayMode: 'numeric',
						numericValue: 912.06
					},
					'speed-index': {
						id: 'speed-index',
						title: 'SI',
						description: 'SI',
						score: 0.9,
						scoreDisplayMode: 'numeric',
						numericValue: 1410.81
					},
					'server-response-time': {
						id: 'server-response-time',
						title: 'TTFB',
						description: 'TTFB',
						score: 1,
						scoreDisplayMode: 'numeric',
						numericValue: 123.45
					}
				}
			});

			expect(cwv).toEqual({
				lcpMs: 1842.4,
				cls: 0.0413,
				tbtMs: 85.4,
				fcpMs: 912.1,
				speedIndexMs: 1410.8,
				ttfbMs: 123.5
			});

			const formatted = new WebServerFormatter().format(
				{
					version: '1.0.0',
					job_id: 'cwv-job',
					base_url: 'https://example.com',
					pages: [{ id: 'page-1', url: 'https://example.com', path: '/' }]
				},
				{
					jobId: 'cwv-job',
					scanner: 'lighthouse',
					version: '0.2.0',
					totalPages: 1,
					pages: [
						{
							pageId: 'page-1',
							url: 'https://example.com',
							path: '/',
							success: true,
							issues: [],
							durationMs: 100,
							startedAt: '2026-01-01T00:00:00.000Z',
							finishedAt: '2026-01-01T00:00:00.100Z',
							...(cwv ? { coreWebVitals: cwv } : {})
						}
					],
					summary: {
						totalIssues: 0,
						bySeverity: { critical: 0, serious: 0, moderate: 0, minor: 0, info: 0 },
						byCategory: {},
						pagesScanned: 1,
						pagesFailed: 0,
						pagesWithIssues: 0,
						avgDurationMs: 100
					},
					startedAt: '2026-01-01T00:00:00.000Z',
					completedAt: '2026-01-01T00:00:00.100Z',
					durationMs: 100
				},
				scanner.metadata
			);

			expect(formatted.pages[0]?.coreWebVitals).toEqual(cwv);
		});
	});

	describe('runSerialized', () => {
		it('executes queued tasks sequentially', async () => {
			const testScanner = new LighthouseScanner();
			const callOrder: string[] = [];
			let startFirst!: () => void;
			let releaseFirst!: () => void;
			const firstStarted = new Promise<void>((resolve) => {
				startFirst = resolve;
			});

			const firstTask = callPrivateMethod(testScanner, 'runSerialized', async () => {
				callOrder.push('first-start');
				startFirst();
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
				callOrder.push('first-end');
				return 'first';
			}) as Promise<string>;

			await firstStarted;

			const secondTask = callPrivateMethod(testScanner, 'runSerialized', () => {
				callOrder.push('second-start');
				return Promise.resolve('second');
			}) as Promise<string>;

			await Promise.resolve();
			expect(callOrder).toEqual(['first-start']);

			releaseFirst();

			await expect(firstTask).resolves.toBe('first');
			await expect(secondTask).resolves.toBe('second');
			expect(callOrder).toEqual(['first-start', 'first-end', 'second-start']);
		});
	});

	describe('resolveChromePath', () => {
		it('uses the Playwright Chromium executable', () => {
			const testScanner = new LighthouseScanner();

			vi.spyOn(fs, 'existsSync').mockImplementation(
				(filePath) => filePath === '/playwright/chrome'
			);
			vi.spyOn(chromium, 'executablePath').mockReturnValue('/playwright/chrome');

			const resolvedPath = callPrivateMethod(testScanner, 'resolveChromePath') as string;

			expect(resolvedPath).toBe('/playwright/chrome');
		});

		it('throws when the Playwright Chromium executable is missing', () => {
			const testScanner = new LighthouseScanner();

			vi.spyOn(fs, 'existsSync').mockReturnValue(false);
			vi.spyOn(chromium, 'executablePath').mockReturnValue('/playwright/chrome');

			expect(() => callPrivateMethod(testScanner, 'resolveChromePath')).toThrow(
				'Unable to locate the Playwright Chromium executable for Lighthouse.'
			);
		});
	});

	describe('cleanup', () => {
		it('invokes closeChrome before parent cleanup', async () => {
			const testScanner = new LighthouseScanner();
			const closeChromeSpy = vi
				.spyOn(testScanner as unknown as { closeChrome: () => Promise<void> }, 'closeChrome')
				.mockResolvedValue(undefined);
			const baseCleanupSpy = vi
				.spyOn(ScannerBase.prototype as unknown as { cleanup: () => Promise<void> }, 'cleanup')
				.mockResolvedValue(undefined);

			await callPrivateMethod(testScanner, 'cleanup');

			expect(closeChromeSpy).toHaveBeenCalledTimes(1);
			expect(baseCleanupSpy).toHaveBeenCalledTimes(1);
		});

		it('returns early when no Chrome instance exists', async () => {
			const testScanner = new LighthouseScanner();
			await callPrivateMethod(testScanner, 'closeChrome');
			expect((testScanner as unknown as { chrome: unknown }).chrome).toBeNull();
		});

		it('logs warning when Chrome close fails', async () => {
			const testScanner = new LighthouseScanner();
			const logger = createMockLogger();
			(testScanner as unknown as { logger: ScannerLogger }).logger = logger;
			(
				testScanner as unknown as {
					chrome: { port: number; pid?: number; kill: () => Promise<void> };
				}
			).chrome = {
				port: 9222,
				pid: 12345,
				kill: vi.fn().mockRejectedValue(new Error('kill failed'))
			};

			await callPrivateMethod(testScanner, 'closeChrome');

			expect(logger.warn).toHaveBeenCalledWith(
				'Failed to close Lighthouse Chrome',
				expect.objectContaining({ error: 'kill failed' })
			);
			expect((testScanner as unknown as { chrome: unknown }).chrome).toBeNull();
		});
	});

	describe('authenticated browser state', () => {
		it('hydrates Lighthouse Chrome with Playwright context storage before auditing', async () => {
			const testScanner = new LighthouseScanner();
			const logger = createMockLogger();
			(testScanner as unknown as { logger: ScannerLogger }).logger = logger;

			const storageState = {
				cookies: [
					{
						name: 'session',
						value: 'authenticated',
						domain: 'example.com',
						path: '/',
						expires: -1,
						httpOnly: true,
						secure: true,
						sameSite: 'Lax' as const
					}
				],
				origins: [
					{
						origin: 'https://example.com',
						localStorage: [{ name: 'auth-token', value: 'present' }]
					}
				]
			};
			const setStorageState = vi.fn().mockResolvedValue(undefined);
			const cdpClose = vi.fn().mockResolvedValue(undefined);
			const connectOverCDPSpy = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue({
				contexts: () => [{ setStorageState }],
				close: cdpClose
			} as never);
			const lighthouseMock = vi.fn().mockResolvedValue({
				lhr: {
					requestedUrl: 'https://example.com/dashboard',
					finalUrl: 'https://example.com/dashboard',
					fetchTime: new Date().toISOString(),
					categories: {},
					audits: {}
				}
			});

			(
				testScanner as unknown as {
					loadLighthouseModule: () => Promise<{ default: typeof lighthouseMock }>;
				}
			).loadLighthouseModule = vi.fn().mockResolvedValue({ default: lighthouseMock });
			(
				testScanner as unknown as {
					ensureChrome: () => Promise<{ port: number; kill: () => Promise<void> }>;
				}
			).ensureChrome = vi.fn().mockResolvedValue({
				port: 9222,
				kill: vi.fn()
			});

			const storageStateMock = vi.fn().mockResolvedValue(storageState);
			const page = createMockPage({
				context: vi.fn().mockReturnValue({
					storageState: storageStateMock
				})
			});

			const result = await callPrivateMethod(
				testScanner,
				'runLighthouse',
				page,
				'https://example.com/dashboard'
			);

			expect(result).toMatchObject({
				requestedUrl: 'https://example.com/dashboard',
				finalUrl: 'https://example.com/dashboard'
			});
			expect(connectOverCDPSpy).toHaveBeenCalledWith('http://127.0.0.1:9222', {
				timeout: 10_000
			});
			expect(setStorageState).toHaveBeenCalledWith(storageState);
			expect(lighthouseMock).toHaveBeenCalledWith(
				'https://example.com/dashboard',
				expect.objectContaining({
					port: 9222,
					disableStorageReset: true
				}),
				expect.any(Object)
			);
			expect(cdpClose).toHaveBeenCalledWith({
				reason: 'Lighthouse auth state hydration complete'
			});
		});

		it('keeps Lighthouse storage reset enabled when the Playwright context has no state', async () => {
			const testScanner = new LighthouseScanner();
			(testScanner as unknown as { logger: ScannerLogger }).logger = createMockLogger();

			const connectOverCDPSpy = vi.spyOn(chromium, 'connectOverCDP');
			const lighthouseMock = vi.fn().mockResolvedValue({
				lhr: {
					requestedUrl: 'https://example.com/public',
					finalUrl: 'https://example.com/public',
					fetchTime: new Date().toISOString(),
					categories: {},
					audits: {}
				}
			});

			(
				testScanner as unknown as {
					loadLighthouseModule: () => Promise<{ default: typeof lighthouseMock }>;
				}
			).loadLighthouseModule = vi.fn().mockResolvedValue({ default: lighthouseMock });
			(
				testScanner as unknown as {
					ensureChrome: () => Promise<{ port: number; kill: () => Promise<void> }>;
				}
			).ensureChrome = vi.fn().mockResolvedValue({
				port: 9223,
				kill: vi.fn()
			});

			const page = createMockPage({
				context: vi.fn().mockReturnValue({
					storageState: vi.fn().mockResolvedValue({ cookies: [], origins: [] })
				})
			});

			await callPrivateMethod(testScanner, 'runLighthouse', page, 'https://example.com/public');

			expect(connectOverCDPSpy).not.toHaveBeenCalled();
			expect(lighthouseMock).toHaveBeenCalledWith(
				'https://example.com/public',
				expect.objectContaining({
					port: 9223,
					disableStorageReset: false
				}),
				expect.any(Object)
			);
		});
	});

	describe('scanPage resilience', () => {
		it('continues without re-navigating Playwright and redacts screenshot errors when SCAN_HAS_AXE is not set', async () => {
			delete process.env.SCAN_HAS_AXE;
			const testScanner = new LighthouseScanner();
			const canary = 'lighthouse-literal-canary-42';
			const logger = createMockLogger();
			(testScanner as unknown as { logger: ScannerLogger }).logger = logger;

			const runLighthouseMock = vi.fn().mockResolvedValue({
				requestedUrl: 'https://example.com/page',
				finalUrl: 'https://example.com/page',
				fetchTime: new Date().toISOString(),
				categories: {
					seo: { id: 'seo', title: 'SEO', score: 0.91, auditRefs: [] }
				},
				audits: {}
			});
			const issues: Issue[] = [
				{
					id: 'lh-issue',
					scanner: 'lighthouse',
					severity: 'moderate',
					category: 'accessibility',
					title: 'Example issue',
					description: 'Example description',
					metadata: {
						nodes: [{ target: ['.target'] }]
					}
				}
			];

			(testScanner as unknown as { runLighthouse: typeof runLighthouseMock }).runLighthouse =
				runLighthouseMock;
			(
				testScanner as unknown as {
					extractIssues: (result: unknown) => Issue[];
				}
			).extractIssues = vi.fn().mockReturnValue(issues);
			(
				testScanner as unknown as {
					screenshotService: {
						capturePageOverview: (...args: unknown[]) => Promise<unknown>;
					};
				}
			).screenshotService = {
				capturePageOverview: vi.fn().mockRejectedValue(new Error(`screenshot failed ${canary}`))
			};

			const page = createMockPage();
			const context = createMockContext({
				page,
				logger,
				redact: (value) => value.replaceAll(canary, '[REDACTED]')
			});

			context.pageEntry.url = `https://example.com/?password=${canary}`;
			const result = await testScanner.scanPage(context);
			expect(
				JSON.stringify([vi.mocked(logger.debug).mock.calls, vi.mocked(logger.warn).mock.calls])
			).not.toContain(canary);
			expect(page.goto).not.toHaveBeenCalled();

			const rawResults = result.rawResults as {
				pageOverview: unknown;
				categories?: unknown;
			};

			expect(result.success).toBe(true);
			expect(result.issues).toHaveLength(1);
			expect(result.artifacts).toEqual([]);
			expect(result.lighthouseCategories).toEqual([{ id: 'seo', title: 'SEO', avgScore: 0.91 }]);
			expect(rawResults.pageOverview).toBeNull();
			expect(Object.keys(rawResults).sort()).toEqual(['categories', 'pageOverview']);
			expect(result.finalUrl).toBe('https://example.com/page');
			expect(logger.warn).toHaveBeenCalledWith(
				'Screenshot capture failed or timed out, continuing without screenshot',
				expect.objectContaining({ error: 'screenshot failed [REDACTED]' })
			);
		});

		it('returns an error result when Lighthouse execution fails', async () => {
			const testScanner = new LighthouseScanner();
			(
				testScanner as unknown as {
					runLighthouse: (page: Page, url: string) => Promise<unknown>;
				}
			).runLighthouse = vi.fn().mockRejectedValue(new Error('lighthouse failed'));

			const context = createMockContext();
			const result = await testScanner.scanPage(context);

			expect(result.success).toBe(false);
			expect(result.error).toBe('lighthouse failed');
			expect(result.issues).toEqual([]);
		});

		it('skips screenshots and accessibility enrichment when SCAN_HAS_AXE=true, and hydrates CDP only once across pages', async () => {
			const prevScanHasAxe = process.env.SCAN_HAS_AXE;
			process.env.SCAN_HAS_AXE = 'true';

			try {
				const testScanner = new LighthouseScanner();
				const logger = createMockLogger();
				(testScanner as unknown as { logger: ScannerLogger }).logger = logger;

				const setStorageState = vi.fn().mockResolvedValue(undefined);
				const cdpClose = vi.fn().mockResolvedValue(undefined);
				const connectOverCDPSpy = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue({
					contexts: () => [{ setStorageState }],
					close: cdpClose
				} as never);

				const lighthouseMock = vi.fn().mockResolvedValue({
					lhr: {
						requestedUrl: 'https://example.com/p1',
						finalUrl: 'https://example.com/p1',
						fetchTime: new Date().toISOString(),
						categories: {
							accessibility: {
								id: 'accessibility',
								title: 'Accessibility',
								score: 0.85,
								auditRefs: [{ id: 'color-contrast', weight: 1 }]
							}
						},
						audits: {
							'color-contrast': {
								id: 'color-contrast',
								title: 'Contrast',
								description: 'Desc',
								score: 0,
								scoreDisplayMode: 'binary',
								details: { items: [{ node: { selector: '.low' } }] }
							}
						}
					}
				});

				(
					testScanner as unknown as {
						loadLighthouseModule: () => Promise<{ default: typeof lighthouseMock }>;
					}
				).loadLighthouseModule = vi.fn().mockResolvedValue({ default: lighthouseMock });
				(
					testScanner as unknown as {
						ensureChrome: () => Promise<{ port: number; kill: () => Promise<void> }>;
					}
				).ensureChrome = vi.fn().mockResolvedValue({
					port: 9222,
					kill: vi.fn()
				});

				const capturePageOverview = vi.fn();
				(
					testScanner as unknown as {
						screenshotService: { capturePageOverview: typeof capturePageOverview };
					}
				).screenshotService = { capturePageOverview };

				const locatorMock = vi.fn();
				const page = createMockPage({
					locator: locatorMock as never,
					context: vi.fn().mockReturnValue({
						storageState: vi.fn().mockResolvedValue({
							cookies: [
								{
									name: 'sid',
									value: '1',
									domain: 'example.com',
									path: '/',
									expires: -1,
									httpOnly: true,
									secure: true,
									sameSite: 'Lax' as const
								}
							],
							origins: []
						})
					})
				});

				const r1 = await testScanner.scanPage(createMockContext({ page, logger }));
				const r2 = await testScanner.scanPage(
					createMockContext({
						page,
						logger,
						pageEntry: { id: 'page-2', url: 'https://example.com/p2', path: '/p2' }
					})
				);

				expect(r1.success).toBe(true);
				expect(r2.success).toBe(true);
				// CDP hydrated only ONCE across both pages!
				expect(connectOverCDPSpy).toHaveBeenCalledTimes(1);
				// Screenshot capture and a11y DOM enrichment skipped when SCAN_HAS_AXE=true!
				expect(capturePageOverview).not.toHaveBeenCalled();
				expect(locatorMock).not.toHaveBeenCalled();
				expect(r1.lighthouseCategories).toEqual([
					{ id: 'accessibility', title: 'Accessibility', avgScore: 0.85 }
				]);
			} finally {
				if (prevScanHasAxe === undefined) {
					delete process.env.SCAN_HAS_AXE;
				} else {
					process.env.SCAN_HAS_AXE = prevScanHasAxe;
				}
			}
		});

		it('validates target URL and finalUrl inside scanPage and blocks SSRF targets before running Lighthouse', async () => {
			delete process.env.ALLOW_PRIVATE_TARGETS;
			const testScanner = new LighthouseScanner();
			const runLighthouseSpy = vi.fn();
			(testScanner as unknown as { runLighthouse: typeof runLighthouseSpy }).runLighthouse =
				runLighthouseSpy;

			const blockedInitial = await testScanner.scanPage(
				createMockContext({
					pageEntry: {
						id: 'ssrf-1',
						url: 'http://169.254.169.254/latest/meta-data',
						path: '/latest/meta-data'
					},
					targetValidationPolicy: { allowedOrigins: [] }
				})
			);

			expect(blockedInitial.success).toBe(false);
			expect(blockedInitial.error).toContain('Blocked target URL');
			expect(runLighthouseSpy).not.toHaveBeenCalled();

			// Also reject when finalUrl redirects to a blocked address
			runLighthouseSpy.mockResolvedValueOnce({
				requestedUrl: 'https://example.com/start',
				finalUrl: 'http://169.254.169.254/latest/meta-data',
				fetchTime: new Date().toISOString(),
				categories: {},
				audits: {}
			});

			const blockedRedirect = await testScanner.scanPage(
				createMockContext({
					pageEntry: { id: 'ssrf-2', url: 'https://example.com/start', path: '/start' },
					targetValidationPolicy: { allowedOrigins: ['https://example.com'] }
				})
			);

			expect(blockedRedirect.success).toBe(false);
			expect(blockedRedirect.error).toContain('Blocked target URL');
		});

		it('retries CDP auth hydration after transient failure and restarts Chrome on Lighthouse failure without losing preparedStorageState', async () => {
			const testScanner = new LighthouseScanner();
			const logger = createMockLogger();
			(testScanner as unknown as { logger: ScannerLogger }).logger = logger;

			const storageState = {
				cookies: [
					{
						name: 'sid',
						value: 'secret',
						domain: 'example.com',
						path: '/',
						expires: -1,
						httpOnly: true,
						secure: true,
						sameSite: 'Lax' as const
					}
				],
				origins: []
			};
			(
				testScanner as unknown as { preparedStorageState: typeof storageState }
			).preparedStorageState = storageState;

			const setStorageState = vi
				.fn()
				.mockRejectedValueOnce(new Error('CDP transient disconnect'))
				.mockResolvedValue(undefined);
			const cdpClose = vi.fn().mockResolvedValue(undefined);
			const connectOverCDPSpy = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue({
				contexts: () => [{ setStorageState }],
				close: cdpClose
			} as never);

			const killFirst = vi.fn().mockResolvedValue(undefined);
			const killSecond = vi.fn().mockResolvedValue(undefined);
			let launchCount = 0;
			(
				testScanner as unknown as {
					ensureChrome: () => Promise<{ port: number; kill: () => Promise<void> }>;
				}
			).ensureChrome = vi.fn().mockImplementation(() => {
				const existing = (
					testScanner as unknown as {
						chrome: { port: number; kill: () => Promise<void> } | null;
					}
				).chrome;
				if (existing) {
					return Promise.resolve(existing);
				}
				launchCount += 1;
				const proc =
					launchCount === 1 ? { port: 9222, kill: killFirst } : { port: 9223, kill: killSecond };
				(testScanner as unknown as { chrome: typeof proc }).chrome = proc;
				return Promise.resolve(proc);
			});

			const lighthouseMock = vi
				.fn()
				.mockRejectedValueOnce(new Error('Target closed'))
				.mockResolvedValueOnce({
					lhr: {
						requestedUrl: 'https://example.com/ok',
						finalUrl: 'https://example.com/ok',
						fetchTime: new Date().toISOString(),
						categories: {},
						audits: {}
					}
				});

			(
				testScanner as unknown as {
					loadLighthouseModule: () => Promise<{ default: typeof lighthouseMock }>;
				}
			).loadLighthouseModule = vi.fn().mockResolvedValue({ default: lighthouseMock });

			// 1st call: CDP hydration fails -> chromeHydrated stays false!
			await expect(
				callPrivateMethod(testScanner, 'runLighthouse', undefined, 'https://example.com/ok')
			).rejects.toThrow('CDP transient disconnect');
			expect((testScanner as unknown as { chromeHydrated: boolean }).chromeHydrated).toBe(false);

			// 2nd call: hydration succeeds, then Lighthouse invocation crashes -> Chrome process is killed, preparedStorageState preserved!
			await expect(
				callPrivateMethod(testScanner, 'runLighthouse', undefined, 'https://example.com/ok')
			).rejects.toThrow('Target closed');
			expect(killFirst).toHaveBeenCalledTimes(1);
			expect(
				(testScanner as unknown as { preparedStorageState: unknown }).preparedStorageState
			).toEqual(storageState);

			// 3rd call: relaunches fresh Chrome on port 9223, re-hydrates auth state, and succeeds!
			const result = await callPrivateMethod(
				testScanner,
				'runLighthouse',
				undefined,
				'https://example.com/ok'
			);
			expect(result).toMatchObject({ finalUrl: 'https://example.com/ok' });
			expect(connectOverCDPSpy).toHaveBeenCalledTimes(3);
			expect(lighthouseMock).toHaveBeenLastCalledWith(
				'https://example.com/ok',
				expect.objectContaining({ port: 9223, disableStorageReset: true }),
				expect.any(Object)
			);
		});

		it('reads shared form-auth storage state from SHARED_AUTH_STATE_PATH and ignores resultsDir/.shared', async () => {
			const os = await import('node:os');
			const path = await import('node:path');
			const fsp = await import('node:fs/promises');
			const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lh-shared-auth-'));
			const prevSharedEnv = process.env.SHARED_AUTH_STATE_PATH;

			try {
				const sharedPath = path.join(tmpDir, 'shared', 'storage-state.json');
				await fsp.mkdir(path.dirname(sharedPath), { recursive: true });
				await fsp.writeFile(
					sharedPath,
					JSON.stringify({
						cookies: [
							{
								name: 'session',
								value: 'from-shared-env',
								domain: 'example.com',
								path: '/',
								expires: -1,
								httpOnly: true,
								secure: true,
								sameSite: 'Lax'
							}
						],
						origins: []
					})
				);

				process.env.SHARED_AUTH_STATE_PATH = sharedPath;

				const testScanner = new LighthouseScanner();
				const logger = createMockLogger();
				(testScanner as unknown as { logger: ScannerLogger }).logger = logger;
				(testScanner as unknown as { config: ScannerConfig }).config = createScannerConfig();

				const resolved = (await callPrivateMethod(
					testScanner,
					'prepareAuthStateOnce',
					{
						version: '1.0.0',
						job_id: 'shared-auth-job',
						base_url: 'https://example.com',
						auth: { mode: 'form', login_url: 'https://example.com/login', steps: [] },
						pages: []
					},
					{ allowedOrigins: ['https://example.com'] },
					(v: string) => v,
					logger
				)) as { storageState: { cookies: { value: string }[] } | null; storageStatePath?: string };

				expect(resolved.storageStatePath).toBe(sharedPath);
				expect(resolved.storageState?.cookies[0]?.value).toBe('from-shared-env');
			} finally {
				if (prevSharedEnv === undefined) {
					delete process.env.SHARED_AUTH_STATE_PATH;
				} else {
					process.env.SHARED_AUTH_STATE_PATH = prevSharedEnv;
				}
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});

		it('hydrates fallbackContext via a private 0600 temp storage-state file (preserving localStorage), cleans it up, and handles crash retries vs non-retryable SSRF blocks in iteratePages', async () => {
			const fsp = await import('node:fs/promises');
			const path = await import('node:path');
			const os = await import('node:os');
			const { BlockedTargetError } = await import('../../../src/core/target-validation');

			const resultsDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lh-iterate-'));
			const prevScanHasAxe = process.env.SCAN_HAS_AXE;
			const prevScreenshots = process.env.ENABLE_AXE_SCREENSHOTS;
			delete process.env.SCAN_HAS_AXE;
			process.env.ENABLE_AXE_SCREENSHOTS = 'true';

			try {
				const formStorageState = {
					cookies: [
						{
							name: 'sid',
							value: 'tok-123',
							domain: '127.0.0.1',
							path: '/',
							expires: -1,
							httpOnly: true,
							secure: false,
							sameSite: 'Lax' as const
						}
					],
					origins: [
						{
							origin: 'http://127.0.0.1:43210',
							localStorage: [{ name: 'jwt', value: 'local-storage-token' }]
						}
					]
				};

				let capturedTempStatePath: string | undefined;
				let capturedTempStateMode: number | undefined;
				let capturedTempStateContents: unknown;

				const mockFallbackPage = {
					setViewportSize: vi.fn().mockResolvedValue(undefined)
				} as unknown as Page;
				const mockFallbackContext = {
					newPage: vi.fn().mockResolvedValue(mockFallbackPage),
					close: vi.fn().mockResolvedValue(undefined)
				} as unknown as BrowserContext;

				const mockBrowserManager = {
					createContext: vi
						.fn()
						.mockImplementation(async (_vp: unknown, opts?: { storageStatePath?: string }) => {
							capturedTempStatePath = opts?.storageStatePath;
							if (capturedTempStatePath) {
								const st = await fsp.stat(capturedTempStatePath);
								capturedTempStateMode = st.mode & 0o777;
								capturedTempStateContents = JSON.parse(
									await fsp.readFile(capturedTempStatePath, 'utf8')
								);
							}
							return mockFallbackContext;
						}),
					navigateToPage: vi.fn().mockResolvedValue(undefined),
					closePage: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined)
				};

				const testScanner = new LighthouseScanner();
				const logger = createMockLogger();
				(testScanner as unknown as { logger: ScannerLogger }).logger = logger;
				(testScanner as unknown as { config: ScannerConfig }).config = {
					...createScannerConfig(),
					resultsDir,
					maxRetries: 3
				};
				(testScanner as unknown as { browserManager: typeof mockBrowserManager }).browserManager =
					mockBrowserManager;
				(testScanner as unknown as { files: { recordPage: ReturnType<typeof vi.fn> } }).files = {
					recordPage: vi.fn().mockResolvedValue(undefined)
				};
				(testScanner as unknown as { hooks: Record<string, unknown> }).hooks = {};
				(
					testScanner as unknown as {
						prepareAuthStateOnce: ReturnType<typeof vi.fn>;
					}
				).prepareAuthStateOnce = vi.fn().mockResolvedValue({
					storageState: formStorageState,
					storageStatePath: undefined
				});
				(
					testScanner as unknown as {
						captureScreenshotWithTimeout: ReturnType<typeof vi.fn>;
					}
				).captureScreenshotWithTimeout = vi.fn().mockResolvedValue(null);

				const resetChromeSpy = vi
					.spyOn(
						testScanner as unknown as { resetChromeProcess: () => Promise<void> },
						'resetChromeProcess'
					)
					.mockResolvedValue(undefined);

				const runLighthouseMock = vi
					.fn()
					// Page 1 attempt 1 crashes -> triggers resetChromeProcess()
					.mockRejectedValueOnce(new Error('Chrome crashed'))
					// Page 1 attempt 2 succeeds
					.mockResolvedValueOnce({
						requestedUrl: 'http://127.0.0.1:43210/ok',
						finalUrl: 'http://127.0.0.1:43210/ok',
						fetchTime: new Date().toISOString(),
						categories: {},
						audits: {}
					})
					// Page 2 attempt 1 hits SSRF proxy block -> must NOT retry!
					.mockRejectedValueOnce(
						new BlockedTargetError('http://169.254.169.254/', 'blocked metadata')
					);

				(testScanner as unknown as { runLighthouse: typeof runLighthouseMock }).runLighthouse =
					runLighthouseMock;

				const outcome = (await callPrivateMethod(testScanner, 'iteratePages', {
					version: '1.0.0',
					job_id: 'lh-iterate-job',
					base_url: 'http://127.0.0.1:43210',
					mode: 'static',
					auth: { mode: 'form', login_url: 'http://127.0.0.1:43210/login', steps: [] },
					pages: [
						{ id: 'p-retry', url: 'http://127.0.0.1:43210/ok', path: '/ok' },
						{ id: 'p-ssrf', url: 'http://127.0.0.1:43210/ssrf', path: '/ssrf' }
					]
				})) as { pageResults: { pageId: string; success: boolean; error?: string }[] };

				// Fallback context received 0600 temp storage-state file WITH localStorage intact, then cleaned it up
				expect(capturedTempStatePath).toBeDefined();
				expect(capturedTempStateMode).toBe(0o600);
				expect(capturedTempStateContents).toEqual(formStorageState);
				await expect(fsp.stat(capturedTempStatePath!)).rejects.toThrow();

				// Page 1 retried after Chrome crash and succeeded; Page 2 stopped immediately on BlockedTargetError
				expect(resetChromeSpy).toHaveBeenCalledTimes(1);
				expect(runLighthouseMock).toHaveBeenCalledTimes(3);
				expect(outcome.pageResults[0]).toMatchObject({ pageId: 'p-retry', success: true });
				expect(outcome.pageResults[1]).toMatchObject({
					pageId: 'p-ssrf',
					success: false,
					error: expect.stringContaining('169.254.169.254')
				});
			} finally {
				if (prevScanHasAxe === undefined) {
					delete process.env.SCAN_HAS_AXE;
				} else {
					process.env.SCAN_HAS_AXE = prevScanHasAxe;
				}
				if (prevScreenshots === undefined) {
					delete process.env.ENABLE_AXE_SCREENSHOTS;
				} else {
					process.env.ENABLE_AXE_SCREENSHOTS = prevScreenshots;
				}
				await fsp.rm(resultsDir, { recursive: true, force: true });
			}
		});
	});
});
