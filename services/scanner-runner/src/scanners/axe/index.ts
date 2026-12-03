import { axeRuleEvaluations } from '../../core/rule-evaluations';
import type { Page } from 'playwright';

import AxeBuilder from '@axe-core/playwright';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
	type Issue,
	type PageScanResult,
	type ScanContext,
	ScannerBase,
	type ScannerMetadata
} from '../../core';
import { waitForPageSettled } from '../../core/page-settle';
import {
	extractContextSnippet,
	extractContextSnippetsBatch
} from '../../screenshots/axe/context-snippet';
import {
	AxeScreenshotService,
	type PageOverviewViolation
} from '../../screenshots/axe-screenshot-service';
import { SCANNER_VERSION } from '../version';
import {
	getReportableIncompleteResults,
	mapIncompleteNodeToIssue,
	mapViolationToIssue
} from './issue-mapper';
import {
	DEFAULT_DYNAMIC_CONTENT_WAIT_MS,
	LOADING_INDICATOR_WAIT_MS,
	parseAxeOptions,
	SCRIPTLESS_FRAME_SELECTOR,
	withTimeoutFallback,
	type AxeOptions
} from './options';
import type { AxeNode, AxeViolationResult } from './types';

export type { AxeOptions } from './options';

export interface AxeScanPageOptions {
	skipSettle?: boolean;
	skipScreenshots?: boolean;
}

export class AxeScanner extends ScannerBase {
	readonly metadata: ScannerMetadata = {
		name: 'axe',
		version: SCANNER_VERSION,
		description: 'Accessibility scanner powered by axe-core'
	};

	private screenshotService: AxeScreenshotService;
	private options: AxeOptions = {
		dynamicContentWaitMs: DEFAULT_DYNAMIC_CONTENT_WAIT_MS
	};

	constructor() {
		super();
		this.screenshotService = new AxeScreenshotService();
	}

	configureOptions(rawOptions?: Record<string, unknown>): void {
		this.options = parseAxeOptions(rawOptions);
	}

	protected override async initialize(): Promise<void> {
		await super.initialize();
		this.configureOptions(this.config.options);
		this.logger.info('Axe options', {
			dynamicContentWaitMs: this.options.dynamicContentWaitMs,
			disabledRules: this.options.disabledRules,
			runOnlyTags: this.options.runOnlyTags
		});
	}

	/**
	 * Route-change loading bars (`role="progressbar"` without `aria-valuenow` or
	 * `aria-busy="true"`) linger for a few hundred milliseconds while they fade out.
	 * Static determinate progress meters (`[role="progressbar"][aria-valuenow]`)
	 * are real page content and do not trigger the 3,000ms wait.
	 */
	private async waitForLoadingIndicators(page: ScanContext['page']): Promise<void> {
		await page
			.waitForFunction(
				() =>
					Array.from(
						document.querySelectorAll(
							'[role="progressbar"]:not([aria-valuenow]), [aria-busy="true"]'
						)
					).every((el) => {
						const style = getComputedStyle(el);
						return (
							style.display === 'none' ||
							style.visibility === 'hidden' ||
							Number(style.opacity) === 0
						);
					}),
				undefined,
				{ timeout: LOADING_INDICATOR_WAIT_MS }
			)
			.catch(() => undefined);
	}

	async scanPage(
		context: ScanContext,
		scanOptions?: AxeScanPageOptions
	): Promise<{ result: PageScanResult; overviewViolations: PageOverviewViolation[] }['result']> {
		const { result } = await this.scanPageWithViolations(context, scanOptions);
		return result;
	}

	async scanPageWithViolations(
		context: ScanContext,
		scanOptions?: AxeScanPageOptions
	): Promise<{ result: PageScanResult; overviewViolations: PageOverviewViolation[] }> {
		const { page, pageEntry, resultsDir, logger } = context;
		const startedAt = new Date().toISOString();
		const hrStart = process.hrtime.bigint();

		try {
			if (!scanOptions?.skipSettle) {
				await waitForPageSettled(page);
			}

			const waitMs = this.options.dynamicContentWaitMs ?? DEFAULT_DYNAMIC_CONTENT_WAIT_MS;
			if (waitMs > 0) {
				await page.waitForTimeout(waitMs);
			}

			await this.waitForLoadingIndicators(page);

			logger.debug('Running axe-core analysis', {
				url: pageEntry.url,
				dynamicContentWaitMs: waitMs
			});

			let axe = new AxeBuilder({ page }).exclude(SCRIPTLESS_FRAME_SELECTOR);

			if (this.options.disabledRules && this.options.disabledRules.length > 0) {
				axe = axe.disableRules(this.options.disabledRules);
			}

			if (this.options.runOnlyTags && this.options.runOnlyTags.length > 0) {
				axe = axe.withTags(this.options.runOnlyTags);
			}

			const axeResults = await axe.analyze();

			logger.info('Axe analysis complete', {
				url: pageEntry.url,
				violations: axeResults.violations.length,
				passes: axeResults.passes.length,
				incomplete: axeResults.incomplete.length,
				inapplicable: axeResults.inapplicable.length
			});

			if (axeResults.violations.length > 0) {
				logger.info('Axe violations found', {
					violationIds: axeResults.violations.map((v) => ({
						id: v.id,
						impact: v.impact,
						nodes: v.nodes.length
					}))
				});
			}

			const violations = axeResults.violations as AxeViolationResult[];
			const reportableIncompleteResults = getReportableIncompleteResults(
				axeResults.incomplete as AxeViolationResult[]
			);

			const issues: Issue[] = [];
			const ENRICHMENT_TIMEOUT = 5_000;

			const enrichedViolations = await withTimeoutFallback(
				this.enrichViolationGroupsWithContext(page, violations),
				ENRICHMENT_TIMEOUT,
				() => violations.map((v) => [...(v.nodes ?? [])])
			);

			for (const [idx, violation] of violations.entries()) {
				const enrichedNodes = enrichedViolations[idx] ?? violation.nodes ?? [];
				issues.push(mapViolationToIssue(violation, enrichedNodes, this.metadata.name));
			}

			const incompleteIssues = await this.mapIncompleteResultsToIssues(
				page,
				reportableIncompleteResults
			);
			if (incompleteIssues.length > 0) {
				logger.info('Axe incomplete results promoted to review issues', {
					issueCount: incompleteIssues.length,
					ruleIds: [...new Set(incompleteIssues.map((issue) => issue.id))]
				});
				issues.push(...incompleteIssues);
			}

			const pageOverviewViolations: PageOverviewViolation[] = [
				...violations,
				...reportableIncompleteResults.flatMap((v) => {
					const nodes = v.nodes ?? [];
					if (nodes.length <= 1) {
						return [
							{
								id: v.id ?? 'unknown',
								...(v.impact !== undefined ? { impact: v.impact } : {}),
								...(v.nodes !== undefined ? { nodes: v.nodes } : {})
							}
						];
					}
					return nodes.map((node) => ({
						id: v.id ?? 'unknown',
						...(v.impact !== undefined ? { impact: v.impact } : {}),
						nodes: [node]
					}));
				})
			].map((v) => ({
				id: v.id ?? 'unknown',
				...(v.impact !== undefined ? { impact: v.impact } : {}),
				...(v.nodes !== undefined ? { nodes: v.nodes } : {})
			}));

			let pageOverview = null;
			if (!scanOptions?.skipScreenshots) {
				await mkdir(resultsDir, { recursive: true });
				const screenshotsDir = join(resultsDir, 'screenshots');
				await mkdir(screenshotsDir, { recursive: true });
				pageOverview = await this.screenshotService.capturePageOverview(
					page,
					pageOverviewViolations,
					screenshotsDir,
					pageEntry.id,
					{ scannerId: this.metadata.name }
				);
			}

			const finishedAt = new Date().toISOString();
			const durationNs = process.hrtime.bigint() - hrStart;
			const durationMs = Number(durationNs) / 1e6;

			return {
				overviewViolations: pageOverviewViolations,
				result: {
					pageId: pageEntry.id,
					finalUrl: page.url(),
					rules: axeRuleEvaluations(axeResults, pageEntry.id),
					url: pageEntry.url,
					path: pageEntry.path,
					success: true,
					issues,
					durationMs: Math.round(durationMs * 100) / 100,
					startedAt,
					finishedAt,
					artifacts: pageOverview ? [pageOverview.screenshotPath] : [],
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
				}
			};
		} catch (error) {
			const finishedAt = new Date().toISOString();
			const durationNs = process.hrtime.bigint() - hrStart;
			const durationMs = Number(durationNs) / 1e6;

			return {
				overviewViolations: [],
				result: {
					pageId: pageEntry.id,
					url: pageEntry.url,
					path: pageEntry.path,
					success: false,
					issues: [],
					durationMs: Math.round(durationMs * 100) / 100,
					startedAt,
					finishedAt,
					error: error instanceof Error ? error.message : String(error)
				}
			};
		}
	}

	private async mapIncompleteResultsToIssues(
		page: Page,
		incompleteResults: AxeViolationResult[]
	): Promise<Issue[]> {
		if (incompleteResults.length === 0) {
			return [];
		}
		const ENRICHMENT_TIMEOUT = 5_000;
		const enrichedGroups = await withTimeoutFallback(
			this.enrichViolationGroupsWithContext(page, incompleteResults),
			ENRICHMENT_TIMEOUT,
			() => incompleteResults.map((r) => [...(r.nodes ?? [])])
		);

		const issues: Issue[] = [];
		for (const [groupIdx, result] of incompleteResults.entries()) {
			const nodes = result.nodes ?? [];
			const enrichedNodes = enrichedGroups[groupIdx] ?? nodes;
			nodes.forEach((node, index) => {
				issues.push(
					mapIncompleteNodeToIssue(result, enrichedNodes[index] ?? node, index, this.metadata.name)
				);
			});
		}

		return issues;
	}

	/**
	 * Batch DOM snippet extraction across all violation groups in a single `page.evaluate`
	 * for top-level CSS targets (`target.length === 1`), falling back to `extractContextSnippet`
	 * only for multi-frame/shadow targets (`target.length > 1`).
	 */
	private async enrichViolationGroupsWithContext(
		page: Page,
		groups: AxeViolationResult[]
	): Promise<AxeNode[][]> {
		const batchSelectors: string[] = [];
		const batchRefs: { groupIdx: number; nodeIdx: number }[] = [];
		const fallbackTasks: { groupIdx: number; nodeIdx: number; selector: string }[] = [];

		const output: AxeNode[][] = groups.map((group, groupIdx) => {
			const nodes = group.nodes ?? [];
			const firstFive = nodes.slice(0, 5).map((node, nodeIdx) => {
				const target = node.target;
				const selector = target?.[0];
				if (selector) {
					if (target.length === 1) {
						batchSelectors.push(selector);
						batchRefs.push({ groupIdx, nodeIdx });
					} else {
						fallbackTasks.push({ groupIdx, nodeIdx, selector });
					}
				}
				return { ...node };
			});
			const remainder = nodes.slice(5).map((node) => (node.target ? { target: node.target } : {}));
			return [...firstFive, ...remainder];
		});

		if (batchSelectors.length > 0) {
			const batchResults = await extractContextSnippetsBatch(page, batchSelectors);
			for (const [i, ref] of batchRefs.entries()) {
				const snippet = batchResults[i];
				const targetNode = output[ref.groupIdx]?.[ref.nodeIdx];
				if (snippet && targetNode) {
					targetNode.contextHtml = snippet.contextHtml;
					targetNode.ancestorPath = snippet.ancestorPath;
				}
			}
		}

		for (const task of fallbackTasks) {
			try {
				const snippet = await extractContextSnippet(page, task.selector);
				const targetNode = output[task.groupIdx]?.[task.nodeIdx];
				if (snippet && targetNode) {
					targetNode.contextHtml = snippet.contextHtml;
					targetNode.ancestorPath = snippet.ancestorPath;
				}
			} catch {
				// Keep original node on context failure
			}
		}

		return output;
	}
}
