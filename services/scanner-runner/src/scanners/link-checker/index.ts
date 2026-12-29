import type { RuleEvaluation } from '@stageflow/contracts-report';
import { occurrenceFingerprint } from '../../core/finding-identity';
import { createLiteralRedactor, redactPageScanResult } from '../../core/page-iterator-redaction';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
/**
 * Link Checker Scanner
 *
 * Validates all links on the page, checking for broken links, redirect chains,
 * broken #fragment targets, and other link quality issues.
 */

import type { Page } from 'playwright';

import { join } from 'node:path';

import type { Issue, PageScanResult, Provenance, ScanContext, ScanResults } from '../../core/types';
import {
	escapeHtmlAttr,
	escapeHtmlText,
	htmlRemediation,
	normalizeUrlForComparison
} from '../seo/remediation';
import type {
	BrokenFragmentOccurrence,
	FragmentLinkInfo,
	LinkCheckResult,
	LinkInfo
} from './types';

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

export type {
	BrokenFragmentOccurrence,
	FragmentLinkInfo,
	LinkCheckResult,
	LinkInfo
} from './types';

interface PageFragmentState {
	pageUrl: string;
	finalUrl: string;
	anchorIds: Set<string>;
	totalFragmentLinks: number;
	verifiedSamePageCount: number;
	brokenSamePageFragments: BrokenFragmentOccurrence[];
	crossPageFragments: FragmentLinkInfo[];
}

function isParameterFragment(raw: string): boolean {
	return /^#?[a-zA-Z_][\w.-]*=/.test(raw);
}

function isTextFragment(raw: string): boolean {
	return /^#?:~:/i.test(raw);
}

function isSpaHashRoute(raw: string): boolean {
	return /^#?!?\//.test(raw);
}

function isUnverifiableClientFragment(raw: string): boolean {
	return isParameterFragment(raw) || isSpaHashRoute(raw);
}

interface StoredCookie {
	name: string;
	value: string;
	domain?: string;
	path?: string;
	secure?: boolean;
	expires?: number;
}

function cookieMatchesUrl(cookie: StoredCookie, parsedUrl: URL, nowMs: number): boolean {
	if (typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires * 1000 <= nowMs) {
		return false;
	}
	if (cookie.secure === true && parsedUrl.protocol !== 'https:') {
		return false;
	}
	if (typeof cookie.domain === 'string' && cookie.domain.length > 0) {
		const hostname = parsedUrl.hostname.toLowerCase();
		const domain = cookie.domain.toLowerCase();
		if (domain.startsWith('.')) {
			const bare = domain.slice(1);
			if (hostname !== bare && !hostname.endsWith(domain)) {
				return false;
			}
		} else if (hostname !== domain) {
			return false;
		}
	}
	if (typeof cookie.path === 'string' && cookie.path.length > 0 && cookie.path !== '/') {
		const pathname = parsedUrl.pathname || '/';
		const cookiePath = cookie.path;
		if (pathname !== cookiePath) {
			const prefix = cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`;
			if (!pathname.startsWith(prefix)) {
				return false;
			}
		}
	}
	return true;
}

function checkFragmentAgainstAnchors(
	rawFragment: string,
	anchorIds: ReadonlySet<string>
): { valid: boolean; decodedFragment: string } {
	const stripped = rawFragment.replace(/^#/, '');
	let decoded: string;
	try {
		decoded = decodeURIComponent(stripped);
	} catch {
		decoded = stripped;
	}
	const valid =
		stripped === '' ||
		isTextFragment(stripped) ||
		stripped.toLowerCase() === 'top' ||
		decoded.toLowerCase() === 'top' ||
		anchorIds.has(stripped) ||
		anchorIds.has(decoded);
	return { valid, decodedFragment: decoded };
}

function normalizeFragmentLinks(items: unknown): FragmentLinkInfo[] {
	if (!Array.isArray(items)) {
		return [];
	}
	return items.flatMap((item) => {
		if (!item || typeof item !== 'object') {
			return [];
		}
		const c = item as Record<string, unknown>;
		if (
			typeof c.href !== 'string' ||
			typeof c.targetUrlWithoutHash !== 'string' ||
			typeof c.fragment !== 'string'
		) {
			return [];
		}
		return [
			{
				href: c.href,
				targetUrlWithoutHash: c.targetUrlWithoutHash,
				fragment: c.fragment,
				isSamePage: Boolean(c.isSamePage),
				isInternal: Boolean(c.isInternal),
				selector: typeof c.selector === 'string' ? c.selector : '',
				html: typeof c.html === 'string' ? c.html : ''
			}
		];
	});
}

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
	private readonly globalPool = new Semaphore(this.maxConcurrentRequests);
	private readonly originPools = new Map<string, Semaphore>();
	private readonly screenshotService = new AxeScreenshotService();
	private linkCache = new Map<string, Promise<LinkCheckResult>>();
	private readonly pageFragmentStateById = new Map<string, PageFragmentState>();
	private externalCacheProvided = false;
	private cacheJobId: string | undefined;

	setSharedLinkCache(cache: Map<string, Promise<LinkCheckResult>>): void {
		this.linkCache = cache;
		this.externalCacheProvided = true;
	}

	resetState(): void {
		this.pageFragmentStateById.clear();
		this.originPools.clear();
		if (!this.externalCacheProvided) {
			this.linkCache.clear();
		}
	}

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.pageFragmentStateById.clear();
		this.originPools.clear();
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
			const { links, emptyLinks, noTextLinks, anchorIds, fragmentLinks } =
				await this.extractPageLinkData(page, baseURL);
			logger.info('Extracted links', {
				count: links.length,
				url: pageEntry.url
			});

			const anchorSet = new Set(anchorIds);
			// An application can consume #key=value or #/route as client/router state.
			// Without a matching id, a DOM lookup cannot confirm success or failure.
			const samePageFragments = fragmentLinks.filter(
				(f) =>
					f.isSamePage &&
					(!isUnverifiableClientFragment(f.fragment) ||
						checkFragmentAgainstAnchors(f.fragment, anchorSet).valid)
			);
			const crossPageFragments = fragmentLinks.filter((f) => !f.isSamePage);
			const brokenSamePageFragments: BrokenFragmentOccurrence[] = [];

			for (const frag of samePageFragments) {
				const check = checkFragmentAgainstAnchors(frag.fragment, anchorSet);
				if (!check.valid) {
					brokenSamePageFragments.push({
						href: frag.href,
						targetUrl: `${frag.targetUrlWithoutHash}#${frag.fragment}`,
						targetPageUrl: baseURL,
						fragment: check.decodedFragment,
						isSamePage: true,
						selector: frag.selector,
						html: frag.html
					});
				}
			}

			this.pageFragmentStateById.set(pageEntry.id, {
				pageUrl: baseURL,
				finalUrl: currentURL,
				anchorIds: anchorSet,
				totalFragmentLinks: fragmentLinks.length,
				verifiedSamePageCount: samePageFragments.length,
				brokenSamePageFragments,
				crossPageFragments
			});

			if (!this.externalCacheProvided && this.cacheJobId !== context.config.jobId) {
				this.linkCache.clear();
				this.cacheJobId = context.config.jobId;
			}

			// Snapshot the browser context cookie jar once per page and match per-URL
			// (domain + path + secure) so path-scoped cookies (e.g. Path=/admin) are included.
			let allCookiesPromise: Promise<StoredCookie[]> | null = null;
			const cookiesForURL: CookieProvider = async (url) => {
				if (typeof context.context.cookies !== 'function') {
					return '';
				}
				let parsedUrl: URL;
				try {
					parsedUrl = new URL(url);
				} catch {
					return '';
				}
				allCookiesPromise ??= context.context.cookies() as Promise<StoredCookie[]>;
				const jar = await allCookiesPromise;
				const nowMs = Date.now();
				return jar
					.filter((cookie) => cookieMatchesUrl(cookie, parsedUrl, nowMs))
					.map(({ name, value }) => `${name}=${value}`)
					.join('; ');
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

			if (brokenSamePageFragments.length > 0) {
				issues.push(this.buildBrokenFragmentIssue(brokenSamePageFragments));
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
					},
					this.buildBrokenFragmentRuleEvaluation(
						pageEntry.id,
						brokenSamePageFragments,
						samePageFragments.length,
						fragmentLinks.length
					)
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

	private buildBrokenFragmentRuleEvaluation(
		pageId: string,
		brokenFragments: BrokenFragmentOccurrence[],
		verifiedCount: number,
		totalFragmentLinks: number
	): RuleEvaluation {
		const ruleId = `${this.metadata.name}-broken-fragment`;
		const outcome: RuleEvaluation['outcome'] =
			brokenFragments.length > 0
				? 'fail'
				: verifiedCount > 0 && verifiedCount === totalFragmentLinks
					? 'pass'
					: totalFragmentLinks > 0
						? 'incomplete'
						: 'inapplicable';

		const subjectIds =
			brokenFragments.length > 0
				? brokenFragments
						.slice(0, 32)
						.flatMap((frag) =>
							frag.selector
								? [occurrenceFingerprint(this.metadata.name, ruleId, pageId, [frag.selector])]
								: []
						)
				: [];

		return {
			ruleId,
			outcome,
			...(subjectIds.length > 0 ? { subjectIds } : {})
		};
	}

	private buildBrokenFragmentIssue(brokenFragments: BrokenFragmentOccurrence[]): Issue {
		const ruleId = `${this.metadata.name}-broken-fragment`;
		const first = brokenFragments[0];
		const nodes = nodesFromSelectors(brokenFragments).map((node) => ({
			...node,
			failureSummary:
				'Point the #fragment to an existing element id on the target page, or add the missing id attribute.'
		}));
		const examples = brokenFragments
			.slice(0, 3)
			.map((b) =>
				b.isSamePage ? `#${b.fragment}` : `${b.href} (missing #${b.fragment} on ${b.targetPageUrl})`
			)
			.join(', ');

		const howToFix =
			'Update the link #fragment to match an existing element id (or a[name]) on the target page, or add the missing id="…" attribute to the destination section.';

		return {
			id: ruleId,
			scanner: this.metadata.name,
			severity: 'moderate',
			category: 'links',
			scope: nodes.length > 0 ? 'element' : 'page',
			title: 'Broken URL Fragment (#anchor) Links',
			description: `Found ${brokenFragments.length} link(s) pointing to non-existent #fragment anchors (${examples}). Broken fragment links fail to scroll visitors and assistive technology to the intended section.`,
			helpUrl:
				'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/a#linking_to_an_element_on_the_same_page',
			howToFix,
			...(first
				? {
						remediation: htmlRemediation({
							summary: howToFix,
							...(first.html ? { beforeCode: first.html } : {}),
							afterCode: `<!-- Ensure the target element on ${escapeHtmlText(first.targetPageUrl)} carries the matching id: -->\n<section id="${escapeHtmlAttr(first.fragment)}">…</section>`
						})
					}
				: {}),
			metadata: {
				brokenFragments: brokenFragments.slice(0, 25).map((b) => ({
					href: b.href,
					targetUrl: b.targetUrl,
					targetPageUrl: b.targetPageUrl,
					fragment: b.fragment,
					isSamePage: b.isSamePage,
					...(b.selector ? { selector: b.selector } : {})
				})),
				totalCount: brokenFragments.length,
				...(nodes.length > 0 ? { nodes, nodeCount: nodes.length } : {})
			}
		};
	}

	async finalizePageResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<PageScanResult[]> {
		const ruleId = `${this.metadata.name}-broken-fragment`;
		const anchorStateByNormUrl = new Map<
			string,
			{ pageUrl: string; anchorIds: ReadonlySet<string> }
		>();

		for (const pageResult of pageResults) {
			if (!pageResult.success) {
				continue;
			}
			const state = this.pageFragmentStateById.get(pageResult.pageId);
			if (!state) {
				continue;
			}
			const entry = { pageUrl: pageResult.url, anchorIds: state.anchorIds };
			for (const candidateUrl of [pageResult.url, pageResult.finalUrl, state.pageUrl]) {
				if (!candidateUrl) {
					continue;
				}
				const norm = normalizeUrlForComparison(candidateUrl);
				if (norm && !anchorStateByNormUrl.has(norm)) {
					anchorStateByNormUrl.set(norm, entry);
				}
			}
		}

		for (const pageResult of pageResults) {
			if (!pageResult.success) {
				continue;
			}
			const state = this.pageFragmentStateById.get(pageResult.pageId);
			if (!state) {
				continue;
			}

			let verifiedCrossPageCount = 0;
			const brokenCrossPageFragments: BrokenFragmentOccurrence[] = [];

			for (const frag of state.crossPageFragments) {
				if (!frag.isInternal) {
					continue;
				}
				const normTarget = normalizeUrlForComparison(frag.targetUrlWithoutHash);
				const targetPageState = normTarget ? anchorStateByNormUrl.get(normTarget) : undefined;
				if (!targetPageState) {
					continue;
				}
				const check = checkFragmentAgainstAnchors(frag.fragment, targetPageState.anchorIds);
				if (!check.valid && isUnverifiableClientFragment(frag.fragment)) {
					continue;
				}
				verifiedCrossPageCount += 1;
				if (!check.valid) {
					brokenCrossPageFragments.push({
						href: frag.href,
						targetUrl: `${frag.targetUrlWithoutHash}#${frag.fragment}`,
						targetPageUrl: targetPageState.pageUrl,
						fragment: check.decodedFragment,
						isSamePage: false,
						selector: frag.selector,
						html: frag.html
					});
				}
			}

			const mergedBroken = [...state.brokenSamePageFragments, ...brokenCrossPageFragments];
			const totalVerified = state.verifiedSamePageCount + verifiedCrossPageCount;

			pageResult.issues = pageResult.issues.filter((issue) => issue.id !== ruleId);
			if (mergedBroken.length > 0) {
				pageResult.issues.push(this.buildBrokenFragmentIssue(mergedBroken));
			}

			const updatedEval = this.buildBrokenFragmentRuleEvaluation(
				pageResult.pageId,
				mergedBroken,
				totalVerified,
				state.totalFragmentLinks
			);
			const rules = (pageResult.rules ??= []);
			const existingIdx = rules.findIndex((r) => r.ruleId === ruleId);
			if (existingIdx >= 0) {
				rules[existingIdx] = updatedEval;
			} else {
				rules.push(updatedEval);
			}
			pageResult.rules = boundRuleEvaluations(rules);
		}

		const redact = createLiteralRedactor(provenance);
		return Promise.resolve(pageResults.map((res) => redactPageScanResult(res, redact)));
	}

	protected override async buildResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<ScanResults> {
		const finalized = await this.finalizePageResults(provenance, pageResults);
		return super.buildResults(provenance, finalized);
	}

	/**
	 * Extracts navigable links, empty/placeholder links, accessible-text-missing links,
	 * document anchor IDs, and #fragment links in a single `page.evaluate`, with automatic
	 * fallback for unit tests that mock `page.evaluate` sequentially as three array resolves.
	 */
	private async extractPageLinkData(
		page: Page,
		baseUrl: string
	): Promise<{
		links: LinkInfo[];
		emptyLinks: LocatedElement[];
		noTextLinks: LocatedElement[];
		anchorIds: string[];
		fragmentLinks: FragmentLinkInfo[];
	}> {
		const raw = (await page.evaluate((base) => {
			const cssPath = (el: Element): string => {
				const parts: string[] = [];
				let node: Element | null = el;
				while (node?.nodeType === 1 && node !== document.body && parts.length < 20) {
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

			const normalizeWithoutHash = (u: URL): string => {
				const copy = new URL(u.toString());
				copy.hash = '';
				if (copy.pathname.length > 1 && copy.pathname.endsWith('/')) {
					copy.pathname = copy.pathname.replace(/\/+$/, '');
				}
				return copy.toString();
			};

			const anchorIdSet = new Set<string>();
			for (const el of document.querySelectorAll('[id]')) {
				const id = el.id.trim();
				if (id) {
					anchorIdSet.add(id);
				}
			}
			for (const el of document.querySelectorAll('a[name]')) {
				const name = (el.getAttribute('name') ?? '').trim();
				if (name) {
					anchorIdSet.add(name);
				}
			}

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
			const fragmentLinks: {
				href: string;
				targetUrlWithoutHash: string;
				fragment: string;
				isSamePage: boolean;
				isInternal: boolean;
				selector: string;
				html: string;
			}[] = [];
			const baseParsed = new URL(base);
			const currentOrigin = baseParsed.origin;
			const normalizedBase = normalizeWithoutHash(baseParsed);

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

				const isPureSamePageHash = href.startsWith('#');

				try {
					const parsed = new URL(isPureSamePageHash ? href : el.href || href, base);
					if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
						continue;
					}
					const isInternal = parsed.origin === currentOrigin;
					const rawFrag = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
					const normalizedTarget = normalizeWithoutHash(parsed);
					parsed.hash = '';

					if (rawFrag.length > 0) {
						fragmentLinks.push({
							href,
							targetUrlWithoutHash: parsed.href,
							fragment: rawFrag,
							isSamePage: isPureSamePageHash || normalizedTarget === normalizedBase,
							isInternal,
							selector,
							html: outerHtml
						});
					}

					if (!isPureSamePageHash) {
						links.push({
							href: parsed.href,
							text: text.slice(0, 100),
							isInternal,
							element: el.tagName.toLowerCase(),
							selector,
							html: outerHtml
						});
					}
				} catch {
					// Skip malformed URLs
				}
			}

			return {
				links,
				emptyLinks,
				noTextLinks,
				anchorIds: Array.from(anchorIdSet),
				fragmentLinks
			};
		}, baseUrl)) as
			| {
					links?: LinkInfo[];
					emptyLinks?: unknown;
					noTextLinks?: unknown;
					anchorIds?: unknown;
					fragmentLinks?: unknown;
			  }
			| unknown[]
			| undefined;

		// Fallback for unit tests that mock page.evaluate sequentially with 3 arrays.
		if (Array.isArray(raw)) {
			const emptyRaw = await page.evaluate(() => []);
			const noTextRaw = await page.evaluate(() => []);
			return {
				links: raw as LinkInfo[],
				emptyLinks: normalizeLocatedElements(emptyRaw),
				noTextLinks: normalizeLocatedElements(noTextRaw),
				anchorIds: [],
				fragmentLinks: []
			};
		}

		return {
			links: Array.isArray(raw?.links) ? raw.links : [],
			emptyLinks: normalizeLocatedElements(raw?.emptyLinks),
			noTextLinks: normalizeLocatedElements(raw?.noTextLinks),
			anchorIds: Array.isArray(raw?.anchorIds)
				? raw.anchorIds.filter((item): item is string => typeof item === 'string')
				: [],
			fragmentLinks: normalizeFragmentLinks(raw?.fragmentLinks)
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

		const getOriginSemaphore = (url: string): Semaphore => {
			let origin: string;
			try {
				origin = new URL(url).origin;
			} catch {
				origin = url;
			}
			let sem = this.originPools.get(origin);
			if (!sem) {
				sem = new Semaphore(this.maxConcurrentPerExternalOrigin);
				this.originPools.set(origin, sem);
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
							await this.globalPool.acquire();
							try {
								return await checkSingleLink(normalizedHref, targetValidationPolicy, cookiesForURL);
							} finally {
								this.globalPool.release();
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
