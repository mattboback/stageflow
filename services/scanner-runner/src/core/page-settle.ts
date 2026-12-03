import type { Page } from 'playwright';

const NETWORKIDLE_TIMEOUT_MS = 5_000;
const SETTLE_TIMEOUT_MS = 10_000;
const NETWORK_QUIET_MS = 500;
export const TEXT_STABLE_MS = 300;
const POLL_MS = 100;

/**
 * Gives a client-rendered page time to draw itself. Pages are loaded to
 * `domcontentloaded`, where a single-page app is still an empty shell: reading the
 * DOM then reports zero words, no `<h1>` and no links.
 *
 * Attaches an in-page DOM/text mutation tracker *before* `waitForLoadState('networkidle')`
 * so Playwright's 500ms network-quiet window and the 300ms DOM-stability window overlap
 * instead of running back-to-back. If new requests or DOM mutations arrive after
 * `networkidle`, the loop continues until both network and DOM are quiet or the
 * 10-second bound expires.
 */
export async function waitForPageSettled(page: Page): Promise<void> {
	let inFlight = 0;
	let lastActivity = Date.now();
	const onRequest = (): void => {
		inFlight++;
		lastActivity = Date.now();
	};
	// Requests that began before the listeners were attached finish uncounted.
	const onRequestDone = (): void => {
		inFlight = Math.max(0, inFlight - 1);
		lastActivity = Date.now();
	};

	page.on('request', onRequest);
	page.on('requestfinished', onRequestDone);
	page.on('requestfailed', onRequestDone);

	const deadline = Date.now() + SETTLE_TIMEOUT_MS;

	try {
		await installMutationTracker(page);
		await withTimeout(page.waitForLoadState('networkidle'), NETWORKIDLE_TIMEOUT_MS);

		while (Date.now() < deadline) {
			if (inFlight > 0 || Date.now() - lastActivity < NETWORK_QUIET_MS) {
				await delay(POLL_MS);
				continue;
			}

			const quietSince = lastActivity;
			await waitForStableText(page, deadline - Date.now());
			if (lastActivity === quietSince) {
				return;
			}
		}
	} finally {
		page.off('request', onRequest);
		page.off('requestfinished', onRequestDone);
		page.off('requestfailed', onRequestDone);
	}
}

async function installMutationTracker(page: Page): Promise<void> {
	if (typeof page.evaluate !== 'function') {
		return;
	}
	await page
		.evaluate(() => {
			const state = window as unknown as {
				__sfTextLength?: number;
				__sfTextSince?: number;
				__sfObserver?: MutationObserver;
			};
			state.__sfObserver?.disconnect();
			const now = Date.now();
			const body = document.body as HTMLElement | null;
			state.__sfTextLength = body ? body.innerText.length : 0;
			state.__sfTextSince = now;
			const observer = new MutationObserver(() => {
				state.__sfTextSince = Date.now();
			});
			const root = (document.documentElement as HTMLElement | null) ?? body;
			if (root) {
				observer.observe(root, {
					childList: true,
					subtree: true,
					characterData: true
				});
				state.__sfObserver = observer;
			}
		})
		.catch(() => undefined);
}

async function waitForStableText(page: Page, timeoutMs: number): Promise<void> {
	await page
		.waitForFunction(
			(stableMs) => {
				const state = window as unknown as {
					__sfTextLength?: number;
					__sfTextSince?: number;
					__sfObserver?: MutationObserver;
				};
				const body = document.body as HTMLElement | null;
				const length = body ? body.innerText.length : 0;
				const now = Date.now();
				if (state.__sfTextLength !== length) {
					state.__sfTextLength = length;
					state.__sfTextSince = now;
					return false;
				}
				const stable = now - (state.__sfTextSince ?? now) >= stableMs;
				if (stable) {
					state.__sfObserver?.disconnect();
					delete state.__sfObserver;
				}
				return stable;
			},
			TEXT_STABLE_MS,
			{ polling: 100, timeout: Math.max(timeoutMs, 1) }
		)
		.catch(() => undefined);
}

async function withTimeout(operation: Promise<unknown>, timeoutMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		await Promise.race([
			operation.catch(() => undefined),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
			})
		]);
	} finally {
		clearTimeout(timer);
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
