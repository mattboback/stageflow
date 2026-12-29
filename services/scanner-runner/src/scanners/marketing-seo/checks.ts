import { escapeHtmlAttr, escapeHtmlText, htmlRemediation } from '../seo/remediation';
import { formatSuggestedE164Phone } from '../schema-seo/helpers';
import type {
	MarketingCheck,
	MarketingCheckNode,
	MarketingImageData,
	PageMarketingSEOData
} from './types';

const SLUG_STOPWORDS = new Set([
	'a',
	'an',
	'and',
	'at',
	'by',
	'for',
	'from',
	'in',
	'index',
	'of',
	'on',
	'or',
	'page',
	'the',
	'to',
	'with'
]);

const UTILITY_SLUGS = new Set([
	'404',
	'about',
	'about-us',
	'account',
	'cart',
	'checkout',
	'contact',
	'contact-us',
	'cookie-policy',
	'cookies',
	'legal',
	'login',
	'logout',
	'privacy',
	'privacy-policy',
	'register',
	'search',
	'signin',
	'signup',
	'sitemap',
	'terms',
	'terms-and-conditions',
	'terms-of-service'
]);

const LEGAL_SLUGS = new Set([
	'cookie-policy',
	'cookies',
	'legal',
	'privacy',
	'privacy-policy',
	'terms',
	'terms-and-conditions',
	'terms-of-service'
]);

const SLUG_ACRONYM_EXPANSIONS: Record<string, readonly (readonly string[])[]> = {
	faq: [
		['frequently', 'asked', 'questions'],
		['common', 'questions']
	],
	faqs: [
		['frequently', 'asked', 'questions'],
		['common', 'questions']
	],
	cctv: [
		['video', 'surveillance'],
		['security', 'camera']
	],
	hvac: [
		['heating', 'cooling'],
		['heating', 'ventilation']
	],
	av: [['audio', 'visual'], ['audiovisual']],
	b2b: [['business', 'business'], ['commercial'], ['enterprise']],
	seo: [
		['search', 'engine', 'optimization'],
		['search', 'engine', 'optimisation']
	],
	ai: [['artificial', 'intelligence']],
	api: [['application', 'programming', 'interface']]
};

function buildNodes(
	items: { selector?: string; html?: string }[],
	failureSummary?: string
): MarketingCheckNode[] {
	const seen = new Set<string>();
	const nodes: MarketingCheckNode[] = [];
	for (const item of items) {
		if (!item.selector || seen.has(item.selector)) {
			continue;
		}
		seen.add(item.selector);
		nodes.push({
			selector: item.selector,
			target: [item.selector],
			...(nodes.length < 5 && item.html !== undefined ? { html: item.html } : {}),
			...(failureSummary !== undefined ? { failureSummary } : {})
		});
	}
	return nodes;
}

export function normalizePhoneDigits(raw: string): string {
	const withoutScheme = raw.trim().replace(/^tel:/i, '');
	const corePart = withoutScheme.split(/(?:;ext=|(?:\s*(?:ext\.?|x)\s*))/i)[0] ?? withoutScheme;
	const digits = corePart.replace(/\D/g, '');
	if (digits.length === 11 && digits.startsWith('1')) {
		return digits.slice(1);
	}
	return digits;
}

export function extractSlugTopicInfo(pageUrl: string): {
	isRoot: boolean;
	isUtility: boolean;
	isLegal: boolean;
	isLocalServicePath: boolean;
	leafSlug: string;
	tokens: string[];
} {
	let pathname: string;
	try {
		pathname = new URL(pageUrl).pathname;
	} catch {
		return {
			isRoot: true,
			isUtility: false,
			isLegal: false,
			isLocalServicePath: false,
			leafSlug: '',
			tokens: []
		};
	}

	const segments = pathname
		.split('/')
		.map((s) =>
			s
				.trim()
				.toLowerCase()
				.replace(/\.(?:html?|php|aspx?)$/i, '')
		)
		.filter((s) => s.length > 0 && s !== 'index');

	if (segments.length === 0) {
		return {
			isRoot: true,
			isUtility: false,
			isLegal: false,
			isLocalServicePath: false,
			leafSlug: '',
			tokens: []
		};
	}

	const leafSlug = segments[segments.length - 1] ?? '';
	const isUtility = UTILITY_SLUGS.has(leafSlug);
	const isLegal = LEGAL_SLUGS.has(leafSlug);
	const isLocalServicePath = segments.some((seg) =>
		/^(?:services?|industries|locations?|areas?|solutions?)$/.test(seg)
	);

	const rawTokens = leafSlug
		.split(/[-_]+/)
		.map((t) => t.replace(/[^a-z0-9]/g, ''))
		.filter((t) => t.length >= 2 && !/^\d+$/.test(t) && !SLUG_STOPWORDS.has(t));

	const tokens = [...new Set(rawTokens)];
	return {
		isRoot: false,
		isUtility,
		isLegal,
		isLocalServicePath,
		leafSlug,
		tokens
	};
}

function stemToken(word: string): string {
	if (word.length >= 6 && word.endsWith('ing')) {
		return word.slice(0, -3);
	}
	if (word.length >= 5 && word.endsWith('ies')) {
		return `${word.slice(0, -3)}y`;
	}
	if (word.length >= 5 && word.endsWith('es')) {
		return word.slice(0, -2);
	}
	if (word.length >= 4 && word.endsWith('s')) {
		return word.slice(0, -1);
	}
	return word;
}

export function findMissingSlugTokens(tokens: string[], text: string): string[] {
	const words = text
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, ' ')
		.split(/\s+/)
		.filter(Boolean);
	const wordSet = new Set(words);
	const stemmedWords = words.map(stemToken);
	const stemSet = new Set(stemmedWords);

	const matchesExpansionPhrase = (phrase: readonly string[]): boolean => {
		const requiredCounts = new Map<string, number>();
		for (const term of phrase) {
			const termStem = stemToken(term);
			requiredCounts.set(termStem, (requiredCounts.get(termStem) ?? 0) + 1);
		}
		for (const [reqStem, needed] of requiredCounts) {
			let actual = 0;
			for (const [idx, w] of words.entries()) {
				if (w === reqStem || stemmedWords[idx] === reqStem) {
					actual += 1;
				}
			}
			if (actual < needed) {
				return false;
			}
		}
		return true;
	};

	return tokens.filter((tok) => {
		if (wordSet.has(tok)) {
			return false;
		}
		const stem = stemToken(tok);
		if (stemSet.has(stem) || wordSet.has(stem)) {
			return false;
		}
		const expansions = SLUG_ACRONYM_EXPANSIONS[tok];
		if (expansions?.some(matchesExpansionPhrase)) {
			return false;
		}
		return !words.some((w) => w.length >= 4 && stem.length >= 4 && w.startsWith(stem));
	});
}

export function textContainsAnyGeoSignal(texts: (string | null)[], geoSignals: string[]): boolean {
	const combined = texts
		.filter((t): t is string => Boolean(t))
		.join(' ')
		.toLowerCase();
	if (!combined) {
		return false;
	}

	return geoSignals.some((signal) => {
		const cleanSignal = signal.trim().toLowerCase();
		if (cleanSignal.length < 2) {
			return false;
		}
		const escaped = cleanSignal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return new RegExp(`\\b${escaped}\\b`, 'i').test(combined);
	});
}

function isHeroImagePreloaded(
	hero: MarketingImageData,
	preloaded: PageMarketingSEOData['preloadedImages']
): boolean {
	if (preloaded.length === 0) {
		return false;
	}
	return preloaded.some((p) => {
		if (p.href && hero.src && p.href === hero.src) {
			return true;
		}
		if (p.imagesrcset && hero.srcset && p.imagesrcset === hero.srcset) {
			return true;
		}
		if (p.imagesrcset && hero.src && p.imagesrcset.includes(hero.src)) {
			return true;
		}
		return false;
	});
}

export const MARKETING_SEO_CHECKS: MarketingCheck[] = [
	{
		id: 'title-pixel-width',
		title: 'Page Title SERP Pixel Width Out of Optimal Range',
		severity: 'moderate',
		category: 'meta',
		helpUrl: 'https://developers.google.com/search/docs/appearance/title-link',
		howToFix:
			'Keep rendered <title> pixel width between 220px and 580px in 20px Arial so Google Desktop SERPs display your primary service, location, and brand without "..." truncation.',
		check: (data) => {
			if (!data.title) {
				return null;
			}

			const px = data.titlePixelWidth;
			const maxRecommendedPx = 580;
			const minRecommendedPx = 220;

			if (px > maxRecommendedPx) {
				return {
					passed: false,
					message: `Title "${data.title}" renders at ${px}px in Google's 20px Arial SERP font (exceeding the ${maxRecommendedPx}px desktop limit, causing "..." truncation).`,
					details: {
						title: data.title,
						pixelWidth: px,
						maxRecommendedPx,
						minRecommendedPx,
						charLength: data.title.length,
						reason: 'too-wide'
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary: `Tighten <title> so rendered width is <= ${maxRecommendedPx}px (currently ${px}px).`,
						beforeCode: `<title>${escapeHtmlText(data.title)}</title>`,
						afterCode: `<title>${escapeHtmlText(data.title.slice(0, 54).trim())}</title>`
					})
				};
			}

			if (px < minRecommendedPx) {
				return {
					passed: false,
					message: `Title "${data.title}" renders at only ${px}px in Google's 20px Arial SERP font (below ${minRecommendedPx}px), severely under-utilizing SERP real estate for service and geographic keywords.`,
					details: {
						title: data.title,
						pixelWidth: px,
						maxRecommendedPx,
						minRecommendedPx,
						charLength: data.title.length,
						reason: 'too-narrow'
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary: `Expand <title> to 220px–580px with primary service + geographic area + brand name.`,
						beforeCode: `<title>${escapeHtmlText(data.title)}</title>`,
						afterCode: `<title>${escapeHtmlText(data.title)} — Commercial Service &amp; Installation</title>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'description-pixel-width',
		title: 'Meta Description SERP Pixel Width Out of Optimal Range',
		severity: 'minor',
		category: 'meta',
		helpUrl: 'https://developers.google.com/search/docs/appearance/snippet',
		howToFix:
			'Write a meta description that renders between 380px and 920px in 14px Arial so Google Search displays a complete, high-CTR summary without mid-sentence truncation.',
		check: (data) => {
			if (!data.description) {
				return null;
			}

			const px = data.descriptionPixelWidth;
			const maxRecommendedPx = 920;
			const minRecommendedPx = 380;

			if (px > maxRecommendedPx) {
				return {
					passed: false,
					message: `Meta description renders at ${px}px in Google's 14px Arial snippet font (exceeding ${maxRecommendedPx}px and truncating in desktop SERPs).`,
					details: {
						description: data.description,
						pixelWidth: px,
						maxRecommendedPx,
						minRecommendedPx,
						charLength: data.description.length,
						reason: 'too-wide'
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary: `Shorten <meta name="description"> to <= ${maxRecommendedPx}px (currently ${px}px).`,
						beforeCode: `<meta name="description" content="${escapeHtmlAttr(data.description)}">`,
						afterCode: `<meta name="description" content="${escapeHtmlAttr(data.description.slice(0, 148).trim())}">`
					})
				};
			}

			if (px < minRecommendedPx) {
				return {
					passed: false,
					message: `Meta description renders at only ${px}px in 14px Arial (below ${minRecommendedPx}px), too brief to communicate value proposition and drive SERP click-through rate.`,
					details: {
						description: data.description,
						pixelWidth: px,
						maxRecommendedPx,
						minRecommendedPx,
						charLength: data.description.length,
						reason: 'too-narrow'
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary: `Expand <meta name="description"> to 380px–920px with service scope, service area, and call-to-action.`,
						beforeCode: `<meta name="description" content="${escapeHtmlAttr(data.description)}">`,
						afterCode: `<meta name="description" content="${escapeHtmlAttr(data.description)} Licensed specialists serving commercial and residential clients — request a consultation today.">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'conversion-cta-links',
		title: 'Missing Clickable Tap-to-Call Link or Primary Conversion CTA',
		severity: 'moderate',
		category: 'content',
		howToFix:
			'Wrap displayed phone numbers in clickable <a href="tel:+1..."> links for mobile tap-to-call, and include at least one clear primary conversion action (<form>, tel:, mailto:, or contact/quote CTA link inside <main>).',
		check: (data) => {
			if (data.isNoindex || (data.statusCode ?? 200) >= 400) {
				return null;
			}
			const slugInfo = extractSlugTopicInfo(data.url);
			const hasPhoneSignal =
				data.hasLocalBusinessSchema ||
				data.jsonLdPhones.length > 0 ||
				data.visiblePhones.length > 0;

			if (slugInfo.isLegal && !hasPhoneSignal) {
				return null;
			}

			const missingTapToCall = hasPhoneSignal && data.telLinks.length === 0;
			const hasPrimaryConversion =
				data.leadFormCount > 0 ||
				data.telLinks.length > 0 ||
				data.mailtoLinksCount > 0 ||
				data.mainCtaLinksCount > 0;
			const missingPrimaryCta = !slugInfo.isLegal && !hasPrimaryConversion;

			if (!missingTapToCall && !missingPrimaryCta) {
				return { passed: true, message: '' };
			}

			const samplePhone = data.jsonLdPhones[0] ?? data.visiblePhones[0] ?? '+1-555-234-5678';
			const e164Phone = formatSuggestedE164Phone(samplePhone).replace(/-/g, '');
			const reasons: string[] = [];
			if (missingTapToCall) {
				reasons.push(
					`page references a business phone (${samplePhone}) or LocalBusiness schema without any clickable <a href="tel:..."> tap-to-call link`
				);
			}
			if (missingPrimaryCta) {
				reasons.push(
					'page lacks a clear primary conversion action (<form>, tel:, mailto:, or contact/quote CTA link inside <main>)'
				);
			}

			return {
				passed: false,
				message: `Conversion friction detected: ${reasons.join('; ')}.`,
				details: {
					missingTapToCallTelLink: missingTapToCall,
					missingPrimaryCta,
					detectedPhones: [...new Set([...data.jsonLdPhones, ...data.visiblePhones])].slice(0, 5),
					telLinkCount: data.telLinks.length,
					mailtoLinksCount: data.mailtoLinksCount,
					leadFormCount: data.leadFormCount,
					mainCtaLinksCount: data.mainCtaLinksCount
				},
				scope: 'page',
				remediation: htmlRemediation({
					summary:
						'Add a clickable <a href="tel:..."> link and a primary conversion CTA inside <main>.',
					afterCode: `<div class="cta-actions">\n  <a href="tel:${escapeHtmlAttr(e164Phone)}">Call ${escapeHtmlText(samplePhone)}</a>\n  <a href="/contact">Request a Quote</a>\n</div>`
				})
			};
		}
	},
	{
		id: 'nap-phone-mismatch',
		title: 'NAP Phone Mismatch Between JSON-LD Schema and Clickable tel: Links',
		severity: 'serious',
		category: 'content',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/local-business',
		howToFix:
			'Ensure clickable <a href="tel:..."> phone numbers on the page match the telephone digits declared in your LocalBusiness / Organization JSON-LD schema.',
		check: (data) => {
			if (data.jsonLdPhones.length === 0 || data.telLinks.length === 0) {
				return null;
			}

			const schemaDigitMap = new Map<string, string>();
			for (const raw of data.jsonLdPhones) {
				const norm = normalizePhoneDigits(raw);
				if (norm.length >= 7) {
					schemaDigitMap.set(norm, raw);
				}
			}

			if (schemaDigitMap.size === 0) {
				return null;
			}

			const mismatchedLinks = data.telLinks.filter((link) => {
				const norm = normalizePhoneDigits(link.rawNumber);
				return norm.length >= 7 && !schemaDigitMap.has(norm);
			});

			const telDigitSet = new Set(
				data.telLinks.map((l) => normalizePhoneDigits(l.rawNumber)).filter((d) => d.length >= 7)
			);
			const primarySchemaRaw = data.jsonLdPhones[0] ?? '';
			const primarySchemaNorm = normalizePhoneDigits(primarySchemaRaw);
			const primarySchemaUnmatched =
				primarySchemaNorm.length >= 7 &&
				telDigitSet.size > 0 &&
				!telDigitSet.has(primarySchemaNorm);

			if (mismatchedLinks.length === 0 && !primarySchemaUnmatched) {
				return { passed: true, message: '' };
			}

			const offendingLink = mismatchedLinks[0] ?? data.telLinks[0];
			const expectedE164 = formatSuggestedE164Phone(primarySchemaRaw);
			const nodes = buildNodes(
				mismatchedLinks.length > 0 ? mismatchedLinks : data.telLinks,
				`Align tel: link number with JSON-LD telephone "${primarySchemaRaw}".`
			);

			return {
				passed: false,
				message: `NAP consistency failure: clickable tel: link "${offendingLink?.href ?? ''}" does not match JSON-LD schema telephone "${primarySchemaRaw}". Conflicting phone numbers erode Local Pack trust and misroute mobile callers.`,
				details: {
					jsonLdPhones: data.jsonLdPhones,
					telLinkPhones: data.telLinks.map((t) => t.href),
					mismatchedTelLinks: mismatchedLinks.map((m) => ({
						href: m.href,
						text: m.text,
						selector: m.selector
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: htmlRemediation({
					summary: `Ensure <a href="tel:..."> and JSON-LD "telephone" reference the exact same phone number.`,
					...(offendingLink ? { beforeCode: offendingLink.html } : {}),
					afterCode: `<a href="tel:${escapeHtmlAttr(expectedE164.replace(/-/g, ''))}">${escapeHtmlText(primarySchemaRaw)}</a>`
				})
			};
		}
	},
	{
		id: 'slug-topic-alignment',
		title: 'URL Slug Topic or Local Geographic Signal Missing from Title, H1, or Intro',
		severity: 'minor',
		category: 'content',
		howToFix:
			'Align your URL slug topic keywords across <title>, <h1>, and the opening 150 words of <main>, and include at least one service-area geographic term on local service pages.',
		check: (data) => {
			if (data.isNoindex || (data.statusCode ?? 200) >= 400) {
				return null;
			}
			const slugInfo = extractSlugTopicInfo(data.url);
			if (slugInfo.isRoot || slugInfo.isUtility || slugInfo.tokens.length === 0) {
				return null;
			}

			const tokens = slugInfo.tokens;
			const maxAllowedMissing = Math.floor(tokens.length * 0.4);

			const missingInTitle = data.title ? findMissingSlugTokens(tokens, data.title) : tokens;
			const combinedH1 = data.h1Texts.join(' ');
			const missingInH1 = combinedH1 ? findMissingSlugTokens(tokens, combinedH1) : tokens;
			const missingInIntro = data.introText150Words
				? findMissingSlugTokens(tokens, data.introText150Words)
				: tokens;

			const titleFailed = missingInTitle.length > maxAllowedMissing;
			const h1Failed = missingInH1.length > maxAllowedMissing;
			const introFailed = missingInIntro.length > maxAllowedMissing;

			const isLocalServicePage =
				slugInfo.isLocalServicePath || data.hasServiceSchema || data.hasLocalBusinessSchema;
			const hasLocalSiteContext = data.hasLocalBusinessSchema || data.geoSignals.length > 0;
			const hasGeoSignal =
				!isLocalServicePage ||
				!hasLocalSiteContext ||
				data.geoSignals.length === 0 ||
				textContainsAnyGeoSignal([data.title, data.description, data.mainText], data.geoSignals);

			if (!titleFailed && !h1Failed && !introFailed && hasGeoSignal) {
				return { passed: true, message: '' };
			}

			const problems: string[] = [];
			if (titleFailed) {
				problems.push(`<title> omits slug topic token(s): ${missingInTitle.join(', ')}`);
			}
			if (h1Failed) {
				problems.push(`<h1> omits slug topic token(s): ${missingInH1.join(', ')}`);
			}
			if (introFailed) {
				problems.push(
					`first 150 words of body copy omit slug topic token(s): ${missingInIntro.join(', ')}`
				);
			}
			if (!hasGeoSignal) {
				problems.push(
					`local service page omits geographic service-area signals (${data.geoSignals.slice(0, 3).join(', ')}) in <title>, <meta description>, and <main>`
				);
			}

			const topicPhrase = tokens.map((t) => `${t.charAt(0).toUpperCase()}${t.slice(1)}`).join(' ');
			const sampleGeo = data.geoSignals[0];

			return {
				passed: false,
				message: `Topic/geo alignment gap for slug "/${slugInfo.leafSlug}": ${problems.join('; ')}.`,
				details: {
					leafSlug: slugInfo.leafSlug,
					slugTokens: tokens,
					missingInTitle,
					missingInH1,
					missingInIntro,
					isLocalServicePage,
					geoTermsChecked: data.geoSignals.slice(0, 10),
					hasGeoSignal
				},
				scope: 'page',
				remediation: htmlRemediation({
					summary: `Reinforce "${topicPhrase}"${sampleGeo ? ` and "${sampleGeo}"` : ''} across <title>, <h1>, and opening copy.`,
					afterCode: `<title>${escapeHtmlText(topicPhrase)}${sampleGeo ? ` in ${escapeHtmlText(sampleGeo)}` : ''} | Brand</title>\n<h1>${escapeHtmlText(topicPhrase)}${sampleGeo ? ` — ${escapeHtmlText(sampleGeo)}` : ''}</h1>`
				})
			};
		}
	},
	{
		id: 'hero-image-cwv',
		title: 'Above-the-Fold Hero Image Uses Lazy Loading or Lacks High Fetch Priority',
		severity: 'moderate',
		category: 'images',
		helpUrl: 'https://web.dev/articles/optimize-lcp',
		howToFix:
			'Remove loading="lazy" from above-the-fold hero images and add fetchpriority="high" (or a matching <link rel="preload" as="image">) to the primary LCP hero image.',
		check: (data) => {
			const foldHeight =
				data.viewportHeight !== undefined && data.viewportHeight > 0 ? data.viewportHeight : 720;
			const heroImages = data.images.filter(
				(img) =>
					img.isVisible && img.rectTop < foldHeight && img.rectWidth >= 200 && img.rectHeight >= 120
			);
			if (heroImages.length === 0) {
				return null;
			}

			const lazyHeroImages = heroImages.filter(
				(img) => (img.loading ?? '').trim().toLowerCase() === 'lazy'
			);

			const sortedByArea = [...heroImages].sort(
				(a, b) => b.rectWidth * b.rectHeight - a.rectWidth * a.rectHeight
			);
			const primaryHero = sortedByArea[0];
			const primaryMissingPriority =
				primaryHero !== undefined &&
				(primaryHero.fetchPriority ?? '').trim().toLowerCase() !== 'high' &&
				!isHeroImagePreloaded(primaryHero, data.preloadedImages);

			if (lazyHeroImages.length === 0 && !primaryMissingPriority) {
				return { passed: true, message: '' };
			}

			const failingImgs = [...lazyHeroImages, ...(primaryMissingPriority ? [primaryHero] : [])];
			const firstImg = failingImgs[0] ?? primaryHero;
			const problems: string[] = [];
			if (lazyHeroImages.length > 0) {
				problems.push(
					`${lazyHeroImages.length} above-the-fold hero image(s) use loading="lazy", delaying Largest Contentful Paint (LCP)`
				);
			}
			if (primaryMissingPriority) {
				problems.push(
					'primary hero image lacks fetchpriority="high" (and has no <link rel="preload" as="image"> in <head>)'
				);
			}

			const nodes = buildNodes(
				failingImgs,
				'Use loading="eager" and fetchpriority="high" on the primary above-the-fold hero image.'
			);
			const w =
				[firstImg?.naturalWidth, firstImg?.rectWidth].find(
					(v): v is number => typeof v === 'number' && v > 0
				) ?? 1200;
			const h =
				[firstImg?.naturalHeight, firstImg?.rectHeight].find(
					(v): v is number => typeof v === 'number' && v > 0
				) ?? 675;

			return {
				passed: false,
				message: `Hero image Core Web Vitals optimization needed: ${problems.join('; ')}.`,
				details: {
					lazyHeroImages: lazyHeroImages.map((img) => ({
						src: img.src,
						selector: img.selector,
						rectTop: img.rectTop,
						width: img.rectWidth,
						height: img.rectHeight
					})),
					primaryHeroMissingFetchPriority: primaryMissingPriority,
					...(primaryHero
						? {
								primaryHero: {
									src: primaryHero.src,
									selector: primaryHero.selector,
									fetchPriority: primaryHero.fetchPriority,
									loading: primaryHero.loading
								}
							}
						: {})
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: htmlRemediation({
					summary:
						'Remove loading="lazy" and set fetchpriority="high" on the primary above-the-fold hero image.',
					...(firstImg ? { beforeCode: firstImg.html } : {}),
					afterCode: `<img src="${escapeHtmlAttr(firstImg?.src ?? '/hero.webp')}" alt="${escapeHtmlAttr(firstImg?.alt ?? 'Hero image')}" width="${w}" height="${h}" fetchpriority="high" decoding="async">`
				})
			};
		}
	},
	{
		id: 'image-cls-dimensions',
		title: 'Images Missing Explicit Width and Height Attributes (CLS Risk)',
		severity: 'minor',
		category: 'images',
		helpUrl: 'https://web.dev/articles/optimize-cls',
		howToFix:
			'Set explicit width and height HTML attributes (or CSS aspect-ratio) on <img> elements so the browser reserves layout space before images download.',
		check: (data) => {
			const flowImages = data.images.filter((img) => img.isVisible && !img.isOutOfFlowFill);
			if (flowImages.length === 0) {
				return null;
			}

			const unsized = flowImages.filter(
				(img) =>
					!(img.hasWidthAttr && img.hasHeightAttr) &&
					!img.hasCssAspectRatio &&
					!img.hasExplicitInlineSize
			);
			const first = unsized[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const nodes = buildNodes(
				unsized,
				'Add explicit width and height attributes (or CSS aspect-ratio) to prevent Cumulative Layout Shift (CLS).'
			);
			const w = first.naturalWidth || first.rectWidth || 800;
			const h = first.naturalHeight || first.rectHeight || 600;

			return {
				passed: false,
				message: `${unsized.length} visible <img> element(s) omit explicit width and height attributes (and CSS aspect-ratio), risking Cumulative Layout Shift (CLS) as images load.`,
				details: {
					missingDimensionCount: unsized.length,
					images: unsized.slice(0, 10).map((img) => ({
						src: img.src,
						selector: img.selector,
						hasWidthAttr: img.hasWidthAttr,
						hasHeightAttr: img.hasHeightAttr
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: htmlRemediation({
					summary: 'Add width and height HTML attributes matching the intrinsic aspect ratio.',
					beforeCode: first.html,
					afterCode: `<img src="${escapeHtmlAttr(first.src)}" alt="${escapeHtmlAttr(first.alt ?? '')}" width="${w}" height="${h}">`
				})
			};
		}
	},
	{
		id: 'inbody-internal-links',
		title: 'Missing Contextual In-Body Internal Links or Generic Anchor Text',
		severity: 'minor',
		category: 'content',
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/links-crawlable',
		howToFix:
			'Include descriptive, keyword-rich contextual internal links inside <main> / <article> copy rather than relying solely on <nav>/<footer> chrome or generic "learn more" / "click here" anchors.',
		check: (data) => {
			if (data.isNoindex || (data.statusCode ?? 200) >= 400) {
				return null;
			}

			const genericLinks = data.contextualInternalLinks.filter((l) => l.isGenericAnchor);
			const isContentPage = data.wordCount >= 250;

			if (!isContentPage && data.contextualInternalLinks.length === 0) {
				return null;
			}

			const zeroContextualLinks = isContentPage && data.contextualInternalLinks.length === 0;
			if (!zeroContextualLinks && genericLinks.length === 0) {
				return { passed: true, message: '' };
			}

			const nodes = buildNodes(
				genericLinks,
				'Replace generic anchor text with descriptive topic keywords for the destination page.'
			);

			if (zeroContextualLinks) {
				return {
					passed: false,
					message: `Content page (${data.wordCount} words) has 0 contextual internal links inside <main>/<article> (only ${data.chromeInternalLinkCount} header/nav/footer chrome link(s)), weakening topical authority and visitor progression.`,
					details: {
						wordCount: data.wordCount,
						chromeInternalLinkCount: data.chromeInternalLinkCount,
						contextualInternalLinkCount: 0,
						genericAnchorCount: 0
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							'Add contextual internal links with descriptive anchor text inside <main> body paragraphs.',
						afterCode: `<p>Explore our <a href="/services">commercial security system installations</a> or <a href="/contact">schedule an on-site assessment</a>.</p>`
					})
				};
			}

			const firstGeneric = genericLinks[0];
			return {
				passed: false,
				message: `Found ${genericLinks.length} contextual internal link(s) inside <main> using generic anchor text (${genericLinks
					.slice(0, 3)
					.map((l) => `"${l.accessibleText || l.text}" -> ${l.href}`)
					.join(', ')}). Descriptive anchor text passes stronger topical signals to Google.`,
				details: {
					wordCount: data.wordCount,
					chromeInternalLinkCount: data.chromeInternalLinkCount,
					contextualInternalLinkCount: data.contextualInternalLinks.length,
					genericAnchorCount: genericLinks.length,
					genericLinks: genericLinks.slice(0, 10).map((l) => ({
						href: l.href,
						text: l.accessibleText || l.text,
						selector: l.selector
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: htmlRemediation({
					summary: 'Replace generic "learn more" / "click here" anchors with specific topic text.',
					...(firstGeneric ? { beforeCode: firstGeneric.html } : {}),
					afterCode: `<a href="${escapeHtmlAttr(firstGeneric?.href ?? '/services')}">Explore ${escapeHtmlText(firstGeneric?.href.split('/').filter(Boolean).pop()?.replace(/-/g, ' ') ?? 'related services')}</a>`
				})
			};
		}
	},
	{
		id: 'lead-form-friction',
		title: 'Lead Capture Form Mobile Input & Conversion Friction',
		severity: 'moderate',
		category: 'content',
		helpUrl: 'https://web.dev/learn/forms/autofill',
		howToFix:
			'Use semantic type="email" and type="tel" on contact inputs to trigger mobile keyboards, add autocomplete attributes (name, email, tel, organization), include a semantic submit button, and keep required lead-form fields <= 7.',
		check: (data) => {
			const leadForms = data.leadForms ?? [];
			if (leadForms.length === 0) {
				return null;
			}

			const failingForms: {
				selector: string;
				html: string;
				totalFields: number;
				requiredFields: number;
				hasSubmitButton: boolean;
				contactInputsCount: number;
				autocompleteCount: number;
				untypedContactInputs: {
					expectedType: 'email' | 'tel';
					nameOrLabel: string;
					selector: string;
					html: string;
				}[];
				problems: string[];
			}[] = [];
			const nodeTargets: { selector?: string; html?: string }[] = [];

			for (const form of leadForms) {
				const formProblems: string[] = [];
				if (form.untypedContactInputs.length > 0) {
					const desc = form.untypedContactInputs
						.slice(0, 3)
						.map((u) => `"${u.nameOrLabel}" uses type="text" instead of type="${u.expectedType}"`)
						.join(', ');
					formProblems.push(`untyped mobile contact input(s) (${desc})`);
				}
				if (form.requiredFields > 7) {
					formProblems.push(
						`${form.requiredFields} required fields (recommended <= 7 to minimize lead abandonment)`
					);
				}
				if (!form.hasSubmitButton) {
					formProblems.push(
						'missing semantic submit button (<button type="submit"> or <input type="submit">)'
					);
				}
				if (form.contactInputsCount >= 3 && form.autocompleteCount === 0) {
					formProblems.push(
						`${form.contactInputsCount} contact inputs lack autocomplete attributes for browser autofill`
					);
				}

				if (formProblems.length > 0) {
					failingForms.push({
						...form,
						problems: formProblems
					});
					for (const untyped of form.untypedContactInputs) {
						nodeTargets.push({ selector: untyped.selector, html: untyped.html });
					}
					nodeTargets.push({ selector: form.selector, html: form.html });
				}
			}

			const firstForm = failingForms[0];
			if (!firstForm) {
				return { passed: true, message: '' };
			}

			const allProblems = failingForms.flatMap((f) => f.problems);
			const nodes = buildNodes(
				nodeTargets,
				'Use semantic email/tel input types, autocomplete tokens, a submit button, and <= 7 required fields.'
			);
			const firstUntyped = firstForm.untypedContactInputs[0];

			return {
				passed: false,
				message: `Lead form conversion friction detected across ${failingForms.length} form(s): ${allProblems.slice(0, 4).join('; ')}.`,
				details: {
					failingFormCount: failingForms.length,
					forms: failingForms.map((f) => ({
						selector: f.selector,
						totalFields: f.totalFields,
						requiredFields: f.requiredFields,
						hasSubmitButton: f.hasSubmitButton,
						contactInputsCount: f.contactInputsCount,
						autocompleteCount: f.autocompleteCount,
						untypedContactInputs: f.untypedContactInputs,
						problems: f.problems
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: htmlRemediation({
					summary:
						'Use semantic type="email" / type="tel", autocomplete attributes, and a <button type="submit"> control.',
					beforeCode: firstUntyped?.html ?? firstForm.html,
					afterCode: [
						'<form method="post" action="/contact">',
						'  <input type="text" name="name" autocomplete="name" required>',
						'  <input type="email" name="email" autocomplete="email" required>',
						'  <input type="tel" name="phone" autocomplete="tel">',
						'  <button type="submit">Request Consultation</button>',
						'</form>'
					].join('\n')
				})
			};
		}
	}
];
