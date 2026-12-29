/**
 * Link Validation Utilities
 *
 * Pure functions for link checking and result processing.
 */

import type { IssueSeverity } from '../../core/types';
import type { LinkCheckResult } from './types';

import { followValidatedRedirects } from '../../core/redirect-guard';
import { BlockedTargetError, type TargetValidationPolicy } from '../../core/target-validation';

export const LINK_REQUEST_TIMEOUT_MS = 5_000;
const USER_AGENT = 'Stageflow-LinkChecker/1.0';

export type CookieProvider = (url: string) => Promise<string>;

async function fetchWithValidatedRedirects(
	url: string,
	method: 'HEAD' | 'GET',
	signal: AbortSignal,
	targetValidationPolicy: TargetValidationPolicy,
	cookiesForURL?: CookieProvider
): Promise<{ response: Response; redirects: string[] }> {
	let currentMethod: 'HEAD' | 'GET' = method;

	const { response, redirects } = await followValidatedRedirects<Response>(
		url,
		targetValidationPolicy,
		async (currentURL) => {
			const cookie = await cookiesForURL?.(currentURL);
			const hopResponse = await fetch(currentURL, {
				method: currentMethod,
				redirect: 'manual',
				signal,
				headers: {
					'User-Agent': USER_AGENT,
					...(cookie ? { Cookie: cookie } : {})
				}
			});

			if (hopResponse.status === 303) {
				currentMethod = 'GET';
			}

			let location: string | null;
			try {
				location = hopResponse.headers.get('location');
			} catch {
				location = null;
			}

			return { response: hopResponse, status: hopResponse.status, location };
		},
		{
			onDiscard: (resp) => {
				void resp.body?.cancel();
			}
		}
	);

	return { response, redirects };
}

/**
 * Maps HTTP status code to issue severity.
 */
export function getSeverityForStatus(status: number, isInternal = true): IssueSeverity {
	if (status === 0) {
		return 'serious';
	}
	if (status === 404) {
		return 'serious';
	}
	if (status >= 500) {
		return isInternal ? 'critical' : 'moderate';
	}
	if (status >= 400) {
		return 'moderate';
	}
	return 'minor';
}

const HEAD_RETRY_STATUSES = new Set([403, 405, 501]);

export function isUnverifiableStatus(status: number, isInternal = false): boolean {
	if (status === 401 || status === 403) {
		return !isInternal;
	}
	return status === 429 || status >= 600;
}

function isNonRetryableHeadError(err: unknown): boolean {
	const inspect = (item: unknown): boolean => {
		if (!item || typeof item !== 'object') {
			return false;
		}
		const candidate = item as { name?: unknown; code?: unknown; message?: unknown };
		if (candidate.name === 'AbortError' || candidate.name === 'TimeoutError') {
			return true;
		}
		if (
			candidate.code === 'ENOTFOUND' ||
			candidate.code === 'EAI_AGAIN' ||
			candidate.code === 'ABORT_ERR'
		) {
			return true;
		}
		if (
			typeof candidate.message === 'string' &&
			/\b(?:ENOTFOUND|EAI_AGAIN|Failed to resolve host|The operation was aborted)\b/i.test(
				candidate.message
			)
		) {
			return true;
		}
		return false;
	};

	if (inspect(err)) {
		return true;
	}
	const cause = err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
	return inspect(cause);
}

async function requestLink(
	url: string,
	method: 'HEAD' | 'GET',
	targetValidationPolicy: TargetValidationPolicy,
	cookiesForURL?: CookieProvider
): Promise<{ status: number; redirects: string[] }> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => {
		controller.abort();
	}, LINK_REQUEST_TIMEOUT_MS);
	try {
		const { response, redirects } = await fetchWithValidatedRedirects(
			url,
			method,
			controller.signal,
			targetValidationPolicy,
			cookiesForURL
		);
		void response.body?.cancel();
		return { status: response.status, redirects };
	} finally {
		clearTimeout(timeoutId);
	}
}

/**
 * Checks a single URL for availability, using HEAD with GET fallback (except on
 * blocked targets, DNS failures, or AbortError timeouts).
 */
export async function checkSingleLink(
	url: string,
	targetValidationPolicy: TargetValidationPolicy = { allowedOrigins: [] },
	cookiesForURL?: CookieProvider
): Promise<LinkCheckResult> {
	const normalizedURL = new URL(url);
	normalizedURL.hash = '';
	url = normalizedURL.href;
	const startTime = Date.now();
	const done = (
		status: number | null,
		error: string | null,
		redirects: string[]
	): LinkCheckResult => ({
		url,
		status,
		error,
		redirects,
		responseTime: Date.now() - startTime
	});

	let refusedHead: { status: number; redirects: string[] } | null = null;
	try {
		const head = await requestLink(url, 'HEAD', targetValidationPolicy, cookiesForURL);
		if (!HEAD_RETRY_STATUSES.has(head.status)) {
			return done(head.status, null, head.redirects);
		}
		refusedHead = head;
	} catch (headError) {
		if (headError instanceof BlockedTargetError) {
			return done(null, headError.message, []);
		}
		if (isNonRetryableHeadError(headError)) {
			return done(null, headError instanceof Error ? headError.message : 'Connection failed', []);
		}
		// HEAD failed for another protocol reason; some servers only answer GET.
	}

	try {
		const get = await requestLink(url, 'GET', targetValidationPolicy, cookiesForURL);
		return done(get.status, null, get.redirects);
	} catch (getError) {
		if (refusedHead) {
			return done(refusedHead.status, null, refusedHead.redirects);
		}
		return done(null, getError instanceof Error ? getError.message : 'Connection failed', []);
	}
}
