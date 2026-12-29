import { gunzip as gunzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import { followValidatedRedirects } from '../../../core/redirect-guard';
import { BlockedTargetError, type TargetValidationPolicy } from '../../../core/target-validation';
import type { LinkCheckResult } from '../../link-checker/types';
import { decodeHtmlEntities } from '../checks/head-signals';

const gunzip = promisify(gunzipCallback);

export type CrawlerFetchErrorKind = 'policy' | 'timeout' | 'network';

export interface FetchedBoundedResource {
	url: string;
	status: number | null;
	contentType: string;
	xRobotsTag: string | null;
	body: string;
	exceededLimit: boolean;
	error: string | null;
	errorKind?: CrawlerFetchErrorKind;
}

export function classifyFetchErrorKind(err: unknown): CrawlerFetchErrorKind {
	if (err instanceof BlockedTargetError) {
		return 'policy';
	}
	const inspect = (candidate: unknown): boolean => {
		if (!candidate || typeof candidate !== 'object') {
			return false;
		}
		const rec = candidate as { name?: unknown; code?: unknown; message?: unknown };
		if (rec.name === 'AbortError' || rec.name === 'TimeoutError') {
			return true;
		}
		if (
			rec.code === 'ABORT_ERR' ||
			rec.code === 'ETIMEDOUT' ||
			rec.code === 'UND_ERR_CONNECT_TIMEOUT'
		) {
			return true;
		}
		if (
			typeof rec.message === 'string' &&
			/\b(?:aborted|timed?\s*out|timeout)\b/i.test(rec.message)
		) {
			return true;
		}
		return false;
	};

	if (inspect(err)) {
		return 'timeout';
	}
	const cause = err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
	if (inspect(cause)) {
		return 'timeout';
	}
	return 'network';
}

export function decodeXmlText(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) {
		return '';
	}
	if (!trimmed.includes('<![CDATA[')) {
		return decodeHtmlEntities(trimmed);
	}
	let out = '';
	let i = 0;
	while (i < trimmed.length) {
		const start = trimmed.indexOf('<![CDATA[', i);
		if (start === -1) {
			out += decodeHtmlEntities(trimmed.slice(i));
			break;
		}
		if (start > i) {
			out += decodeHtmlEntities(trimmed.slice(i, start));
		}
		const contentStart = start + '<![CDATA['.length;
		const end = trimmed.indexOf(']]>', contentStart);
		if (end === -1) {
			out += trimmed.slice(contentStart);
			break;
		}
		out += trimmed.slice(contentStart, end);
		i = end + ']]>'.length;
	}
	return out.trim();
}

async function decodePossiblyGzippedBuffer(
	rawBuffer: Buffer,
	maxBytes: number,
	allowGzipDecompress: boolean
): Promise<{ body: string; exceededLimit: boolean; error: string | null }> {
	if (
		allowGzipDecompress &&
		rawBuffer.length >= 2 &&
		rawBuffer[0] === 0x1f &&
		rawBuffer[1] === 0x8b
	) {
		try {
			const inflated = await gunzip(rawBuffer, { maxOutputLength: maxBytes });
			return { body: inflated.toString('utf8'), exceededLimit: false, error: null };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === 'ERR_BUFFER_TOO_LARGE') {
				return { body: '', exceededLimit: true, error: null };
			}
			return {
				body: '',
				exceededLimit: false,
				error: `failed to decompress gzipped resource: ${err instanceof Error ? err.message : String(err)}`
			};
		}
	}

	return { body: rawBuffer.toString('utf8'), exceededLimit: false, error: null };
}

export async function fetchBoundedResource(params: {
	url: string;
	maxBytes: number;
	timeoutMs: number;
	userAgent: string;
	targetValidationPolicy: TargetValidationPolicy;
	allowGzipDecompress?: boolean;
	sharedCache?: Map<string, Promise<FetchedBoundedResource>>;
}): Promise<FetchedBoundedResource> {
	const {
		url,
		maxBytes,
		timeoutMs,
		userAgent,
		targetValidationPolicy,
		allowGzipDecompress = false,
		sharedCache
	} = params;

	const cacheKey = `${url}\n${maxBytes}\n${allowGzipDecompress ? 'gz' : 'raw'}`;
	const cached = sharedCache?.get(cacheKey);
	if (cached) {
		return cached;
	}

	const task = (async (): Promise<FetchedBoundedResource> => {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
		}, timeoutMs);

		try {
			const { response, finalURL } = await followValidatedRedirects<Response>(
				url,
				targetValidationPolicy,
				async (hopUrl) => {
					const resp = await fetch(hopUrl, {
						method: 'GET',
						redirect: 'manual',
						signal: controller.signal,
						headers: { 'User-Agent': userAgent }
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

			const contentType = response.headers.get('content-type') ?? '';
			const xRobotsTag = response.headers.get('x-robots-tag');
			const reader = response.body?.getReader();

			if (!reader) {
				const fallbackText =
					typeof response.text === 'function' ? await response.text().catch(() => '') : '';
				const byteLen = Buffer.byteLength(fallbackText, 'utf8');
				return {
					url: finalURL,
					status: response.status,
					contentType,
					xRobotsTag,
					body: byteLen > maxBytes ? fallbackText.slice(0, maxBytes) : fallbackText,
					exceededLimit: byteLen > maxBytes,
					error: null
				};
			}

			const chunks: Uint8Array[] = [];
			let total = 0;
			let exceededLimit = false;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}
					if (total + value.byteLength > maxBytes) {
						exceededLimit = true;
						await reader.cancel().catch(() => undefined);
						break;
					}
					chunks.push(value);
					total += value.byteLength;
				}
			} finally {
				reader.releaseLock();
			}

			if (exceededLimit) {
				return {
					url: finalURL,
					status: response.status,
					contentType,
					xRobotsTag,
					body: '',
					exceededLimit: true,
					error: null
				};
			}

			const rawBuffer = Buffer.concat(chunks);
			const decoded = await decodePossiblyGzippedBuffer(rawBuffer, maxBytes, allowGzipDecompress);

			return {
				url: finalURL,
				status: response.status,
				contentType,
				xRobotsTag,
				body: decoded.body,
				exceededLimit: decoded.exceededLimit,
				error: decoded.error,
				...(decoded.error ? { errorKind: 'network' as const } : {})
			};
		} catch (err) {
			const errorKind = classifyFetchErrorKind(err);
			return {
				url,
				status: null,
				contentType: '',
				xRobotsTag: null,
				body: '',
				exceededLimit: false,
				error: err instanceof Error ? err.message : String(err),
				errorKind
			};
		} finally {
			clearTimeout(timer);
		}
	})();

	sharedCache?.set(cacheKey, task);
	return task;
}

const NEWLINE_JOINED_NAV_HEADERS = new Set(['x-robots-tag', 'set-cookie']);

export function normalizeNavigationHeaders(
	rawHeaders: Record<string, string> | undefined
): Record<string, string> {
	const normalized: Record<string, string> = {};
	if (!rawHeaders) {
		return normalized;
	}
	for (const [key, value] of Object.entries(rawHeaders)) {
		const lower = key.toLowerCase();
		if (lower in normalized) {
			const sep = NEWLINE_JOINED_NAV_HEADERS.has(lower) ? '\n' : ', ';
			normalized[lower] = `${normalized[lower]}${sep}${value}`;
		} else {
			normalized[lower] = value;
		}
	}
	return normalized;
}

/**
 * Looks up a URL in the shared link-checker cache. Prefers an exact unauthenticated
 * key (`${url}\n`), then falls back to an authenticated entry for the same URL
 * within the same job so `seo` and `sitemap-seo` avoid redundant fetches on
 * authenticated scans.
 */
export function lookupSharedLinkCache(
	cache: Map<string, Promise<LinkCheckResult>> | undefined,
	url: string
): Promise<LinkCheckResult> | undefined {
	if (!cache) {
		return undefined;
	}
	const prefix = `${url}\n`;
	const exact = cache.get(prefix);
	if (exact) {
		return exact;
	}
	for (const [key, entry] of cache) {
		if (key.startsWith(prefix)) {
			return entry;
		}
	}
	return undefined;
}
