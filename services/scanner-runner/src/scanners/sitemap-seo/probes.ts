import { extractLinkHeaderCanonical, parseHtmlHeadSignals } from '../seo/checks/head-signals';
import { headerHasGoogleNoindex } from '../seo/checks/indexing';
import {
	classifyFetchErrorKind,
	fetchBoundedResource,
	lookupSharedLinkCache,
	type FetchedBoundedResource
} from '../seo/shared/crawler-http';
import { followValidatedRedirects } from '../../core/redirect-guard';
import type { TargetValidationPolicy } from '../../core/target-validation';
import type { LinkCheckResult } from '../link-checker/types';
import type { FetchedSitemapResource, ProbedImageLocHealth, ProbedSitemapUrlHealth } from './types';

export const MAX_ROBOTS_BYTES = 512 * 1024;
export const MAX_SITEMAP_XML_BYTES = 5 * 1024 * 1024;
const HEAD_HTML_SNIPPET_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_POOL_CONCURRENCY = 6;
const USER_AGENT = 'Stageflow-SitemapSEO/1.0';

export function looksLikeHtmlFallback(contentType: string, body: string): boolean {
	if (contentType.toLowerCase().includes('text/html')) {
		return true;
	}
	const trimmed = body.trimStart().slice(0, 200).toLowerCase();
	return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
}

export async function runWithConcurrencyPool<TInput, TOutput>(
	items: readonly TInput[],
	concurrency: number,
	worker: (item: TInput) => Promise<TOutput>
): Promise<TOutput[]> {
	const results = new Array<TOutput>(items.length);
	let cursor = 0;

	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		for (;;) {
			const idx = cursor;
			cursor += 1;
			if (idx >= items.length) {
				break;
			}
			const current = items[idx];
			if (current !== undefined) {
				results[idx] = await worker(current);
			}
		}
	});

	await Promise.all(runners);
	return results;
}

export async function fetchBoundedSitemapResource(
	url: string,
	maxBytes: number,
	targetValidationPolicy: TargetValidationPolicy,
	options?: {
		allowGzipDecompress?: boolean;
		sharedCache?: Map<string, Promise<FetchedBoundedResource>>;
	}
): Promise<FetchedSitemapResource> {
	return fetchBoundedResource({
		url,
		maxBytes,
		timeoutMs: PROBE_TIMEOUT_MS,
		userAgent: USER_AGENT,
		targetValidationPolicy,
		...(options?.allowGzipDecompress !== undefined
			? { allowGzipDecompress: options.allowGzipDecompress }
			: {}),
		...(options?.sharedCache !== undefined ? { sharedCache: options.sharedCache } : {})
	});
}

async function readBoundedSnippet(response: Response, maxBytes: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		return typeof response.text === 'function'
			? (await response.text().catch(() => '')).slice(0, maxBytes)
			: '';
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			const slice =
				total + value.byteLength > maxBytes ? value.subarray(0, maxBytes - total) : value;
			chunks.push(slice);
			total += slice.byteLength;
			if (total >= maxBytes) {
				await reader.cancel().catch(() => undefined);
				break;
			}
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString('utf8');
}

export async function probeSitemapLocUrls(params: {
	urls: string[];
	targetValidationPolicy: TargetValidationPolicy;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<ProbedSitemapUrlHealth[]> {
	const { urls, targetValidationPolicy, sharedLinkCache } = params;

	return runWithConcurrencyPool(urls, PROBE_POOL_CONCURRENCY, async (url) => {
		const normalizedKeyUrl = (() => {
			try {
				const u = new URL(url);
				u.hash = '';
				return u.href;
			} catch {
				return url;
			}
		})();

		// Fast-path reuse from sharedLinkCache if already known broken or redirected!
		const cachedLink = lookupSharedLinkCache(sharedLinkCache, normalizedKeyUrl);
		if (cachedLink) {
			const linkRes = await cachedLink;
			if (
				linkRes.error ||
				linkRes.redirects.length > 0 ||
				(linkRes.status !== null && linkRes.status >= 400)
			) {
				const cachedErrorKind = linkRes.error
					? /Blocked target URL/i.test(linkRes.error)
						? ('policy' as const)
						: /\b(?:aborted|timed?\s*out|timeout)\b/i.test(linkRes.error)
							? ('timeout' as const)
							: ('network' as const)
					: undefined;
				return {
					url,
					status: linkRes.status,
					redirects: linkRes.redirects,
					finalUrl: linkRes.redirects[linkRes.redirects.length - 1] ?? url,
					contentType: '',
					canonicalHref: null,
					isNoindex: false,
					error: linkRes.error,
					...(cachedErrorKind !== undefined ? { errorKind: cachedErrorKind } : {})
				};
			}
		}

		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
		}, PROBE_TIMEOUT_MS);

		try {
			const { response, finalURL, redirects } = await followValidatedRedirects<Response>(
				url,
				targetValidationPolicy,
				async (hopUrl) => {
					const resp = await fetch(hopUrl, {
						method: 'GET',
						redirect: 'manual',
						signal: controller.signal,
						headers: { 'User-Agent': USER_AGENT }
					});
					return {
						response: resp,
						status: resp.status,
						location: resp.headers.get('location')
					};
				},
				{
					onDiscard: (resp) => {
						void resp.body?.cancel();
					}
				}
			);

			const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
			const xRobotsTag = response.headers.get('x-robots-tag');
			const headerCanonical = extractLinkHeaderCanonical(response.headers.get('link'));
			let canonicalHref: string | null = null;
			let isNoindex = headerHasGoogleNoindex(xRobotsTag);

			if (response.status === 200 && redirects.length === 0 && contentType.includes('html')) {
				const snippet = await readBoundedSnippet(response, HEAD_HTML_SNIPPET_BYTES);
				const headSignals = parseHtmlHeadSignals(snippet);
				canonicalHref = headSignals.canonicalHref ?? headerCanonical;
				if (headSignals.hasNoindexMeta) {
					isNoindex = true;
				}
			} else {
				canonicalHref = response.status === 200 && redirects.length === 0 ? headerCanonical : null;
				void response.body?.cancel();
			}

			return {
				url,
				status: response.status,
				redirects,
				finalUrl: finalURL,
				contentType,
				canonicalHref,
				isNoindex,
				error: null
			};
		} catch (err) {
			return {
				url,
				status: null,
				redirects: [],
				finalUrl: url,
				contentType: '',
				canonicalHref: null,
				isNoindex: false,
				error: err instanceof Error ? err.message : String(err),
				errorKind: classifyFetchErrorKind(err)
			};
		} finally {
			clearTimeout(timer);
		}
	});
}

export async function probeSitemapImageLocUrls(params: {
	urls: string[];
	targetValidationPolicy: TargetValidationPolicy;
}): Promise<ProbedImageLocHealth[]> {
	const { urls, targetValidationPolicy } = params;

	return runWithConcurrencyPool(urls, PROBE_POOL_CONCURRENCY, async (url) => {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
		}, PROBE_TIMEOUT_MS);

		try {
			const headResult = await followValidatedRedirects<Response>(
				url,
				targetValidationPolicy,
				async (hopUrl) => {
					const resp = await fetch(hopUrl, {
						method: 'HEAD',
						redirect: 'manual',
						signal: controller.signal,
						headers: { 'User-Agent': USER_AGENT }
					});
					return {
						response: resp,
						status: resp.status,
						location: resp.headers.get('location')
					};
				},
				{
					onDiscard: (resp) => {
						void resp.body?.cancel();
					}
				}
			);

			const headCt = (headResult.response.headers.get('content-type') ?? '').toLowerCase();
			void headResult.response.body?.cancel();

			const shouldFallbackToGet =
				headResult.response.status === 403 ||
				headResult.response.status === 405 ||
				headResult.response.status === 501 ||
				(headResult.response.status === 200 && !headCt);

			if (!shouldFallbackToGet) {
				return {
					url,
					status: headResult.response.status,
					contentType: headCt,
					redirects: headResult.redirects,
					error: null
				};
			}

			const getResult = await followValidatedRedirects<Response>(
				url,
				targetValidationPolicy,
				async (hopUrl) => {
					const resp = await fetch(hopUrl, {
						method: 'GET',
						redirect: 'manual',
						signal: controller.signal,
						headers: { 'User-Agent': USER_AGENT }
					});
					return {
						response: resp,
						status: resp.status,
						location: resp.headers.get('location')
					};
				},
				{
					onDiscard: (resp) => {
						void resp.body?.cancel();
					}
				}
			);

			const getCt = (getResult.response.headers.get('content-type') ?? '').toLowerCase();
			void getResult.response.body?.cancel();

			return {
				url,
				status: getResult.response.status,
				contentType: getCt,
				redirects: getResult.redirects,
				error: null
			};
		} catch (err) {
			return {
				url,
				status: null,
				contentType: '',
				redirects: [],
				error: err instanceof Error ? err.message : String(err)
			};
		} finally {
			clearTimeout(timer);
		}
	});
}
