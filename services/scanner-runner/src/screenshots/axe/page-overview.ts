import type { Page } from 'playwright';

import { issueFingerprint } from '../../core/finding-identity';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

import type { IssueSeverity } from '../../core/types';
import type {
	AxeScreenshotConfig,
	PageOverviewElement,
	PageOverviewResult,
	PageOverviewViolation
} from './types';
import { normalizeSeverity } from '../../utils/severity';
import { loadPageOverviewConfig, type PageOverviewConfigInput } from './page-overview-config';
import {
	clampPercent,
	clipPageOverviewBounds,
	computeScreenshotScaleFactor,
	roundPercent,
	type BoundingBox
} from './page-overview-geometry';
import {
	expandScrollableContainersForOverview,
	preparePageForOverview,
	stabilizePageForScreenshot,
	waitForStablePaint,
	waitInPage
} from './page-preparation';

export { loadPageOverviewConfig } from './page-overview-config';
export type { PageOverviewConfigInput } from './page-overview-config';

export interface PageOverviewTarget {
	issueId: string;
	ruleId: string;
	severity: IssueSeverity;
	selector: string;
	nodeIndex: number;
}

export function collectPageOverviewTargets(
	violations: PageOverviewViolation[],
	maxElements: number,
	options?: { pageId?: string; scanner?: string }
): PageOverviewTarget[] {
	const { pageId = 'page', scanner = 'axe' } = options ?? {};
	const targets: PageOverviewTarget[] = [];
	if (violations.length === 0 || maxElements <= 0) {
		return targets;
	}

	const maxNodesPerViolation = 5;

	const locatedPerViolation = violations.map((violation) => {
		const ruleId = violation.id || 'unknown';
		const severity = normalizeSeverity(violation.impact, 'minor');
		const nodes = (violation.nodes ?? []).slice(0, maxNodesPerViolation);

		const firstTarget = (nodes[0]?.target ?? [])
			.map((t) => (typeof t === 'string' ? t.trim() : String(t).trim()))
			.filter((t) => t.length > 0);
		const primarySelector = firstTarget.length > 1 ? firstTarget.join(' ') : (firstTarget[0] ?? '');

		const issueId = issueFingerprint(scanner, ruleId, pageId, primarySelector);

		return nodes.flatMap((node, nodeIndex) => {
			const selector = (node.target ?? [])
				.map((t) => (typeof t === 'string' ? t.trim() : String(t).trim()))
				.find((t) => t.length > 0);

			return selector ? [{ issueId, ruleId, severity, selector, nodeIndex }] : [];
		});
	});

	for (let round = 0; round < maxNodesPerViolation; round++) {
		for (const located of locatedPerViolation) {
			const target = located[round];
			if (!target) {
				continue;
			}

			if (targets.length >= maxElements) {
				return targets;
			}

			targets.push(target);
		}
	}

	return targets;
}

async function fallbackLocatorBoundingBox(
	page: Page,
	selector: string
): Promise<BoundingBox | null> {
	if (typeof page.locator !== 'function') {
		return null;
	}
	try {
		return await page.locator(selector).first().boundingBox();
	} catch {
		return null;
	}
}

/**
 * Resolves CSS bounding boxes for all selectors in a single `page.evaluate`,
 * falling back to `page.locator(selector).first().boundingBox()` when a selector
 * uses a Playwright-specific engine or in mocked unit tests.
 */
export async function resolveElementBoundingBoxes(
	page: Page,
	selectors: string[]
): Promise<(BoundingBox | null)[]> {
	if (selectors.length === 0) {
		return [];
	}

	if (typeof page.evaluate === 'function') {
		try {
			const evaluated = await page.evaluate((selectorList: string[]) => {
				const scrollX = window.scrollX || 0;
				const scrollY = window.scrollY || 0;
				return selectorList.map((sel) => {
					try {
						const el = document.querySelector(sel);
						if (!el || el.getClientRects().length === 0) {
							return { status: 'missing' as const };
						}
						const rect = el.getBoundingClientRect();
						return {
							status: 'ok' as const,
							box: {
								x: rect.left + scrollX,
								y: rect.top + scrollY,
								width: rect.width,
								height: rect.height
							}
						};
					} catch {
						return { status: 'fallback' as const };
					}
				});
			}, selectors);

			if (Array.isArray(evaluated) && evaluated.length === selectors.length) {
				const boxes: (BoundingBox | null)[] = [];
				for (let i = 0; i < selectors.length; i++) {
					const entry = evaluated[i];
					const selector = selectors[i];
					if (!entry || !selector) {
						boxes.push(null);
					} else if (entry.status === 'ok') {
						boxes.push(entry.box);
					} else if (entry.status === 'fallback') {
						boxes.push(await fallbackLocatorBoundingBox(page, selector));
					} else {
						boxes.push(null);
					}
				}
				return boxes;
			}
		} catch {
			// Fall back to individual locator boundingBox calls below.
		}
	}

	const results: (BoundingBox | null)[] = [];
	for (const selector of selectors) {
		results.push(await fallbackLocatorBoundingBox(page, selector));
	}
	return results;
}

export function projectTargetsToOverviewElements(params: {
	targets: PageOverviewTarget[];
	boxes: (BoundingBox | null)[];
	cssWidth: number;
	captureHeight: number;
	screenshotWidth: number;
	screenshotHeight: number;
}): PageOverviewElement[] {
	const { targets, boxes, cssWidth, captureHeight, screenshotWidth, screenshotHeight } = params;
	const scaleX = computeScreenshotScaleFactor(screenshotWidth, cssWidth);
	const scaleY = computeScreenshotScaleFactor(screenshotHeight, captureHeight);
	const elementsWithBounds: PageOverviewElement[] = [];

	for (const [i, target] of targets.entries()) {
		const box = boxes[i] ?? null;

		if (!box || box.y > captureHeight) {
			continue;
		}

		const scaledBox = {
			x: box.x * scaleX,
			y: box.y * scaleY,
			width: box.width * scaleX,
			height: box.height * scaleY
		};

		const clippedBox = clipPageOverviewBounds(scaledBox, screenshotWidth, screenshotHeight);
		if (!clippedBox) {
			continue;
		}

		const xPercent = clampPercent((clippedBox.x / screenshotWidth) * 100);
		const yPercent = clampPercent((clippedBox.y / screenshotHeight) * 100);
		const widthPercent = clampPercent((clippedBox.width / screenshotWidth) * 100);
		const heightPercent = clampPercent((clippedBox.height / screenshotHeight) * 100);

		elementsWithBounds.push({
			issueId: target.issueId,
			ruleId: target.ruleId,
			severity: target.severity,
			selector: target.selector,
			nodeIndex: target.nodeIndex,
			xPercent: roundPercent(xPercent),
			yPercent: roundPercent(yPercent),
			widthPercent: roundPercent(widthPercent),
			heightPercent: roundPercent(heightPercent),
			x: Math.max(0, Math.round(clippedBox.x)),
			y: Math.max(0, Math.round(clippedBox.y)),
			width: Math.max(0, Math.round(clippedBox.width)),
			height: Math.max(0, Math.round(clippedBox.height))
		});
	}

	return elementsWithBounds;
}

/**
 * Computes lightweight percentage-based element bounds in a single `page.evaluate`
 * WITHOUT taking or encoding a full-page screenshot (used by secondary scanners when
 * `SCAN_HAS_AXE === 'true'` so their pins merge onto axe's screenshot).
 */
export async function captureLightweightPageOverview(
	page: Page,
	violations: PageOverviewViolation[],
	pageId: string,
	scannerId: string,
	maxElements = 50
): Promise<PageOverviewResult | null> {
	const targets = collectPageOverviewTargets(violations, maxElements, {
		pageId,
		scanner: scannerId
	});
	if (targets.length === 0 || typeof page.evaluate !== 'function') {
		return null;
	}

	try {
		const selectors = targets.map((t) => t.selector);
		const evaluated = (await page.evaluate((selectorList: string[]) => {
			const doc = document.documentElement;
			const body = document.body as HTMLElement | null;
			const width = Math.max(
				doc.scrollWidth,
				doc.clientWidth,
				body ? body.scrollWidth : 0,
				body ? body.clientWidth : 0
			);
			const height = Math.max(
				doc.scrollHeight,
				doc.clientHeight,
				body ? body.scrollHeight : 0,
				body ? body.clientHeight : 0
			);
			const scrollX = window.scrollX || 0;
			const scrollY = window.scrollY || 0;
			const boxes = selectorList.map((sel) => {
				try {
					const el = document.querySelector(sel);
					if (!el || el.getClientRects().length === 0) {
						return null;
					}
					const rect = el.getBoundingClientRect();
					return {
						x: rect.left + scrollX,
						y: rect.top + scrollY,
						width: rect.width,
						height: rect.height
					};
				} catch {
					return null;
				}
			});
			return { width, height, boxes };
		}, selectors)) as
			| {
					width?: number;
					height?: number;
					boxes?: ({ x: number; y: number; width: number; height: number } | null)[];
			  }
			| undefined;

		if (
			!evaluated ||
			typeof evaluated !== 'object' ||
			typeof evaluated.width !== 'number' ||
			typeof evaluated.height !== 'number' ||
			!Array.isArray(evaluated.boxes)
		) {
			return null;
		}

		const elements = projectTargetsToOverviewElements({
			targets,
			boxes: evaluated.boxes,
			cssWidth: evaluated.width,
			captureHeight: evaluated.height,
			screenshotWidth: evaluated.width,
			screenshotHeight: evaluated.height
		});

		if (elements.length === 0) {
			return null;
		}

		return {
			screenshotPath: '',
			screenshotFilename: '',
			pageWidth: evaluated.width,
			pageHeight: evaluated.height,
			elements
		};
	} catch {
		return null;
	}
}

export async function capturePageOverviewRaw(
	page: Page,
	violations: PageOverviewViolation[],
	resultsDir: string,
	pageId: string,
	scannerId: string,
	screenshotCfg: AxeScreenshotConfig,
	overviewCfg: PageOverviewConfigInput
): Promise<(PageOverviewResult & { buffer: Buffer }) | null> {
	const resolvedOverviewCfg = loadPageOverviewConfig(overviewCfg);
	if (!resolvedOverviewCfg.enabled || !screenshotCfg.screenshotsEnabled) {
		return null;
	}

	const elementTargets = collectPageOverviewTargets(violations, resolvedOverviewCfg.maxElements, {
		pageId,
		scanner: scannerId
	});

	if (!existsSync(resultsDir)) {
		mkdirSync(resultsDir, { recursive: true });
	}

	const ext = screenshotCfg.outputFormat === 'webp' ? '.webp' : '.png';
	const screenshotFilename = `page-overview-${pageId}${ext}`;
	const screenshotPath = join(resultsDir, screenshotFilename);

	try {
		// Step 1: Realize lazy/revealed page content before measurements and capture.
		await preparePageForOverview(page, resolvedOverviewCfg);
		await expandScrollableContainersForOverview(page);

		// Step 2: Stabilize moving parts without forcing reveal animations back to hidden states.
		await stabilizePageForScreenshot(page, resolvedOverviewCfg);
		await waitInPage(page, 50);
		await waitForStablePaint(page);

		// Step 3: Get page dimensions and devicePixelRatio
		const pageInfo = await page.evaluate(() => {
			const doc = document.documentElement;
			const body = document.body;
			return {
				width: Math.max(doc.scrollWidth, doc.clientWidth, body.scrollWidth, body.clientWidth),
				height: Math.max(doc.scrollHeight, doc.clientHeight, body.scrollHeight, body.clientHeight),
				devicePixelRatio: window.devicePixelRatio || 1
			};
		});

		const captureHeight =
			resolvedOverviewCfg.maxHeight > 0
				? Math.min(pageInfo.height, resolvedOverviewCfg.maxHeight)
				: pageInfo.height;
		const wasClipped = resolvedOverviewCfg.maxHeight > 0 && captureHeight < pageInfo.height;

		// Step 4: Collect ALL bounding boxes in 1 batched evaluate BEFORE taking screenshot
		const boxes = await resolveElementBoundingBoxes(
			page,
			elementTargets.map((t) => t.selector)
		);

		// Step 5: Take the screenshot (after bounding boxes are captured)
		const clip = wasClipped
			? { x: 0, y: 0, width: pageInfo.width, height: captureHeight }
			: undefined;
		const screenshotBuffer = await page.screenshot({
			fullPage: true,
			...(clip !== undefined ? { clip } : {})
		});

		// Step 6: Get screenshot actual dimensions
		const metadata = await sharp(screenshotBuffer).metadata();
		const screenshotWidth = metadata.width || pageInfo.width;
		const screenshotHeight = metadata.height || captureHeight;

		// Step 7: Convert pre-captured bounding boxes to screenshot coordinates
		const elementsWithBounds = projectTargetsToOverviewElements({
			targets: elementTargets,
			boxes,
			cssWidth: pageInfo.width,
			captureHeight,
			screenshotWidth,
			screenshotHeight
		});

		return {
			screenshotPath,
			screenshotFilename,
			pageWidth: screenshotWidth,
			pageHeight: screenshotHeight,
			elements: elementsWithBounds,
			buffer: Buffer.from(screenshotBuffer)
		};
	} catch {
		return null;
	}
}
