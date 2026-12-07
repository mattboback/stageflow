/**
 * Rich Results & Schema.org Scanner (`schema-seo`)
 *
 * Validates JSON-LD structured data against Google Rich Results and Schema.org
 * rules for LocalBusiness, Service, FAQPage, BreadcrumbList, ImageObject,
 * Product, Article, E.164 phone numbers, sameAs profiles, and cross-page @id graphs.
 */

import { occurrenceFingerprint } from '../../core/finding-identity';
import { createLiteralRedactor, redactPageScanResult } from '../../core/page-iterator-redaction';
import { waitForPageSettled } from '../../core/page-settle';
import { boundRuleEvaluations } from '../../core/rule-evaluations';
import { ScannerBase } from '../../core/scanner-base';
import type { Issue, PageScanResult, Provenance, ScanContext, ScanResults } from '../../core/types';
import { SCANNER_VERSION } from '../version';
import { BUSINESS_SCHEMA_CHECKS } from './checks-business';
import { RICH_RESULT_SCHEMA_CHECKS } from './checks-rich-results';
import { extractPageSchemaData } from './extract';
import { evaluateCrossPageSchemaChecks, type SchemaPageContext } from './post-page';
import type { PageSchemaData, SchemaCheck } from './types';

const ALL_SCHEMA_CHECKS: readonly SchemaCheck[] = [
	...BUSINESS_SCHEMA_CHECKS,
	...RICH_RESULT_SCHEMA_CHECKS
];

export interface SchemaSEOScanPageOptions {
	skipSettle?: boolean;
}

export class SchemaSEOScanner extends ScannerBase {
	readonly metadata = {
		name: 'schema-seo',
		version: SCANNER_VERSION,
		description: 'Rich Results and Schema.org JSON-LD structured data scanner'
	};

	private readonly pageSchemaDataById = new Map<string, PageSchemaData>();

	resetState(): void {
		this.pageSchemaDataById.clear();
	}

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.pageSchemaDataById.clear();
	}

	async scanPage(
		context: ScanContext,
		scanOptions?: SchemaSEOScanPageOptions
	): Promise<PageScanResult> {
		const { page, pageEntry, logger } = context;
		const startTime = Date.now();
		const issues: Issue[] = [];
		const rules: NonNullable<PageScanResult['rules']> = [];

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}

			const schemaData = await extractPageSchemaData(page, pageEntry.url);
			this.pageSchemaDataById.set(pageEntry.id, schemaData);

			for (const check of ALL_SCHEMA_CHECKS) {
				const ruleId = `${this.metadata.name}-${check.id}`;
				try {
					const result = check.check(schemaData);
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
							helpUrl: check.helpUrl,
							howToFix: check.howToFix,
							...(result.remediation !== undefined ? { remediation: result.remediation } : {}),
							...(Object.keys(metadata).length > 0 ? { metadata } : {})
						});
					}
				} catch (err) {
					rules.push({ ruleId, outcome: 'error' });
					logger.warn(`Schema SEO check failed: ${check.id}`, {
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}

			logger.info('Schema SEO scan complete', {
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
			logger.error('Schema SEO scan failed', {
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
		const contexts: SchemaPageContext[] = [];
		for (const pageResult of pageResults) {
			const schemaData = this.pageSchemaDataById.get(pageResult.pageId);
			if (schemaData) {
				contexts.push({ pageResult, schemaData });
			}
		}

		if (contexts.length > 0) {
			evaluateCrossPageSchemaChecks(contexts, this.metadata.name);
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
