import type { RuleEvaluation } from '@stageflow/contracts-report';
import type { PageScanResult, Provenance } from '../../core/types';
import {
	escapeHtmlAttr,
	escapeHtmlText,
	htmlRemediation,
	normalizeUrlForComparison
} from '../seo/remediation';
import { extractNormalizedPathSegments, normalizePhoneDigits } from './checks';
import type { PageContentSEOData } from './types';

export interface ContentSEOPageContext {
	pageResult: PageScanResult;
	contentData: PageContentSEOData;
}

const ENGLISH_STOPWORDS = new Set([
	'a',
	'about',
	'above',
	'after',
	'again',
	'against',
	'all',
	'also',
	'am',
	'an',
	'and',
	'any',
	'are',
	'around',
	'as',
	'at',
	'be',
	'because',
	'been',
	'before',
	'being',
	'below',
	'between',
	'both',
	'but',
	'by',
	'can',
	'could',
	'did',
	'do',
	'does',
	'doing',
	'down',
	'during',
	'each',
	'few',
	'for',
	'from',
	'further',
	'get',
	'got',
	'had',
	'has',
	'have',
	'having',
	'he',
	'her',
	'here',
	'hers',
	'herself',
	'him',
	'himself',
	'his',
	'how',
	'i',
	'if',
	'in',
	'into',
	'is',
	'it',
	'its',
	'itself',
	'just',
	'me',
	'more',
	'most',
	'my',
	'myself',
	'near',
	'no',
	'nor',
	'not',
	'now',
	'of',
	'off',
	'on',
	'once',
	'only',
	'or',
	'other',
	'our',
	'ours',
	'ourselves',
	'out',
	'over',
	'own',
	'same',
	'she',
	'should',
	'so',
	'some',
	'such',
	'than',
	'that',
	'the',
	'their',
	'theirs',
	'them',
	'themselves',
	'then',
	'there',
	'these',
	'they',
	'this',
	'those',
	'through',
	'to',
	'too',
	'under',
	'until',
	'up',
	'us',
	'very',
	'was',
	'we',
	'were',
	'what',
	'when',
	'where',
	'which',
	'while',
	'who',
	'whom',
	'why',
	'will',
	'with',
	'would',
	'you',
	'your',
	'yours',
	'yourself',
	'yourselves'
]);

const COMMERCIAL_PATH_REGEX =
	/(?:^|\/)(?:services?|industries|brands?|solutions?|locations?|areas?|products?|case-studies|work)\/[^/]+/i;

const PRIVACY_SEGMENT_REGEX = /^(?:privacy|privacy[-_]policy|privacy[-_]notice)$/;
const ABOUT_OR_CONTACT_SEGMENT_REGEX =
	/^(?:about|about[-_]us|our[-_]story|who[-_]we[-_]are|contact|contact[-_]us|get[-_]in[-_]touch|quote|request[-_](?:a[-_])?quote|get[-_]a[-_]quote|free[-_]quote)$/;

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

function resolvedCanonicalKey(data: PageContentSEOData): string {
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
		const pathname = new URL(rawUrl).pathname.toLowerCase();
		return pathname === '/' || pathname === '/index.html' || pathname === '/index.htm';
	} catch {
		return false;
	}
}

function getOriginOrNull(rawUrl: string): string | null {
	try {
		return new URL(rawUrl).origin;
	} catch {
		return null;
	}
}

export function buildFourWordShingles(editorialText: string): Set<string> {
	const tokens = editorialText.toLowerCase().match(/[a-z0-9]+/g) ?? [];
	const shingles = new Set<string>();
	if (tokens.length < 4) {
		return shingles;
	}
	for (let i = 0; i <= tokens.length - 4; i++) {
		const w0 = tokens[i];
		const w1 = tokens[i + 1];
		const w2 = tokens[i + 2];
		const w3 = tokens[i + 3];
		if (w0 !== undefined && w1 !== undefined && w2 !== undefined && w3 !== undefined) {
			shingles.add(`${w0} ${w1} ${w2} ${w3}`);
		}
	}
	return shingles;
}

export function computeJaccardSimilarity(
	setA: ReadonlySet<string>,
	setB: ReadonlySet<string>
): number {
	if (setA.size === 0 || setB.size === 0) {
		return 0;
	}
	const smaller = setA.size <= setB.size ? setA : setB;
	const larger = setA.size <= setB.size ? setB : setA;
	let intersection = 0;
	for (const item of smaller) {
		if (larger.has(item)) {
			intersection += 1;
		}
	}
	const union = setA.size + setB.size - intersection;
	return union > 0 ? intersection / union : 0;
}

export function stemKeyword(rawWord: string): string {
	let word = rawWord.toLowerCase();

	if (word.length >= 5 && word.endsWith('ies')) {
		word = `${word.slice(0, -3)}y`;
	} else if (word.length >= 5 && /(?:ches|shes|sses|xes|zes)$/.test(word)) {
		word = word.slice(0, -2);
	} else if (
		word.length >= 4 &&
		word.endsWith('s') &&
		!word.endsWith('ss') &&
		!word.endsWith('us') &&
		!word.endsWith('is')
	) {
		word = word.slice(0, -1);
	}

	if (word.length >= 9 && word.endsWith('ation')) {
		word = word.slice(0, -5);
	} else if (word.length >= 6 && word.endsWith('ing')) {
		word = word.slice(0, -3).replace(/([bdgmnprt])\1$/, '$1');
	} else if (word.length >= 5 && word.endsWith('ed') && !word.endsWith('eed')) {
		word = word.slice(0, -2).replace(/([bdgmnprt])\1$/, '$1');
	}

	if (word.length >= 5 && word.endsWith('e') && !word.endsWith('ee')) {
		word = word.slice(0, -1);
	}

	return word;
}

export function splitTitleBrandSuffix(title: string): { core: string; suffix: string | null } {
	const sepRegex = /\s*(?:\||—|–)\s*|\s+-\s+/g;
	let lastMatch: RegExpExecArray | null = null;
	let currentMatch: RegExpExecArray | null;
	while ((currentMatch = sepRegex.exec(title)) !== null) {
		lastMatch = currentMatch;
	}
	if (!lastMatch) {
		return { core: title.trim(), suffix: null };
	}
	const core = title.slice(0, lastMatch.index).trim();
	const suffix = title.slice(lastMatch.index + lastMatch[0].length).trim();
	if (core.length === 0 || suffix.length === 0) {
		return { core: title.trim(), suffix: null };
	}
	return { core, suffix };
}

function extractTopicKeywordStems(cleanedTitle: string, primaryH1: string): string[] {
	const combined = `${cleanedTitle} ${primaryH1}`.toLowerCase();
	const tokens = combined.match(/[a-z0-9]+/g) ?? [];
	const seen = new Set<string>();
	const stems: string[] = [];

	for (const tok of tokens) {
		if (tok.length < 2 || /^\d+$/.test(tok) || ENGLISH_STOPWORDS.has(tok)) {
			continue;
		}
		const stem = stemKeyword(tok);
		if (stem.length >= 2 && !ENGLISH_STOPWORDS.has(stem) && !seen.has(stem)) {
			seen.add(stem);
			stems.push(stem);
		}
	}

	return stems;
}

function evaluateNearDuplicatePages(
	successfulPages: ContentSEOPageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-near-duplicate-pages`;

	if (isVerification || successfulPages.length < 2) {
		for (const { pageResult } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'incomplete');
		}
		return;
	}

	interface PreparedShinglePage {
		ctx: ContentSEOPageContext;
		canonicalKey: string;
		shingles: Set<string>;
	}

	const eligible: PreparedShinglePage[] = [];
	const eligiblePageIds = new Set<string>();

	for (const ctx of successfulPages) {
		const { contentData } = ctx;
		if (
			contentData.isNoindex ||
			(contentData.statusCode ?? 200) >= 400 ||
			contentData.editorialWordCount < 40
		) {
			continue;
		}
		const shingles = buildFourWordShingles(contentData.editorialText);
		if (shingles.size === 0) {
			continue;
		}
		eligible.push({
			ctx,
			canonicalKey: resolvedCanonicalKey(contentData),
			shingles
		});
		eligiblePageIds.add(ctx.pageResult.pageId);
	}

	const similarByPageId = new Map<string, Map<string, number>>();

	for (let i = 0; i < eligible.length; i++) {
		const pageA = eligible[i];
		if (!pageA) {
			continue;
		}
		for (let j = i + 1; j < eligible.length; j++) {
			const pageB = eligible[j];
			if (!pageB || pageA.canonicalKey === pageB.canonicalKey) {
				continue;
			}
			const sim = computeJaccardSimilarity(pageA.shingles, pageB.shingles);
			if (sim < 0.8) {
				continue;
			}
			const similarityPct = Math.round(sim * 1000) / 10;

			let mapA = similarByPageId.get(pageA.ctx.pageResult.pageId);
			if (!mapA) {
				mapA = new Map();
				similarByPageId.set(pageA.ctx.pageResult.pageId, mapA);
			}
			const prevA = mapA.get(pageB.ctx.pageResult.url) ?? 0;
			if (similarityPct > prevA) {
				mapA.set(pageB.ctx.pageResult.url, similarityPct);
			}

			let mapB = similarByPageId.get(pageB.ctx.pageResult.pageId);
			if (!mapB) {
				mapB = new Map();
				similarByPageId.set(pageB.ctx.pageResult.pageId, mapB);
			}
			const prevB = mapB.get(pageA.ctx.pageResult.url) ?? 0;
			if (similarityPct > prevB) {
				mapB.set(pageA.ctx.pageResult.url, similarityPct);
			}
		}
	}

	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		const pageId = ctx.pageResult.pageId;
		if (!eligiblePageIds.has(pageId)) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
			continue;
		}

		const simMap = similarByPageId.get(pageId);
		if (!simMap || simMap.size === 0) {
			upsertRuleOutcome(rules, ruleId, 'pass');
			continue;
		}

		const similarPages = [...simMap.entries()]
			.map(([url, similarityPct]) => ({ url, similarityPct }))
			.sort((a, b) => b.similarityPct - a.similarityPct || a.url.localeCompare(b.url));
		const topMatch = similarPages[0];
		if (!topMatch) {
			upsertRuleOutcome(rules, ruleId, 'pass');
			continue;
		}

		upsertRuleOutcome(rules, ruleId, 'fail');
		ctx.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'serious',
			category: 'content',
			scope: 'page',
			title: 'Near-Duplicate Editorial Copy Across Canonical Pages (Doorway Risk)',
			description: `Editorial <main> copy shares ${topMatch.similarityPct}% 4-word shingle similarity with ${topMatch.url}${similarPages.length > 1 ? ` (and ${similarPages.length - 1} other page(s))` : ''}. Boilerplate or city-swapped doorway pages risk Google duplicate clustering and demotion.`,
			helpUrl: 'https://developers.google.com/search/docs/essentials/spam-policies#doorways',
			howToFix:
				'Rewrite boilerplate/city-swap templates with genuinely unique editorial copy, local case studies, and distinct value propositions, or consolidate redundant pages via 301 redirects / rel="canonical".',
			remediation: htmlRemediation({
				summary:
					'Differentiate editorial <main> copy so each indexable URL delivers original local/topic substance, or canonicalize to the primary page.',
				afterCode: `<!-- Option A: Consolidate duplicate variant to primary URL -->\n<link rel="canonical" href="${escapeHtmlAttr(topMatch.url)}">\n\n<!-- Option B: Replace swapped boilerplate in <main> with original case studies, specs, and local proof -->`
			}),
			metadata: {
				maxSimilarityPct: topMatch.similarityPct,
				similarPages: similarPages.slice(0, 10),
				editorialWordCount: ctx.contentData.editorialWordCount
			}
		});
	}
}

interface PreparedTopicPage {
	ctx: ContentSEOPageContext;
	origin: string;
	canonicalKey: string;
	stems: string[];
	stemSet: Set<string>;
}

interface CompetingMatch {
	url: string;
	overlapPct: number;
	title: string;
	sharedStems: string[];
}

function countTitleSuffixesByOrigin(
	successfulPages: ContentSEOPageContext[]
): Map<string, Map<string, number>> {
	const suffixCountsByOrigin = new Map<string, Map<string, number>>();
	for (const ctx of successfulPages) {
		const title = ctx.contentData.title;
		if (!title) {
			continue;
		}
		const origin = getOriginOrNull(ctx.pageResult.url) ?? '__default__';
		const { suffix } = splitTitleBrandSuffix(title);
		if (!suffix) {
			continue;
		}
		const normSuffix = suffix.toLowerCase();
		let counts = suffixCountsByOrigin.get(origin);
		if (!counts) {
			counts = new Map();
			suffixCountsByOrigin.set(origin, counts);
		}
		counts.set(normSuffix, (counts.get(normSuffix) ?? 0) + 1);
	}
	return suffixCountsByOrigin;
}

function prepareEligibleTopicPages(
	successfulPages: ContentSEOPageContext[],
	suffixCountsByOrigin: Map<string, Map<string, number>>
): { eligible: PreparedTopicPage[]; eligibleByPageId: Map<string, PreparedTopicPage> } {
	const eligible: PreparedTopicPage[] = [];
	const eligibleByPageId = new Map<string, PreparedTopicPage>();

	for (const ctx of successfulPages) {
		const { contentData } = ctx;
		if (
			contentData.isNoindex ||
			(contentData.statusCode ?? 200) >= 400 ||
			isHomePageUrl(ctx.pageResult.url)
		) {
			continue;
		}

		const origin = getOriginOrNull(ctx.pageResult.url) ?? '__default__';
		let cleanedTitle = contentData.title ?? '';
		if (cleanedTitle) {
			const { core, suffix } = splitTitleBrandSuffix(cleanedTitle);
			if (suffix) {
				const suffixCount = suffixCountsByOrigin.get(origin)?.get(suffix.toLowerCase()) ?? 0;
				if (suffixCount >= 2) {
					cleanedTitle = core;
				}
			}
		}

		const primaryH1 = contentData.h1Texts[0] ?? '';
		const stems = extractTopicKeywordStems(cleanedTitle, primaryH1);
		if (stems.length < 2) {
			continue;
		}

		const entry: PreparedTopicPage = {
			ctx,
			origin,
			canonicalKey: resolvedCanonicalKey(contentData),
			stems,
			stemSet: new Set(stems)
		};
		eligible.push(entry);
		eligibleByPageId.set(ctx.pageResult.pageId, entry);
	}

	return { eligible, eligibleByPageId };
}

function collectCompetingTopicMatches(
	eligible: PreparedTopicPage[]
): Map<string, CompetingMatch[]> {
	const competingByPageId = new Map<string, CompetingMatch[]>();

	for (let i = 0; i < eligible.length; i++) {
		const pageA = eligible[i];
		if (!pageA) {
			continue;
		}
		for (let j = i + 1; j < eligible.length; j++) {
			const pageB = eligible[j];
			if (pageB?.origin !== pageA.origin || pageA.canonicalKey === pageB.canonicalKey) {
				continue;
			}
			const overlap = computeJaccardSimilarity(pageA.stemSet, pageB.stemSet);
			if (overlap < 0.85) {
				continue;
			}
			const overlapPct = Math.round(overlap * 1000) / 10;
			const sharedStems = pageA.stems.filter((s) => pageB.stemSet.has(s));

			const listA = competingByPageId.get(pageA.ctx.pageResult.pageId) ?? [];
			listA.push({
				url: pageB.ctx.pageResult.url,
				overlapPct,
				title: pageB.ctx.contentData.title ?? '',
				sharedStems
			});
			competingByPageId.set(pageA.ctx.pageResult.pageId, listA);

			const listB = competingByPageId.get(pageB.ctx.pageResult.pageId) ?? [];
			listB.push({
				url: pageA.ctx.pageResult.url,
				overlapPct,
				title: pageA.ctx.contentData.title ?? '',
				sharedStems
			});
			competingByPageId.set(pageB.ctx.pageResult.pageId, listB);
		}
	}

	return competingByPageId;
}

function evaluateKeywordCannibalization(
	successfulPages: ContentSEOPageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-keyword-cannibalization`;

	if (isVerification || successfulPages.length < 2) {
		for (const { pageResult } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'incomplete');
		}
		return;
	}

	const suffixCountsByOrigin = countTitleSuffixesByOrigin(successfulPages);
	const { eligible, eligibleByPageId } = prepareEligibleTopicPages(
		successfulPages,
		suffixCountsByOrigin
	);
	const competingByPageId = collectCompetingTopicMatches(eligible);

	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		const pageId = ctx.pageResult.pageId;
		const topicInfo = eligibleByPageId.get(pageId);
		if (!topicInfo) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
			continue;
		}

		const rawMatches = competingByPageId.get(pageId);
		if (!rawMatches || rawMatches.length === 0) {
			upsertRuleOutcome(rules, ruleId, 'pass');
			continue;
		}

		const sortedMatches = [...rawMatches].sort(
			(a, b) => b.overlapPct - a.overlapPct || a.url.localeCompare(b.url)
		);
		const sharedSet = new Set<string>();
		const seenUrls = new Set<string>();
		const competingPages: { url: string; overlapPct: number; title: string }[] = [];

		for (const m of sortedMatches) {
			for (const stem of m.sharedStems) {
				sharedSet.add(stem);
			}
			if (!seenUrls.has(m.url)) {
				seenUrls.add(m.url);
				competingPages.push({
					url: m.url,
					overlapPct: m.overlapPct,
					title: m.title
				});
			}
		}

		const topCompetitor = competingPages[0];
		if (!topCompetitor) {
			upsertRuleOutcome(rules, ruleId, 'pass');
			continue;
		}

		const sharedKeywordStems = topicInfo.stems.filter((s) => sharedSet.has(s));
		upsertRuleOutcome(rules, ruleId, 'fail');

		ctx.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'minor',
			category: 'content',
			scope: 'page',
			title: 'Potential Keyword Cannibalization Across Competing Pages',
			description: `Page <title> and <h1> target nearly identical primary keyword stems (${sharedKeywordStems.join(', ')}; ${topCompetitor.overlapPct}% overlap) as ${topCompetitor.url}. Multiple URLs targeting the same search intent split ranking authority.`,
			howToFix:
				'Differentiate each page’s <title> and <h1> around a distinct search intent (e.g. installation vs repair, commercial vs residential, or specific sub-service), or merge overlapping pages into one authoritative hub.',
			remediation: htmlRemediation({
				summary:
					'Give each page a distinct primary topic qualifier in <title> and <h1> so search engines map one clear URL per query intent.',
				...(ctx.contentData.title
					? { beforeCode: `<title>${escapeHtmlText(ctx.contentData.title)}</title>` }
					: {}),
				afterCode: `<title>${escapeHtmlText(ctx.contentData.h1Texts[0] ?? 'Primary Topic')} — Specific Sub-Service &amp; Use Case</title>\n<h1>${escapeHtmlText(ctx.contentData.h1Texts[0] ?? 'Primary Topic')} for Specific Use Case</h1>`
			}),
			metadata: {
				primaryKeywordStems: topicInfo.stems,
				sharedKeywordStems,
				competingPages: competingPages.slice(0, 10)
			}
		});
	}
}

function resolveCrawlDepthSeeds(
	provenance: Provenance,
	successfulPages: ContentSEOPageContext[],
	pageByNormUrl: Map<string, ContentSEOPageContext>
): ContentSEOPageContext[] {
	const seedById = new Map<string, ContentSEOPageContext>();

	for (const ctx of successfulPages) {
		if (
			isHomePageUrl(ctx.pageResult.url) ||
			(ctx.pageResult.finalUrl !== undefined && isHomePageUrl(ctx.pageResult.finalUrl))
		) {
			seedById.set(ctx.pageResult.pageId, ctx);
		}
	}

	if (provenance.base_url) {
		const normBase = normalizeUrlForComparison(provenance.base_url);
		const baseCtx = normBase ? pageByNormUrl.get(normBase) : undefined;
		if (baseCtx) {
			seedById.set(baseCtx.pageResult.pageId, baseCtx);
		}
	}

	if (seedById.size === 0) {
		const firstEntry = provenance.pages.find((p) => !p.skip);
		if (firstEntry) {
			const byId = successfulPages.find((p) => p.pageResult.pageId === firstEntry.id);
			if (byId) {
				seedById.set(byId.pageResult.pageId, byId);
			} else {
				const normFirst = normalizeUrlForComparison(firstEntry.url);
				const byUrl = normFirst ? pageByNormUrl.get(normFirst) : undefined;
				if (byUrl) {
					seedById.set(byUrl.pageResult.pageId, byUrl);
				}
			}
		}
	}

	return [...seedById.values()];
}

function evaluateCrawlDepth(
	provenance: Provenance,
	successfulPages: ContentSEOPageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-crawl-depth`;

	if (isVerification || successfulPages.length < 4) {
		for (const { pageResult } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'incomplete');
		}
		return;
	}

	const pageById = new Map<string, ContentSEOPageContext>();
	const pageByNormUrl = new Map<string, ContentSEOPageContext>();
	for (const ctx of successfulPages) {
		pageById.set(ctx.pageResult.pageId, ctx);
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm && !pageByNormUrl.has(norm)) {
			pageByNormUrl.set(norm, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeUrlForComparison(ctx.pageResult.finalUrl);
			if (normFinal && !pageByNormUrl.has(normFinal)) {
				pageByNormUrl.set(normFinal, ctx);
			}
		}
	}

	const seeds = resolveCrawlDepthSeeds(provenance, successfulPages, pageByNormUrl);
	if (seeds.length === 0) {
		for (const { pageResult } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'incomplete');
		}
		return;
	}

	const adjacency = new Map<string, string[]>();
	for (const sourceCtx of successfulPages) {
		const sourceId = sourceCtx.pageResult.pageId;
		const neighbors = new Set<string>();
		for (const link of sourceCtx.contentData.internalLinks) {
			if (link.hasNofollow) {
				continue;
			}
			const targetNorm = normalizeUrlForComparison(link.resolvedUrl, sourceCtx.contentData.url);
			const targetCtx = targetNorm ? pageByNormUrl.get(targetNorm) : undefined;
			if (targetCtx && targetCtx.pageResult.pageId !== sourceId) {
				neighbors.add(targetCtx.pageResult.pageId);
			}
		}
		adjacency.set(sourceId, [...neighbors]);
	}

	const depthById = new Map<string, number>();
	const parentById = new Map<string, string | null>();
	const queue: string[] = [];

	for (const seed of seeds) {
		const id = seed.pageResult.pageId;
		depthById.set(id, 0);
		parentById.set(id, null);
		queue.push(id);
	}

	let head = 0;
	while (head < queue.length) {
		const currentId = queue[head++];
		if (currentId === undefined) {
			continue;
		}
		const currentDepth = depthById.get(currentId) ?? 0;
		const neighbors = adjacency.get(currentId) ?? [];
		for (const nextId of neighbors) {
			if (!depthById.has(nextId)) {
				depthById.set(nextId, currentDepth + 1);
				parentById.set(nextId, currentId);
				queue.push(nextId);
			}
		}
	}

	const buildShortestPath = (targetId: string): string[] => {
		const chain: string[] = [];
		let curr: string | null | undefined = targetId;
		while (curr) {
			const nodeCtx = pageById.get(curr);
			if (nodeCtx) {
				chain.push(nodeCtx.pageResult.url);
			}
			curr = parentById.get(curr);
		}
		return chain.reverse();
	};

	const maxRecommendedDepth = 3;

	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		const depth = depthById.get(ctx.pageResult.pageId);

		if (
			ctx.contentData.isNoindex ||
			(ctx.contentData.statusCode ?? 200) >= 400 ||
			depth === undefined
		) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
			continue;
		}

		if (depth <= maxRecommendedDepth) {
			upsertRuleOutcome(rules, ruleId, 'pass');
			continue;
		}

		const shortestPath = buildShortestPath(ctx.pageResult.pageId);
		upsertRuleOutcome(rules, ruleId, 'fail');

		let relHref = ctx.pageResult.url;
		try {
			const parsed = new URL(ctx.pageResult.url);
			relHref = `${parsed.pathname}${parsed.search}`;
		} catch {
			// keep full url
		}

		ctx.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'minor',
			category: 'link-graph',
			scope: 'page',
			title: 'Excessive Internal Crawl Depth from Site Root (4+ Clicks)',
			description: `Page requires ${depth} clicks from the site root (${shortestPath.join(' -> ')}), exceeding the recommended maximum depth of ${maxRecommendedDepth}. Deeply buried pages receive less crawl budget and internal PageRank.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/links-crawlable',
			howToFix:
				'Link to important content and service pages from top-level hub/category pages, breadcrumbs, or related-topic sections so every key page is reachable within 3 clicks of the home page.',
			remediation: htmlRemediation({
				summary: `Add a direct contextual link from a top-level category or hub page so ${relHref} is within ${maxRecommendedDepth} clicks of "/".`,
				afterCode: `<!-- On a depth 1–2 hub page: -->\n<a href="${escapeHtmlAttr(relHref)}">${escapeHtmlText(ctx.contentData.h1Texts[0] ?? ctx.contentData.title ?? 'Related Guide')}</a>`
			}),
			metadata: {
				crawlDepth: depth,
				maxRecommendedDepth,
				shortestPath
			}
		});
	}
}

function detectCommercialSignal(ctx: ContentSEOPageContext): string | null {
	let pathname: string;
	try {
		pathname = new URL(ctx.pageResult.url).pathname.replace(/\/+$/, '') || '/';
	} catch {
		pathname = '';
	}

	const signals: string[] = [];
	if (pathname.length > 1 && COMMERCIAL_PATH_REGEX.test(pathname)) {
		signals.push('commercial-url-path');
	}
	if (ctx.contentData.hasServiceSchema) {
		signals.push('json-ld:Service');
	}
	if (ctx.contentData.hasProductSchema) {
		signals.push('json-ld:Product');
	}

	return signals.length > 0 ? signals.join(', ') : null;
}

function evaluateChromeOnlyOrphans(
	successfulPages: ContentSEOPageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-chrome-only-orphan`;

	if (isVerification || successfulPages.length < 5) {
		for (const { pageResult } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'incomplete');
		}
		return;
	}

	const pageByNormUrl = new Map<string, ContentSEOPageContext>();
	for (const ctx of successfulPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm && !pageByNormUrl.has(norm)) {
			pageByNormUrl.set(norm, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeUrlForComparison(ctx.pageResult.finalUrl);
			if (normFinal && !pageByNormUrl.has(normFinal)) {
				pageByNormUrl.set(normFinal, ctx);
			}
		}
	}

	const incomingCounts = new Map<string, { contextual: number; chrome: number }>();
	for (const ctx of successfulPages) {
		incomingCounts.set(ctx.pageResult.pageId, { contextual: 0, chrome: 0 });
	}

	for (const sourceCtx of successfulPages) {
		const sourceId = sourceCtx.pageResult.pageId;
		for (const link of sourceCtx.contentData.internalLinks) {
			if (link.hasNofollow) {
				continue;
			}
			const targetNorm = normalizeUrlForComparison(link.resolvedUrl, sourceCtx.contentData.url);
			const targetCtx = targetNorm ? pageByNormUrl.get(targetNorm) : undefined;
			if (!targetCtx || targetCtx.pageResult.pageId === sourceId) {
				continue;
			}
			const counts = incomingCounts.get(targetCtx.pageResult.pageId);
			if (!counts) {
				continue;
			}
			if (link.zone === 'contextual') {
				counts.contextual += 1;
			} else {
				counts.chrome += 1;
			}
		}
	}

	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		const commercialSignal = detectCommercialSignal(ctx);

		if (
			ctx.contentData.isNoindex ||
			(ctx.contentData.statusCode ?? 200) >= 400 ||
			isHomePageUrl(ctx.pageResult.url) ||
			commercialSignal === null
		) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
			continue;
		}

		const counts = incomingCounts.get(ctx.pageResult.pageId) ?? { contextual: 0, chrome: 0 };
		if (counts.contextual === 0 && counts.chrome === 0) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
			continue;
		}

		if (counts.contextual > 0) {
			upsertRuleOutcome(rules, ruleId, 'pass');
			continue;
		}

		upsertRuleOutcome(rules, ruleId, 'fail');
		let relHref = ctx.pageResult.url;
		try {
			const parsed = new URL(ctx.pageResult.url);
			relHref = `${parsed.pathname}${parsed.search}`;
		} catch {
			// keep full url
		}
		const anchorLabel =
			ctx.contentData.h1Texts[0] ?? ctx.contentData.title ?? 'Commercial Service Details';

		ctx.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'minor',
			category: 'link-graph',
			scope: 'page',
			title:
				'Commercial Page Linked Only from Navigation/Footer Chrome (Zero Contextual In-Body Links)',
			description: `Commercial page (${commercialSignal}) receives ${counts.chrome} header/nav/footer chrome link(s) from other scanned pages but 0 contextual in-body <main>/<article> links. Editorial in-body links carry stronger topical anchor signals than site-wide menu chrome.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/links-crawlable',
			howToFix:
				'Add descriptive contextual <a href="..."> links pointing to this commercial page from relevant <main> / <article> paragraphs on the home page, service hubs, or related articles.',
			remediation: htmlRemediation({
				summary:
					'Reference this commercial offering inside editorial <main> copy on relevant hub or sibling pages using descriptive anchor text.',
				afterCode: `<p>Learn more about our <a href="${escapeHtmlAttr(relHref)}">${escapeHtmlText(anchorLabel)}</a> and how we tailor installations to your facility.</p>`
			}),
			metadata: {
				incomingContextualLinks: 0,
				incomingChromeLinks: counts.chrome,
				commercialSignal
			}
		});
	}
}

function collectMissingTrustSignals(originPages: ContentSEOPageContext[]): string[] {
	const discoveredUrls = new Set<string>();
	let hasVisibleTel = false;
	let hasMailto = false;

	for (const { pageResult, contentData } of originPages) {
		discoveredUrls.add(pageResult.url);
		if (pageResult.finalUrl) {
			discoveredUrls.add(pageResult.finalUrl);
		}
		for (const link of contentData.internalLinks) {
			discoveredUrls.add(link.resolvedUrl);
		}
		if (contentData.telLinks.some((t) => t.isVisible)) {
			hasVisibleTel = true;
		}
		if (contentData.mailtoEmails.length > 0) {
			hasMailto = true;
		}
	}

	let hasPrivacyUrl = false;
	let hasAboutOrContactUrl = false;
	for (const url of discoveredUrls) {
		const segments = extractNormalizedPathSegments(url);
		if (!hasPrivacyUrl && segments.some((seg) => PRIVACY_SEGMENT_REGEX.test(seg))) {
			hasPrivacyUrl = true;
		}
		if (!hasAboutOrContactUrl && segments.some((seg) => ABOUT_OR_CONTACT_SEGMENT_REGEX.test(seg))) {
			hasAboutOrContactUrl = true;
		}
	}

	const missingTrustSignals: string[] = [];
	if (!hasPrivacyUrl) {
		missingTrustSignals.push(
			'missing Privacy Policy link (/privacy, /privacy-policy, or /legal/privacy)'
		);
	}
	if (!hasAboutOrContactUrl && !hasVisibleTel && !hasMailto) {
		missingTrustSignals.push(
			'missing About/Contact reachability (/about, /contact, /quote, tel:, or mailto:)'
		);
	}
	return missingTrustSignals;
}

function collectNapSignalsAndDiscrepancies(originPages: ContentSEOPageContext[]): {
	phoneDiscrepancies: string[];
	emailDiscrepancies: string[];
	allMailtoEmails: string[];
	wasNapEvaluated: boolean;
} {
	const visibleTelByDigits = new Map<string, { raw: string; pages: string[] }>();
	const schemaPhoneByDigits = new Map<string, { raw: string; pages: string[] }>();
	const pageSchemaPhones: { url: string; digitsSet: Set<string>; rawList: string[] }[] = [];
	const pageSchemaEmails: { url: string; emailSet: Set<string> }[] = [];
	const allMailtoEmails = new Set<string>();

	for (const { pageResult, contentData } of originPages) {
		for (const tel of contentData.telLinks) {
			if (!tel.isVisible) {
				continue;
			}
			const digits = normalizePhoneDigits(tel.rawNumber);
			if (digits.length < 7) {
				continue;
			}
			const existing = visibleTelByDigits.get(digits);
			if (existing) {
				if (!existing.pages.includes(pageResult.url)) {
					existing.pages.push(pageResult.url);
				}
			} else {
				visibleTelByDigits.set(digits, { raw: tel.rawNumber, pages: [pageResult.url] });
			}
		}

		const pagePhoneDigits = new Set<string>();
		const pagePhoneRaws: string[] = [];
		for (const rawPhone of contentData.orgJsonLdPhones) {
			const digits = normalizePhoneDigits(rawPhone);
			if (digits.length < 7) {
				continue;
			}
			pagePhoneDigits.add(digits);
			pagePhoneRaws.push(rawPhone);
			const existing = schemaPhoneByDigits.get(digits);
			if (existing) {
				if (!existing.pages.includes(pageResult.url)) {
					existing.pages.push(pageResult.url);
				}
			} else {
				schemaPhoneByDigits.set(digits, { raw: rawPhone, pages: [pageResult.url] });
			}
		}
		if (pagePhoneDigits.size > 0) {
			pageSchemaPhones.push({
				url: pageResult.url,
				digitsSet: pagePhoneDigits,
				rawList: pagePhoneRaws
			});
		}

		if (contentData.orgJsonLdEmails.length > 0) {
			pageSchemaEmails.push({
				url: pageResult.url,
				emailSet: new Set(contentData.orgJsonLdEmails)
			});
		}

		for (const mailto of contentData.mailtoEmails) {
			allMailtoEmails.add(mailto);
		}
	}

	const phoneDiscrepancies: string[] = [];
	if (schemaPhoneByDigits.size > 0 && visibleTelByDigits.size > 0) {
		const hasOverlap = [...schemaPhoneByDigits.keys()].some((d) => visibleTelByDigits.has(d));
		if (!hasOverlap) {
			const schemaSamples = [...schemaPhoneByDigits.values()].map((v) => v.raw).join(', ');
			const telSamples = [...visibleTelByDigits.values()].map((v) => v.raw).join(', ');
			phoneDiscrepancies.push(
				`JSON-LD telephone (${schemaSamples}) never appears in any visible tel: link across the origin (${telSamples})`
			);
		}
	}

	const conflictingPhones = findFirstDisjointPair(pageSchemaPhones, (p) => p.digitsSet);
	if (conflictingPhones) {
		phoneDiscrepancies.push(
			`conflicting JSON-LD Organization/LocalBusiness telephone across pages: "${conflictingPhones[0].rawList.join(', ')}" (${conflictingPhones[0].url}) vs "${conflictingPhones[1].rawList.join(', ')}" (${conflictingPhones[1].url})`
		);
	}

	const emailDiscrepancies: string[] = [];
	const conflictingEmails = findFirstDisjointPair(pageSchemaEmails, (p) => p.emailSet);
	if (conflictingEmails) {
		emailDiscrepancies.push(
			`conflicting JSON-LD Organization/LocalBusiness email across pages: "${[...conflictingEmails[0].emailSet].join(', ')}" (${conflictingEmails[0].url}) vs "${[...conflictingEmails[1].emailSet].join(', ')}" (${conflictingEmails[1].url})`
		);
	}

	return {
		phoneDiscrepancies,
		emailDiscrepancies,
		allMailtoEmails: [...allMailtoEmails],
		wasNapEvaluated:
			(schemaPhoneByDigits.size > 0 && visibleTelByDigits.size > 0) ||
			pageSchemaPhones.length >= 2 ||
			pageSchemaEmails.length >= 2
	};
}

function findFirstDisjointPair<T>(
	items: T[],
	getSet: (item: T) => ReadonlySet<string>
): [T, T] | null {
	for (let i = 0; i < items.length; i++) {
		const itemA = items[i];
		if (!itemA) {
			continue;
		}
		const setA = getSet(itemA);
		for (let j = i + 1; j < items.length; j++) {
			const itemB = items[j];
			if (!itemB) {
				continue;
			}
			const setB = getSet(itemB);
			const hasShared = [...setA].some((val) => setB.has(val));
			if (!hasShared) {
				return [itemA, itemB];
			}
		}
	}
	return null;
}

function evaluateTrustAndNapForOrigin(
	origin: string,
	originPages: ContentSEOPageContext[],
	anchor: ContentSEOPageContext,
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-trust-and-nap-consistency`;
	const anchorRules = (anchor.pageResult.rules ??= []);

	if (isVerification || originPages.length < 3) {
		upsertRuleOutcome(anchorRules, ruleId, 'incomplete');
		return;
	}

	const hasBusinessSignal = originPages.some(
		({ contentData }) =>
			contentData.hasOrganizationSchema ||
			contentData.hasLocalBusinessSchema ||
			contentData.hasServiceSchema ||
			contentData.hasProductSchema ||
			contentData.nonSearchFormCount > 0
	);

	const missingTrustSignals = hasBusinessSignal ? collectMissingTrustSignals(originPages) : [];
	const { phoneDiscrepancies, emailDiscrepancies, allMailtoEmails, wasNapEvaluated } =
		collectNapSignalsAndDiscrepancies(originPages);

	if (!hasBusinessSignal && !wasNapEvaluated) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	if (
		missingTrustSignals.length === 0 &&
		phoneDiscrepancies.length === 0 &&
		emailDiscrepancies.length === 0
	) {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
		return;
	}

	upsertRuleOutcome(anchorRules, ruleId, 'fail');
	const allProblems = [...missingTrustSignals, ...phoneDiscrepancies, ...emailDiscrepancies];

	anchor.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'minor',
		category: 'eeat',
		scope: 'origin',
		title: 'Missing E-E-A-T Trust Pages or Cross-Page NAP Contact Inconsistency',
		description: `Origin ${origin} exhibits trust/NAP consistency gaps across ${originPages.length} scanned pages: ${allProblems.join('; ')}.`,
		helpUrl: 'https://developers.google.com/search/docs/fundamentals/creating-helpful-content',
		howToFix:
			'Link to reachable Privacy Policy and About/Contact pages in site-wide navigation or footer chrome, and keep Organization / LocalBusiness JSON-LD telephone and email identical across every page and aligned with visible tel: links.',
		remediation: htmlRemediation({
			summary:
				'Expose Privacy and About/Contact links site-wide and standardize Organization / LocalBusiness contact fields across all templates.',
			afterCode: `<footer>\n  <nav aria-label="Trust and legal">\n    <a href="/about">About Us</a>\n    <a href="/contact">Contact</a>\n    <a href="/privacy-policy">Privacy Policy</a>\n  </nav>\n</footer>`
		}),
		metadata: {
			origin,
			scannedOriginPages: originPages.length,
			missingTrustSignals,
			phoneDiscrepancies,
			emailDiscrepancies,
			...(allMailtoEmails.length > 0 ? { detectedMailtoEmails: allMailtoEmails } : {})
		}
	});
}

function evaluateOriginTrustAndNap(
	successfulPages: ContentSEOPageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const pagesByOrigin = new Map<string, ContentSEOPageContext[]>();
	for (const ctx of successfulPages) {
		const origin = getOriginOrNull(ctx.pageResult.url);
		if (!origin) {
			continue;
		}
		const group = pagesByOrigin.get(origin) ?? [];
		group.push(ctx);
		pagesByOrigin.set(origin, group);
	}

	for (const [origin, originPages] of pagesByOrigin) {
		const sorted = [...originPages].sort((a, b) =>
			a.pageResult.url.localeCompare(b.pageResult.url)
		);
		const anchor = sorted[0];
		if (!anchor) {
			continue;
		}
		evaluateTrustAndNapForOrigin(origin, originPages, anchor, scannerName, isVerification);
	}
}

export function evaluateCrossPageContentSEOChecks(params: {
	provenance: Provenance;
	pages: ContentSEOPageContext[];
	scannerName: string;
}): void {
	const { provenance, pages, scannerName } = params;
	const isVerification = process.env.SCAN_PURPOSE === 'verification';
	const successfulPages = pages.filter((p) => p.pageResult.success);
	if (successfulPages.length === 0) {
		return;
	}

	evaluateNearDuplicatePages(successfulPages, scannerName, isVerification);
	evaluateKeywordCannibalization(successfulPages, scannerName, isVerification);
	evaluateCrawlDepth(provenance, successfulPages, scannerName, isVerification);
	evaluateChromeOnlyOrphans(successfulPages, scannerName, isVerification);
	evaluateOriginTrustAndNap(successfulPages, scannerName, isVerification);
}
