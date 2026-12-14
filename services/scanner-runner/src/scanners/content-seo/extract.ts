import type { Page } from 'playwright';
import type { NavigationResponseInfo } from '../../core/types';
import {
	extractNormalizedTypes,
	isLocalBusinessType,
	isOrganizationOrLocalBusinessType,
	isServiceType
} from '../schema-seo/helpers';
import type {
	ContentImageData,
	ContentInternalLinkData,
	ContentTelLinkData,
	PageContentSEOData
} from './types';

const PRODUCT_TYPES = new Set([
	'Product',
	'ProductGroup',
	'ProductModel',
	'IndividualProduct',
	'SomeProducts'
]);

function isProductType(typeName: string): boolean {
	return PRODUCT_TYPES.has(typeName);
}

interface RawContentSEODom {
	title: string | null;
	canonical: string | null;
	metaRobots: string[];
	jsonLdRawBlocks: string[];
	h1Texts: string[];
	editorialText: string;
	totalText: string;
	hasForm: boolean;
	nonSearchFormCount: number;
	telLinks: ContentTelLinkData[];
	mailtoEmails: string[];
	images: ContentImageData[];
	internalLinks: ContentInternalLinkData[];
}

function collectStringsFromField(raw: unknown, out: string[]): void {
	if (typeof raw === 'string' && raw.trim().length > 0) {
		out.push(raw.trim());
	} else if (Array.isArray(raw)) {
		for (const item of raw) {
			if (typeof item === 'string' && item.trim().length > 0) {
				out.push(item.trim());
			}
		}
	}
}

function normalizeEmailValue(raw: string): string | null {
	const cleaned = (raw.replace(/^mailto:/i, '').split('?')[0] ?? '').trim().toLowerCase();
	return cleaned.length >= 3 && cleaned.includes('@') ? cleaned : null;
}

function extractJsonLdContentSignals(rawBlocks: string[]): {
	hasOrganizationSchema: boolean;
	hasLocalBusinessSchema: boolean;
	hasServiceSchema: boolean;
	hasProductSchema: boolean;
	orgJsonLdPhones: string[];
	orgJsonLdEmails: string[];
} {
	let hasOrganizationSchema = false;
	let hasLocalBusinessSchema = false;
	let hasServiceSchema = false;
	let hasProductSchema = false;
	const phones = new Set<string>();
	const emails = new Set<string>();

	const visit = (node: unknown): void => {
		if (!node || typeof node !== 'object') {
			return;
		}
		if (Array.isArray(node)) {
			for (const item of node) {
				visit(item);
			}
			return;
		}
		const obj = node as Record<string, unknown>;
		const types = extractNormalizedTypes(obj);

		if (types.some(isLocalBusinessType)) {
			hasLocalBusinessSchema = true;
		}
		if (types.some(isOrganizationOrLocalBusinessType)) {
			hasOrganizationSchema = true;
			const rawPhones: string[] = [];
			collectStringsFromField(obj.telephone, rawPhones);
			if (
				rawPhones.length === 0 &&
				obj.contactPoint &&
				typeof obj.contactPoint === 'object' &&
				!Array.isArray(obj.contactPoint)
			) {
				collectStringsFromField((obj.contactPoint as Record<string, unknown>).telephone, rawPhones);
			}
			for (const p of rawPhones) {
				phones.add(p);
			}

			const rawEmails: string[] = [];
			collectStringsFromField(obj.email, rawEmails);
			if (
				rawEmails.length === 0 &&
				obj.contactPoint &&
				typeof obj.contactPoint === 'object' &&
				!Array.isArray(obj.contactPoint)
			) {
				collectStringsFromField((obj.contactPoint as Record<string, unknown>).email, rawEmails);
			}
			for (const e of rawEmails) {
				const norm = normalizeEmailValue(e);
				if (norm) {
					emails.add(norm);
				}
			}
		}
		if (types.some(isServiceType)) {
			hasServiceSchema = true;
		}
		if (types.some(isProductType)) {
			hasProductSchema = true;
		}

		for (const [key, val] of Object.entries(obj)) {
			if (key === '@context' || key === '@type' || key === '@id') {
				continue;
			}
			if (val && typeof val === 'object') {
				visit(val);
			}
		}
	};

	for (const raw of rawBlocks) {
		if (!raw.trim()) {
			continue;
		}
		try {
			visit(JSON.parse(raw));
		} catch {
			// Invalid JSON-LD syntax is reported by schema-seo and seo scanners
		}
	}

	return {
		hasOrganizationSchema,
		hasLocalBusinessSchema,
		hasServiceSchema,
		hasProductSchema,
		orgJsonLdPhones: [...phones],
		orgJsonLdEmails: [...emails]
	};
}

function extractHeaderCanonical(linkHeader: string | undefined): string | null {
	if (!linkHeader) {
		return null;
	}
	for (const entry of linkHeader.split(/,(?=\s*<)/)) {
		const urlMatch = /<([^>]+)>/.exec(entry);
		if (!urlMatch?.[1]) {
			continue;
		}
		const paramsPart = entry.slice(urlMatch.index + urlMatch[0].length);
		const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(paramsPart);
		const rels = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '')
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		if (rels.includes('canonical')) {
			return urlMatch[1].trim();
		}
	}
	return null;
}

function hasNoindexToken(directives: string[]): boolean {
	return directives.some((raw) =>
		raw
			.toLowerCase()
			.split(/[,\s;]+/)
			.some((tok) => tok === 'noindex' || tok === 'none')
	);
}

export function countEditorialWords(text: string): number {
	if (!text) {
		return 0;
	}
	return text.split(/\s+/).filter((tok) => /[\p{L}\p{N}]/u.test(tok)).length;
}

export function buildContentSEODataFromDom(
	dom: RawContentSEODom,
	pageUrl: string,
	navigationResponse?: NavigationResponseInfo
): PageContentSEOData {
	const rawHeaders = navigationResponse?.headers ?? {};
	const lowerHeaders: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawHeaders)) {
		const lower = k.toLowerCase();
		lowerHeaders[lower] = lower in lowerHeaders ? `${lowerHeaders[lower]}, ${v}` : v;
	}

	const xRobotsTag = lowerHeaders['x-robots-tag'];
	const headerCanonical = extractHeaderCanonical(lowerHeaders.link);
	const robotDirectives = [...dom.metaRobots, ...(xRobotsTag ? [xRobotsTag] : [])];
	const jsonLdSignals = extractJsonLdContentSignals(dom.jsonLdRawBlocks);

	const editorialWordCount = countEditorialWords(dom.editorialText);
	const rawTotalWordCount = countEditorialWords(dom.totalText);
	const totalWordCount = Math.max(rawTotalWordCount, editorialWordCount);
	const chromeWordRatio =
		totalWordCount > 0
			? Math.round(((totalWordCount - editorialWordCount) / totalWordCount) * 1000) / 1000
			: 0;

	return {
		url: pageUrl,
		...(navigationResponse?.status !== undefined ? { statusCode: navigationResponse.status } : {}),
		isNoindex: hasNoindexToken(robotDirectives),
		title: dom.title,
		canonical: dom.canonical ?? headerCanonical,
		h1Texts: dom.h1Texts,
		editorialText: dom.editorialText,
		editorialWordCount,
		totalWordCount,
		chromeWordRatio,
		hasForm: dom.hasForm,
		nonSearchFormCount: dom.nonSearchFormCount,
		...jsonLdSignals,
		telLinks: dom.telLinks,
		mailtoEmails: dom.mailtoEmails,
		images: dom.images,
		internalLinks: dom.internalLinks
	};
}

export async function extractContentSEOData(
	page: Page,
	pageUrl: string,
	options?: { navigationResponse?: NavigationResponseInfo }
): Promise<PageContentSEOData> {
	const dom = await page.evaluate((currentUrl) => {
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

		const normalizeResUrl = (raw: string, base: string): string => {
			const trimmed = raw.trim();
			if (!trimmed || /^(?:data:|blob:|javascript:)/i.test(trimmed)) {
				return trimmed;
			}
			try {
				const parsed = new URL(trimmed, base);
				parsed.hash = '';
				return parsed.toString();
			} catch {
				return trimmed;
			}
		};

		const extractSpacedText = (root: Element, stripSelector: string): string => {
			const clone = root.cloneNode(true) as Element;
			for (const excluded of clone.querySelectorAll(stripSelector)) {
				excluded.remove();
			}
			const chunks: string[] = [];
			const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
			let current = walker.nextNode();
			while (current) {
				const val = (current.nodeValue ?? '').trim();
				if (val.length > 0) {
					chunks.push(val);
				}
				current = walker.nextNode();
			}
			return chunks.join(' ').replace(/\s+/g, ' ').trim();
		};

		const collectMetaSignals = () => {
			const normalizedTitle = document.title.replace(/\s+/g, ' ').trim();
			const title = normalizedTitle.length > 0 ? normalizedTitle : null;

			let canonical: string | null = null;
			for (const el of document.querySelectorAll('head link[rel]')) {
				const rels = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
				if (rels.includes('canonical')) {
					const href = (el.getAttribute('href') ?? '').trim();
					if (href) {
						canonical = href;
						break;
					}
				}
			}

			const metaRobots: string[] = [];
			for (const el of document.querySelectorAll(
				'meta[name="robots" i], meta[name="googlebot" i]'
			)) {
				const content = (el.getAttribute('content') ?? '').trim();
				if (content) {
					metaRobots.push(content);
				}
			}

			const jsonLdRawBlocks: string[] = [];
			for (const el of document.querySelectorAll('script[type="application/ld+json" i]')) {
				jsonLdRawBlocks.push(el.textContent);
			}

			return { title, canonical, metaRobots, jsonLdRawBlocks };
		};

		const collectEditorialAndHeadings = () => {
			const h1Texts: string[] = [];
			for (const el of document.querySelectorAll('h1')) {
				const candidates = [
					el.textContent.trim(),
					(el.getAttribute('aria-label') ?? '').trim(),
					(el.querySelector('img[alt]')?.getAttribute('alt') ?? '').trim()
				];
				const txt = (candidates.find((s) => s.length > 0) ?? '').replace(/\s+/g, ' ').trim();
				if (txt) {
					h1Texts.push(txt);
				}
			}

			const forms = document.querySelectorAll('form');
			const hasForm = forms.length > 0;
			let nonSearchFormCount = 0;
			for (const formEl of forms) {
				if ((formEl.getAttribute('role') ?? '').toLowerCase() !== 'search') {
					nonSearchFormCount += 1;
				}
			}

			const body = document.body as HTMLElement | null;
			const totalStripSelector =
				'script, style, noscript, template, svg, [aria-hidden="true"], [hidden]';
			const totalText = body ? extractSpacedText(body, totalStripSelector) : '';

			const mainEl = document.querySelector('main, [role="main"]');
			const articles = document.querySelectorAll('article');
			const singleArticle = !mainEl && articles.length === 1 ? (articles[0] ?? null) : null;
			const dedicatedRoot = mainEl ?? singleArticle;

			let editorialText = '';
			if (dedicatedRoot) {
				editorialText = extractSpacedText(
					dedicatedRoot,
					'nav, footer, aside, form, script, style, noscript, template, svg, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"], [hidden]'
				);
			} else if (body) {
				editorialText = extractSpacedText(
					body,
					'header, nav, footer, aside, form, script, style, noscript, template, svg, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"], [hidden]'
				);
			}

			return {
				h1Texts,
				editorialText,
				totalText,
				hasForm,
				nonSearchFormCount
			};
		};

		const collectLinksAndContacts = () => {
			let currentOrigin = '';
			try {
				currentOrigin = new URL(currentUrl).origin;
			} catch {
				// ignore invalid URL
			}

			const chromeSelector =
				'header, nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
			const hasDedicatedMain = Boolean(document.querySelector('main, article, [role="main"]'));

			const telLinks: ContentTelLinkData[] = [];
			const mailtoSet = new Set<string>();
			const internalLinks: ContentInternalLinkData[] = [];

			for (const el of document.querySelectorAll('a[href]')) {
				const rawHref = (el.getAttribute('href') ?? '').trim();
				if (!rawHref) {
					continue;
				}

				if (/^tel:/i.test(rawHref)) {
					const style = window.getComputedStyle(el);
					const isHidden =
						style.display === 'none' ||
						style.visibility === 'hidden' ||
						style.opacity === '0' ||
						el.hasAttribute('hidden');
					telLinks.push({
						href: rawHref,
						rawNumber: rawHref.replace(/^tel:/i, '').trim(),
						isVisible: !isHidden
					});
					continue;
				}

				if (/^mailto:/i.test(rawHref)) {
					const rawEmail = (rawHref.replace(/^mailto:/i, '').split('?')[0] ?? '')
						.trim()
						.toLowerCase();
					if (rawEmail.length >= 3 && rawEmail.includes('@')) {
						mailtoSet.add(rawEmail);
					}
					continue;
				}

				if (rawHref.startsWith('#') || /^(?:javascript:|data:|blob:)/i.test(rawHref)) {
					continue;
				}

				let resolvedUrl = '';
				let isSameOrigin = false;
				try {
					const parsed = new URL(rawHref, currentUrl);
					if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
						isSameOrigin = parsed.origin === currentOrigin;
						parsed.hash = '';
						resolvedUrl = parsed.toString();
					}
				} catch {
					// ignore malformed href
				}

				if (!isSameOrigin || !resolvedUrl) {
					continue;
				}

				const relTokens = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
				const hasNofollow = relTokens.includes('nofollow');
				const inChrome = Boolean(el.closest(chromeSelector));
				const inContextual = hasDedicatedMain
					? Boolean(el.closest('main, article, [role="main"]')) && !inChrome
					: !inChrome;

				internalLinks.push({
					href: rawHref,
					resolvedUrl,
					text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 120),
					hasNofollow,
					zone: inContextual ? 'contextual' : 'chrome'
				});
			}

			return {
				telLinks,
				mailtoEmails: Array.from(mailtoSet),
				internalLinks
			};
		};

		const collectImagesWithTimings = () => {
			const resourceBytesByUrl = new Map<string, number>();
			const resourceEntries = performance.getEntriesByType(
				'resource'
			) as PerformanceResourceTiming[];
			for (const entry of resourceEntries) {
				const normName = normalizeResUrl(entry.name, currentUrl);
				if (!normName) {
					continue;
				}
				const weight = entry.transferSize > 0 ? entry.transferSize : entry.encodedBodySize;
				if (weight > 0) {
					const prev = resourceBytesByUrl.get(normName) ?? 0;
					if (weight > prev) {
						resourceBytesByUrl.set(normName, weight);
					}
				}
			}

			const images: ContentImageData[] = [];
			for (const img of document.querySelectorAll('img')) {
				const style = window.getComputedStyle(img);
				const rect = img.getBoundingClientRect();
				const isHidden =
					style.display === 'none' ||
					style.visibility === 'hidden' ||
					style.opacity === '0' ||
					img.hasAttribute('hidden');

				const rawAttrSrc = (img.getAttribute('src') ?? '').trim();
				const rawSrc =
					img.currentSrc.length > 0 ? img.currentSrc : img.src.length > 0 ? img.src : rawAttrSrc;
				const resolvedSrc = normalizeResUrl(rawSrc, currentUrl);

				const candidateKeys = [
					resolvedSrc,
					normalizeResUrl(img.currentSrc, currentUrl),
					normalizeResUrl(img.src, currentUrl),
					normalizeResUrl(rawAttrSrc, currentUrl)
				];
				let byteWeight = 0;
				for (const key of candidateKeys) {
					if (!key) {
						continue;
					}
					const found = resourceBytesByUrl.get(key);
					if (found !== undefined && found > byteWeight) {
						byteWeight = found;
					}
				}

				const srcset = (img.getAttribute('srcset') ?? '').trim();
				let hasPictureResponsiveSource = false;
				const parent = img.parentElement;
				if (parent?.tagName.toLowerCase() === 'picture') {
					for (const sourceEl of parent.querySelectorAll('source[srcset]')) {
						const sourceSrcset = (sourceEl.getAttribute('srcset') ?? '').trim();
						if (sourceSrcset.includes(',') || /\s\d+(?:\.\d+)?[wx]\b/i.test(sourceSrcset)) {
							hasPictureResponsiveSource = true;
							break;
						}
					}
				}

				images.push({
					src: resolvedSrc,
					rawSrc,
					srcset,
					hasResponsiveSrcset: srcset.length > 0 || hasPictureResponsiveSource,
					alt: img.getAttribute('alt'),
					byteWeight,
					rectWidth: Math.round(rect.width),
					rectHeight: Math.round(rect.height),
					naturalWidth: img.naturalWidth || 0,
					naturalHeight: img.naturalHeight || 0,
					isVisible: !isHidden && (rect.width > 0 || rect.height > 0 || img.naturalWidth > 0),
					selector: cssPath(img),
					html: img.outerHTML.slice(0, 240)
				});
			}

			return { images };
		};

		return {
			...collectMetaSignals(),
			...collectEditorialAndHeadings(),
			...collectLinksAndContacts(),
			...collectImagesWithTimings()
		};
	}, pageUrl);

	return buildContentSEODataFromDom(dom, pageUrl, options?.navigationResponse);
}
