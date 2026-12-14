import { escapeHtmlAttr, escapeHtmlText, htmlRemediation } from '../seo/remediation';
import type {
	ContentImageData,
	ContentSEOCheck,
	ContentSEOCheckNode,
	PageContentSEOData
} from './types';

const THIN_COPY_SKIP_SLUGS = new Set([
	'404',
	'cart',
	'checkout',
	'cookie-policy',
	'cookies',
	'login',
	'logout',
	'privacy',
	'privacy-policy',
	'register',
	'search',
	'sign-in',
	'sign-up',
	'signin',
	'signup',
	'terms',
	'terms-and-conditions',
	'terms-of-service'
]);

const CONTACT_OR_QUOTE_SLUG_REGEX =
	/^(?:contact|contact-us|quote|request-quote|request-a-quote|get-a-quote|free-quote)$/;

const RAW_CAMERA_FILENAME_REGEX =
	/(?:^|\/)(?:IMG|DSC|DCIM|PXL|Screenshot|Screen[_%\s-]?Shot|Untitled|Photo)(?:[_-]|\s|%20)?\d{2,}/i;

const UUID_FILENAME_REGEX =
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpe?g|png|webp|avif)$/i;

const FILENAME_ALT_REGEX = /\.(?:jpe?g|png|webp|avif|gif|svg|bmp|tiff?)$/i;

const MAX_LEGACY_RASTER_BYTES = 100 * 1024;

export function normalizePhoneDigits(raw: string): string {
	const withoutScheme = raw.trim().replace(/^tel:/i, '');
	const corePart = withoutScheme.split(/(?:;ext=|(?:\s*(?:ext\.?|x)\s*))/i)[0] ?? withoutScheme;
	const digits = corePart.replace(/\D/g, '');
	if (digits.length === 11 && digits.startsWith('1')) {
		return digits.slice(1);
	}
	return digits;
}

export function extractNormalizedPathSegments(pageUrl: string): string[] {
	let pathname: string;
	try {
		pathname = new URL(pageUrl).pathname;
	} catch {
		return [];
	}

	return pathname
		.split('/')
		.map((seg) =>
			seg
				.trim()
				.toLowerCase()
				.replace(/\.(?:html?|php|aspx?)$/i, '')
		)
		.filter((seg) => seg.length > 0 && seg !== 'index');
}

function shouldSkipThinCopyCheck(data: PageContentSEOData): boolean {
	if (data.isNoindex || (data.statusCode ?? 200) >= 400) {
		return true;
	}

	const segments = extractNormalizedPathSegments(data.url);
	if (segments.some((seg) => THIN_COPY_SKIP_SLUGS.has(seg))) {
		return true;
	}

	const isContactOrQuote = segments.some((seg) => CONTACT_OR_QUOTE_SLUG_REGEX.test(seg));
	if (isContactOrQuote && data.hasForm && data.editorialWordCount >= 40) {
		return true;
	}

	return false;
}

function extractImagePathname(rawUrl: string, pageUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed || /^(?:data:|blob:)/i.test(trimmed)) {
		return '';
	}
	try {
		const parsed = new URL(trimmed, pageUrl);
		try {
			return decodeURIComponent(parsed.pathname);
		} catch {
			return parsed.pathname;
		}
	} catch {
		const withoutQuery = (trimmed.split(/[?#]/)[0] ?? '').trim();
		try {
			return decodeURIComponent(withoutQuery);
		} catch {
			return withoutQuery;
		}
	}
}

interface FlaggedImageEntry {
	img: ContentImageData;
	reasons: string[];
}

function evaluateImageReasons(img: ContentImageData, pageUrl: string): string[] {
	const reasons: string[] = [];
	const pathname = extractImagePathname(img.src || img.rawSrc, pageUrl);

	const legacyExtMatch = /\.(png|jpe?g)$/i.exec(pathname);
	if (legacyExtMatch && img.byteWeight > MAX_LEGACY_RASTER_BYTES) {
		const kb = Math.round((img.byteWeight / 1024) * 10) / 10;
		const extLabel = (legacyExtMatch[1] ?? 'raster').toUpperCase();
		reasons.push(
			`legacy ${extLabel} format weighs ${kb} KB (> 100 KB); compress as modern WebP or AVIF`
		);
	}

	if (
		img.naturalWidth > 0 &&
		img.rectWidth >= 40 &&
		img.naturalWidth > Math.max(img.rectWidth * 2.2, 800) &&
		!img.hasResponsiveSrcset
	) {
		reasons.push(
			`intrinsic width ${img.naturalWidth}px exceeds display width ${img.rectWidth}px without responsive srcset`
		);
	}

	if (
		pathname.length > 0 &&
		(RAW_CAMERA_FILENAME_REGEX.test(pathname) || UUID_FILENAME_REGEX.test(pathname))
	) {
		const fileName = pathname.split('/').pop() ?? pathname;
		reasons.push(`unoptimized raw camera/UUID filename "${fileName}"`);
	}

	const trimmedAlt = (img.alt ?? '').trim();
	if (trimmedAlt.length > 0 && FILENAME_ALT_REGEX.test(trimmedAlt)) {
		reasons.push(`filename-stuffed alt attribute "${trimmedAlt}"`);
	}

	return reasons;
}

function buildFlaggedImageNodes(entries: FlaggedImageEntry[]): ContentSEOCheckNode[] {
	const seen = new Set<string>();
	const nodes: ContentSEOCheckNode[] = [];
	for (const entry of entries) {
		const selector = entry.img.selector;
		if (!selector || seen.has(selector)) {
			continue;
		}
		seen.add(selector);
		nodes.push({
			selector,
			target: [selector],
			html: entry.img.html,
			failureSummary: `Optimize image (${entry.reasons.join('; ')}).`
		});
	}
	return nodes;
}

function suggestCleanWebpPath(rawSrc: string, pageUrl: string): string {
	const pathname = extractImagePathname(rawSrc, pageUrl);
	if (!pathname) {
		return '/images/descriptive-topic-photo.webp';
	}
	const dirParts = pathname.split('/');
	const lastPart = dirParts.pop() ?? '';
	const withoutExt = lastPart.replace(/\.[a-z0-9]+$/i, '');
	const isRawName =
		RAW_CAMERA_FILENAME_REGEX.test(`/${lastPart}`) || UUID_FILENAME_REGEX.test(lastPart);
	const cleanBase =
		isRawName || withoutExt.length === 0 ? 'descriptive-topic-photo' : withoutExt.toLowerCase();
	const prefix = dirParts.join('/');
	return `${prefix}/${cleanBase}.webp`;
}

export const CONTENT_SEO_CHECKS: ContentSEOCheck[] = [
	{
		id: 'thin-main-copy',
		title: 'Thin Editorial Copy Inside Main Content Area',
		severity: 'moderate',
		category: 'content',
		helpUrl: 'https://developers.google.com/search/docs/fundamentals/creating-helpful-content',
		howToFix:
			'Expand unique, substantive editorial copy inside <main> or <article> to at least 150 words (excluding navigation, header, footer, sidebar, and form chrome) so search engines have clear topical context.',
		check: (data) => {
			if (shouldSkipThinCopyCheck(data)) {
				return null;
			}

			const minRecommendedWords = 150;
			if (data.editorialWordCount >= minRecommendedWords) {
				return { passed: true, message: '' };
			}

			const heading = data.h1Texts[0] ?? data.title ?? 'Service & Topic Overview';
			const chromePct = Math.round(data.chromeWordRatio * 100);

			return {
				passed: false,
				message: `Page contains only ${data.editorialWordCount} editorial word(s) inside <main>/<article> (recommended minimum: ${minRecommendedWords} words; total page words: ${data.totalWordCount}, chrome share: ${chromePct}%). Thin copy struggles to rank for competitive informational and commercial queries.`,
				details: {
					editorialWordCount: data.editorialWordCount,
					totalWordCount: data.totalWordCount,
					chromeWordRatio: data.chromeWordRatio,
					minRecommendedWords
				},
				scope: 'page',
				remediation: htmlRemediation({
					summary: `Provide at least ${minRecommendedWords} words of original editorial copy inside <main> covering deliverables, qualifications, and customer FAQs.`,
					afterCode: `<main>\n  <h1>${escapeHtmlText(heading)}</h1>\n  <p>Add comprehensive, original editorial paragraphs (150+ words) detailing your specific offering, methodology, use cases, and answers to key buyer questions.</p>\n</main>`
				})
			};
		}
	},
	{
		id: 'image-weight-and-format',
		title: 'Heavy Legacy Images, Missing Responsive Srcset, or Unoptimized Image Filenames/Alt',
		severity: 'moderate',
		category: 'images',
		helpUrl: 'https://developers.google.com/search/docs/appearance/google-images',
		howToFix:
			'Serve photos > 100 KB as compressed WebP or AVIF, add responsive srcset/sizes when intrinsic width greatly exceeds display width, and replace raw camera/UUID filenames or filename-stuffed alt text with descriptive topic keywords.',
		check: (data) => {
			const visibleImages = data.images.filter((img) => img.isVisible);
			if (visibleImages.length === 0) {
				return null;
			}

			const flagged: FlaggedImageEntry[] = [];
			for (const img of visibleImages) {
				const reasons = evaluateImageReasons(img, data.url);
				if (reasons.length > 0) {
					flagged.push({ img, reasons });
				}
			}

			const first = flagged[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const nodes = buildFlaggedImageNodes(flagged);
			const suggestedPath = suggestCleanWebpPath(first.img.src || first.img.rawSrc, data.url);
			const targetW =
				first.img.rectWidth >= 40
					? first.img.rectWidth
					: first.img.naturalWidth > 0
						? Math.min(first.img.naturalWidth, 1200)
						: 800;
			const targetH =
				first.img.rectHeight >= 40
					? first.img.rectHeight
					: first.img.naturalHeight > 0
						? Math.min(first.img.naturalHeight, 800)
						: 600;
			const rawAlt = (first.img.alt ?? '').trim();
			const cleanAlt =
				rawAlt.length > 0 && !FILENAME_ALT_REGEX.test(rawAlt)
					? rawAlt
					: 'Descriptive summary of the image subject';

			return {
				passed: false,
				message: `${flagged.length} visible image(s) need format, sizing, or SEO filename/alt optimization (e.g. ${first.reasons.join('; ')}).`,
				details: {
					visibleImageCount: visibleImages.length,
					flaggedImageCount: flagged.length,
					flaggedImages: flagged.map((entry) => ({
						src: entry.img.src,
						byteWeight: entry.img.byteWeight,
						naturalWidth: entry.img.naturalWidth,
						naturalHeight: entry.img.naturalHeight,
						displayWidth: entry.img.rectWidth,
						displayHeight: entry.img.rectHeight,
						reasons: entry.reasons
					}))
				},
				nodes,
				scope: 'element',
				remediation: htmlRemediation({
					summary:
						'Convert heavy legacy rasters to WebP/AVIF, provide responsive srcset, and use keyword-descriptive filenames and alt attributes.',
					beforeCode: first.img.html,
					afterCode: `<img src="${escapeHtmlAttr(suggestedPath)}" srcset="${escapeHtmlAttr(suggestedPath.replace(/\.webp$/, '-600w.webp'))} 600w, ${escapeHtmlAttr(suggestedPath)} 1200w" sizes="(max-width: 768px) 100vw, ${targetW}px" alt="${escapeHtmlAttr(cleanAlt)}" width="${targetW}" height="${targetH}" loading="lazy" decoding="async">`
				})
			};
		}
	}
];
