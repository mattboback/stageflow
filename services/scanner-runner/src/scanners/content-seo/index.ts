/**
 * Content & Link Graph SEO Scanner (`content-seo`)
 *
 * Audits editorial main-content depth (stripping navigation, header, footer,
 * sidebar, and form chrome), image weight/format/responsive srcset/SEO naming,
 * near-duplicate doorway pages (4-word shingle Jaccard similarity), keyword
 * cannibalization across non-home pages, internal link BFS crawl depth,
 * chrome-only commercial page orphans, and cross-page E-E-A-T trust & NAP
 * consistency.
 */

import { occurrenceFingerprint } from '../../core/finding-identity';
import { createLiteralRedactor, redactPageScanResult } from '../../core/page-iterator-redaction';
import { waitForPageSettled } from '../../core/page-settle';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
import { ScannerBase } from '../../core/scanner-base';
import type { Issue, PageScanResult, Provenance, ScanContext, ScanResults } from '../../core/types';
import type { LinkCheckResult } from '../link-checker/types';
import { SCANNER_VERSION } from '../version';
import { CONTENT_SEO_CHECKS } from './checks';
import { evaluateCrossPageContentSEOChecks, type ContentSEOPageContext } from './cross-page';
import { extractContentSEOData } from './extract';
import type { PageContentSEOData } from './types';

export interface ContentSEOScanPageOptions {
	skipSettle?: boolean;
}

export class ContentSEOScanner extends ScannerBase {
	readonly metadata = {
		name: 'content-seo',
		version: SCANNER_VERSION,
		description:
			'Editorial content depth, image weight/format, doorway duplication, keyword cannibalization, crawl depth, chrome-only commercial orphans, and cross-page E-E-A-T / NAP consistency scanner'
	};

	private readonly pageContentDataById = new Map<string, PageContentSEOData>();

	setSharedLinkCache(_cache: Map<string, Promise<LinkCheckResult>>): void {
		// Hook provided for DomSuiteRunner compatibility across SEO suite scanners.
	}

	resetState(): void {
		this.pageContentDataById.clear();
	}

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.pageContentDataById.clear();
	}

	async scanPage(
		context: ScanContext,
		scanOptions?: ContentSEOScanPageOptions
	): Promise<PageScanResult> {
		const { page, pageEntry, logger } = context;
		const startTime = Date.now();
		const issues: Issue[] = [];
		const rules: NonNullable<PageScanResult['rules']> = [];

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}

			const contentData = await extractContentSEOData(page, pageEntry.url, {
				...(context.navigationResponse !== undefined
					? { navigationResponse: context.navigationResponse }
					: {})
			});
			this.pageContentDataById.set(pageEntry.id, contentData);

			for (const check of CONTENT_SEO_CHECKS) {
				const ruleId = `${this.metadata.name}-${check.id}`;
				try {
					const result = check.check(contentData);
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
							howToFix: check.howToFix,
							...(result.remediation !== undefined ? { remediation: result.remediation } : {}),
							...(Object.keys(metadata).length > 0 ? { metadata } : {})
						});
					}
				} catch (err) {
					rules.push({ ruleId, outcome: 'error' });
					logger.warn(`Content SEO check failed: ${check.id}`, {
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}

			logger.info('Content SEO scan complete', {
				url: pageEntry.url,
				issues: issues.length
			});

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: true,
				finalUrl: /^https?:\/\//i.test(page.url()) ? page.url() : pageEntry.url,
				rules,
				issues,
				durationMs: Date.now() - startTime,
				startedAt: new Date(startTime).toISOString(),
				finishedAt: new Date().toISOString()
			};
		} catch (error) {
			logger.error('Content SEO scan failed', {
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

	finalizePageResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<PageScanResult[]> {
		const contexts: ContentSEOPageContext[] = [];
		for (const pageResult of pageResults) {
			const contentData = this.pageContentDataById.get(pageResult.pageId);
			if (contentData) {
				contexts.push({ pageResult, contentData });
			}
		}

		if (contexts.length > 0) {
			evaluateCrossPageContentSEOChecks({
				provenance,
				pages: contexts,
				scannerName: this.metadata.name
			});
		}

		const redact = createLiteralRedactor(provenance);
		return Promise.resolve(
			pageResults.map((result) => {
				if (result.rules) {
					result.rules = boundRuleEvaluations(result.rules);
				}
				return redactPageScanResult(result, redact);
			})
		);
	}

	protected override async buildResults(
		provenance: Provenance,
		pageResults: PageScanResult[]
	): Promise<ScanResults> {
		const finalized = await this.finalizePageResults(provenance, pageResults);
		return super.buildResults(provenance, finalized);
	}
}
