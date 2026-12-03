import { occurrenceFingerprint } from '../../core/finding-identity';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
/**
 * Link Checker Scanner
 *
 * Validates all links on the page, checking for broken links, redirect chains,
 * and other link quality issues.
 */

import type { Page } from 'playwright';

import { join } from 'node:path';

import type { Issue, PageScanResult, ScanContext } from '../../core/types';
import type { LinkCheckResult, LinkInfo } from './types';

import { waitForPageSettled } from '../../core/page-settle';
import { ScannerBase } from '../../core/scanner-base';
import { captureLightweightPageOverview } from '../../screenshots/axe/page-overview';
import { AxeScreenshotService } from '../../screenshots/axe-screenshot-service';
import {
	capturePageOverviewFromIssues,
	issuesToPageOverviewViolations
} from '../../screenshots/page-overview-from-issues';
import { SCANNER_VERSION } from '../version';
import {
	checkSingleLink,
	getSeverityForStatus,
	isUnverifiableStatus,
	type CookieProvider
} from './validation';

/** Located link element: a CSS selector plus a trimmed HTML snippet. */
interface LocatedElement {
	selector: string;
	html: string;
}

class Semaphore {
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(private readonly limit: number) {}

	async acquire(): Promise<void> {
		if (this.active < this.limit) {
			this.active += 1;
			return;
		}
		await new Promise<void>((resolve) => {
			this.waiters.push(resolve);
		});
		this.active += 1;
	}

	release(): void {
		this.active = Math.max(0, this.active - 1);
		const next = this.waiters.shift();
		next?.();
	}
}

function normalizeLocatedElements(items: unknown): LocatedElement[] {
	if (!Array.isArray(items)) {
		return [];
	}
	return items.flatMap((item) => {
		if (typeof item === 'string') {
			return [{ selector: '', html: item }];
		}
		if (item && typeof item === 'object') {
			const candidate = item as { selector?: unknown; html?: unknown };
			return [
				{
					selector: typeof candidate.selector === 'string' ? candidate.selector : '',
					html: typeof candidate.html === 'string' ? candidate.html : ''
				}
			];
		}
		return [];
	});
}

/** Builds occurrence nodes (selector + html) for attaching to an issue's metadata. */
function nodesFromSelectors(
	items: { selector?: string | undefined; html?: string | undefined }[]
): {
	target: string[];
	selector: string;
	html?: string;
}[] {
	return items
		.filter((item): item is { selector: string; html?: string } => Boolean(item.selector))
		.map((item, index) => ({
			target: [item.selector],
			selector: item.selector,
			...(index < 5 && item.html !== undefined ? { html: item.html } : {})
		}));
}

export type { LinkCheckResult, LinkInfo } from './types';

export interface LinkCheckerScanOptions {
	skipSettle?: boolean;
	skipScreenshots?: boolean;
}

export class LinkCheckerScanner extends ScannerBase {
	readonly metadata = {
		name: 'link-checker',
		version: SCANNER_VERSION,
		description: 'Link validation and broken link detection'
	};

	private readonly maxConcurrentRequests = 12;
	private readonly maxConcurrentPerExternalOrigin = 3;
	private readonly screenshotService = new AxeScreenshotService();
	private linkCache = new Map<string, Promise<LinkCheckResult>>();
	private externalCacheProvided = false;
	private cacheJobId: string | undefined;

	setSharedLinkCache(cache: Map<string, Promise<LinkCheckResult>>): void {
		this.linkCache = cache;
		this.externalCacheProvided = true;
	}

	async scanPage(
		context: ScanContext,
		scanOptions?: LinkCheckerScanOptions
	): Promise<PageScanResult> {
		const { page, pageEntry, logger, resultsDir } = context;
		const startTime = Date.now();
		const issues: Issue[] = [];

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}
			const currentURL = page.url();
			const baseURL = /^https?:/.test(currentURL) ? currentURL : pageEntry.url;
			const { links, emptyLinks, noTextLinks } = await this.extractPageLinkData(page, baseURL);
			logger.info('Extracted links', {
				count: links.length,
				url: pageEntry.url
			});

			if (!this.externalCacheProvided && this.cacheJobId !== context.config.jobId) {
				this.linkCache.clear();
				this.cacheJobId = context.config.jobId;
			}

			// Cache cookies once per origin on this page rather than per <a href>.
			const originCookies = new Map<string, Promise<string>>();
			const cookiesForURL: CookieProvider = (url) => {
				if (typeof context.context.cookies !== 'function') {
					return Promise.resolve('');
				}
				let originKey: string;
				try {
					originKey = new URL(url).origin;
				} catch {
					originKey = url;
				}
				let pending = originCookies.get(originKey);
				if (!pending) {
					pending = context.context
						.cookies(originKey)
						.then((cookies) => cookies.map(({ name, value }) => `${name}=${value}`).join('; '));
					originCookies.set(originKey, pending);
				}
				return pending;
			};

			const results = await this.checkLinks(
				links,
				context.targetValidationPolicy ?? { allowedOrigins: [] },
				cookiesForURL
			);

			const brokenLinks: LinkCheckResult[] = [];
			const unverifiedLinks: LinkCheckResult[] = [];
			const redirectChains: LinkCheckResult[] = [];

			for (const result of results) {
				if (result.status && isUnverifiableStatus(result.status, result.isInternal)) {
					unverifiedLinks.push(result);
				} else if (result.error || (result.status && result.status >= 400)) {
					brokenLinks.push(result);
				} else if (result.redirects.length > 2) {
					redirectChains.push(result);
				}
			}

			this.addBrokenLinkIssues(issues, brokenLinks);
			this.addUnverifiedLinkIssue(issues, unverifiedLinks);
			this.addRedirectChainIssue(issues, redirectChains);

			if (emptyLinks.length > 0) {
				issues.push({
					id: `${this.metadata.name}-empty-links`,
					scanner: this.metadata.name,
					severity: 'moderate',
					category: 'links',
					title: 'Empty or Placeholder Links',
					description: `Found ${emptyLinks.length} link(s) with javascript: or # placeholders. These provide poor user experience and accessibility.`,
					metadata: {
						links: emptyLinks.slice(0, 10).map((l) => l.html),
						nodes: nodesFromSelectors(emptyLinks)
					}
				});
			}

			if (noTextLinks.length > 0) {
				issues.push({
					id: `${this.metadata.name}-no-text-links`,
					scanner: this.metadata.name,
					severity: 'serious',
					category: 'accessibility',
					title: 'Links Without Accessible Text',
					description: `Found ${noTextLinks.length} link(s) without accessible text content. Screen reader users won't know where these links lead.`,
					helpUrl: 'https://www.w3.org/WAI/WCAG21/Understanding/link-purpose-in-context.html',
					metadata: {
						links: noTextLinks.slice(0, 10).map((l) => l.html),
						nodes: nodesFromSelectors(noTextLinks)
					}
				});
			}

			logger.info('Link check complete', {
				url: pageEntry.url,
				totalLinks: links.length,
				brokenCount: brokenLinks.length,
				issues: issues.length
			});

			let pageOverview = null;
			if (!scanOptions?.skipScreenshots) {
				if (process.env.SCAN_HAS_AXE === 'true') {
					pageOverview = await captureLightweightPageOverview(
						page,
						issuesToPageOverviewViolations(issues),
						pageEntry.id,
						this.metadata.name
					);
				} else {
					pageOverview = await capturePageOverviewFromIssues({
						service: this.screenshotService,
						page,
						issues,
						screenshotsDir: join(resultsDir, 'screenshots'),
						pageId: pageEntry.id,
						scannerId: this.metadata.name,
						logger
					});
				}
			}

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: true,
				finalUrl: page.url(),
				rules: boundRuleEvaluations([
					{
						ruleId: `${this.metadata.name}-broken`,
						outcome: brokenLinks.length
							? 'fail'
							: unverifiedLinks.length
								? 'incomplete'
								: links.length
									? 'pass'
									: 'inapplicable',
						subjectIds: brokenLinks
							.slice(0, 32)
							.flatMap((link) =>
								link.selector
									? [
											occurrenceFingerprint(
												this.metadata.name,
												`${this.metadata.name}-broken`,
												pageEntry.id,
												[link.selector]
											)
										]
									: []
							)
					},
					{
						ruleId: `${this.metadata.name}-unverified`,
						outcome: unverifiedLinks.length ? 'incomplete' : 'pass'
					},
					{
						ruleId: `${this.metadata.name}-redirect-chains`,
						outcome: redirectChains.length
							? 'fail'
							: unverifiedLinks.length || brokenLinks.length
								? 'incomplete'
								: links.length
									? 'pass'
									: 'inapplicable'
					},
					{
						ruleId: `${this.metadata.name}-empty-links`,
						outcome: emptyLinks.length ? 'fail' : 'pass',
						subjectIds: emptyLinks
							.slice(0, 32)
							.flatMap((link) =>
								link.selector
									? [
											occurrenceFingerprint(
												this.metadata.name,
												`${this.metadata.name}-empty-links`,
												pageEntry.id,
												[link.selector]
											)
										]
									: []
							)
					},
					{
						ruleId: `${this.metadata.name}-no-text-links`,
						outcome: noTextLinks.length ? 'fail' : 'pass',
						subjectIds: noTextLinks
							.slice(0, 32)
							.flatMap((link) =>
								link.selector
									? [
											occurrenceFingerprint(
												this.metadata.name,
												`${this.metadata.name}-no-text-links`,
												pageEntry.id,
												[link.selector]
											)
										]
									: []
							)
					}
				]),
				issues,
				durationMs: Date.now() - startTime,
				startedAt: new Date(startTime).toISOString(),
				finishedAt: new Date().toISOString(),
				artifacts: pageOverview?.screenshotPath ? [pageOverview.screenshotPath] : [],
				rawResults: {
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
			logger.error('Link check failed', {
				url: pageEntry.url,
				error: error instanceof Error ? error.message : String(error)
			});
			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: false,
				issues: [],
				durationMs: Date.now() - startTime,
				startedAt: new Date(startTime).toISOString(),
				finishedAt: new Date().toISOString(),
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}

	private addBrokenLinkIssues(issues: Issue[], brokenLinks: LinkCheckResult[]): void {
		for (const link of brokenLinks) {
			const outcome = link.status
				? `returned HTTP ${link.status}`
				: `could not be reached (connection error${link.error ? `: ${link.error}` : ''})`;
			issues.push({
				id: `${this.metadata.name}-broken`,
				scanner: this.metadata.name,
				severity: getSeverityForStatus(link.status ?? 0, link.isInternal),
				category: 'links',
				title: `Broken link (${link.status ? `HTTP ${link.status}` : 'connection error'})`,
				description: `${link.url} ${outcome}. Broken links hurt user experience and SEO.`,
				helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Status',
				metadata: {
					links: [{ url: link.url, status: link.status, error: link.error }],
					totalCount: 1,
					nodes: nodesFromSelectors([{ selector: link.selector, html: link.html ?? link.url }]).map(
						(node) => ({
							...node,
							failureSummary:
								'Update the href to a working URL, restore or redirect the missing destination, or remove the link.'
						})
					)
				}
			});
		}
	}

	private addUnverifiedLinkIssue(issues: Issue[], unverifiedLinks: LinkCheckResult[]): void {
		if (unverifiedLinks.length === 0) {
			return;
		}

		issues.push({
			id: `${this.metadata.name}-unverified`,
			scanner: this.metadata.name,
			severity: 'info',
			category: 'links',
			title: 'Links that could not be verified',
			description: `${unverifiedLinks.length} link(s) refused an automated check (login wall, rate limit, or bot protection). They usually work in a browser — open each one to confirm.`,
			helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Status',
			metadata: {
				links: unverifiedLinks.slice(0, 10).map((l) => ({ url: l.url, status: l.status })),
				totalCount: unverifiedLinks.length,
				nodes: nodesFromSelectors(
					unverifiedLinks.map((l) => ({ selector: l.selector, html: l.html ?? l.url }))
				)
			}
		});
	}

	private addRedirectChainIssue(issues: Issue[], redirectChains: LinkCheckResult[]): void {
		if (redirectChains.length === 0) {
			return;
		}

		issues.push({
			id: `${this.metadata.name}-redirect-chains`,
			scanner: this.metadata.name,
			severity: 'moderate',
			category: 'links',
			title: 'Excessive Redirect Chains',
			description: `Found ${redirectChains.length} link(s) with more than 2 redirects. Long redirect chains slow down page loading and can hurt SEO.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/301-redirects',
			metadata: {
				links: redirectChains.slice(0, 5).map((l) => ({
					url: l.url,
					redirectCount: l.redirects.length,
					chain: l.redirects
				}))
			}
		});
	}

	/**
	 * Extracts navigable links, empty/placeholder links, and accessible-text-missing links
	 * in a single `page.evaluate`, with automatic fallback for unit tests that mock
	 * `page.evaluate` sequentially as three array resolves.
	 */
	private async extractPageLinkData(
		page: Page,
		baseUrl: string
	): Promise<{
		links: LinkInfo[];
		emptyLinks: LocatedElement[];
		noTextLinks: LocatedElement[];
	}> {
		const raw = (await page.evaluate((base) => {
			const cssPath = (el: Element): string => {
				const parts: string[] = [];
				let node: Element | null = el;
				while (node?.nodeType === 1 && node !== document.body && parts.length < 6) {
					if (node.id) {
						parts.unshift(`#${CSS.escape(node.id)}`);
						break;
					}
					let part = node.tagName.toLowerCase();
					const parent: Element | null = node.parentElement;
					if (parent) {
						const nodeTag = node.tagName;
						const sameTag = Array.from(parent.children).filter((c) => c.tagName === nodeTag);
						if (sameTag.length > 1) {
							part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
						}
					}
					parts.unshift(part);
					node = node.parentElement;
				}
				return parts.join(' > ');
			};

			const links: {
				href: string;
				text: string;
				isInternal: boolean;
				element: string;
				selector: string;
				html: string;
			}[] = [];
			const emptyLinks: { selector: string; html: string }[] = [];
			const noTextLinks: { selector: string; html: string }[] = [];
			const currentOrigin = new URL(base).origin;

			for (const el of document.querySelectorAll('a')) {
				const rawHref = el.getAttribute('href');
				const selector = cssPath(el);
				const outerHtml = el.outerHTML.slice(0, 200);

				if (rawHref === null) {
					continue;
				}

				const href = rawHref.trim();
				if (href === '#' || /^javascript:/i.test(href)) {
					emptyLinks.push({ selector, html: outerHtml });
				}

				const text = (el.textContent || '').trim();
				const ariaLabel = el.getAttribute('aria-label')?.trim() ?? '';
				const title = el.getAttribute('title')?.trim() ?? '';
				const hasImage = Array.from(el.querySelectorAll('img[alt]')).some((img) =>
					Boolean(img.getAttribute('alt')?.trim())
				);
				const labelledBy = (el.getAttribute('aria-labelledby') ?? '')
					.split(/\s+/)
					.some((id) => Boolean(document.getElementById(id)?.textContent.trim()));
				const svgTitle = el.querySelector('svg title')?.textContent.trim();

				if (!text && !ariaLabel && !title && !hasImage && !labelledBy && !svgTitle) {
					noTextLinks.push({ selector, html: outerHtml });
				}

				if (
					!href ||
					href === '#' ||
					/^javascript:/i.test(href) ||
					href.startsWith('data:') ||
					href.startsWith('vbscript:') ||
					href.startsWith('mailto:') ||
					href.startsWith('tel:')
				) {
					continue;
				}

				try {
					const parsed = new URL(el.href || href, base);
					if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
						continue;
					}
					parsed.hash = '';
					links.push({
						href: parsed.href,
						text: text.slice(0, 100),
						isInternal: parsed.origin === currentOrigin,
						element: el.tagName.toLowerCase(),
						selector,
						html: outerHtml
					});
				} catch {
					// Skip malformed URLs
				}
			}

			return { links, emptyLinks, noTextLinks };
		}, baseUrl)) as
			{ links?: LinkInfo[]; emptyLinks?: unknown; noTextLinks?: unknown } | unknown[] | undefined;

		// Fallback for unit tests that mock page.evaluate sequentially with 3 arrays.
		if (Array.isArray(raw)) {
			const emptyRaw = await page.evaluate(() => []);
			const noTextRaw = await page.evaluate(() => []);
			return {
				links: raw as LinkInfo[],
				emptyLinks: normalizeLocatedElements(emptyRaw),
				noTextLinks: normalizeLocatedElements(noTextRaw)
			};
		}

		return {
			links: Array.isArray(raw?.links) ? raw.links : [],
			emptyLinks: normalizeLocatedElements(raw?.emptyLinks),
			noTextLinks: normalizeLocatedElements(raw?.noTextLinks)
		};
	}

	private async checkLinks(
		links: LinkInfo[],
		targetValidationPolicy: NonNullable<ScanContext['targetValidationPolicy']>,
		cookiesForURL: CookieProvider
	): Promise<LinkCheckResult[]> {
		if (links.length === 0) {
			return [];
		}

		const globalPool = new Semaphore(this.maxConcurrentRequests);
		const originPools = new Map<string, Semaphore>();

		const getOriginSemaphore = (url: string): Semaphore => {
			let origin: string;
			try {
				origin = new URL(url).origin;
			} catch {
				origin = url;
			}
			let sem = originPools.get(origin);
			if (!sem) {
				sem = new Semaphore(this.maxConcurrentPerExternalOrigin);
				originPools.set(origin, sem);
			}
			return sem;
		};

		return Promise.all(
			links.map(async (link) => {
				let normalizedHref = link.href;
				try {
					const parsed = new URL(link.href);
					parsed.hash = '';
					normalizedHref = parsed.href;
				} catch {
					// Leave as-is if invalid
				}

				const cookie = await cookiesForURL(normalizedHref);
				const cacheKey = `${normalizedHref}\n${cookie}`;
				let pending = this.linkCache.get(cacheKey);

				if (!pending) {
					const originSem = link.isInternal ? null : getOriginSemaphore(normalizedHref);
					pending = (async () => {
						if (originSem) {
							await originSem.acquire();
						}
						try {
							await globalPool.acquire();
							try {
								return await checkSingleLink(normalizedHref, targetValidationPolicy, cookiesForURL);
							} finally {
								globalPool.release();
							}
						} finally {
							originSem?.release();
						}
					})();
					this.linkCache.set(cacheKey, pending);
				}

				const baseResult = await pending;
				return {
					...baseResult,
					isInternal: link.isInternal,
					...(link.selector !== undefined ? { selector: link.selector } : {}),
					...(link.html !== undefined ? { html: link.html } : {})
				};
			})
		);
	}
}
