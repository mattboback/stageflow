/**
 * Local & Marketing SEO Scanner (`marketing-seo`)
 *
 * Audits local business and marketing pages for real Google SERP pixel
 * truncation (via browser Canvas 2D font metrics), NAP & clickable tel:/CTA
 * conversion paths, duplicate social card images across landing pages,
 * URL/Title/H1/intro topic & geo alignment, hero LCP/CLS image attributes,
 * and contextual in-body internal linking.
 */

import { occurrenceFingerprint } from '../../core/finding-identity';
import { createLiteralRedactor, redactPageScanResult } from '../../core/page-iterator-redaction';
import { waitForPageSettled } from '../../core/page-settle';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
import { ScannerBase } from '../../core/scanner-base';
import type { Issue, PageScanResult, Provenance, ScanContext, ScanResults } from '../../core/types';
import { SCANNER_VERSION } from '../version';
import { MARKETING_SEO_CHECKS } from './checks';
import { evaluateCrossPageMarketingChecks, type MarketingPageContext } from './cross-page';
import { extractMarketingSEOData } from './extract';
import type { PageMarketingSEOData } from './types';

export interface MarketingSEOScanPageOptions {
	skipSettle?: boolean;
}

export class MarketingSEOScanner extends ScannerBase {
	readonly metadata = {
		name: 'marketing-seo',
		version: SCANNER_VERSION,
		description: 'Local business, SERP pixel width, conversion CTA, and marketing SEO scanner'
	};

	private readonly pageMarketingDataById = new Map<string, PageMarketingSEOData>();

	resetState(): void {
		this.pageMarketingDataById.clear();
	}

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.pageMarketingDataById.clear();
	}

	async scanPage(
		context: ScanContext,
		scanOptions?: MarketingSEOScanPageOptions
	): Promise<PageScanResult> {
		const { page, pageEntry, logger } = context;
		const startTime = Date.now();
		const issues: Issue[] = [];
		const rules: NonNullable<PageScanResult['rules']> = [];

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}

			const marketingData = await extractMarketingSEOData(page, pageEntry.url, {
				...(context.navigationResponse !== undefined
					? { navigationResponse: context.navigationResponse }
					: {})
			});
			this.pageMarketingDataById.set(pageEntry.id, marketingData);

			for (const check of MARKETING_SEO_CHECKS) {
				const ruleId = `${this.metadata.name}-${check.id}`;
				try {
					const result = check.check(marketingData);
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
					logger.warn(`Marketing SEO check failed: ${check.id}`, {
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}

			logger.info('Marketing SEO scan complete', {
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
			logger.error('Marketing SEO scan failed', {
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
		const contexts: MarketingPageContext[] = [];
		for (const pageResult of pageResults) {
			const marketingData = this.pageMarketingDataById.get(pageResult.pageId);
			if (marketingData) {
				contexts.push({ pageResult, marketingData });
			}
		}

		if (contexts.length > 0) {
			evaluateCrossPageMarketingChecks(contexts, this.metadata.name);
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
