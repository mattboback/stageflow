import type { RuleEvaluation } from '@stageflow/contracts-report';
import type { PageScanResult } from '../../core/types';
import {
	escapeHtmlAttr,
	escapeHtmlText,
	htmlRemediation,
	normalizeUrlForComparison
} from '../seo/remediation';
import { extractSlugTopicInfo, textContainsAnyGeoSignal } from './checks';
import type { PageMarketingSEOData } from './types';

export interface MarketingPageContext {
	pageResult: PageScanResult;
	marketingData: PageMarketingSEOData;
}

function upsertRuleOutcome(
	rules: RuleEvaluation[],
	ruleId: string,
	outcome: RuleEvaluation['outcome']
): void {
	const existing = rules.find((r) => r.ruleId === ruleId);
	if (existing) {
		existing.outcome = outcome;
	} else {
		rules.push({ ruleId, outcome });
	}
}

function resolvedCanonicalKey(data: PageMarketingSEOData): string {
	if (data.canonical) {
		const resolved = normalizeUrlForComparison(data.canonical, data.url);
		if (resolved) {
			return resolved;
		}
	}
	return normalizeUrlForComparison(data.url) ?? data.url;
}

function isHomePageUrl(rawUrl: string): boolean {
	try {
		const pathname = new URL(rawUrl).pathname;
		return pathname === '/' || pathname === '/index.html' || pathname === '/index.htm';
	} catch {
		return false;
	}
}

const ICON_OR_LOGO_IMAGE_PATH_REGEX =
	/(?:favicon|apple-touch-icon|android-chrome|mstile|safari-pinned-tab|site-icon|(?:^|[/_-])(?:icon|logo)s?(?:[/_.-]|$))/i;

function collectCandidateUniquePageImages(
	data: PageMarketingSEOData,
	sharedOgNorm: string
): string[] {
	const candidates: string[] = [];
	const seen = new Set<string>([sharedOgNorm]);

	for (const imgUrl of data.jsonLdImageUrls) {
		if (ICON_OR_LOGO_IMAGE_PATH_REGEX.test(imgUrl)) {
			continue;
		}
		const norm = normalizeUrlForComparison(imgUrl, data.url);
		if (norm && !seen.has(norm) && !/\.svg(?:\?|$)/i.test(norm)) {
			seen.add(norm);
			candidates.push(norm);
		}
	}

	for (const img of data.images) {
		if (
			!img.src ||
			/\.svg(?:\?|$)/i.test(img.src) ||
			/^data:/i.test(img.src) ||
			ICON_OR_LOGO_IMAGE_PATH_REGEX.test(img.src)
		) {
			continue;
		}
		const maxW = Math.max(img.naturalWidth, img.rectWidth);
		const maxH = Math.max(img.naturalHeight, img.rectHeight);
		if (maxW < 400 || maxH < 200) {
			continue;
		}
		const norm = normalizeUrlForComparison(img.src, data.url);
		if (norm && !seen.has(norm)) {
			seen.add(norm);
			candidates.push(norm);
		}
	}

	return candidates.slice(0, 5);
}

function evaluateDuplicateSocialImages(
	successfulPages: MarketingPageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-duplicate-social-image`;

	if (isVerification || successfulPages.length < 2) {
		for (const { pageResult } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'incomplete');
		}
		return;
	}

	const indexablePages = successfulPages.filter(
		({ marketingData }) => !marketingData.isNoindex && (marketingData.statusCode ?? 200) < 400
	);

	const byOgImage = new Map<string, Map<string, MarketingPageContext[]>>();
	for (const ctx of indexablePages) {
		const rawOg = ctx.marketingData.ogImage?.trim();
		if (!rawOg) {
			continue;
		}
		const normOg = normalizeUrlForComparison(rawOg, ctx.marketingData.url) ?? rawOg;
		const canonicalKey = resolvedCanonicalKey(ctx.marketingData);
		let groups = byOgImage.get(normOg);
		if (!groups) {
			groups = new Map();
			byOgImage.set(normOg, groups);
		}
		const bucket = groups.get(canonicalKey) ?? [];
		bucket.push(ctx);
		groups.set(canonicalKey, bucket);
	}

	const flaggedPageIds = new Set<string>();

	for (const [normOg, canonicalGroups] of byOgImage) {
		if (canonicalGroups.size < 3) {
			continue;
		}
		const allSharingPages = [...canonicalGroups.values()].flat();
		for (const ctx of allSharingPages) {
			// Only flag non-home landing pages reusing the site-wide fallback og:image
			if (isHomePageUrl(ctx.pageResult.url)) {
				continue;
			}
			flaggedPageIds.add(ctx.pageResult.pageId);

			const otherUrls = allSharingPages
				.filter((other) => other.pageResult.pageId !== ctx.pageResult.pageId)
				.map((other) => other.pageResult.url);
			const candidateImages = collectCandidateUniquePageImages(ctx.marketingData, normOg);
			const firstCandidate = candidateImages[0];
			const rawOg = ctx.marketingData.ogImage ?? normOg;
			const candidateHint = firstCandidate
				? ` This page already includes unique photo asset(s) (${firstCandidate}) that can be used for a tailored, higher-CTR social preview card.`
				: '';

			ctx.pageResult.issues.push({
				id: ruleId,
				scanner: scannerName,
				severity: 'minor',
				category: 'social',
				scope: 'page',
				title: 'Boilerplate og:image Reused Across Landing Pages',
				description: `Landing page reuses the exact same og:image ("${rawOg}") across ${canonicalGroups.size} distinct canonical pages (${otherUrls.slice(0, 3).join(', ')}).${candidateHint}`,
				helpUrl: 'https://ogp.me/',
				howToFix:
					'Assign a page-specific 1200x630 og:image (and twitter:image) to service, industry, and project landing pages to improve social and messaging link preview CTR.',
				remediation: htmlRemediation({
					summary: firstCandidate
						? `Use a unique page photo (such as ${firstCandidate}) for og:image instead of the shared site-wide fallback.`
						: 'Point og:image to a unique 1200x630 social preview card tailored to this landing page.',
					beforeCode:
						ctx.marketingData.ogImageHtml ??
						`<meta property="og:image" content="${escapeHtmlAttr(rawOg)}">`,
					afterCode: `<meta property="og:image" content="${escapeHtmlAttr(firstCandidate ?? `${ctx.pageResult.url.replace(/\/$/, '')}/og-card.jpg`)}">`
				}),
				metadata: {
					ogImage: rawOg,
					normalizedOgImage: normOg,
					duplicateCanonicalPageCount: canonicalGroups.size,
					otherPages: otherUrls.slice(0, 10),
					candidatePageImages: candidateImages
				}
			});
		}
	}

	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		if (
			ctx.marketingData.isNoindex ||
			(ctx.marketingData.statusCode ?? 200) >= 400 ||
			!ctx.marketingData.ogImage?.trim()
		) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
		} else if (flaggedPageIds.has(ctx.pageResult.pageId)) {
			upsertRuleOutcome(rules, ruleId, 'fail');
		} else {
			upsertRuleOutcome(rules, ruleId, 'pass');
		}
	}
}

function enrichCrossPageLocalGeoAlignment(
	successfulPages: MarketingPageContext[],
	scannerName: string
): void {
	const ruleId = `${scannerName}-slug-topic-alignment`;
	const geoByOrigin = new Map<string, Set<string>>();
	const originsWithLocalBusiness = new Set<string>();

	for (const { pageResult, marketingData } of successfulPages) {
		let origin: string;
		try {
			origin = new URL(pageResult.url).origin;
		} catch {
			continue;
		}
		if (marketingData.hasLocalBusinessSchema) {
			originsWithLocalBusiness.add(origin);
		}
		if (marketingData.geoSignals.length > 0) {
			const bucket = geoByOrigin.get(origin) ?? new Set<string>();
			for (const sig of marketingData.geoSignals) {
				bucket.add(sig);
			}
			geoByOrigin.set(origin, bucket);
		}
	}

	for (const { pageResult, marketingData } of successfulPages) {
		if (marketingData.isNoindex || (marketingData.statusCode ?? 200) >= 400) {
			continue;
		}
		// Skip if page already had its own geoSignals evaluated during scanPage
		if (marketingData.geoSignals.length > 0) {
			continue;
		}

		let origin: string;
		try {
			origin = new URL(pageResult.url).origin;
		} catch {
			continue;
		}
		const siteGeos = [...(geoByOrigin.get(origin) ?? [])];
		if (!originsWithLocalBusiness.has(origin) || siteGeos.length === 0) {
			continue;
		}

		const slugInfo = extractSlugTopicInfo(marketingData.url);
		if (slugInfo.isRoot || slugInfo.isUtility || slugInfo.tokens.length === 0) {
			continue;
		}
		const isLocalServicePage = slugInfo.isLocalServicePath || marketingData.hasServiceSchema;
		if (!isLocalServicePage) {
			continue;
		}

		const hasGeo = textContainsAnyGeoSignal(
			[marketingData.title, marketingData.description, marketingData.mainText],
			siteGeos
		);
		if (hasGeo) {
			continue;
		}

		const geoProblem = `local service page omits geographic service-area signals (${siteGeos.slice(0, 3).join(', ')}) in <title>, <meta description>, and <main>`;
		const existingIssue = pageResult.issues.find((i) => i.id === ruleId);
		if (existingIssue) {
			existingIssue.description = `${existingIssue.description.replace(/\.$/, '')}; ${geoProblem}.`;
			existingIssue.metadata = {
				...(existingIssue.metadata ?? {}),
				isLocalServicePage: true,
				geoTermsChecked: siteGeos.slice(0, 10),
				hasGeoSignal: false
			};
			continue;
		}

		const rules = (pageResult.rules ??= []);
		upsertRuleOutcome(rules, ruleId, 'fail');
		const topicPhrase = slugInfo.tokens
			.map((t) => `${t.charAt(0).toUpperCase()}${t.slice(1)}`)
			.join(' ');
		const sampleGeo = siteGeos[0] ?? 'Service Area';

		pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'minor',
			category: 'content',
			scope: 'page',
			title: 'URL Slug Topic or Local Geographic Signal Missing from Title, H1, or Intro',
			description: `Topic/geo alignment gap for slug "/${slugInfo.leafSlug}": ${geoProblem}.`,
			howToFix:
				'Include at least one primary service-area geographic signal in <title>, <meta name="description">, or <main> copy on local service landing pages.',
			remediation: htmlRemediation({
				summary: `Include geographic service area "${sampleGeo}" alongside "${topicPhrase}".`,
				afterCode: `<title>${escapeHtmlText(topicPhrase)} in ${escapeHtmlText(sampleGeo)} | Brand</title>\n<h1>${escapeHtmlText(topicPhrase)} — ${escapeHtmlText(sampleGeo)}</h1>`
			}),
			metadata: {
				leafSlug: slugInfo.leafSlug,
				slugTokens: slugInfo.tokens,
				missingInTitle: [],
				missingInH1: [],
				missingInIntro: [],
				isLocalServicePage: true,
				geoTermsChecked: siteGeos.slice(0, 10),
				hasGeoSignal: false
			}
		});
	}
}

export function evaluateCrossPageMarketingChecks(
	pages: MarketingPageContext[],
	scannerName: string
): void {
	const isVerification = process.env.SCAN_PURPOSE === 'verification';
	const successfulPages = pages.filter((p) => p.pageResult.success);
	if (successfulPages.length === 0) {
		return;
	}

	evaluateDuplicateSocialImages(successfulPages, scannerName, isVerification);
	if (!isVerification && successfulPages.length >= 2) {
		enrichCrossPageLocalGeoAlignment(successfulPages, scannerName);
	}
}
