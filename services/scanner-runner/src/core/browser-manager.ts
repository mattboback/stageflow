/**
 * Browser Manager
 *
 * Playwright browser management for scanner operations.
 */

import {
	type Browser,
	type BrowserContext,
	type ElementHandle,
	type Page,
	type Route,
	chromium
} from 'playwright';

import { createLogger } from '../utils/logger';
import { browserEnv } from './browser-env';
import { type TargetValidationPolicy, validateTargetURLForPolicy } from './target-validation';
import {
	type BrowserConfig,
	DEFAULT_WAIT_STRATEGY,
	type NavigationResponseInfo,
	type PreScanAction,
	type PreScanActionValue,
	type ScannerLogger,
	type WaitStrategy
} from './types';

// Selector-free auth. When the playground operator leaves a login-form field
// override blank, the recipe carries `auto:<field>` instead of a CSS selector.
// The executor resolves these to a real element via login-form heuristics
// (see findLoginFieldInPage) rather than handing them to Playwright's selector
// engine. Every other layer treats the selector as an opaque string.
const AUTO_SELECTOR_PREFIX = 'auto:';
const AUTO_SELECTOR_POLL_INTERVAL_MS = 250;
const SENSITIVE_FIELD_MASK_CSS = `
input[type="password"],
input[autocomplete="current-password"],
input[autocomplete="new-password"],
input[autocomplete="one-time-code"],
[data-stageflow-sensitive="true"] {
  color: transparent !important;
  caret-color: transparent !important;
  text-shadow: 0 0 8px rgba(0, 0, 0, 0.95) !important;
  -webkit-text-security: disc !important;
}
`;

const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
	headless: true,
	args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
	defaultViewport: { width: 1280, height: 720 },
	deviceScaleFactor: 2,
	defaultTimeout: 30_000,
	pageLoadTimeout: 15_000,
	bypassCSP: false
};

function isHTTPURL(rawURL: string): boolean {
	try {
		const url = new URL(rawURL);
		return url.protocol === 'http:' || url.protocol === 'https:';
	} catch {
		return false;
	}
}

/**
 * Manages Playwright browser instances for scanner operations.
 */
export class BrowserManager {
	private readonly navigationStatuses = new WeakMap<Page, number>();
	private readonly navigationResponses = new WeakMap<Page, NavigationResponseInfo>();

	getNavigationStatus(page: Page): number | undefined {
		return this.navigationResponses.get(page)?.status ?? this.navigationStatuses.get(page);
	}

	getNavigationResponse(page: Page): NavigationResponseInfo | undefined {
		return this.navigationResponses.get(page);
	}

	private browser: Browser | null = null;
	private launchPromise: Promise<Browser> | null = null;
	private readonly config: BrowserConfig;
	private readonly routedContexts = new WeakSet<BrowserContext>();
	private readonly contextPolicies = new WeakMap<BrowserContext, TargetValidationPolicy>();
	private readonly contextRedactors = new WeakMap<BrowserContext, (value: string) => string>();
	private readonly pagePolicies = new WeakMap<Page, TargetValidationPolicy>();
	private readonly pageRedactors = new WeakMap<Page, (value: string) => string>();
	private readonly navigatingPages = new WeakMap<BrowserContext, Set<Page>>();

	private readonly logger: ScannerLogger;
	private readonly blockedNavigationErrors = new WeakMap<Page, Error>();
	private readonly routeErrors = new WeakMap<Page, Error>();
	private readonly contextRouteErrors = new WeakMap<BrowserContext, Error>();
	private readonly closingPages = new WeakSet<Page>();

	assertPageHealthy(page: Page): void {
		const error = this.routeErrors.get(page) ?? this.contextRouteErrors.get(page.context());
		if (error) {
			throw error;
		}
	}

	async closePage(page: Page): Promise<void> {
		this.closingPages.add(page);
		const close = async (): Promise<void> => {
			await page.unrouteAll({ behavior: 'wait' });
			await page.close();
			this.assertPageHealthy(page);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const closePromise = close();
		// Prevent an unhandled rejection if the drain deadline wins the race.
		closePromise.catch(() => undefined);
		const deadline = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error('Timed out draining browser request handlers.'));
			}, 5_000);
		});
		try {
			await Promise.race([closePromise, deadline]);
		} finally {
			clearTimeout(timer);
		}
	}

	constructor(config?: Partial<BrowserConfig>, logger?: ScannerLogger) {
		this.config = { ...DEFAULT_BROWSER_CONFIG, ...config };
		this.logger = logger ?? createLogger('BrowserManager');
	}

	async launch(): Promise<Browser> {
		if (this.browser) {
			const connected =
				typeof this.browser.isConnected === 'function' ? this.browser.isConnected() : true;
			if (connected) {
				return this.browser;
			}
			this.browser = null;
		}

		if (this.launchPromise) {
			return this.launchPromise;
		}

		const pending = this.launchChromium();
		this.launchPromise = pending;
		try {
			const launched = await pending;
			this.browser = launched;
			return launched;
		} finally {
			if (this.launchPromise === pending) {
				this.launchPromise = null;
			}
		}
	}

	private async launchChromium(): Promise<Browser> {
		this.logger.info('Launching browser', {
			headless: this.config.headless,
			args: this.config.args
		});

		return chromium.launch({
			headless: this.config.headless,
			args: this.config.args,
			chromiumSandbox: false,
			env: browserEnv()
		});
	}

	async createContext(
		viewport?: { width: number; height: number },
		options?: {
			storageStatePath?: string;
			targetValidationPolicy?: TargetValidationPolicy;
			redact?: (value: string) => string;
		}
	): Promise<BrowserContext> {
		const browser = await this.launch();

		const vp = viewport ?? this.config.defaultViewport;

		const storageStatePath = options?.storageStatePath;
		if (storageStatePath !== undefined) {
			this.logger.info('Creating browser context with storage state', {
				storageStatePath
			});
		}

		const targetValidationPolicy = options?.targetValidationPolicy ?? { allowedOrigins: [] };
		const redact = options?.redact ?? ((value: string) => value);
		const context = await browser.newContext({
			viewport: vp,
			deviceScaleFactor: this.config.deviceScaleFactor,
			// Service-worker interception can bypass Playwright request routing.
			serviceWorkers: 'block',
			// We inject small amounts of CSS/JS for scanning + screenshots; some sites have strict CSP that would block it.
			bypassCSP: this.config.bypassCSP ?? false,
			...(storageStatePath !== undefined ? { storageState: storageStatePath } : {})
		});
		this.contextPolicies.set(context, targetValidationPolicy);
		this.contextRedactors.set(context, redact);
		// Install before any page or auth navigation, including a popup's first
		// request. Keep the guard installed while page routes drain at teardown.
		await this.ensureContextTargetValidationRouting(context);
		return context;
	}

	async navigateToPage(
		page: Page,
		url: string,
		waitStrategy?: WaitStrategy,
		targetValidationPolicy: TargetValidationPolicy = { allowedOrigins: [] },
		redact: (value: string) => string = this.pageRedactors.get(page) ?? ((value) => value)
	): Promise<void> {
		this.pageRedactors.set(page, redact);
		this.pagePolicies.set(page, targetValidationPolicy);
		this.navigationStatuses.delete(page);
		this.navigationResponses.delete(page);

		const context = typeof page.context === 'function' ? page.context() : undefined;
		let activeSet: Set<Page> | undefined;
		if (context) {
			activeSet = this.navigatingPages.get(context);
			if (!activeSet) {
				activeSet = new Set<Page>();
				this.navigatingPages.set(context, activeSet);
			}
			activeSet.add(page);
		}

		const strategy = waitStrategy ?? DEFAULT_WAIT_STRATEGY;

		try {
			if (context && typeof context.route === 'function') {
				await this.ensureContextTargetValidationRouting(context);
			}

			this.blockedNavigationErrors.delete(page);
			await validateTargetURLForPolicy(url, targetValidationPolicy);

			this.logger.debug('Navigating to page', {
				url: redact(url),
				waitStrategy: strategy.type
			});

			const waitUntil = this.getPlaywrightWaitUntil(strategy);

			const response = await page.goto(url, {
				waitUntil,
				timeout: this.config.pageLoadTimeout
			});
			if (response) {
				const status = response.status();
				this.navigationStatuses.set(page, status);
				const headers = await extractResponseHeaders(response);
				const redirectChain: string[] = [];
				if (typeof response.request === 'function') {
					const chain: string[] = [];
					let req: ReturnType<typeof response.request> | null = response.request();
					while (req) {
						if (typeof req.url === 'function') {
							chain.unshift(req.url());
						}
						req = typeof req.redirectedFrom === 'function' ? req.redirectedFrom() : null;
					}
					if (chain.length > 1) {
						redirectChain.push(...chain.slice(1));
					}
				}
				const responseUrl = typeof response.url === 'function' ? response.url() : page.url() || url;
				this.navigationResponses.set(page, {
					status,
					url: responseUrl,
					headers,
					redirectChain
				});
			}
		} catch (err) {
			const blockedError = this.blockedNavigationErrors.get(page);
			if (blockedError) {
				this.blockedNavigationErrors.delete(page);
				throw blockedError;
			}

			throw err;
		} finally {
			activeSet?.delete(page);
		}

		// Clear any stale route-captured errors from subframe navigations.
		this.blockedNavigationErrors.delete(page);

		// Validate the final navigated URL (after redirects) as a belt-and-suspenders check.
		const finalURL = page.url();
		if (finalURL && finalURL !== url) {
			await validateTargetURLForPolicy(finalURL, targetValidationPolicy);
		}

		await this.applyAdditionalWait(page, strategy);
		this.assertPageHealthy(page);
	}

	private async ensureContextTargetValidationRouting(context: BrowserContext): Promise<void> {
		if (this.routedContexts.has(context)) {
			return;
		}

		this.routedContexts.add(context);

		await context.route('**/*', async (route: Route) => {
			const request = route.request();
			const fallbackRedact = this.contextRedactors.get(context) ?? ((value: string) => value);
			if (typeof request.serviceWorker === 'function' && request.serviceWorker()) {
				await this.completeRoute(undefined, route, 'abort', context, fallbackRedact);
				return;
			}
			let page: Page | undefined;
			try {
				if (typeof request.frame === 'function') {
					page = request.frame().page();
				}
			} catch {
				// Early navigation requests may not have an associated frame yet.
				// They must still pass the context policy, not fall through unvalidated.
			}
			if (!page) {
				const active = this.navigatingPages.get(context);
				if (active?.size === 1) {
					page = active.values().next().value;
				}
			}
			const policy = (page ? this.pagePolicies.get(page) : undefined) ??
				this.contextPolicies.get(context) ?? { allowedOrigins: [] };
			const redact = (page ? this.pageRedactors.get(page) : undefined) ?? fallbackRedact;
			await this.validateBrowserRoute(page, route, policy, redact, context);
		});

		if (typeof context.routeWebSocket === 'function') {
			await context.routeWebSocket('**/*', async (ws) => {
				const policy = this.contextPolicies.get(context) ?? { allowedOrigins: [] };
				const redact = this.contextRedactors.get(context) ?? ((value: string) => value);
				const rawUrl = ws.url();
				const httpEquiv = toHttpEquivalentWebSocketUrl(rawUrl);
				if (!httpEquiv) {
					this.logger.warn('Blocked browser WebSocket with unsupported scheme', {
						url: redact(rawUrl)
					});
					await ws.close({ code: 1008, reason: 'Blocked target' }).catch(() => undefined);
					return;
				}
				try {
					await validateTargetURLForPolicy(httpEquiv, policy);
					ws.connectToServer();
				} catch (err) {
					const error = err instanceof Error ? err : new Error(String(err));
					this.logger.warn('Blocked browser WebSocket request', {
						url: redact(rawUrl),
						error: redact(error.message)
					});
					await ws.close({ code: 1008, reason: 'Blocked target' }).catch(() => undefined);
				}
			});
		}
	}

	private async validateBrowserRoute(
		page: Page | undefined,
		route: Route,
		targetValidationPolicy: TargetValidationPolicy,
		redact: (value: string) => string,
		context?: BrowserContext
	): Promise<void> {
		if (page && this.closingPages.has(page)) {
			await this.completeRoute(page, route, 'abort', context, redact);
			return;
		}

		const request = route.request();
		const requestURL = request.url();
		const resourceType = request.resourceType();
		let isMainFrame = true;
		if (page && typeof request.frame === 'function' && typeof page.mainFrame === 'function') {
			try {
				isMainFrame = request.frame() === page.mainFrame();
			} catch {
				isMainFrame = false;
			}
		}
		const isNavigation =
			resourceType === 'document' && request.isNavigationRequest() && isMainFrame;
		if (isHTTPURL(requestURL)) {
			try {
				await validateTargetURLForPolicy(requestURL, targetValidationPolicy);
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				if (page && isNavigation) {
					this.blockedNavigationErrors.set(page, error);
				}

				this.logger.warn('Blocked browser request', {
					resourceType,
					url: redact(requestURL),
					error: redact(error.message)
				});

				await this.completeRoute(page, route, 'abort', context, redact);
				return;
			}
		}

		if (
			this.config.blockNonVisualAssets &&
			(resourceType === 'image' || resourceType === 'media' || resourceType === 'font')
		) {
			await this.completeRoute(page, route, 'abort', context, redact);
			return;
		}

		await this.completeRoute(
			page,
			route,
			page && this.closingPages.has(page) ? 'abort' : 'continue',
			context,
			redact
		);
	}

	private async completeRoute(
		page: Page | undefined,
		route: Route,
		action: 'abort' | 'continue',
		context?: BrowserContext,
		redact: (value: string) => string = (page && this.pageRedactors.get(page)) ?? ((value) => value)
	): Promise<void> {
		try {
			if (action === 'abort') {
				await route.abort('blockedbyclient');
			} else {
				await route.continue();
			}
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));
			const endedWhileClosing =
				page &&
				this.closingPages.has(page) &&
				/^route\.(?:abort|continue): Route is already handled!$/.test(error.message);
			if (
				page?.isClosed() ||
				route.request().failure()?.errorText === 'net::ERR_ABORTED' ||
				endedWhileClosing
			) {
				this.logger.debug('Browser request ended before interception completed', {
					error: redact(error.message)
				});
				return;
			}
			// Route callbacks execute outside the page scan promise. Retain errors
			// for its health checks rather than rejecting an unobserved callback.
			if (page && !this.routeErrors.has(page)) {
				this.routeErrors.set(page, error);
			}
			if (context && !this.contextRouteErrors.has(context)) {
				this.contextRouteErrors.set(context, error);
			}
			this.logger.error('Browser request interception failed', { error: redact(error.message) });
		}
	}

	async executePreScanActions(
		page: Page,
		actions: PreScanAction[],
		options?: { maskInputValues?: boolean }
	): Promise<void> {
		if (actions.length === 0) {
			return;
		}

		this.logger.debug('Executing pre-scan actions', { count: actions.length });

		for (const action of actions) {
			await this.executeAction(page, action, options?.maskInputValues === true);
		}
	}

	private async executeAction(
		page: Page,
		action: PreScanAction,
		maskInputValue: boolean
	): Promise<void> {
		const timeout =
			'timeout' in action && typeof action.timeout === 'number'
				? action.timeout
				: this.config.defaultTimeout;

		// Resolve the selector-free auth convention before falling through to
		// Playwright's selector engine.
		if (
			'selector' in action &&
			typeof action.selector === 'string' &&
			action.selector.startsWith(AUTO_SELECTOR_PREFIX)
		) {
			await this.executeAutoLoginAction(page, action, timeout, maskInputValue);
			return;
		}

		switch (action.type) {
			case 'click':
				await page.click(action.selector, { timeout });
				return;
			case 'fill': {
				if (maskInputValue) {
					await this.markSensitiveField(page, action.selector);
				}
				const value = resolveActionValue(action.value);
				await page.fill(action.selector, value, { timeout });
				return;
			}
			case 'select': {
				if (maskInputValue) {
					await this.markSensitiveField(page, action.selector);
				}
				const value = resolveActionValue(action.value);
				await page.selectOption(action.selector, value, { timeout });
				return;
			}
			case 'hover':
				await page.hover(action.selector, { timeout });
				return;
			case 'wait':
				await page.waitForTimeout(action.ms);
				return;
			case 'scroll':
				if (action.selector) {
					const element = page.locator(action.selector);
					await element.scrollIntoViewIfNeeded({ timeout });
					return;
				}

				await page.evaluate(
					(scrollY) => {
						window.scrollBy(0, scrollY);
					},
					(action.direction === 'up' ? -1 : 1) * (action.pixels ?? 500)
				);
				return;
			case 'keyboard':
				await page.keyboard.press(action.key);
				return;
			default:
				this.logger.warn('Unknown action type', { action });
				return;
		}
	}

	/**
	 * Handles an `auto:<field>` step: locate the login-form element by heuristic,
	 * then fill or click it. `auto:submit` falls back to pressing Enter when no
	 * submit control is found, which submits the form the password field is in.
	 */
	private async executeAutoLoginAction(
		page: Page,
		action: PreScanAction,
		timeout: number,
		maskInputValue: boolean
	): Promise<void> {
		if (action.type !== 'fill' && action.type !== 'click') {
			throw new Error(
				`The auto-detect selector convention supports only fill and click steps (got "${action.type}").`
			);
		}

		const field = action.selector.slice(AUTO_SELECTOR_PREFIX.length);
		const element = await this.resolveAutoLoginElement(page, field, timeout);

		if (action.type === 'fill') {
			if (!element) {
				throw new Error(
					`Auto-detect could not find the "${field}" field on the login form. ` +
						'Open Advanced Settings and provide a CSS selector for this field.'
				);
			}

			try {
				if (maskInputValue) {
					await this.ensureSensitiveFieldMask(page);
					await element.evaluate((node) => {
						node.setAttribute('data-stageflow-sensitive', 'true');
					});
				}
				const value = resolveActionValue(action.value);
				await element.fill(value, { timeout });
			} finally {
				await element.dispose();
			}
			return;
		}

		// click — typically auto:submit.
		if (!element) {
			this.logger.debug('Auto-detect found no submit control; pressing Enter to submit', { field });
			await page.keyboard.press('Enter');
			return;
		}

		try {
			await element.click({ timeout });
		} finally {
			await element.dispose();
		}
	}

	private async markSensitiveField(page: Page, selector: string): Promise<void> {
		await this.ensureSensitiveFieldMask(page);
		await page.locator(selector).evaluate((node) => {
			node.setAttribute('data-stageflow-sensitive', 'true');
		});
	}

	private async ensureSensitiveFieldMask(page: Page): Promise<void> {
		if (typeof page.addStyleTag !== 'function') {
			throw new Error('Sensitive-field masking is unavailable; refusing to continue');
		}

		try {
			await page.addStyleTag({ content: SENSITIVE_FIELD_MASK_CSS });
			return;
		} catch {
			// A `style-src` policy without 'unsafe-inline' blocks the <style> element.
			// Constructed stylesheets are CSSOM, which CSP does not govern.
		}

		try {
			await page.evaluate((css) => {
				const sheet = new CSSStyleSheet();
				sheet.replaceSync(css);
				document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
			}, SENSITIVE_FIELD_MASK_CSS);
		} catch (error) {
			throw new Error('Failed to install sensitive-field masking; refusing to continue', {
				cause: error
			});
		}
	}

	/**
	 * Polls the page (up to `timeout`) for the requested login field, returning a
	 * handle to the first match or null if none appears. The heuristic itself runs
	 * in the page context — see findLoginFieldInPage.
	 */
	private async resolveAutoLoginElement(
		page: Page,
		field: string,
		timeout: number
	): Promise<ElementHandle<HTMLElement> | null> {
		const deadline = Date.now() + timeout;
		for (;;) {
			const handle = await page.evaluateHandle(findLoginFieldInPage, field);
			const element = handle.asElement();
			if (element) {
				return element;
			}

			await handle.dispose();
			if (Date.now() >= deadline) {
				return null;
			}

			await page.waitForTimeout(AUTO_SELECTOR_POLL_INTERVAL_MS);
		}
	}

	private getPlaywrightWaitUntil(
		strategy: WaitStrategy
	): 'load' | 'domcontentloaded' | 'networkidle' {
		switch (strategy.type) {
			case 'load':
			case 'selector':
			case 'timeout':
				return 'load';
			case 'domcontentloaded':
				return 'domcontentloaded';
			case 'networkidle':
				return 'networkidle';
			default:
				this.logger.warn('Unknown wait strategy for navigation. Falling back to load.', {
					strategy
				});
				return 'load';
		}
	}

	private async applyAdditionalWait(page: Page, strategy: WaitStrategy): Promise<void> {
		switch (strategy.type) {
			case 'load':
			case 'domcontentloaded':
			case 'networkidle':
				return;
			case 'selector':
				await page.waitForSelector(strategy.selector, {
					timeout: strategy.timeout ?? this.config.defaultTimeout
				});
				return;
			case 'timeout':
				await page.waitForTimeout(strategy.ms);
				return;
			default:
				this.logger.warn('Unknown wait strategy for post-navigation wait.', {
					strategy
				});
				return;
		}
	}

	async close(): Promise<void> {
		this.launchPromise = null;
		if (!this.browser) {
			return;
		}

		this.logger.info('Closing browser');
		const browser = this.browser;
		this.browser = null;
		await browser.close();
	}

	getBrowser(): Browser | null {
		return this.browser;
	}

	getConfig(): BrowserConfig {
		return { ...this.config };
	}
}

/**
 * Login-form field heuristic, evaluated in the page context. Given a logical
 * field name (`username` | `password` | `submit`), returns the best-matching
 * visible element, or null. Must be fully self-contained: it is serialized and
 * run inside the browser, so it cannot close over module scope.
 */
function findLoginFieldInPage(field: string): HTMLElement | null {
	const isVisible = (el: Element | null): el is HTMLElement => {
		if (!el) {
			return false;
		}
		const style = window.getComputedStyle(el);
		const rect = el.getBoundingClientRect();
		return (
			style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0
		);
	};

	const passwordField =
		Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).find(
			isVisible
		) ?? null;

	if (field === 'password') {
		return passwordField;
	}

	if (field === 'username') {
		const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input')).filter(
			isVisible
		);
		const usernameLike = (el: HTMLInputElement): boolean => {
			const type = (el.getAttribute('type') ?? 'text').toLowerCase();
			return !['password', 'hidden', 'checkbox', 'radio', 'submit', 'button'].includes(type);
		};
		// Prefer username-like fields that precede the password field; otherwise
		// consider every username-like field on the page.
		const candidates =
			passwordField !== null
				? inputs.slice(0, inputs.indexOf(passwordField)).filter(usernameLike)
				: inputs.filter(usernameLike);
		// An explicit email input wins; otherwise take the one closest to the password.
		const email = candidates.find(
			(el) => (el.getAttribute('type') ?? '').toLowerCase() === 'email'
		);
		return email ?? candidates[candidates.length - 1] ?? null;
	}

	if (field === 'submit') {
		const scope: ParentNode = passwordField?.closest('form') ?? document;
		const explicit = scope.querySelector<HTMLElement>(
			'button[type="submit"], input[type="submit"]'
		);
		if (isVisible(explicit)) {
			return explicit;
		}
		const buttons = Array.from(
			scope.querySelectorAll<HTMLElement>('button, input[type="button"], [role="button"]')
		).filter(isVisible);
		const labelOf = (el: HTMLElement): string =>
			el instanceof HTMLInputElement ? el.value : el.textContent;
		const labelled = buttons.find((el) =>
			/log\s*in|sign\s*in|continue|submit|next|go/i.test(labelOf(el).trim())
		);
		return labelled ?? buttons[0] ?? null;
	}

	return null;
}

function resolveActionValue(value: PreScanActionValue): string {
	if (typeof value !== 'string') {
		throw new Error('Pre-scan action values must be literal strings');
	}
	return value;
}

function toHttpEquivalentWebSocketUrl(rawURL: string): string | null {
	try {
		const parsed = new URL(rawURL);
		if (parsed.protocol === 'ws:') {
			parsed.protocol = 'http:';
			return parsed.toString();
		}
		if (parsed.protocol === 'wss:') {
			parsed.protocol = 'https:';
			return parsed.toString();
		}
		return null;
	} catch {
		return null;
	}
}

const NEWLINE_JOINED_HEADERS = new Set(['set-cookie', 'x-robots-tag']);

async function extractResponseHeaders(
	response: NonNullable<Awaited<ReturnType<Page['goto']>>>
): Promise<Record<string, string>> {
	if (typeof response.headersArray === 'function') {
		try {
			const headerEntries = await response.headersArray();
			const combined: Record<string, string> = {};
			for (const { name, value } of headerEntries) {
				const lower = name.toLowerCase();
				if (lower in combined) {
					const sep = NEWLINE_JOINED_HEADERS.has(lower) ? '\n' : ', ';
					combined[lower] = `${combined[lower]}${sep}${value}`;
				} else {
					combined[lower] = value;
				}
			}
			return combined;
		} catch {
			// Fall back to allHeaders/headers when headersArray is unavailable.
		}
	}

	if (typeof response.allHeaders === 'function') {
		return response
			.allHeaders()
			.catch(() => (typeof response.headers === 'function' ? response.headers() : {}));
	}

	return typeof response.headers === 'function' ? response.headers() : {};
}
