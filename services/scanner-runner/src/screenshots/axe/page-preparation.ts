import type { Page } from 'playwright';

import type { PageOverviewConfig } from './page-overview-config';

export interface PagePreparationResult {
	assetWaitStatus: 'completed' | 'failed' | 'skipped' | 'timed_out';
	contentVisibilityForced: boolean;
	contentVisibilityElementCount: number;
	fontWaitStatus: 'completed' | 'failed' | 'not_supported' | 'timed_out';
	lazyMediaCount: number;
	preScrollAfterHeight: number;
	preScrollBeforeHeight: number;
	preScrollCompleted: boolean;
	preScrollSteps: number;
}

export interface ScrollContainerExpansionResult {
	expandedCount: number;
	maxScrollHeight: number;
}

export interface AnimationStabilizationResult {
	animationFinishedCount: number;
	animationPausedCount: number;
}

export async function waitInPage(page: Page, timeoutMs: number): Promise<void> {
	if (timeoutMs <= 0) {
		return;
	}
	await page.waitForTimeout(timeoutMs);
}

export async function preparePageForOverview(
	page: Page,
	config: PageOverviewConfig
): Promise<PagePreparationResult> {
	const result: PagePreparationResult = {
		assetWaitStatus: 'skipped',
		contentVisibilityForced: false,
		contentVisibilityElementCount: 0,
		fontWaitStatus: 'not_supported',
		lazyMediaCount: 0,
		preScrollAfterHeight: 0,
		preScrollBeforeHeight: 0,
		preScrollCompleted: false,
		preScrollSteps: 0
	};

	try {
		await page.emulateMedia({ reducedMotion: 'reduce' });
	} catch {
		// Best effort only; older browser contexts may reject media overrides.
	}

	try {
		await page.addStyleTag({
			content: `
				html,
				body,
				* {
					scroll-behavior: auto !important;
				}
				${
					config.forceContentVisibility
						? `
				* {
					content-visibility: visible !important;
				}`
						: ''
				}
			`
		});
		if (config.forceContentVisibility) {
			result.contentVisibilityForced = true;
		}
	} catch {
		result.contentVisibilityForced = false;
	}

	try {
		const mediaResult = (await page.evaluate(() => {
			let lazyMediaCount = 0;
			for (const element of Array.from(
				document.querySelectorAll('img[loading], iframe[loading]')
			)) {
				const loading = element.getAttribute('loading');
				if (loading?.toLowerCase() === 'lazy') {
					lazyMediaCount += 1;
				}
				element.setAttribute('loading', 'eager');
			}

			return { lazyMediaCount };
		})) as { lazyMediaCount?: number } | undefined;
		if (mediaResult && typeof mediaResult.lazyMediaCount === 'number') {
			result.lazyMediaCount = mediaResult.lazyMediaCount;
		}
	} catch {
		// Ignore evaluate failures (detached page, navigation races, etc).
	}

	try {
		result.fontWaitStatus = await page.evaluate(async () => {
			if (!('fonts' in document)) {
				return 'not_supported' as const;
			}

			try {
				await Promise.race([
					document.fonts.ready,
					new Promise<'timed_out'>((resolve) => {
						window.setTimeout(() => {
							resolve('timed_out');
						}, 2_000);
					})
				]);
				return document.fonts.status === 'loaded' ? 'completed' : 'timed_out';
			} catch {
				return 'failed' as const;
			}
		});
	} catch {
		result.fontWaitStatus = 'failed';
	}

	try {
		result.assetWaitStatus = await page.evaluate(async () => {
			const images = Array.from(document.images);
			if (images.length === 0) {
				return 'skipped' as const;
			}

			const waitForImage = (image: HTMLImageElement): Promise<void> => {
				if (image.complete) {
					return Promise.resolve();
				}
				return new Promise<void>((resolve) => {
					const done = () => {
						resolve();
					};
					image.addEventListener('load', done, { once: true });
					image.addEventListener('error', done, { once: true });
				});
			};

			try {
				const status = await Promise.race([
					Promise.all(images.map(waitForImage)).then(() => 'completed' as const),
					new Promise<'timed_out'>((resolve) => {
						window.setTimeout(() => {
							resolve('timed_out');
						}, 2_000);
					})
				]);
				return status;
			} catch {
				return 'failed' as const;
			}
		});
	} catch {
		result.assetWaitStatus = 'failed';
	}

	try {
		const scrollResult = (await page.evaluate(
			async ({ doPreScroll, maxScrollSteps, scrollStepPx, scrollPauseMs, scrollSettleMs }) => {
				const getHeight = () => {
					const doc = document.documentElement;
					const body = document.body as HTMLElement | null;
					return Math.max(
						doc.scrollHeight,
						doc.clientHeight,
						body ? body.scrollHeight : 0,
						body ? body.clientHeight : 0
					);
				};
				const pause = (ms: number) =>
					ms > 0
						? new Promise<void>((resolve) => {
								window.setTimeout(resolve, ms);
							})
						: Promise.resolve();

				const beforeHeight = getHeight();
				const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
				let steps = 0;

				if (doPreScroll && beforeHeight > viewportHeight) {
					window.scrollTo(0, 0);
					await pause(scrollPauseMs);

					let y = 0;
					for (let step = 0; step < maxScrollSteps; step++) {
						const height = getHeight();
						const vpHeight = window.innerHeight || document.documentElement.clientHeight || 0;
						const maxY = Math.max(0, height - vpHeight);
						if (maxY <= 0) {
							break;
						}
						const nextY = Math.min(maxY, y + scrollStepPx);
						window.scrollTo(0, nextY);
						steps += 1;
						await pause(scrollPauseMs);

						if (nextY >= maxY) {
							const grownHeight = getHeight();
							if (grownHeight <= height || nextY >= Math.max(0, grownHeight - vpHeight)) {
								break;
							}
						}
						y = nextY;
					}

					window.scrollTo(0, 0);
					await pause(scrollSettleMs);
				} else if (window.scrollY > 0) {
					window.scrollTo(0, 0);
					await pause(scrollSettleMs);
				}

				const afterHeight = getHeight();
				return {
					beforeHeight,
					afterHeight,
					steps,
					completed: doPreScroll
				};
			},
			{
				doPreScroll: config.preScroll,
				maxScrollSteps: config.maxScrollSteps,
				scrollStepPx: config.scrollStepPx,
				scrollPauseMs: config.scrollPauseMs,
				scrollSettleMs: config.scrollSettleMs
			}
		)) as
			| {
					beforeHeight: number;
					afterHeight: number;
					steps: number;
					completed: boolean;
			  }
			| undefined;
		if (scrollResult && typeof scrollResult.beforeHeight === 'number') {
			result.preScrollBeforeHeight = scrollResult.beforeHeight;
			result.preScrollAfterHeight = scrollResult.afterHeight;
			result.preScrollSteps = scrollResult.steps;
			result.preScrollCompleted = scrollResult.completed;
		}
	} catch {
		result.preScrollCompleted = false;
	}

	return result;
}

export async function expandScrollableContainersForOverview(
	page: Page
): Promise<ScrollContainerExpansionResult> {
	try {
		return await page.evaluate(() => {
			const MIN_OVERFLOW_PX = 24;
			const MIN_CONTAINER_HEIGHT_PX = 80;
			const elements = Array.from(document.querySelectorAll<HTMLElement>('body *'));
			let expandedCount = 0;
			let maxScrollHeight = 0;

			const relaxContainer = (element: HTMLElement, minHeight?: number): void => {
				element.style.setProperty('max-height', 'none', 'important');
				element.style.setProperty('overflow', 'visible', 'important');
				element.style.setProperty('overflow-y', 'visible', 'important');
				if (minHeight !== undefined && minHeight > 0) {
					element.style.setProperty('min-height', `${Math.ceil(minHeight)}px`, 'important');
				}
			};

			document.documentElement.style.setProperty('height', 'auto', 'important');
			relaxContainer(document.documentElement);
			document.body.style.setProperty('height', 'auto', 'important');
			relaxContainer(document.body);

			for (const element of elements) {
				const rect = element.getBoundingClientRect();
				if (rect.width <= 0 || rect.height <= 0) {
					continue;
				}

				const overflowAmount = element.scrollHeight - element.clientHeight;
				if (
					overflowAmount < MIN_OVERFLOW_PX ||
					element.clientHeight < MIN_CONTAINER_HEIGHT_PX ||
					element.scrollHeight <= element.clientHeight
				) {
					continue;
				}

				const style = window.getComputedStyle(element);
				const overflowY = style.overflowY.toLowerCase();
				if (!['auto', 'scroll', 'hidden', 'clip'].includes(overflowY)) {
					continue;
				}

				element.dataset.stageflowOverviewExpanded = 'true';
				element.style.setProperty('height', `${element.scrollHeight}px`, 'important');
				relaxContainer(element, element.scrollHeight);

				let ancestor = element.parentElement;
				while (ancestor && ancestor !== document.body) {
					ancestor.style.setProperty('height', 'auto', 'important');
					relaxContainer(ancestor, Math.max(ancestor.scrollHeight, element.scrollHeight));
					ancestor = ancestor.parentElement;
				}

				maxScrollHeight = Math.max(maxScrollHeight, element.scrollHeight);
				expandedCount += 1;
			}

			return { expandedCount, maxScrollHeight };
		});
	} catch {
		return { expandedCount: 0, maxScrollHeight: 0 };
	}
}

export async function stabilizePageForScreenshot(
	page: Page,
	config: PageOverviewConfig
): Promise<AnimationStabilizationResult> {
	const result: AnimationStabilizationResult = {
		animationFinishedCount: 0,
		animationPausedCount: 0
	};

	try {
		await page.addStyleTag({
			content: `
				*,
				*::before,
				*::after {
					transition-delay: 0s !important;
					transition-duration: 0s !important;
					scroll-behavior: auto !important;
				}
			`
		});
	} catch {
		// Ignore CSP/style injection failures.
	}

	if (!config.finishAnimations) {
		return result;
	}

	try {
		return await page.evaluate(() => {
			let animationFinishedCount = 0;
			let animationPausedCount = 0;

			try {
				for (const animation of document.getAnimations()) {
					const timing = animation.effect?.getTiming();
					const duration = typeof timing?.duration === 'number' ? timing.duration : Number.NaN;
					const iterations =
						typeof timing?.iterations === 'number' ? timing.iterations : Number.NaN;
					const isFiniteAnimation =
						Number.isFinite(duration) &&
						Number.isFinite(iterations) &&
						iterations > 0 &&
						duration >= 0;

					if (isFiniteAnimation) {
						try {
							animation.finish();
							animationFinishedCount += 1;
						} catch {
							try {
								animation.pause();
								animationPausedCount += 1;
							} catch {
								// ignore animations that cannot be controlled
							}
						}
					} else {
						try {
							animation.pause();
							animationPausedCount += 1;
						} catch {
							// ignore animations that cannot be controlled
						}
					}
				}
			} catch {
				// ignore unsupported animation APIs
			}

			return { animationFinishedCount, animationPausedCount };
		});
	} catch {
		return result;
	}
}

export async function waitForStablePaint(page: Page): Promise<void> {
	try {
		await page.evaluate(async () => {
			const waitForAnimationFrame = (): Promise<void> =>
				new Promise((resolve) => {
					window.requestAnimationFrame(() => {
						resolve();
					});
				});

			if ('fonts' in document) {
				try {
					await Promise.race([
						document.fonts.ready,
						new Promise<void>((resolve) => {
							window.setTimeout(resolve, 500);
						})
					]);
				} catch {
					// Font readiness is best-effort; the frame waits below still flush layout.
				}
			}

			await waitForAnimationFrame();
			await waitForAnimationFrame();
		});
	} catch {
		// Ignore pages that navigate/detach while screenshots are being prepared.
	}
}
