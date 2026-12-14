import type { Page } from 'playwright';

import type { Issue, ProvenanceAuth } from './types';
import { sameOriginAndPath } from '../utils/url-compare';

const LOGIN_PATH_PATTERNS: RegExp[] = [
	/^\/login\/?$/i,
	/^\/log-in\/?$/i,
	/^\/sign[_-]?in\/?$/i,
	/^\/auth(?:\/|$)/i,
	/^\/sso(?:\/|$)/i,
	/^\/oauth(?:\/|$)/i,
	/^\/openid(?:\/|$)/i,
	/^\/accounts?\/login\/?$/i,
	/^\/users\/sign_in\/?$/i,
	/^\/identity\/account\/login/i,
	/^\/admin\/login\/?$/i
];

type AuthWallSignal =
	| { type: 'login_redirect'; finalUrl: string; matchedPattern: string }
	| { type: 'login_form'; selector: string };

interface DetectAuthWallOptions {
	page: Page;
	requestedUrl: string;
	scannerName: string;
	authConfigured: boolean;
	authHydrated: boolean;
	authMode?: ProvenanceAuth['mode'];
}

export async function detectAuthWall(options: DetectAuthWallOptions): Promise<Issue | null> {
	const finalUrl = safePageUrl(options.page);
	const signals: AuthWallSignal[] = [];
	const loginRedirect = detectLoginRedirect(options.requestedUrl, finalUrl);
	if (loginRedirect) {
		signals.push(loginRedirect);
	}

	const requestedPathIsLogin = isLoginPath(options.requestedUrl);
	if (!requestedPathIsLogin) {
		const skipSignupForms =
			loginRedirect === null &&
			(finalUrl === '' ||
				finalUrl === 'about:blank' ||
				sameOriginAndPath(options.requestedUrl, finalUrl));
		const formSignal = await detectLoginForm(options.page, skipSignupForms);
		if (formSignal) {
			signals.push(formSignal);
		}
	}

	if (signals.length === 0) {
		return null;
	}

	const severity = options.authConfigured && options.authHydrated ? 'serious' : 'info';
	const metadata: Record<string, unknown> = {
		signals,
		requested_url: options.requestedUrl,
		final_url: finalUrl,
		auth_configured: options.authConfigured
	};
	if (options.authMode !== undefined) {
		metadata.auth_mode = options.authMode;
	}

	return {
		id: 'auth-wall-detected',
		scanner: options.scannerName,
		severity,
		category: 'auth',
		title: options.authConfigured
			? 'Authenticated scan landed on a login page'
			: 'Scan landed on a login page',
		description: buildDescription(options.authConfigured),
		metadata
	};
}

function detectLoginRedirect(requestedUrl: string, finalUrl: string): AuthWallSignal | null {
	if (sameOriginAndPath(requestedUrl, finalUrl)) {
		return null;
	}

	const matchedPattern = matchingLoginPattern(finalUrl);
	if (!matchedPattern) {
		return null;
	}

	return { type: 'login_redirect', finalUrl, matchedPattern };
}

async function detectLoginForm(
	page: Page,
	skipSignupForms: boolean
): Promise<AuthWallSignal | null> {
	try {
		const selector = await page.evaluate((shouldSkipSignupForms) => {
			const nonDataInputTypes = new Set([
				'hidden',
				'submit',
				'button',
				'reset',
				'image',
				'checkbox'
			]);
			const passwordInputs = [
				...document.querySelectorAll<HTMLInputElement>('input[type="password"]')
			];
			const checkedForms = new Set<HTMLFormElement>();

			for (const passwordInput of passwordInputs) {
				const form = passwordInput.closest('form');
				if (!form || checkedForms.has(form)) {
					continue;
				}
				checkedForms.add(form);

				const hasIdentityInput = [
					...form.querySelectorAll<HTMLInputElement>('input[name], input[id], input[autocomplete]')
				].some((input) => {
					const haystack = [
						input.name,
						input.id,
						input.autocomplete,
						input.getAttribute('aria-label') ?? ''
					]
						.join(' ')
						.toLowerCase();
					return /\b(email|user|login|account|username)\b/.test(haystack);
				});

				if (!hasIdentityInput) {
					continue;
				}

				if (shouldSkipSignupForms && isRegistrationOrOnboardingForm(form)) {
					continue;
				}

				return selectorFor(form);
			}

			return null;

			function isRegistrationOrOnboardingForm(form: HTMLFormElement): boolean {
				const formPasswords = [
					...form.querySelectorAll<HTMLInputElement>('input[type="password"]')
				];
				if (formPasswords.length >= 2) {
					return true;
				}
				const hasNewPasswordAutocomplete = formPasswords.some((pw) =>
					(pw.getAttribute('autocomplete') ?? pw.autocomplete)
						.toLowerCase()
						.includes('new-password')
				);
				if (hasNewPasswordAutocomplete) {
					return true;
				}

				const submitText = [
					...form.querySelectorAll(
						'button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]'
					)
				]
					.map((el) =>
						[
							el instanceof HTMLInputElement ? el.value : el.textContent,
							el.getAttribute('aria-label') ?? '',
							el.getAttribute('alt') ?? ''
						].join(' ')
					)
					.join(' ')
					.replace(/\s+/g, ' ')
					.trim()
					.toLowerCase();

				const headingText = [
					...form.querySelectorAll('h1, h2, h3, h4, h5, h6, legend, [role="heading"]')
				]
					.map((el) => el.textContent)
					.join(' ')
					.replace(/\s+/g, ' ')
					.trim()
					.toLowerCase();

				const hasPrimaryLoginSubmit = /\b(?:sign\s*in|log\s*in|signin|login)\b/.test(submitText);
				const signupLabelRegex =
					/\b(?:sign\s*up|create\s+(?:an?\s+)?account|register|apply|join)\b/;
				if (
					!hasPrimaryLoginSubmit &&
					(signupLabelRegex.test(submitText) || signupLabelRegex.test(headingText))
				) {
					return true;
				}

				const dataInputs = [
					...form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
						'input, select, textarea'
					)
				].filter((el) => {
					if (el.hasAttribute('hidden')) {
						return false;
					}
					if (el instanceof HTMLInputElement) {
						const inputType = (el.getAttribute('type') ?? 'text').trim().toLowerCase();
						return !nonDataInputTypes.has(inputType);
					}
					return true;
				});

				if (dataInputs.length >= 4) {
					if (hasRegistrationFieldCue(form, dataInputs) || countWordsOutsideForms() >= 120) {
						return true;
					}
				}

				return false;
			}

			function hasRegistrationFieldCue(
				form: HTMLFormElement,
				dataInputs: (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[]
			): boolean {
				const tokenCueRegex =
					/\b(?:company|phone|tel|first\s*name|last\s*name|full\s*name|contact\s*name|confirm|organization|trade|role)\b/;
				const compactCueRegex =
					/(?:firstname|first_name|lastname|last_name|fullname|full_name|contactname|companyname)/;

				for (const el of dataInputs) {
					const labelText =
						el.id && form.querySelector(`label[for="${CSS.escape(el.id)}"]`)
							? (form.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent ?? '')
							: (el.closest('label')?.textContent ?? '');
					const raw = [
						el.getAttribute('type') ?? '',
						el.getAttribute('name') ?? '',
						el.getAttribute('id') ?? '',
						el.getAttribute('autocomplete') ?? '',
						el.getAttribute('placeholder') ?? '',
						el.getAttribute('aria-label') ?? '',
						labelText
					].join(' ');
					const lowerRaw = raw.toLowerCase();
					const normalizedTokens = raw
						.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
						.toLowerCase()
						.replace(/[_-]+/g, ' ');
					if (tokenCueRegex.test(normalizedTokens) || compactCueRegex.test(lowerRaw)) {
						return true;
					}
				}
				return false;
			}

			function countWordsOutsideForms(): number {
				const roots: HTMLElement[] = [];
				const mainEl = document.querySelector<HTMLElement>('main, [role="main"]');
				if (mainEl) {
					roots.push(mainEl);
				}
				const bodyEl = document.body as HTMLElement | null;
				if (bodyEl) {
					roots.push(bodyEl);
				}

				let maxWords = 0;
				for (const root of roots) {
					const clone = root.cloneNode(true) as HTMLElement;
					for (const noise of clone.querySelectorAll(
						'form, script, style, noscript, template, svg'
					)) {
						noise.remove();
					}
					const words = clone.textContent
						.trim()
						.split(/\s+/)
						.filter((w) => w.length > 0).length;
					if (words > maxWords) {
						maxWords = words;
					}
				}
				return maxWords;
			}

			function selectorFor(element: Element): string {
				if (element.id) {
					return `#${CSS.escape(element.id)}`;
				}

				const tag = element.tagName.toLowerCase();
				const parent = element.parentElement;
				if (!parent) {
					return tag;
				}

				const siblings = [...parent.children].filter(
					(sibling) => sibling.tagName === element.tagName
				);
				if (siblings.length <= 1) {
					return tag;
				}

				return `${tag}:nth-of-type(${siblings.indexOf(element) + 1})`;
			}
		}, skipSignupForms);

		return selector ? { type: 'login_form', selector } : null;
	} catch {
		return null;
	}
}

function buildDescription(authConfigured: boolean): string {
	if (authConfigured) {
		return (
			'Authentication was configured, but the scan still landed on a login page. ' +
			'Refresh the stored session or tighten the form recipe success selector.'
		);
	}

	return (
		'The scan landed on a login page instead of protected content. ' +
		'Configure authenticated scanning to scan the post-login surface.'
	);
}

function matchingLoginPattern(rawUrl: string): string | null {
	let pathname: string;
	try {
		pathname = new URL(rawUrl).pathname;
	} catch {
		pathname = rawUrl;
	}

	for (const pattern of LOGIN_PATH_PATTERNS) {
		if (pattern.test(pathname)) {
			return pattern.source;
		}
	}

	return null;
}

function isLoginPath(rawUrl: string): boolean {
	return matchingLoginPattern(rawUrl) !== null;
}

function safePageUrl(page: Page): string {
	try {
		return page.url();
	} catch {
		return '';
	}
}
