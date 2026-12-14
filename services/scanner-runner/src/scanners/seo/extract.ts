import type { Page } from 'playwright';

import type { NavigationResponseInfo, ProvenanceMode } from '../../core/types';
import type {
	CanonicalTagData,
	HeadingData,
	HreflangTagData,
	ImageData,
	LinkData,
	MetaRobotsTagData,
	PageSEOData,
	SiteIconTagData,
	StructuredDataBlock
} from './types';

function parseLinkHeaderEntries(linkHeader: string | null): {
	canonicals: CanonicalTagData[];
	hreflangs: HreflangTagData[];
} {
	const canonicals: CanonicalTagData[] = [];
	const hreflangs: HreflangTagData[] = [];
	if (!linkHeader) {
		return { canonicals, hreflangs };
	}

	// Split comma-separated Link header values outside angle brackets
	const entries = linkHeader.split(/,(?=\s*<)/);
	for (const rawEntry of entries) {
		const urlMatch = /<([^>]+)>/.exec(rawEntry);
		if (!urlMatch?.[1]) {
			continue;
		}
		const href = urlMatch[1].trim();
		const paramsPart = rawEntry.slice(urlMatch.index + urlMatch[0].length);
		const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(paramsPart);
		const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '')
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);

		if (relTokens.includes('canonical')) {
			canonicals.push({
				href,
				inHead: true,
				source: 'header'
			});
		}

		if (relTokens.includes('alternate')) {
			const hreflangMatch = /;\s*hreflang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(
				paramsPart
			);
			const hreflang = (
				hreflangMatch?.[1] ??
				hreflangMatch?.[2] ??
				hreflangMatch?.[3] ??
				''
			).trim();
			if (hreflang) {
				hreflangs.push({
					hreflang,
					href,
					source: 'header'
				});
			}
		}
	}

	return { canonicals, hreflangs };
}

export async function extractSEOData(
	page: Page,
	url: string,
	options?: {
		navigationResponse?: NavigationResponseInfo;
		provenanceMode?: ProvenanceMode;
	}
): Promise<PageSEOData> {
	const domData = await page.evaluate((pageUrl) => {
		const cssPath = (el: Element): string => {
			const parts: string[] = [];
			let node: Element | null = el;
			while (node?.nodeType === 1 && node !== document.documentElement && parts.length < 6) {
				if (node.id) {
					parts.unshift(`#${CSS.escape(node.id)}`);
					break;
				}
				let part = node.tagName.toLowerCase();
				const parent: Element | null = node.parentElement;
				if (parent) {
					const nodeTag = node.tagName;
					const sameTag = Array.from(parent.children).filter((c) => c.tagName === nodeTag);
					if (sameTag.length > 1) {
						part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
					}
				}
				parts.unshift(part);
				node = node.parentElement;
			}
			return parts.join(' > ');
		};

		const getMeta = (name: string): string | null => {
			const el =
				document.querySelector(`meta[name="${name}" i]`) ??
				document.querySelector(`meta[property="${name}" i]`);
			return el?.getAttribute('content') ?? null;
		};

		const collectHeadings = (): HeadingData[] => {
			const out: HeadingData[] = [];
			for (const el of document.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
				const rawText = el.textContent.trim();
				const ariaLabel = (el.getAttribute('aria-label') ?? '').trim();
				const imgAlt =
					Array.from(el.querySelectorAll('img[alt]'))
						.map((img) => (img.getAttribute('alt') ?? '').trim())
						.find((alt) => alt.length > 0) ?? '';
				const svgTitle = (el.querySelector('svg title')?.textContent ?? '').trim();
				const accessible = [rawText, ariaLabel, imgAlt, svgTitle].find((s) => s.length > 0) ?? '';
				out.push({
					level: Number.parseInt(el.tagName.substring(1), 10),
					text: accessible.slice(0, 100),
					isEmpty: accessible.length === 0,
					selector: cssPath(el),
					html: el.outerHTML.slice(0, 200)
				});
			}
			return out;
		};

		const collectImages = (): ImageData[] => {
			const out: ImageData[] = [];
			for (const el of document.querySelectorAll('img')) {
				out.push({
					src: el.src,
					alt: el.getAttribute('alt'),
					width: el.naturalWidth || null,
					height: el.naturalHeight || null,
					selector: cssPath(el),
					html: el.outerHTML.slice(0, 200)
				});
			}
			return out;
		};

		const collectLinks = (): LinkData[] => {
			const out: LinkData[] = [];
			let currentHost: string;
			try {
				currentHost = new URL(pageUrl).host;
			} catch {
				currentHost = '';
			}
			for (const el of document.querySelectorAll('a[href]')) {
				const href = el.getAttribute('href') ?? '';
				let isInternal: boolean;
				let resolvedUrl: string | undefined;
				try {
					const linkUrl = new URL(href, pageUrl);
					isInternal = linkUrl.host === currentHost;
					if (linkUrl.protocol === 'http:' || linkUrl.protocol === 'https:') {
						linkUrl.hash = '';
						resolvedUrl = linkUrl.toString();
					}
				} catch {
					isInternal = href.startsWith('/') || href.startsWith('#');
				}

				const rawText = el.textContent.trim();
				const ariaLabel = (el.getAttribute('aria-label') ?? '').trim();
				const imgAlt =
					Array.from(el.querySelectorAll('img[alt]'))
						.map((img) => (img.getAttribute('alt') ?? '').trim())
						.find((alt) => alt.length > 0) ?? '';
				const accessibleText = [ariaLabel, rawText, imgAlt].find((s) => s.length > 0) ?? '';
				const relTokens = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);

				out.push({
					href,
					...(resolvedUrl !== undefined ? { resolvedUrl } : {}),
					text: rawText.slice(0, 100),
					accessibleText: accessibleText.slice(0, 150),
					isInternal,
					hasNofollow: relTokens.includes('nofollow'),
					selector: cssPath(el),
					html: el.outerHTML.slice(0, 200)
				});
			}
			return out;
		};

		const collectSocialAndStructured = () => {
			const ogTags: Record<string, string> = {};
			for (const el of document.querySelectorAll('meta[property^="og:" i], meta[name^="og:" i]')) {
				const property = (el.getAttribute('property') ?? el.getAttribute('name'))?.toLowerCase();
				const content = el.getAttribute('content');
				if (property && content) {
					ogTags[property] = content;
				}
			}

			const twitterTags: Record<string, string> = {};
			for (const el of document.querySelectorAll(
				'meta[name^="twitter:" i], meta[property^="twitter:" i]'
			)) {
				const name = (el.getAttribute('name') ?? el.getAttribute('property'))?.toLowerCase();
				const content = el.getAttribute('content');
				if (name && content) {
					twitterTags[name] = content;
				}
			}

			const structuredData: unknown[] = [];
			const structuredDataBlocks: StructuredDataBlock[] = [];
			for (const el of document.querySelectorAll('script[type="application/ld+json" i]')) {
				const raw = el.textContent.trim();
				const selector = cssPath(el);
				const html = el.outerHTML.slice(0, 240);
				try {
					const parsed: unknown = JSON.parse(raw);
					structuredData.push(parsed);
					structuredDataBlocks.push({ raw, parsed, selector, html });
				} catch (err) {
					structuredDataBlocks.push({
						raw,
						parseError: err instanceof Error ? err.message : String(err),
						selector,
						html
					});
				}
			}

			return { ogTags, twitterTags, structuredData, structuredDataBlocks };
		};

		const collectIndexingAndAlternates = () => {
			const metaRobotsTags: MetaRobotsTagData[] = [];
			for (const el of document.querySelectorAll(
				'meta[name="robots" i], meta[name="googlebot" i], meta[name="bingbot" i]'
			)) {
				const name = (el.getAttribute('name') ?? '').toLowerCase();
				const content = el.getAttribute('content') ?? '';
				metaRobotsTags.push({
					name,
					content,
					selector: cssPath(el),
					html: el.outerHTML.slice(0, 200)
				});
			}

			const canonicalTags: CanonicalTagData[] = [];
			for (const el of document.querySelectorAll('link[rel]')) {
				const relTokens = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
				if (relTokens.includes('canonical')) {
					canonicalTags.push({
						href: (el.getAttribute('href') ?? '').trim(),
						inHead: Boolean(el.closest('head')),
						source: 'html',
						selector: cssPath(el),
						html: el.outerHTML.slice(0, 200)
					});
				}
			}

			const hreflangTags: HreflangTagData[] = [];
			for (const el of document.querySelectorAll('link[rel][hreflang]')) {
				const relTokens = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
				if (relTokens.includes('alternate')) {
					hreflangTags.push({
						hreflang: (el.getAttribute('hreflang') ?? '').trim(),
						href: (el.getAttribute('href') ?? '').trim(),
						source: 'html',
						selector: cssPath(el),
						html: el.outerHTML.slice(0, 200)
					});
				}
			}

			const icons: SiteIconTagData[] = [];
			for (const el of document.querySelectorAll('link[rel]')) {
				const relLower = (el.getAttribute('rel') ?? '').trim().toLowerCase();
				const relTokens = relLower.split(/\s+/).filter(Boolean);
				const isIconOrManifest =
					relTokens.includes('icon') ||
					relTokens.includes('apple-touch-icon') ||
					relTokens.includes('apple-touch-icon-precomposed') ||
					relTokens.includes('manifest');
				if (isIconOrManifest) {
					icons.push({
						rel: relLower,
						href: (el.getAttribute('href') ?? '').trim(),
						sizes: (el.getAttribute('sizes') ?? '').trim(),
						type: (el.getAttribute('type') ?? '').trim(),
						selector: cssPath(el),
						html: el.outerHTML.slice(0, 220)
					});
				}
			}

			const anchorIdSet = new Set<string>();
			for (const el of document.querySelectorAll('[id]')) {
				const id = el.id.trim();
				if (id) {
					anchorIdSet.add(id);
				}
			}
			for (const el of document.querySelectorAll('a[name]')) {
				const name = (el.getAttribute('name') ?? '').trim();
				if (name) {
					anchorIdSet.add(name);
				}
			}

			return {
				metaRobotsTags,
				canonicalTags,
				hreflangTags,
				icons,
				anchorIds: Array.from(anchorIdSet)
			};
		};

		const headings = collectHeadings();
		const images = collectImages();
		const links = collectLinks();
		const { ogTags, twitterTags, structuredData, structuredDataBlocks } =
			collectSocialAndStructured();
		const { metaRobotsTags, canonicalTags, hreflangTags, icons, anchorIds } =
			collectIndexingAndAlternates();

		const body = document.body as HTMLElement | null;
		const bodyText = body ? body.innerText || '' : '';
		const wordCount = bodyText.split(/\s+/).filter((word) => word.length > 0).length;
		const headCanonical = canonicalTags.find((tag) => tag.inHead && tag.href.length > 0)?.href;
		const anyCanonical = canonicalTags.find((tag) => tag.href.length > 0)?.href;

		const outerHtml = document.documentElement.outerHTML;
		const htmlByteLength = new TextEncoder().encode(outerHtml).byteLength;

		let ttfbMs: number | null = null;
		try {
			const navEntries = performance.getEntriesByType(
				'navigation'
			) as PerformanceNavigationTiming[];
			const nav = navEntries[0];
			if (
				nav &&
				typeof nav.responseStart === 'number' &&
				typeof nav.requestStart === 'number' &&
				nav.requestStart >= 0 &&
				nav.responseStart > nav.requestStart
			) {
				ttfbMs = Math.round(nav.responseStart - nav.requestStart);
			}
		} catch {
			ttfbMs = null;
		}

		return {
			title: document.title || null,
			description: getMeta('description'),
			canonical: headCanonical ?? anyCanonical ?? null,
			robots: getMeta('robots'),
			googlebot: getMeta('googlebot'),
			bingbot: getMeta('bingbot'),
			metaRobotsTags,
			canonicalTags,
			hreflangTags,
			icons,
			anchorIds,
			htmlByteLength,
			ttfbMs,
			structuredDataBlocks,
			viewport: getMeta('viewport'),
			charset:
				document.characterSet ||
				(document.querySelector('meta[charset]')?.getAttribute('charset') ?? null),
			language: document.documentElement.lang || null,
			headings,
			images,
			links,
			ogTags,
			twitterTags,
			structuredData,
			wordCount,
			url: pageUrl
		};
	}, url);

	const rawHeaders = options?.navigationResponse?.headers ?? {};
	const hasNavigationHeaders = Object.keys(rawHeaders).length > 0;
	const lowerHeaders: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawHeaders)) {
		const lower = k.toLowerCase();
		lowerHeaders[lower] = lower in lowerHeaders ? `${lowerHeaders[lower]}, ${v}` : v;
	}

	const xRobotsTag = lowerHeaders['x-robots-tag'] ?? null;
	const rawContentEncoding = lowerHeaders['content-encoding']?.trim().toLowerCase() ?? '';
	const contentEncoding = rawContentEncoding.length > 0 ? rawContentEncoding : null;
	const linkHeader = lowerHeaders.link ?? null;
	const parsedLinkHeader = parseLinkHeaderEntries(linkHeader);

	const mergedCanonicals = [...domData.canonicalTags, ...parsedLinkHeader.canonicals];
	const mergedHreflangs = [...domData.hreflangTags, ...parsedLinkHeader.hreflangs];
	const effectiveCanonical = domData.canonical ?? parsedLinkHeader.canonicals[0]?.href ?? null;

	const optionalDom = domData as Partial<PageSEOData>;
	return {
		...domData,
		canonical: effectiveCanonical,
		xRobotsTag,
		linkHeader,
		hasNavigationHeaders,
		contentEncoding,
		htmlByteLength: optionalDom.htmlByteLength ?? 0,
		ttfbMs: optionalDom.ttfbMs ?? null,
		canonicalTags: mergedCanonicals,
		hreflangTags: mergedHreflangs,
		...(options?.navigationResponse?.status !== undefined
			? { statusCode: options.navigationResponse.status }
			: {}),
		...(options?.navigationResponse?.redirectChain !== undefined
			? { redirectChain: options.navigationResponse.redirectChain }
			: {}),
		...(options?.provenanceMode !== undefined ? { provenanceMode: options.provenanceMode } : {})
	};
}
