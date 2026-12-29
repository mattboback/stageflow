/**
 * SEO Scanner
 *
 * Analyzes pages for SEO best practices including meta tags, headings,
 * structured data, canonicals, indexing, hreflang, cross-page signals, and crawler files.
 */

import type { PageSEOSnapshot } from '@stageflow/contracts-report';
import { occurrenceFingerprint } from '../../core/finding-identity';
import { createLiteralRedactor, redactPageScanResult } from '../../core/page-iterator-redaction';
import { waitForPageSettled } from '../../core/page-settle';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
import { ScannerBase } from '../../core/scanner-base';
import { buildTargetValidationPolicy } from '../../core/target-validation';
import type {
	Issue,
	PageScanResult,
	Provenance,
	ProvenanceMode,
	ScanContext,
	ScanResults
} from '../../core/types';
import type { LinkCheckResult } from '../link-checker/types';
import { SCANNER_VERSION } from '../version';
import { isPageNoindex } from './checks/indexing';
import { SEO_CHECKS } from './checks';
import { evaluateOriginCrawlerFiles } from './checks/crawler-files';
import {
	attachRestrictedLinkEvidence,
	evaluateCrossPageSEOChecks,
	evaluatePostPageSEOProbes,
	type CrossPagePageContext
} from './checks/cross-page';
import { extractSEOData } from './extract';
import { SEO_FIXES } from './fix-guidance';
import { extractStructuredDataTypes } from './remediation';
import type { FetchedBoundedResource } from './shared/crawler-http';
import type { PageSEOData } from './types';

function buildPageSEOSnapshot(seoData: PageSEOData): PageSEOSnapshot {
	const googlebotNoindex = isPageNoindex(seoData);
	const bingbotNoindex = isPageNoindex(seoData, 'bingbot');
	const internalLinks = seoData.links.filter((l) => l.isInternal).length;
	const externalLinks = seoData.links.length - internalLinks;
	const structuredDataTypes = extractStructuredDataTypes(seoData.structuredData);
	const effectiveRobots = seoData.robots ?? seoData.xRobotsTag ?? undefined;

	return {
		...(seoData.statusCode && seoData.statusCode >= 100 && seoData.statusCode <= 599
			? { statusCode: seoData.statusCode }
			: {}),
		...(seoData.hasNavigationHeaders || googlebotNoindex ? { googlebotNoindex } : {}),
		...(seoData.hasNavigationHeaders || bingbotNoindex ? { bingbotNoindex } : {}),
		...(!seoData.hasNavigationHeaders
			? { coverageNotes: ['Navigation headers were unavailable.'] }
			: {}),
		...(seoData.title ? { title: seoData.title } : {}),
		...(seoData.description ? { description: seoData.description } : {}),
		...(seoData.canonical ? { canonical: seoData.canonical } : {}),
		...(effectiveRobots ? { robots: effectiveRobots } : {}),
		...(seoData.language ? { language: seoData.language } : {}),
		wordCount: seoData.wordCount,
		ogTags: seoData.ogTags,
		twitterTags: seoData.twitterTags,
		headings: seoData.headings.slice(0, 50).map((h) => ({ level: h.level, text: h.text })),
		structuredDataTypes,
		internalLinks,
		externalLinks
	};
}

export interface SEOScanPageOptions {
	skipSettle?: boolean;
}

export class SEOScanner extends ScannerBase {
	readonly metadata = {
		name: 'seo',
		version: SCANNER_VERSION,
		description: 'SEO best practices analysis'
	};

	private readonly pageSEODataById = new Map<string, PageSEOData>();
	private provenanceMode: ProvenanceMode | undefined;
	private sharedLinkCache: Map<string, Promise<LinkCheckResult>> | undefined;
	private sharedCrawlerFileCache: Map<string, Promise<FetchedBoundedResource>> | undefined;

	setSharedLinkCache(cache: Map<string, Promise<LinkCheckResult>>): void {
		this.sharedLinkCache = cache;
	}

	setSharedCrawlerFileCache(cache: Map<string, Promise<FetchedBoundedResource>>): void {
		this.sharedCrawlerFileCache = cache;
	}

	resetState(): void {
		this.pageSEODataById.clear();
	}

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.provenanceMode = provenance.mode;
		this.pageSEODataById.clear();
	}

	async scanPage(context: ScanContext, scanOptions?: SEOScanPageOptions): Promise<PageScanResult> {
		const { page, pageEntry, logger } = context;
		const startTime = Date.now();
		const issues: Issue[] = [];
		const rules: NonNullable<PageScanResult['rules']> = [];
		const effectiveMode = context.provenanceMode ?? this.provenanceMode;

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}
			const seoData = await extractSEOData(page, pageEntry.url, {
				...(context.navigationResponse !== undefined
					? { navigationResponse: context.navigationResponse }
					: {}),
				...(effectiveMode !== undefined ? { provenanceMode: effectiveMode } : {})
			});
			this.pageSEODataById.set(pageEntry.id, seoData);

			for (const check of SEO_CHECKS) {
				const ruleId = `${this.metadata.name}-${check.id}`;
				try {
					const result = check.check(seoData);
					const nodes = result?.nodes ?? [];
					rules.push({
						ruleId,
						outcome: result ? (result.passed ? 'pass' : 'fail') : 'inapplicable',
						...(result && !result.passed && nodes.length > 0
							? {
									subjectIds: nodes
										.slice(0, 32)
										.map((n) =>
											occurrenceFingerprint(this.metadata.name, ruleId, pageEntry.id, n.target)
										)
								}
							: {})
					});
					if (result && !result.passed) {
						const metadata: Record<string, unknown> = {
							...(result.details ?? {}),
							...(nodes.length > 0
								? {
										nodes,
										nodeCount: nodes.length
									}
								: {})
						};
						issues.push({
							id: ruleId,
							scanner: this.metadata.name,
							severity: check.severity,
							category: check.category,
							scope: result.scope ?? (nodes.length > 0 ? 'element' : 'page'),
							title: check.title,
							description: result.message,
							...(check.helpUrl !== undefined ? { helpUrl: check.helpUrl } : {}),
							...(SEO_FIXES[check.id] ? { howToFix: SEO_FIXES[check.id] } : {}),
							...(result.remediation !== undefined ? { remediation: result.remediation } : {}),
							...(Object.keys(metadata).length > 0 ? { metadata } : {})
						});
					}
				} catch (err) {
					rules.push({ ruleId, outcome: 'error' });
					logger.warn(`SEO check failed: ${check.id}`, {
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}

			logger.info('SEO scan complete', {
				url: pageEntry.url,
				issues: issues.length
			});

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: true,
				finalUrl: page.url(),
				seo: buildPageSEOSnapshot(seoData),
				rules,
				issues,
				durationMs: Date.now() - startTime,
				startedAt: new Date(startTime).toISOString(),
				finishedAt: new Date().toISOString()
			};
		} catch (error) {
			logger.error('SEO scan failed', {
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

	/**
	 * Runs cross-page SEO checks, canonical/social HTTP probes, and origin-level
	 * crawler-file checks (`robots.txt`, `sitemap.xml`, `llms.txt`, AI crawlers)
	 * across all completed page results, applying literal redaction.
	 */
	async finalizePageResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<PageScanResult[]> {
		const contexts: CrossPagePageContext[] = [];
		for (const pageResult of pageResults) {
			const seoData = this.pageSEODataById.get(pageResult.pageId);
			if (seoData) {
				contexts.push({ pageResult, seoData });
			}
		}

		if (contexts.length > 0) {
			const targetValidationPolicy = buildTargetValidationPolicy(provenance);
			evaluateCrossPageSEOChecks({
				provenance,
				pages: contexts,
				scannerName: this.metadata.name
			});

			await Promise.all([
				evaluatePostPageSEOProbes({
					provenance,
					pages: contexts,
					scannerName: this.metadata.name,
					targetValidationPolicy,
					...(this.sharedLinkCache ? { sharedLinkCache: this.sharedLinkCache } : {})
				}),
				evaluateOriginCrawlerFiles({
					provenance,
					pages: contexts,
					scannerName: this.metadata.name,
					targetValidationPolicy,
					...(this.sharedCrawlerFileCache
						? { sharedCrawlerFileCache: this.sharedCrawlerFileCache }
						: {})
				})
			]);
			attachRestrictedLinkEvidence(contexts, this.metadata.name);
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
		const finalizedPages = await this.finalizePageResults(provenance, pageResults);
		return super.buildResults(provenance, finalizedPages);
	}
}
