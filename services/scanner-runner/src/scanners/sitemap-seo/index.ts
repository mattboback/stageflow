/**
 * Sitemap & Image-Sitemap Scanner (`sitemap-seo`)
 *
 * Records canonical URLs, HTTP status, indexing directives, and visible images
 * during page iteration, then runs an SSRF-safe origin-level audit of
 * `/robots.txt` Sitemap: directives, `/sitemap.xml` (and `<sitemapindex>` child
 * sitemaps), `<lastmod>` freshness/boilerplate, `<loc>` HTTP/canonical health,
 * indexable coverage gaps, and Google Image Sitemap `<image:image>` extensions.
 */

import type { Page } from 'playwright';
import { createLiteralRedactor, redactPageScanResult } from '../../core/page-iterator-redaction';
import { waitForPageSettled } from '../../core/page-settle';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
import { ScannerBase } from '../../core/scanner-base';
import { buildTargetValidationPolicy } from '../../core/target-validation';
import type {
	NavigationResponseInfo,
	PageScanResult,
	Provenance,
	ScanContext,
	ScanResults
} from '../../core/types';
import type { LinkCheckResult } from '../link-checker/types';
import { SCANNER_VERSION } from '../version';
import { evaluateSitemapSEOForOrigins } from './origin-audit';
import type { ScannedPageSitemapRecord, SitemapPageContext } from './types';

function extractHeaderCanonical(linkHeader: string | undefined): string | null {
	if (!linkHeader) {
		return null;
	}
	for (const entry of linkHeader.split(/,(?=\s*<)/)) {
		const urlMatch = /<([^>]+)>/.exec(entry);
		if (!urlMatch?.[1]) {
			continue;
		}
		const paramsPart = entry.slice(urlMatch.index + urlMatch[0].length);
		const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(paramsPart);
		const rels = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '')
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		if (rels.includes('canonical')) {
			return urlMatch[1].trim();
		}
	}
	return null;
}

function hasNoindexDirective(values: string[]): boolean {
	return values.some((raw) =>
		raw
			.toLowerCase()
			.split(/[,\s;]+/)
			.some((tok) => tok === 'noindex' || tok === 'none')
	);
}

async function extractPageSitemapRecord(
	page: Page,
	pageId: string,
	pageUrl: string,
	navigationResponse?: NavigationResponseInfo
): Promise<ScannedPageSitemapRecord> {
	const dom = await page.evaluate(() => {
		let canonicalUrl: string | null = null;
		for (const el of document.querySelectorAll('head link[rel]')) {
			const rels = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
			if (rels.includes('canonical')) {
				const href = (el.getAttribute('href') ?? '').trim();
				if (href) {
					canonicalUrl = href;
					break;
				}
			}
		}

		const metaRobots: string[] = [];
		for (const el of document.querySelectorAll('meta[name="robots" i], meta[name="googlebot" i]')) {
			const content = (el.getAttribute('content') ?? '').trim();
			if (content) {
				metaRobots.push(content);
			}
		}

		const visibleImages = new Set<string>();
		for (const img of document.querySelectorAll('img')) {
			const style = window.getComputedStyle(img);
			if (style.display === 'none' || style.visibility === 'hidden' || img.hasAttribute('hidden')) {
				continue;
			}
			const src = (img.currentSrc || img.src || '').trim();
			if (/^https?:\/\//i.test(src)) {
				visibleImages.add(src);
			}
		}

		return {
			canonicalUrl,
			metaRobots,
			visibleImageUrls: Array.from(visibleImages).slice(0, 50)
		};
	});

	const rawHeaders = navigationResponse?.headers ?? {};
	const lowerHeaders: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawHeaders)) {
		const lower = k.toLowerCase();
		lowerHeaders[lower] = lower in lowerHeaders ? `${lowerHeaders[lower]}, ${v}` : v;
	}

	const headerCanonical = extractHeaderCanonical(lowerHeaders.link);
	const xRobotsTag = lowerHeaders['x-robots-tag'];
	const allRobotSignals = [...dom.metaRobots, ...(xRobotsTag ? [xRobotsTag] : [])];

	const liveUrl = page.url();
	return {
		pageId,
		url: pageUrl,
		finalUrl: /^https?:\/\//i.test(liveUrl) ? liveUrl : pageUrl,
		canonicalUrl: dom.canonicalUrl ?? headerCanonical,
		...(navigationResponse?.status !== undefined ? { statusCode: navigationResponse.status } : {}),
		redirectChain: navigationResponse?.redirectChain ?? [],
		isNoindex: hasNoindexDirective(allRobotSignals),
		visibleImageUrls: dom.visibleImageUrls
	};
}

export interface SitemapSEOScanPageOptions {
	skipSettle?: boolean;
}

export class SitemapSEOScanner extends ScannerBase {
	readonly metadata = {
		name: 'sitemap-seo',
		version: SCANNER_VERSION,
		description: 'XML sitemap, sitemap index, URL health, and Google Image Sitemap scanner'
	};

	private readonly pageRecordsById = new Map<string, ScannedPageSitemapRecord>();
	private sharedLinkCache: Map<string, Promise<LinkCheckResult>> | undefined;

	setSharedLinkCache(cache: Map<string, Promise<LinkCheckResult>>): void {
		this.sharedLinkCache = cache;
	}

	resetState(): void {
		this.pageRecordsById.clear();
	}

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.pageRecordsById.clear();
	}

	async scanPage(
		context: ScanContext,
		scanOptions?: SitemapSEOScanPageOptions
	): Promise<PageScanResult> {
		const { page, pageEntry, logger } = context;
		const startTime = Date.now();

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}

			const record = await extractPageSitemapRecord(
				page,
				pageEntry.id,
				pageEntry.url,
				context.navigationResponse
			);
			this.pageRecordsById.set(pageEntry.id, record);

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: true,
				finalUrl: record.finalUrl,
				rules: [],
				issues: [],
				durationMs: Date.now() - startTime,
				startedAt: new Date(startTime).toISOString(),
				finishedAt: new Date().toISOString()
			};
		} catch (error) {
			logger.error('Sitemap SEO page extraction failed', {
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

	async finalizePageResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<PageScanResult[]> {
		const contexts: SitemapPageContext[] = [];
		for (const pageResult of pageResults) {
			const record = this.pageRecordsById.get(pageResult.pageId);
			if (record) {
				contexts.push({ pageResult, record });
			}
		}

		if (contexts.length > 0) {
			const targetValidationPolicy = buildTargetValidationPolicy(provenance);
			await evaluateSitemapSEOForOrigins({
				provenance,
				pages: contexts,
				scannerName: this.metadata.name,
				targetValidationPolicy,
				...(this.sharedLinkCache ? { sharedLinkCache: this.sharedLinkCache } : {})
			});
		}

		const redact = createLiteralRedactor(provenance);
		return pageResults.map((result) => {
			if (result.rules) {
				result.rules = boundRuleEvaluations(result.rules);
			}
			return redactPageScanResult(result, redact);
		});
	}

	protected override async buildResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<ScanResults> {
		const finalized = await this.finalizePageResults(provenance, pageResults);
		return super.buildResults(provenance, finalized);
	}
}
