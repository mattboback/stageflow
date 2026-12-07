import type { Page } from 'playwright';
import type { NavigationResponseInfo } from '../../core/types';
import {
	asNonEmptyString,
	extractNormalizedTypes,
	isLocalBusinessType,
	isOrganizationOrLocalBusinessType,
	isPhoneBearingType,
	isServiceType
} from '../schema-seo/helpers';
import type {
	ContextualInternalLinkData,
	MarketingImageData,
	PageMarketingSEOData,
	PreloadedImageData,
	TelLinkData
} from './types';

const REGION_EXPANSIONS: Record<string, string[]> = {
	ON: ['Ontario', 'GTA', 'Greater Toronto Area'],
	BC: ['British Columbia'],
	AB: ['Alberta'],
	QC: ['Quebec'],
	MB: ['Manitoba'],
	SK: ['Saskatchewan'],
	NS: ['Nova Scotia'],
	NB: ['New Brunswick'],
	CA: ['California'],
	NY: ['New York'],
	TX: ['Texas'],
	FL: ['Florida'],
	IL: ['Illinois'],
	WA: ['Washington'],
	PA: ['Pennsylvania'],
	OH: ['Ohio'],
	GA: ['Georgia'],
	NC: ['North Carolina'],
	MI: ['Michigan'],
	NJ: ['New Jersey'],
	VA: ['Virginia'],
	MA: ['Massachusetts'],
	AZ: ['Arizona'],
	CO: ['Colorado']
};

interface RawMarketingDom {
	title: string | null;
	titlePixelWidth: number;
	description: string | null;
	descriptionPixelWidth: number;
	canonical: string | null;
	metaRobots: string[];
	ogImage: string | null;
	ogImageSelector?: string;
	ogImageHtml?: string;
	jsonLdRawBlocks: string[];
	visiblePhones: string[];
	telLinks: TelLinkData[];
	mailtoLinksCount: number;
	leadFormCount: number;
	mainCtaLinksCount: number;
	h1Texts: string[];
	mainText: string;
	introText150Words: string;
	wordCount: number;
	preloadedImages: PreloadedImageData[];
	images: MarketingImageData[];
	chromeInternalLinkCount: number;
	contextualInternalLinks: ContextualInternalLinkData[];
}

function collectGeoStringsFromAreaServed(areaServed: unknown, out: Set<string>): void {
	if (!areaServed) {
		return;
	}
	if (typeof areaServed === 'string') {
		const trimmed = areaServed.trim();
		if (trimmed.length >= 2) {
			out.add(trimmed);
		}
		return;
	}
	if (Array.isArray(areaServed)) {
		for (const entry of areaServed) {
			collectGeoStringsFromAreaServed(entry, out);
		}
		return;
	}
	if (typeof areaServed === 'object') {
		const obj = areaServed as Record<string, unknown>;
		const name = asNonEmptyString(obj.name) ?? asNonEmptyString(obj.addressLocality);
		if (name && name.length >= 2) {
			out.add(name);
		}
	}
}

function collectGeoStringsFromAddress(address: unknown, out: Set<string>): void {
	if (!address) {
		return;
	}
	if (Array.isArray(address)) {
		for (const item of address) {
			collectGeoStringsFromAddress(item, out);
		}
		return;
	}
	if (typeof address === 'object') {
		const obj = address as Record<string, unknown>;
		const locality = asNonEmptyString(obj.addressLocality);
		if (locality && locality.length >= 2) {
			out.add(locality);
		}
		const region = asNonEmptyString(obj.addressRegion);
		if (region && region.length >= 2) {
			out.add(region);
			const expanded = REGION_EXPANSIONS[region.toUpperCase()];
			if (expanded) {
				for (const item of expanded) {
					out.add(item);
				}
			}
		}
	}
}

function extractJsonLdMarketingSignals(rawBlocks: string[]): {
	hasLocalBusinessSchema: boolean;
	hasServiceSchema: boolean;
	jsonLdPhones: string[];
	geoSignals: string[];
	jsonLdImageUrls: string[];
} {
	let hasLocalBusinessSchema = false;
	let hasServiceSchema = false;
	const phones = new Set<string>();
	const geoSet = new Set<string>();
	const imageUrls = new Set<string>();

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
		if (types.some(isServiceType)) {
			hasServiceSchema = true;
		}

		if (types.some(isPhoneBearingType) || obj.telephone !== undefined) {
			const tel = obj.telephone;
			if (typeof tel === 'string' && tel.trim()) {
				phones.add(tel.trim());
			} else if (Array.isArray(tel)) {
				for (const t of tel) {
					if (typeof t === 'string' && t.trim()) {
						phones.add(t.trim());
					}
				}
			}
		}

		if (types.some(isOrganizationOrLocalBusinessType) || types.some(isServiceType)) {
			collectGeoStringsFromAddress(obj.address, geoSet);
			collectGeoStringsFromAreaServed(obj.areaServed, geoSet);
		}

		if (types.includes('ImageObject')) {
			const imgUrl = asNonEmptyString(obj.contentUrl) ?? asNonEmptyString(obj.url);
			if (imgUrl && /^https?:\/\//i.test(imgUrl)) {
				imageUrls.add(imgUrl);
			}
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
			// Syntax errors are handled by schema-seo / seo
		}
	}

	return {
		hasLocalBusinessSchema,
		hasServiceSchema,
		jsonLdPhones: [...phones],
		geoSignals: [...geoSet],
		jsonLdImageUrls: [...imageUrls]
	};
}

function hasNoindexToken(directives: string[]): boolean {
	return directives.some((raw) =>
		raw
			.toLowerCase()
			.split(/[,\s;]+/)
			.some((tok) => tok === 'noindex' || tok === 'none')
	);
}

export function buildMarketingDataFromDom(
	dom: RawMarketingDom,
	pageUrl: string,
	navigationResponse?: NavigationResponseInfo
): PageMarketingSEOData {
	const rawHeaders = navigationResponse?.headers ?? {};
	const lowerHeaders: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawHeaders)) {
		const lower = k.toLowerCase();
		lowerHeaders[lower] = lower in lowerHeaders ? `${lowerHeaders[lower]}, ${v}` : v;
	}

	const xRobotsTag = lowerHeaders['x-robots-tag'];
	const robotDirectives = [...dom.metaRobots, ...(xRobotsTag ? [xRobotsTag] : [])];
	const jsonLdSignals = extractJsonLdMarketingSignals(dom.jsonLdRawBlocks);

	return {
		url: pageUrl,
		...(navigationResponse?.status !== undefined ? { statusCode: navigationResponse.status } : {}),
		isNoindex: hasNoindexToken(robotDirectives),
		title: dom.title,
		titlePixelWidth: dom.titlePixelWidth,
		description: dom.description,
		descriptionPixelWidth: dom.descriptionPixelWidth,
		canonical: dom.canonical,
		ogImage: dom.ogImage,
		...(dom.ogImageSelector !== undefined ? { ogImageSelector: dom.ogImageSelector } : {}),
		...(dom.ogImageHtml !== undefined ? { ogImageHtml: dom.ogImageHtml } : {}),
		...jsonLdSignals,
		visiblePhones: dom.visiblePhones,
		telLinks: dom.telLinks,
		mailtoLinksCount: dom.mailtoLinksCount,
		leadFormCount: dom.leadFormCount,
		mainCtaLinksCount: dom.mainCtaLinksCount,
		h1Texts: dom.h1Texts,
		mainText: dom.mainText,
		introText150Words: dom.introText150Words,
		wordCount: dom.wordCount,
		preloadedImages: dom.preloadedImages,
		images: dom.images,
		chromeInternalLinkCount: dom.chromeInternalLinkCount,
		contextualInternalLinks: dom.contextualInternalLinks
	};
}

export async function extractMarketingSEOData(
	page: Page,
	pageUrl: string,
	options?: { navigationResponse?: NavigationResponseInfo }
): Promise<PageMarketingSEOData> {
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

		const measurePx = (text: string, font: string): number => {
			const canvas = document.createElement('canvas');
			const ctx = canvas.getContext('2d');
			if (!ctx) {
				return Math.round(text.length * (font.startsWith('20px') ? 9.5 : 6.8));
			}
			ctx.font = font;
			return Math.round(ctx.measureText(text).width * 10) / 10;
		};

		const collectMetaAndSerpWidths = () => {
			const normalizedTitle = document.title.replace(/\s+/g, ' ').trim();
			const title = normalizedTitle.length > 0 ? normalizedTitle : null;
			const titlePixelWidth = title ? measurePx(title, '20px Arial, sans-serif') : 0;

			const descEl =
				document.querySelector('meta[name="description" i]') ??
				document.querySelector('meta[property="description" i]');
			const rawDesc = (descEl?.getAttribute('content') ?? '').replace(/\s+/g, ' ').trim();
			const description = rawDesc.length > 0 ? rawDesc : null;
			const descriptionPixelWidth = description
				? measurePx(description, '14px Arial, sans-serif')
				: 0;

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

			const ogImgEl =
				document.querySelector('meta[property="og:image" i]') ??
				document.querySelector('meta[property="og:image:url" i]');
			const rawOgImg = (ogImgEl?.getAttribute('content') ?? '').trim();
			const ogImage = rawOgImg.length > 0 ? rawOgImg : null;
			const ogImageSelector = ogImgEl ? cssPath(ogImgEl) : undefined;
			const ogImageHtml = ogImgEl ? ogImgEl.outerHTML.slice(0, 240) : undefined;

			const jsonLdRawBlocks: string[] = [];
			for (const el of document.querySelectorAll('script[type="application/ld+json" i]')) {
				jsonLdRawBlocks.push(el.textContent);
			}

			return {
				title,
				titlePixelWidth,
				description,
				descriptionPixelWidth,
				canonical,
				metaRobots,
				ogImage,
				...(ogImageSelector !== undefined ? { ogImageSelector } : {}),
				...(ogImageHtml !== undefined ? { ogImageHtml } : {}),
				jsonLdRawBlocks
			};
		};

		const collectConversionAndCopySignals = () => {
			const body = document.body as HTMLElement | null;
			const bodyText = body ? body.innerText || '' : '';
			const wordCount = bodyText.split(/\s+/).filter((w) => w.length > 0).length;

			const phoneRegex =
				/(?:^|[^\d+])((?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4})(?=$|[^\d])/g;
			const phoneMatches = new Set<string>();
			let phoneMatch: RegExpExecArray | null;
			while ((phoneMatch = phoneRegex.exec(bodyText)) !== null) {
				const matched = phoneMatch[1]?.trim();
				if (matched) {
					phoneMatches.add(matched);
				}
			}

			const telLinks: TelLinkData[] = [];
			let mailtoLinksCount = 0;
			for (const el of document.querySelectorAll('a[href]')) {
				const rawHref = (el.getAttribute('href') ?? '').trim();
				if (/^tel:/i.test(rawHref)) {
					telLinks.push({
						href: rawHref,
						rawNumber: rawHref.replace(/^tel:/i, '').trim(),
						text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 100),
						selector: cssPath(el),
						html: el.outerHTML.slice(0, 220)
					});
				} else if (/^mailto:/i.test(rawHref)) {
					mailtoLinksCount += 1;
				}
			}

			let leadFormCount = 0;
			for (const formEl of document.querySelectorAll('form')) {
				if ((formEl.getAttribute('role') ?? '').toLowerCase() !== 'search') {
					leadFormCount += 1;
				}
			}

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

			const mainRoot =
				document.querySelector('main, [role="main"]') ?? document.querySelector('article') ?? null;
			let mainText = '';
			if (mainRoot) {
				mainText = ((mainRoot as HTMLElement).innerText || mainRoot.textContent || '')
					.replace(/\s+/g, ' ')
					.trim();
			} else if (body) {
				const clone = body.cloneNode(true) as HTMLElement;
				for (const chrome of clone.querySelectorAll(
					'nav, header, footer, script, style, noscript, [role="navigation"], [role="banner"], [role="contentinfo"]'
				)) {
					chrome.remove();
				}
				mainText = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
			}
			const introText150Words = mainText.split(/\s+/).filter(Boolean).slice(0, 150).join(' ');

			return {
				visiblePhones: Array.from(phoneMatches),
				telLinks,
				mailtoLinksCount,
				leadFormCount,
				h1Texts,
				mainText,
				introText150Words,
				wordCount
			};
		};

		const collectLinksAndCtas = () => {
			let currentOrigin = '';
			let currentPath = '';
			try {
				const parsedCurrent = new URL(currentUrl);
				currentOrigin = parsedCurrent.origin;
				currentPath = parsedCurrent.pathname.replace(/\/+$/, '') || '/';
			} catch {
				// ignore invalid pageUrl
			}

			const genericAnchors = new Set([
				'click here',
				'here',
				'read more',
				'learn more',
				'more',
				'more info',
				'details',
				'view details',
				'link',
				'this page',
				'this link',
				'see more',
				'find out more',
				'continue',
				'go'
			]);

			const chromeSelector =
				'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
			const hasDedicatedMain = Boolean(document.querySelector('main, article, [role="main"]'));

			let chromeInternalLinkCount = 0;
			let mainCtaLinksCount = 0;
			const contextualInternalLinks: ContextualInternalLinkData[] = [];
			const ctaHrefRegex =
				/(?:\/|#)(?:contact|quote|estimate|book|schedule|consult|get-started|demo|request|inquir|assessment|signup|trial)/i;
			const ctaTextRegex =
				/\b(?:contact|quote|estimate|book|schedule|call|consultation|inquir|get started|request|free assessment|talk to)\b/i;

			for (const el of document.querySelectorAll('a[href]')) {
				const rawHref = (el.getAttribute('href') ?? '').trim();
				if (!rawHref || /^(?:tel:|mailto:|javascript:|data:)/i.test(rawHref)) {
					continue;
				}
				if (rawHref.startsWith('#')) {
					if (ctaHrefRegex.test(rawHref) && !el.closest(chromeSelector)) {
						mainCtaLinksCount += 1;
					}
					continue;
				}

				let resolvedUrl = '';
				let isSameOrigin = false;
				let targetPath = '';
				try {
					const parsed = new URL(rawHref, currentUrl);
					if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
						isSameOrigin = parsed.origin === currentOrigin;
						targetPath = parsed.pathname.replace(/\/+$/, '') || '/';
						parsed.hash = '';
						resolvedUrl = parsed.toString();
					}
				} catch {
					// ignore malformed URL
				}

				if (!isSameOrigin) {
					continue;
				}

				const inChrome = Boolean(el.closest(chromeSelector));
				const inBodyContent = hasDedicatedMain
					? Boolean(el.closest('main, article, [role="main"]')) && !inChrome
					: !inChrome;

				const rawText = el.textContent.replace(/\s+/g, ' ').trim();
				const ariaLabel = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
				const imgAlt = (el.querySelector('img[alt]')?.getAttribute('alt') ?? '')
					.replace(/\s+/g, ' ')
					.trim();
				const accessibleText = [ariaLabel, rawText, imgAlt].find((s) => s.length > 0) ?? '';

				if (inBodyContent && (ctaHrefRegex.test(rawHref) || ctaTextRegex.test(accessibleText))) {
					mainCtaLinksCount += 1;
				}

				if (inChrome) {
					chromeInternalLinkCount += 1;
				} else if (inBodyContent && targetPath !== currentPath) {
					const normAnchor = accessibleText
						.toLowerCase()
						.replace(/[^a-z0-9\s]/g, ' ')
						.replace(/\s+/g, ' ')
						.trim();
					contextualInternalLinks.push({
						href: rawHref,
						resolvedUrl,
						text: rawText.slice(0, 100),
						accessibleText: accessibleText.slice(0, 140),
						isGenericAnchor: normAnchor.length > 0 && genericAnchors.has(normAnchor),
						selector: cssPath(el),
						html: el.outerHTML.slice(0, 220)
					});
				}
			}

			return { chromeInternalLinkCount, mainCtaLinksCount, contextualInternalLinks };
		};

		const collectImagesAndPreloads = () => {
			const preloadedImages: PreloadedImageData[] = [];
			for (const linkEl of document.querySelectorAll('head link[rel][as="image" i]')) {
				const rels = (linkEl.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
				if (rels.includes('preload')) {
					const rawHref = (linkEl.getAttribute('href') ?? '').trim();
					let absHref = rawHref;
					if (rawHref) {
						try {
							absHref = new URL(rawHref, currentUrl).toString();
						} catch {
							// keep raw
						}
					}
					preloadedImages.push({
						href: absHref,
						imagesrcset: (linkEl.getAttribute('imagesrcset') ?? '').trim()
					});
				}
			}

			const images: MarketingImageData[] = [];
			for (const img of document.querySelectorAll('img')) {
				const style = window.getComputedStyle(img);
				const rect = img.getBoundingClientRect();
				const isHidden =
					style.display === 'none' ||
					style.visibility === 'hidden' ||
					style.opacity === '0' ||
					img.hasAttribute('hidden');
				const widthAttr = (img.getAttribute('width') ?? '').trim();
				const heightAttr = (img.getAttribute('height') ?? '').trim();
				const aspectRatio = (style.aspectRatio || '').trim();
				const hasCssAspectRatio =
					aspectRatio.length > 0 && aspectRatio !== 'auto' && aspectRatio !== 'initial';
				const hasExplicitInlineSize =
					img.style.width.trim().length > 0 && img.style.height.trim().length > 0;
				const isOutOfFlowFill = style.position === 'absolute' || style.position === 'fixed';

				images.push({
					src: img.currentSrc || img.src || (img.getAttribute('src') ?? '').trim(),
					srcset: (img.getAttribute('srcset') ?? '').trim(),
					alt: img.getAttribute('alt'),
					loading: img.getAttribute('loading'),
					fetchPriority: img.getAttribute('fetchpriority'),
					hasWidthAttr: widthAttr.length > 0 && widthAttr !== 'auto',
					hasHeightAttr: heightAttr.length > 0 && heightAttr !== 'auto',
					hasCssAspectRatio,
					hasExplicitInlineSize,
					isOutOfFlowFill,
					rectTop: Math.round(rect.top),
					rectWidth: Math.round(rect.width),
					rectHeight: Math.round(rect.height),
					naturalWidth: img.naturalWidth || 0,
					naturalHeight: img.naturalHeight || 0,
					isVisible: !isHidden && (rect.width > 0 || rect.height > 0 || img.naturalWidth > 0),
					selector: cssPath(img),
					html: img.outerHTML.slice(0, 240)
				});
			}

			return { preloadedImages, images };
		};

		return {
			...collectMetaAndSerpWidths(),
			...collectConversionAndCopySignals(),
			...collectLinksAndCtas(),
			...collectImagesAndPreloads()
		};
	}, pageUrl);

	return buildMarketingDataFromDom(dom, pageUrl, options?.navigationResponse);
}
