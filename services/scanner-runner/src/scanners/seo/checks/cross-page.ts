import type { RuleEvaluation } from '@stageflow/contracts-report';
import { occurrenceFingerprint } from '../../../core/finding-identity';
import { followValidatedRedirects } from '../../../core/redirect-guard';
import { BlockedTargetError, type TargetValidationPolicy } from '../../../core/target-validation';
import type { Issue, PageScanResult, Provenance } from '../../../core/types';
import type { LinkCheckResult } from '../../link-checker/types';
import { SEO_FIXES } from '../fix-guidance';
import {
	buildCheckNodes,
	cleanCanonicalUrl,
	escapeHtmlAttr,
	escapeHtmlText,
	htmlRemediation,
	normalizeUrlForComparison
} from '../remediation';
import type { LinkData, PageSEOData } from '../types';
import { lookupSharedLinkCache } from '../shared/crawler-http';
import { extractLinkHeaderCanonical, parseHtmlHeadSignals } from './head-signals';
import { isPageNoindex, headerHasGoogleNoindex } from './indexing';

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_CONCURRENCY = 6;
const HEAD_SNIPPET_MAX_BYTES = 128 * 1024;
const USER_AGENT = 'Stageflow-SEO/1.0';

export interface CrossPagePageContext {
	pageResult: PageScanResult;
	seoData: PageSEOData;
}

function upsertRuleOutcome(
	rules: RuleEvaluation[],
	ruleId: string,
	outcome: RuleEvaluation['outcome'],
	subjectIds?: string[]
): void {
	const existing = rules.find((r) => r.ruleId === ruleId);
	if (existing) {
		existing.outcome = outcome;
		if (subjectIds && subjectIds.length > 0) {
			existing.subjectIds = subjectIds;
		}
	} else {
		rules.push({
			ruleId,
			outcome,
			...(subjectIds && subjectIds.length > 0 ? { subjectIds } : {})
		});
	}
}

function stripUrlHash(rawUrl: string, baseUrl?: string): string | null {
	try {
		const parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		parsed.hash = '';
		return parsed.toString();
	} catch {
		return null;
	}
}

function isNonRootExtensionlessPath(pathname: string): boolean {
	return pathname !== '/' && !/\.[a-z0-9]{2,5}$/i.test(pathname);
}

function resolvedCanonicalGroupKey(seoData: PageSEOData): string {
	if (seoData.canonical) {
		const resolved = normalizeUrlForComparison(seoData.canonical, seoData.url);
		if (resolved) {
			return resolved;
		}
	}
	return normalizeUrlForComparison(seoData.url) ?? seoData.url;
}

function evaluateDuplicateFieldAcrossPages(options: {
	indexablePages: CrossPagePageContext[];
	successfulPages: CrossPagePageContext[];
	scannerName: string;
	ruleSuffix: 'duplicate-title' | 'duplicate-description' | 'duplicate-h1';
	title: string;
	severity: Issue['severity'];
	category: string;
	extract: (data: PageSEOData) => string | null;
	buildRemediation: (value: string, pageUrl: string) => Issue['remediation'];
}): void {
	const { indexablePages, successfulPages, scannerName } = options;
	const ruleId = `${scannerName}-${options.ruleSuffix}`;
	const byValue = new Map<string, Map<string, CrossPagePageContext[]>>();

	for (const ctx of indexablePages) {
		const rawValue = options.extract(ctx.seoData)?.trim() ?? '';
		if (!rawValue) {
			continue;
		}
		const normValue = rawValue.replace(/\s+/g, ' ').toLowerCase();
		const canonicalKey = resolvedCanonicalGroupKey(ctx.seoData);
		let groups = byValue.get(normValue);
		if (!groups) {
			groups = new Map();
			byValue.set(normValue, groups);
		}
		const bucket = groups.get(canonicalKey) ?? [];
		bucket.push(ctx);
		groups.set(canonicalKey, bucket);
	}

	const duplicatePageIds = new Set<string>();
	for (const [, groups] of byValue) {
		if (groups.size < 2) {
			continue;
		}
		const allMatchingPages = [...groups.values()].flat();
		for (const ctx of allMatchingPages) {
			duplicatePageIds.add(ctx.pageResult.pageId);
			const otherUrls = allMatchingPages
				.filter((other) => other.pageResult.pageId !== ctx.pageResult.pageId)
				.map((other) => other.pageResult.url);
			const rawVal = options.extract(ctx.seoData)?.trim() ?? '';
			const remediation = options.buildRemediation(rawVal, ctx.seoData.url);

			ctx.pageResult.issues.push({
				id: ruleId,
				scanner: scannerName,
				severity: options.severity,
				category: options.category,
				scope: 'page',
				title: options.title,
				description: `"${rawVal.slice(0, 90)}" is duplicated across ${groups.size} distinct canonical pages (${otherUrls.slice(0, 3).join(', ')}).`,
				...(SEO_FIXES[options.ruleSuffix] ? { howToFix: SEO_FIXES[options.ruleSuffix] } : {}),
				...(remediation !== undefined ? { remediation } : {}),
				metadata: {
					value: rawVal,
					duplicateCount: groups.size,
					otherPages: otherUrls.slice(0, 10)
				}
			});
		}
	}

	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		if (isPageNoindex(ctx.seoData) || !options.extract(ctx.seoData)?.trim()) {
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
		} else if (duplicatePageIds.has(ctx.pageResult.pageId)) {
			upsertRuleOutcome(rules, ruleId, 'fail');
		} else {
			upsertRuleOutcome(rules, ruleId, 'pass');
		}
	}
}

function evaluateOrphanPages(
	provenance: Provenance,
	successfulPages: CrossPagePageContext[],
	scannerName: string
): void {
	const entryUrls = new Set<string>();
	const firstProvenanceUrl = provenance.pages.find((p) => !p.skip)?.url;
	if (firstProvenanceUrl) {
		const norm = normalizeUrlForComparison(firstProvenanceUrl);
		if (norm) {
			entryUrls.add(norm);
		}
	}
	if (provenance.base_url) {
		const normBase = normalizeUrlForComparison(provenance.base_url);
		if (normBase) {
			entryUrls.add(normBase);
		}
	}
	for (const ctx of successfulPages) {
		try {
			const parsed = new URL(ctx.pageResult.url);
			if (parsed.pathname === '/' || parsed.pathname === '/index.html') {
				const norm = normalizeUrlForComparison(ctx.pageResult.url);
				if (norm) {
					entryUrls.add(norm);
				}
			}
		} catch {
			// ignore
		}
	}

	const incomingCountByNormUrl = new Map<string, number>();
	for (const sourceCtx of successfulPages) {
		const sourceNorm = normalizeUrlForComparison(sourceCtx.pageResult.url);
		const sourceFinalNorm = sourceCtx.pageResult.finalUrl
			? normalizeUrlForComparison(sourceCtx.pageResult.finalUrl)
			: null;

		for (const link of sourceCtx.seoData.links) {
			if (!link.isInternal || link.hasNofollow) {
				continue;
			}
			const targetNorm = normalizeUrlForComparison(
				link.resolvedUrl ?? link.href,
				sourceCtx.seoData.url
			);
			if (!targetNorm || targetNorm === sourceNorm || targetNorm === sourceFinalNorm) {
				continue;
			}
			incomingCountByNormUrl.set(targetNorm, (incomingCountByNormUrl.get(targetNorm) ?? 0) + 1);
		}
	}

	const orphanRuleId = `${scannerName}-orphan-page`;
	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		const pageNorm = normalizeUrlForComparison(ctx.pageResult.url);
		const finalNorm = ctx.pageResult.finalUrl
			? normalizeUrlForComparison(ctx.pageResult.finalUrl)
			: null;

		const isEntry =
			(pageNorm !== null && entryUrls.has(pageNorm)) ||
			(finalNorm !== null && entryUrls.has(finalNorm));

		if (isEntry) {
			upsertRuleOutcome(rules, orphanRuleId, 'pass');
			continue;
		}

		const incoming =
			(pageNorm ? (incomingCountByNormUrl.get(pageNorm) ?? 0) : 0) +
			(finalNorm && finalNorm !== pageNorm ? (incomingCountByNormUrl.get(finalNorm) ?? 0) : 0);

		if (incoming === 0) {
			upsertRuleOutcome(rules, orphanRuleId, 'fail');
			let relPath = ctx.pageResult.url;
			try {
				const u = new URL(ctx.pageResult.url);
				relPath = `${u.pathname}${u.search}`;
			} catch {
				// keep full url
			}
			ctx.pageResult.issues.push({
				id: orphanRuleId,
				scanner: scannerName,
				severity: 'minor',
				category: 'links',
				scope: 'page',
				title: 'Orphan Page (No Incoming Internal Links)',
				description: `No other scanned page links to ${ctx.pageResult.url}. Orphan pages are difficult for search crawlers and visitors to discover.`,
				...(SEO_FIXES['orphan-page'] ? { howToFix: SEO_FIXES['orphan-page'] } : {}),
				remediation: htmlRemediation({
					summary: SEO_FIXES['orphan-page'] ?? 'Add internal links pointing to this page.',
					afterCode: `<a href="${escapeHtmlAttr(relPath)}">${escapeHtmlText(ctx.seoData.title ?? 'Related Page')}</a>`
				}),
				metadata: {
					incomingInternalLinks: 0
				}
			});
		} else {
			upsertRuleOutcome(rules, orphanRuleId, 'pass');
		}
	}
}

function evaluateHreflangReciprocity(
	successfulPages: CrossPagePageContext[],
	scannerName: string
): void {
	const pageByNormUrl = new Map<string, CrossPagePageContext>();
	for (const ctx of successfulPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm) {
			pageByNormUrl.set(norm, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeUrlForComparison(ctx.pageResult.finalUrl);
			if (normFinal) {
				pageByNormUrl.set(normFinal, ctx);
			}
		}
	}

	const returnLinkRuleId = `${scannerName}-hreflang-missing-return-link`;
	for (const ctx of successfulPages) {
		const rules = (ctx.pageResult.rules ??= []);
		const tags = ctx.seoData.hreflangTags ?? [];
		if (tags.length === 0) {
			upsertRuleOutcome(rules, returnLinkRuleId, 'inapplicable');
			continue;
		}

		const selfUrls = new Set<string>();
		const selfNorm = normalizeUrlForComparison(ctx.seoData.url);
		if (selfNorm) {
			selfUrls.add(selfNorm);
		}
		if (ctx.seoData.canonical) {
			const canNorm = normalizeUrlForComparison(ctx.seoData.canonical, ctx.seoData.url);
			if (canNorm) {
				selfUrls.add(canNorm);
			}
		}

		const missingReturnFrom: string[] = [];
		let checkedScannedAlternates = 0;

		for (const tag of tags) {
			const targetNorm = normalizeUrlForComparison(tag.href, ctx.seoData.url);
			if (!targetNorm || selfUrls.has(targetNorm)) {
				continue;
			}
			const alternatePage = pageByNormUrl.get(targetNorm);
			if (!alternatePage) {
				continue;
			}
			checkedScannedAlternates += 1;
			const altTags = alternatePage.seoData.hreflangTags ?? [];
			const pointsBack = altTags.some((altTag) => {
				const altHrefNorm = normalizeUrlForComparison(altTag.href, alternatePage.seoData.url);
				return altHrefNorm !== null && selfUrls.has(altHrefNorm);
			});
			if (!pointsBack) {
				missingReturnFrom.push(alternatePage.pageResult.url);
			}
		}

		if (missingReturnFrom.length > 0) {
			const uniqueMissing = [...new Set(missingReturnFrom)];
			upsertRuleOutcome(rules, returnLinkRuleId, 'fail');
			const trimmedLang = ctx.seoData.language?.trim() ?? '';
			const lang = trimmedLang.length > 0 ? trimmedLang : 'en';
			const selfCanonical = cleanCanonicalUrl(ctx.seoData.url);
			ctx.pageResult.issues.push({
				id: returnLinkRuleId,
				scanner: scannerName,
				severity: 'moderate',
				category: 'i18n',
				scope: 'page',
				title: 'Missing Reciprocal Hreflang Return Link',
				description: `Alternate page(s) (${uniqueMissing.slice(0, 3).join(', ')}) do not include a reciprocal hreflang link back to ${ctx.pageResult.url}. Search engines ignore non-reciprocal hreflang annotations.`,
				helpUrl:
					'https://developers.google.com/search/docs/specialty/international/localized-versions',
				...(SEO_FIXES['hreflang-missing-return-link']
					? { howToFix: SEO_FIXES['hreflang-missing-return-link'] }
					: {}),
				remediation: htmlRemediation({
					summary:
						SEO_FIXES['hreflang-missing-return-link'] ??
						'Add a reciprocal hreflang tag on each alternate page.',
					afterCode: `<!-- Add inside <head> on ${escapeHtmlText(uniqueMissing[0] ?? 'alternate page')}: -->\n<link rel="alternate" hreflang="${escapeHtmlAttr(lang)}" href="${escapeHtmlAttr(selfCanonical)}">`
				}),
				metadata: {
					missingReturnFrom: uniqueMissing
				}
			});
		} else if (checkedScannedAlternates > 0) {
			upsertRuleOutcome(rules, returnLinkRuleId, 'pass');
		} else {
			upsertRuleOutcome(rules, returnLinkRuleId, 'incomplete');
		}
	}
}

function collectOriginTrailingSlashCanonicals(
	origin: string,
	indexableOriginPages: CrossPagePageContext[]
): {
	canonicalsWithSlash: string[];
	canonicalsWithoutSlash: string[];
	canonicalByNormPath: Map<string, { canonicalUrl: string; expectsTrailingSlash: boolean }>;
} {
	const canonicalsWithSlash: string[] = [];
	const canonicalsWithoutSlash: string[] = [];
	const canonicalByNormPath = new Map<
		string,
		{ canonicalUrl: string; expectsTrailingSlash: boolean }
	>();

	for (const ctx of indexableOriginPages) {
		const rawCan = ctx.seoData.canonical?.trim();
		if (!rawCan) {
			continue;
		}
		let parsedCan: URL;
		try {
			parsedCan = new URL(rawCan, ctx.seoData.url);
		} catch {
			continue;
		}
		if (parsedCan.origin !== origin || !isNonRootExtensionlessPath(parsedCan.pathname)) {
			continue;
		}
		parsedCan.hash = '';
		const canonicalUrl = parsedCan.toString();
		const hasSlash = parsedCan.pathname.endsWith('/');
		if (hasSlash) {
			if (!canonicalsWithSlash.includes(canonicalUrl)) {
				canonicalsWithSlash.push(canonicalUrl);
			}
		} else if (!canonicalsWithoutSlash.includes(canonicalUrl)) {
			canonicalsWithoutSlash.push(canonicalUrl);
		}

		const normKey = `${parsedCan.pathname.replace(/\/+$/, '')}${parsedCan.search}`;
		if (!canonicalByNormPath.has(normKey)) {
			canonicalByNormPath.set(normKey, {
				canonicalUrl,
				expectsTrailingSlash: hasSlash
			});
		}
	}

	return { canonicalsWithSlash, canonicalsWithoutSlash, canonicalByNormPath };
}

function collectOppositeTrailingSlashInternalLinks(
	origin: string,
	originPages: CrossPagePageContext[],
	canonicalByNormPath: Map<string, { canonicalUrl: string; expectsTrailingSlash: boolean }>
): {
	sourcePage: string;
	href: string;
	resolvedLinkUrl: string;
	canonicalUrl: string;
}[] {
	const mismatchingLinks: {
		sourcePage: string;
		href: string;
		resolvedLinkUrl: string;
		canonicalUrl: string;
	}[] = [];

	for (const sourceCtx of originPages) {
		for (const link of sourceCtx.seoData.links) {
			if (!link.isInternal || link.href.trim().startsWith('#')) {
				continue;
			}
			let linkUrl: URL;
			try {
				linkUrl = new URL(link.href, sourceCtx.seoData.url);
			} catch {
				continue;
			}
			if (
				(linkUrl.protocol !== 'http:' && linkUrl.protocol !== 'https:') ||
				linkUrl.origin !== origin ||
				!isNonRootExtensionlessPath(linkUrl.pathname)
			) {
				continue;
			}
			linkUrl.hash = '';
			const normKey = `${linkUrl.pathname.replace(/\/+$/, '')}${linkUrl.search}`;
			const expected = canonicalByNormPath.get(normKey);
			if (!expected) {
				continue;
			}
			if (linkUrl.pathname.endsWith('/') !== expected.expectsTrailingSlash) {
				mismatchingLinks.push({
					sourcePage: sourceCtx.pageResult.url,
					href: link.href,
					resolvedLinkUrl: linkUrl.toString(),
					canonicalUrl: expected.canonicalUrl
				});
			}
		}
	}

	return mismatchingLinks;
}

function evaluateTrailingSlashConsistency(
	successfulPages: CrossPagePageContext[],
	scannerName: string,
	isVerification: boolean
): void {
	const ruleId = `${scannerName}-trailing-slash-consistency`;
	const pagesByOrigin = new Map<string, CrossPagePageContext[]>();

	for (const ctx of successfulPages) {
		const rawOriginUrl =
			ctx.pageResult.finalUrl && ctx.pageResult.finalUrl.length > 0
				? ctx.pageResult.finalUrl
				: ctx.pageResult.url;
		let origin: string;
		try {
			origin = new URL(rawOriginUrl).origin;
		} catch {
			continue;
		}
		const bucket = pagesByOrigin.get(origin) ?? [];
		bucket.push(ctx);
		pagesByOrigin.set(origin, bucket);
	}

	for (const [origin, originPages] of pagesByOrigin) {
		const sorted = [...originPages].sort((a, b) =>
			a.pageResult.url.localeCompare(b.pageResult.url)
		);
		const anchor = sorted[0];
		if (!anchor) {
			continue;
		}
		const anchorRules = (anchor.pageResult.rules ??= []);

		const indexableOriginPages = originPages.filter(
			({ seoData }) => !isPageNoindex(seoData) && (seoData.statusCode ?? 200) < 400
		);
		const indexableNonRootPages = indexableOriginPages.filter((ctx) => {
			try {
				const rawUrl =
					ctx.pageResult.finalUrl && ctx.pageResult.finalUrl.length > 0
						? ctx.pageResult.finalUrl
						: ctx.pageResult.url;
				return isNonRootExtensionlessPath(new URL(rawUrl).pathname);
			} catch {
				return false;
			}
		});

		if (isVerification || indexableNonRootPages.length < 2) {
			upsertRuleOutcome(anchorRules, ruleId, 'incomplete');
			continue;
		}

		const { canonicalsWithSlash, canonicalsWithoutSlash, canonicalByNormPath } =
			collectOriginTrailingSlashCanonicals(origin, indexableOriginPages);
		const mismatchingLinks = collectOppositeTrailingSlashInternalLinks(
			origin,
			originPages,
			canonicalByNormPath
		);

		const mixedCanonicals = canonicalsWithSlash.length >= 1 && canonicalsWithoutSlash.length >= 1;
		const oppositeInternalLinks = mismatchingLinks.length >= 2;

		if (mixedCanonicals || oppositeInternalLinks) {
			upsertRuleOutcome(anchorRules, ruleId, 'fail');
			const reasons: string[] = [];
			if (mixedCanonicals) {
				reasons.push(
					`canonical URLs mix trailing-slash (${canonicalsWithSlash[0]}) and non-trailing-slash (${canonicalsWithoutSlash[0]}) conventions`
				);
			}
			if (oppositeInternalLinks) {
				reasons.push(
					`${mismatchingLinks.length} internal <a href> link(s) point to the opposite trailing-slash variant of a page's canonical URL`
				);
			}
			const sampleCanonical =
				canonicalsWithoutSlash[0] ?? canonicalsWithSlash[0] ?? `${origin}/about`;

			anchor.pageResult.issues.push({
				id: ruleId,
				scanner: scannerName,
				severity: 'minor',
				category: 'technical',
				scope: 'origin',
				title: 'Inconsistent Trailing-Slash URL Convention Across Origin',
				description: `Origin ${origin} has inconsistent trailing-slash signals: ${reasons.join('; ')}.`,
				helpUrl:
					'https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls',
				...(SEO_FIXES['trailing-slash-consistency']
					? { howToFix: SEO_FIXES['trailing-slash-consistency'] }
					: {}),
				remediation: htmlRemediation({
					summary:
						SEO_FIXES['trailing-slash-consistency'] ??
						'Standardize canonical tags and internal links on one trailing-slash convention.',
					afterCode: `<link rel="canonical" href="${escapeHtmlAttr(sampleCanonical)}">`
				}),
				metadata: {
					origin,
					canonicalsWithSlash: canonicalsWithSlash.slice(0, 10),
					canonicalsWithoutSlash: canonicalsWithoutSlash.slice(0, 10),
					mismatchingInternalLinkCount: mismatchingLinks.length,
					mismatchingInternalLinks: mismatchingLinks.slice(0, 10)
				}
			});
		} else {
			upsertRuleOutcome(anchorRules, ruleId, 'pass');
		}
	}
}

export function evaluateCrossPageSEOChecks(params: {
	provenance: Provenance;
	pages: CrossPagePageContext[];
	scannerName: string;
}): void {
	const { provenance, pages, scannerName } = params;
	const isVerification = process.env.SCAN_PURPOSE === 'verification';
	const successfulPages = pages.filter((p) => p.pageResult.success);

	evaluateTrailingSlashConsistency(successfulPages, scannerName, isVerification);

	if (isVerification || successfulPages.length < 2) {
		for (const { pageResult, seoData } of successfulPages) {
			const rules = (pageResult.rules ??= []);
			upsertRuleOutcome(rules, `${scannerName}-duplicate-title`, 'incomplete');
			upsertRuleOutcome(rules, `${scannerName}-duplicate-description`, 'incomplete');
			upsertRuleOutcome(rules, `${scannerName}-duplicate-h1`, 'incomplete');
			upsertRuleOutcome(rules, `${scannerName}-orphan-page`, 'incomplete');
			upsertRuleOutcome(
				rules,
				`${scannerName}-hreflang-missing-return-link`,
				(seoData.hreflangTags?.length ?? 0) > 0 ? 'incomplete' : 'inapplicable'
			);
		}
		return;
	}

	const indexablePages = successfulPages.filter(
		({ seoData }) => !isPageNoindex(seoData) && (seoData.statusCode ?? 200) < 400
	);

	evaluateDuplicateFieldAcrossPages({
		indexablePages,
		successfulPages,
		scannerName,
		ruleSuffix: 'duplicate-title',
		title: 'Duplicate Page Title Across Pages',
		severity: 'serious',
		category: 'meta',
		extract: (d) => d.title,
		buildRemediation: (val, url) =>
			htmlRemediation({
				summary: SEO_FIXES['duplicate-title'] ?? 'Give each canonical page a unique <title>.',
				beforeCode: `<title>${escapeHtmlText(val)}</title>`,
				afterCode: `<title>Unique Topic for ${escapeHtmlText(new URL(url).pathname || '/')} | ${escapeHtmlText(val)}</title>`
			})
	});

	evaluateDuplicateFieldAcrossPages({
		indexablePages,
		successfulPages,
		scannerName,
		ruleSuffix: 'duplicate-description',
		title: 'Duplicate Meta Description Across Pages',
		severity: 'moderate',
		category: 'meta',
		extract: (d) => d.description,
		buildRemediation: (val, url) =>
			htmlRemediation({
				summary:
					SEO_FIXES['duplicate-description'] ??
					'Write a unique meta description for each canonical page.',
				beforeCode: `<meta name="description" content="${escapeHtmlAttr(val)}">`,
				afterCode: `<meta name="description" content="Specific summary describing ${escapeHtmlAttr(new URL(url).pathname || 'this page')} and its unique content.">`
			})
	});

	evaluateDuplicateFieldAcrossPages({
		indexablePages,
		successfulPages,
		scannerName,
		ruleSuffix: 'duplicate-h1',
		title: 'Duplicate H1 Heading Across Pages',
		severity: 'minor',
		category: 'headings',
		extract: (d) => d.headings.find((h) => h.level === 1)?.text ?? null,
		buildRemediation: (val) =>
			htmlRemediation({
				summary: SEO_FIXES['duplicate-h1'] ?? 'Use a unique primary <h1> per page.',
				beforeCode: `<h1>${escapeHtmlText(val)}</h1>`,
				afterCode: `<h1>${escapeHtmlText(val)} — Specific Page Topic</h1>`
			})
	});

	evaluateOrphanPages(provenance, successfulPages, scannerName);
	evaluateHreflangReciprocity(successfulPages, scannerName);
}

interface ProbedResource {
	status: number | null;
	contentType: string;
	redirects: string[];
	finalUrl: string;
	canonicalHref: string | null;
	xRobotsTag: string | null;
	hasNoindexMeta: boolean;
	error: string | null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		return '';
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

async function probeUrlResource(params: {
	url: string;
	needHtmlSignals: boolean;
	targetValidationPolicy: TargetValidationPolicy;
	probeCache: Map<string, Promise<ProbedResource>>;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<ProbedResource> {
	const { url, needHtmlSignals, targetValidationPolicy, probeCache, sharedLinkCache } = params;
	const cacheKey = `${url}\n${needHtmlSignals ? 'html' : 'head'}`;
	const cached = probeCache.get(cacheKey);
	if (cached) {
		return cached;
	}

	const promise = (async (): Promise<ProbedResource> => {
		// Reuse shared link-checker probe when we already know a link failed or redirected.
		const sharedEntry = lookupSharedLinkCache(sharedLinkCache, url);
		if (sharedEntry && !needHtmlSignals) {
			const linkRes = await sharedEntry;
			if (linkRes.error || (linkRes.status !== null && linkRes.status >= 400)) {
				return {
					status: linkRes.status,
					contentType: '',
					redirects: linkRes.redirects,
					finalUrl: linkRes.redirects[linkRes.redirects.length - 1] ?? url,
					canonicalHref: null,
					xRobotsTag: null,
					hasNoindexMeta: false,
					error: linkRes.error
				};
			}
		}

		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
		}, PROBE_TIMEOUT_MS);

		try {
			const method = needHtmlSignals ? 'GET' : 'HEAD';
			const { response, finalURL, redirects } = await followValidatedRedirects<Response>(
				url,
				targetValidationPolicy,
				async (hopUrl) => {
					const hopResp = await fetch(hopUrl, {
						method,
						redirect: 'manual',
						signal: controller.signal,
						headers: { 'User-Agent': USER_AGENT }
					});
					return {
						response: hopResp,
						status: hopResp.status,
						location: hopResp.headers.get('location')
					};
				},
				{
					onDiscard: (resp) => {
						void resp.body?.cancel();
					}
				}
			);

			// Some servers reject HEAD with 403/405/501 on image assets; retry with GET.
			if (
				!needHtmlSignals &&
				(response.status === 403 || response.status === 405 || response.status === 501)
			) {
				void response.body?.cancel();
				const getFollowed = await followValidatedRedirects<Response>(
					url,
					targetValidationPolicy,
					async (hopUrl) => {
						const hopResp = await fetch(hopUrl, {
							method: 'GET',
							redirect: 'manual',
							signal: controller.signal,
							headers: { 'User-Agent': USER_AGENT }
						});
						return {
							response: hopResp,
							status: hopResp.status,
							location: hopResp.headers.get('location')
						};
					},
					{
						onDiscard: (resp) => {
							void resp.body?.cancel();
						}
					}
				);
				const contentType = (getFollowed.response.headers.get('content-type') ?? '').toLowerCase();
				void getFollowed.response.body?.cancel();
				return {
					status: getFollowed.response.status,
					contentType,
					redirects: getFollowed.redirects,
					finalUrl: getFollowed.finalURL,
					canonicalHref: null,
					xRobotsTag: getFollowed.response.headers.get('x-robots-tag'),
					hasNoindexMeta: false,
					error: null
				};
			}

			const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
			const headerCanonical = extractLinkHeaderCanonical(response.headers.get('link'));
			let canonicalHref: string | null = null;
			let hasNoindexMeta = false;
			if (needHtmlSignals && response.status < 400 && contentType.includes('html')) {
				const snippet = await readBoundedText(response, HEAD_SNIPPET_MAX_BYTES);
				const parsed = parseHtmlHeadSignals(snippet);
				canonicalHref = parsed.canonicalHref ?? headerCanonical;
				hasNoindexMeta = parsed.hasNoindexMeta;
			} else {
				canonicalHref = needHtmlSignals && response.status < 400 ? headerCanonical : null;
				void response.body?.cancel();
			}

			return {
				status: response.status,
				contentType,
				redirects,
				finalUrl: finalURL,
				canonicalHref,
				xRobotsTag: response.headers.get('x-robots-tag'),
				hasNoindexMeta,
				error: null
			};
		} catch (err) {
			if (err instanceof BlockedTargetError) {
				return {
					status: null,
					contentType: '',
					redirects: [],
					finalUrl: url,
					canonicalHref: null,
					xRobotsTag: null,
					hasNoindexMeta: false,
					error: err.message
				};
			}
			return {
				status: null,
				contentType: '',
				redirects: [],
				finalUrl: url,
				canonicalHref: null,
				xRobotsTag: null,
				hasNoindexMeta: false,
				error: err instanceof Error ? err.message : String(err)
			};
		} finally {
			clearTimeout(timer);
		}
	})();

	probeCache.set(cacheKey, promise);
	return promise;
}

function collectScannedCanonicalProblems(
	ctx: CrossPagePageContext,
	targetUrl: string,
	scanned: Map<string, CrossPagePageContext>
): string[] {
	const path = [ctx.seoData.url];
	const seen = new Set([stripUrlHash(ctx.seoData.url)]);
	let next: string | null = targetUrl;
	while (next) {
		path.push(next);
		if (seen.has(next)) {
			return [`canonical loop detected (${path.join(' -> ')})`];
		}
		seen.add(next);
		const target = scanned.get(next);
		if (!target) {
			break;
		}
		const { seoData, pageResult } = target;
		if (seoData.statusCode && seoData.statusCode >= 400) {
			return [`canonical target ${next} returned HTTP ${seoData.statusCode}`];
		}
		if (
			seoData.redirectChain?.length &&
			pageResult.finalUrl &&
			stripUrlHash(pageResult.finalUrl) !== next
		) {
			return [`canonical target ${next} redirects (${pageResult.finalUrl})`];
		}
		if (isPageNoindex(seoData)) {
			return [`canonical target ${next} is marked noindex for Googlebot`];
		}
		const canonicalBase =
			pageResult.finalUrl && pageResult.finalUrl.length > 0 ? pageResult.finalUrl : seoData.url;
		const canonical: string | null = seoData.canonical
			? stripUrlHash(seoData.canonical, canonicalBase)
			: null;
		if (canonical === next) {
			break;
		}
		next = canonical;
	}
	return path.length > 2 ? [`canonical chain detected (${path.join(' -> ')})`] : [];
}

function collectProbedCanonicalProblems(
	ctx: CrossPagePageContext,
	resolvedCanonical: string,
	selfNorm: string | null,
	targetNorm: string | null,
	probed: ProbedResource
): string[] {
	if (probed.status !== null && probed.status >= 400) {
		return [`canonical target ${resolvedCanonical} returned HTTP ${probed.status}`];
	}
	if (probed.redirects.length > 0) {
		return [`canonical target ${resolvedCanonical} redirects (${probed.redirects[0]})`];
	}
	if (probed.hasNoindexMeta || headerHasGoogleNoindex(probed.xRobotsTag)) {
		return [`canonical target ${resolvedCanonical} is marked noindex for Googlebot`];
	}
	if (!probed.canonicalHref) {
		return [];
	}
	const secondHopNorm = stripUrlHash(probed.canonicalHref, probed.finalUrl);
	if (!secondHopNorm || secondHopNorm === targetNorm) {
		return [];
	}
	const kind = secondHopNorm === selfNorm ? 'loop' : 'chain';
	return [
		`canonical ${kind} detected (${ctx.seoData.url} -> ${resolvedCanonical} -> ${probed.canonicalHref})`
	];
}

async function evaluateCanonicalProbeForPage(params: {
	ctx: CrossPagePageContext;
	canonicalRuleId: string;
	scannerName: string;
	canonicalTargets: Map<string, CrossPagePageContext>;
	targetValidationPolicy: TargetValidationPolicy;
	probeCache: Map<string, Promise<ProbedResource>>;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<void> {
	const {
		ctx,
		canonicalRuleId,
		scannerName,
		canonicalTargets,
		targetValidationPolicy,
		probeCache,
		sharedLinkCache
	} = params;
	const rules = (ctx.pageResult.rules ??= []);
	const rawCanonical = ctx.seoData.canonical?.trim();
	if (!rawCanonical) {
		upsertRuleOutcome(rules, canonicalRuleId, 'inapplicable');
		return;
	}

	let resolvedCanonical: string | null = null;
	try {
		const parsed = new URL(rawCanonical, ctx.seoData.url);
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			parsed.hash = '';
			resolvedCanonical = parsed.toString();
		}
	} catch {
		resolvedCanonical = null;
	}

	if (!resolvedCanonical) {
		upsertRuleOutcome(rules, canonicalRuleId, 'inapplicable');
		return;
	}

	const selfNorm = stripUrlHash(ctx.seoData.url);
	const targetNorm = stripUrlHash(resolvedCanonical);
	let problems: string[] = [];

	if (selfNorm && targetNorm === selfNorm) {
		if ((ctx.seoData.statusCode ?? 200) >= 400) {
			problems = [`canonical target ${resolvedCanonical} returned HTTP ${ctx.seoData.statusCode}`];
		} else if ((ctx.seoData.redirectChain?.length ?? 0) > 0) {
			const finalNorm = ctx.pageResult.finalUrl ? stripUrlHash(ctx.pageResult.finalUrl) : null;
			if (finalNorm && finalNorm !== targetNorm) {
				problems = [
					`canonical target ${resolvedCanonical} redirects to ${ctx.pageResult.finalUrl}`
				];
			}
		}
	} else {
		const scannedTarget = targetNorm ? canonicalTargets.get(targetNorm) : undefined;
		if (scannedTarget) {
			problems = collectScannedCanonicalProblems(ctx, resolvedCanonical, canonicalTargets);
		} else {
			const probed = await probeUrlResource({
				url: resolvedCanonical,
				needHtmlSignals: true,
				targetValidationPolicy,
				probeCache,
				...(sharedLinkCache ? { sharedLinkCache } : {})
			});
			if (probed.error || probed.status === null) {
				upsertRuleOutcome(rules, canonicalRuleId, 'incomplete');
				const seo = (ctx.pageResult.seo ??= {});
				(seo.coverageNotes ??= []).push(
					'Canonical target verification failed or was blocked by the scan policy.'
				);
				return;
			}
			problems = collectProbedCanonicalProblems(
				ctx,
				resolvedCanonical,
				selfNorm,
				targetNorm,
				probed
			);
		}
	}

	if (problems.length > 0) {
		upsertRuleOutcome(rules, canonicalRuleId, 'fail');
		const finalOrPageUrl =
			ctx.pageResult.finalUrl && ctx.pageResult.finalUrl.length > 0
				? ctx.pageResult.finalUrl
				: ctx.seoData.url;
		const preferred = cleanCanonicalUrl(finalOrPageUrl);
		ctx.pageResult.issues.push({
			id: canonicalRuleId,
			scanner: scannerName,
			severity: 'serious',
			category: 'technical',
			scope: 'page',
			title: 'Unhealthy Canonical Target URL',
			description: `Canonical URL problem: ${problems.join('; ')}.`,
			helpUrl:
				'https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls',
			...(SEO_FIXES['canonical-target-unhealthy']
				? { howToFix: SEO_FIXES['canonical-target-unhealthy'] }
				: {}),
			remediation: htmlRemediation({
				summary:
					SEO_FIXES['canonical-target-unhealthy'] ??
					'Point canonical directly to an HTTP 200 final canonical URL.',
				beforeCode: `<link rel="canonical" href="${escapeHtmlAttr(rawCanonical)}">`,
				afterCode: `<link rel="canonical" href="${escapeHtmlAttr(preferred)}">`
			}),
			metadata: {
				canonical: rawCanonical,
				problems
			}
		});
	} else {
		upsertRuleOutcome(rules, canonicalRuleId, 'pass');
	}
}

async function evaluateSocialImageProbeForPage(params: {
	ctx: CrossPagePageContext;
	socialRuleId: string;
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
	probeCache: Map<string, Promise<ProbedResource>>;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<void> {
	const { ctx, socialRuleId, scannerName, targetValidationPolicy, probeCache, sharedLinkCache } =
		params;
	if (ctx.pageResult.issues.some((i) => i.id === socialRuleId)) {
		return;
	}

	const candidates: { tag: string; url: string }[] = [];
	const ogImg = ctx.seoData.ogTags['og:image'];
	const twImg =
		ctx.seoData.twitterTags['twitter:image'] ?? ctx.seoData.twitterTags['twitter:image:src'];
	if (ogImg && /^https?:\/\//i.test(ogImg.trim())) {
		candidates.push({ tag: 'og:image', url: ogImg.trim() });
	}
	if (twImg && /^https?:\/\//i.test(twImg.trim()) && twImg.trim() !== ogImg?.trim()) {
		candidates.push({ tag: 'twitter:image', url: twImg.trim() });
	}
	if (candidates.length === 0) {
		return;
	}

	const httpProblems: { tag: string; url: string; reason: string }[] = [];
	for (const item of candidates) {
		const probed = await probeUrlResource({
			url: item.url,
			needHtmlSignals: false,
			targetValidationPolicy,
			probeCache,
			...(sharedLinkCache ? { sharedLinkCache } : {})
		});
		if (probed.error) {
			httpProblems.push({
				tag: item.tag,
				url: item.url,
				reason: `request failed (${probed.error})`
			});
		} else if (probed.status !== null && probed.status >= 400) {
			httpProblems.push({
				tag: item.tag,
				url: item.url,
				reason: `returned HTTP ${probed.status}`
			});
		} else if (probed.contentType.includes('text/html')) {
			httpProblems.push({
				tag: item.tag,
				url: item.url,
				reason: 'returned text/html instead of an image'
			});
		}
	}

	const firstProblem = httpProblems[0];
	if (!firstProblem) {
		return;
	}

	const rules = (ctx.pageResult.rules ??= []);
	upsertRuleOutcome(rules, socialRuleId, 'fail');
	const attrName = firstProblem.tag.startsWith('og:') ? 'property' : 'name';
	ctx.pageResult.issues.push({
		id: socialRuleId,
		scanner: scannerName,
		severity: 'moderate',
		category: 'social',
		scope: 'page',
		title: 'Invalid Social Preview Image URL',
		description: `Social preview image failed verification (${httpProblems.map((p) => `${p.tag} ${p.reason}`).join('; ')}).`,
		helpUrl: 'https://ogp.me/',
		...(SEO_FIXES['invalid-social-image'] ? { howToFix: SEO_FIXES['invalid-social-image'] } : {}),
		remediation: htmlRemediation({
			summary:
				SEO_FIXES['invalid-social-image'] ??
				'Serve a valid HTTP 200 image for og:image / twitter:image.',
			beforeCode: `<meta ${attrName}="${firstProblem.tag}" content="${escapeHtmlAttr(firstProblem.url)}">`,
			afterCode: `<meta ${attrName}="${firstProblem.tag}" content="https://your-site.example/social-preview.png">`
		}),
		metadata: {
			problems: httpProblems
		}
	});
}

async function classifyInternalLinkRedirectTarget(params: {
	urlWithoutHash: string;
	scannedByNormUrl: Map<string, CrossPagePageContext>;
	scannedByExactRequestedUrl: Map<string, CrossPagePageContext>;
	scannedByExactFinalUrl: Map<string, CrossPagePageContext>;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<{ destinationUrl: string; reason: 'redirect' | 'non-canonical' } | null> {
	const {
		urlWithoutHash,
		scannedByNormUrl,
		scannedByExactRequestedUrl,
		scannedByExactFinalUrl,
		sharedLinkCache
	} = params;

	const byReq = scannedByExactRequestedUrl.get(urlWithoutHash);
	if (byReq) {
		const reqExact = stripUrlHash(byReq.pageResult.url);
		const finalExact = byReq.pageResult.finalUrl ? stripUrlHash(byReq.pageResult.finalUrl) : null;
		if (
			(byReq.seoData.redirectChain?.length ?? 0) > 0 &&
			finalExact &&
			reqExact &&
			finalExact !== reqExact
		) {
			return { destinationUrl: finalExact, reason: 'redirect' };
		}
	}

	const normLink = normalizeUrlForComparison(urlWithoutHash);
	const matchedTarget =
		byReq ??
		scannedByExactFinalUrl.get(urlWithoutHash) ??
		(normLink ? scannedByNormUrl.get(normLink) : undefined);
	const rawTargetCan = matchedTarget?.seoData.canonical?.trim();
	if (matchedTarget && rawTargetCan && (matchedTarget.seoData.statusCode ?? 200) < 400) {
		const targetBase =
			matchedTarget.pageResult.finalUrl && /^https?:\/\//i.test(matchedTarget.pageResult.finalUrl)
				? matchedTarget.pageResult.finalUrl
				: matchedTarget.seoData.url;
		const resolvedCan = stripUrlHash(rawTargetCan, targetBase);
		if (resolvedCan && resolvedCan !== urlWithoutHash) {
			return { destinationUrl: resolvedCan, reason: 'non-canonical' };
		}
	}

	const cachedEntry = lookupSharedLinkCache(sharedLinkCache, urlWithoutHash);
	if (cachedEntry) {
		const linkRes = await cachedEntry;
		if (!linkRes.error && (linkRes.status ?? 200) < 400 && linkRes.redirects.length > 0) {
			const lastHop = linkRes.redirects[linkRes.redirects.length - 1] ?? '';
			const settled = stripUrlHash(lastHop) ?? (lastHop || null);
			if (settled && settled !== urlWithoutHash) {
				return { destinationUrl: settled, reason: 'redirect' };
			}
		}
	}

	return null;
}

async function evaluateInternalLinkRedirectsForPage(params: {
	ctx: CrossPagePageContext;
	ruleId: string;
	scannerName: string;
	scannedByNormUrl: Map<string, CrossPagePageContext>;
	scannedByExactRequestedUrl: Map<string, CrossPagePageContext>;
	scannedByExactFinalUrl: Map<string, CrossPagePageContext>;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<void> {
	const {
		ctx,
		ruleId,
		scannerName,
		scannedByNormUrl,
		scannedByExactRequestedUrl,
		scannedByExactFinalUrl,
		sharedLinkCache
	} = params;
	const rules = (ctx.pageResult.rules ??= []);

	const redirectingLinks: {
		href: string;
		resolvedUrl: string;
		destinationUrl: string;
		reason: 'redirect' | 'non-canonical';
		selector?: string;
		html?: string;
	}[] = [];
	const badLinkElements: LinkData[] = [];
	let checkedInternalLinks = 0;

	for (const link of ctx.seoData.links) {
		if (!link.isInternal || link.hasNofollow) {
			continue;
		}
		const trimmedHref = link.href.trim();
		if (
			!trimmedHref ||
			trimmedHref.startsWith('#') ||
			/^(?:mailto:|tel:|javascript:|data:)/i.test(trimmedHref)
		) {
			continue;
		}

		const urlWithoutHash =
			stripUrlHash(trimmedHref, ctx.seoData.url) ??
			(link.resolvedUrl ? stripUrlHash(link.resolvedUrl) : null);
		if (!urlWithoutHash) {
			continue;
		}
		checkedInternalLinks += 1;

		const classification = await classifyInternalLinkRedirectTarget({
			urlWithoutHash,
			scannedByNormUrl,
			scannedByExactRequestedUrl,
			scannedByExactFinalUrl,
			...(sharedLinkCache ? { sharedLinkCache } : {})
		});

		if (classification) {
			redirectingLinks.push({
				href: link.href,
				resolvedUrl: urlWithoutHash,
				destinationUrl: classification.destinationUrl,
				reason: classification.reason,
				...(link.selector !== undefined ? { selector: link.selector } : {}),
				...(link.html !== undefined ? { html: link.html } : {})
			});
			badLinkElements.push(link);
		}
	}

	if (checkedInternalLinks === 0) {
		upsertRuleOutcome(rules, ruleId, 'inapplicable');
		return;
	}

	const first = redirectingLinks[0];
	if (!first) {
		upsertRuleOutcome(rules, ruleId, 'pass');
		return;
	}

	const nodes = buildCheckNodes(
		badLinkElements,
		SEO_FIXES['internal-link-redirects'] ??
			'Link directly to the final HTTP 200 canonical destination URL.'
	);
	const subjectIds = nodes
		.slice(0, 32)
		.map((n) => occurrenceFingerprint(scannerName, ruleId, ctx.pageResult.pageId, n.target));
	upsertRuleOutcome(rules, ruleId, 'fail', subjectIds);

	const sampleSummary = redirectingLinks
		.slice(0, 3)
		.map((r) => `${r.href} -> ${r.destinationUrl} (${r.reason})`)
		.join('; ');

	ctx.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'minor',
		category: 'links',
		scope: nodes.length > 0 ? 'element' : 'page',
		title: 'Internal Links Point to Redirecting or Non-Canonical URLs',
		description: `Found ${redirectingLinks.length} internal link(s) targeting redirecting or non-canonical URLs (${sampleSummary}). Direct canonical links preserve crawl budget and avoid PageRank dilution.`,
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/301-redirects',
		...(SEO_FIXES['internal-link-redirects']
			? { howToFix: SEO_FIXES['internal-link-redirects'] }
			: {}),
		remediation: htmlRemediation({
			summary:
				SEO_FIXES['internal-link-redirects'] ??
				'Update internal <a href> attributes to reference the final canonical destination directly.',
			...(first.html ? { beforeCode: first.html } : {}),
			afterCode: `<a href="${escapeHtmlAttr(first.destinationUrl)}">Link Text</a>`
		}),
		metadata: {
			redirectingLinks: redirectingLinks.slice(0, 20),
			totalCount: redirectingLinks.length,
			...(nodes.length > 0 ? { nodes, nodeCount: nodes.length } : {})
		}
	});
}

/**
 * Evaluates post-page network checks for `seo-canonical-target-unhealthy`,
 * HTTP-level `seo-invalid-social-image` (4xx/5xx or `text/html` fallback on social images),
 * and `seo-internal-link-redirects`.
 */
export async function evaluatePostPageSEOProbes(params: {
	provenance: Provenance;
	pages: CrossPagePageContext[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<void> {
	const { provenance, pages, scannerName, targetValidationPolicy, sharedLinkCache } = params;
	const canonicalRuleId = `${scannerName}-canonical-target-unhealthy`;
	const socialRuleId = `${scannerName}-invalid-social-image`;
	const internalRedirectsRuleId = `${scannerName}-internal-link-redirects`;
	const successfulPages = pages.filter((p) => p.pageResult.success);

	if (provenance.mode === 'static') {
		for (const ctx of successfulPages) {
			const rules = (ctx.pageResult.rules ??= []);
			upsertRuleOutcome(rules, canonicalRuleId, 'inapplicable');
			upsertRuleOutcome(rules, internalRedirectsRuleId, 'inapplicable');
		}
		return;
	}

	const probeCache = new Map<string, Promise<ProbedResource>>();
	const scannedByNormUrl = new Map<string, CrossPagePageContext>();
	const scannedByExactRequestedUrl = new Map<string, CrossPagePageContext>();
	const scannedByExactFinalUrl = new Map<string, CrossPagePageContext>();

	for (const ctx of successfulPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm) {
			scannedByNormUrl.set(norm, ctx);
		}
		const exactReq = stripUrlHash(ctx.pageResult.url);
		if (exactReq) {
			scannedByExactRequestedUrl.set(exactReq, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeUrlForComparison(ctx.pageResult.finalUrl);
			if (normFinal) {
				scannedByNormUrl.set(normFinal, ctx);
			}
			const exactFinal = stripUrlHash(ctx.pageResult.finalUrl);
			if (exactFinal) {
				scannedByExactFinalUrl.set(exactFinal, ctx);
			}
		}
	}

	const canonicalTargets = new Map([...scannedByExactFinalUrl, ...scannedByExactRequestedUrl]);
	let cursor = 0;
	const workers = Array.from(
		{ length: Math.min(PROBE_CONCURRENCY, successfulPages.length) },
		async () => {
			while (cursor < successfulPages.length) {
				const idx = cursor;
				cursor += 1;
				const ctx = successfulPages[idx];
				if (!ctx) {
					continue;
				}
				await Promise.all([
					evaluateCanonicalProbeForPage({
						ctx,
						canonicalRuleId,
						scannerName,
						canonicalTargets,
						targetValidationPolicy,
						probeCache,
						...(sharedLinkCache ? { sharedLinkCache } : {})
					}),
					evaluateSocialImageProbeForPage({
						ctx,
						socialRuleId,
						scannerName,
						targetValidationPolicy,
						probeCache,
						...(sharedLinkCache ? { sharedLinkCache } : {})
					}),
					evaluateInternalLinkRedirectsForPage({
						ctx,
						ruleId: internalRedirectsRuleId,
						scannerName,
						scannedByNormUrl,
						scannedByExactRequestedUrl,
						scannedByExactFinalUrl,
						...(sharedLinkCache ? { sharedLinkCache } : {})
					})
				]);
			}
		}
	);
	await Promise.all(workers);
}

// Attach internal link sources to the restriction itself rather than scoring
// a repeated navigation link once per source page.
export function attachRestrictedLinkEvidence(
	pages: CrossPagePageContext[],
	scannerName = 'seo'
): void {
	const targets = new Map<string, CrossPagePageContext>();
	const sources = new Map<CrossPagePageContext, Set<string>>();
	for (const target of pages) {
		if (!target.pageResult.success) {
			continue;
		}
		const finalUrl =
			target.pageResult.finalUrl && target.pageResult.finalUrl.length > 0
				? target.pageResult.finalUrl
				: null;
		const finalKey = finalUrl ? normalizeUrlForComparison(finalUrl) : null;
		const reqKey = normalizeUrlForComparison(target.pageResult.url);
		if (finalKey) {
			targets.set(finalKey, target);
		}
		if (reqKey && !targets.has(reqKey)) {
			targets.set(reqKey, target);
		}
	}
	for (const { pageResult, seoData } of pages) {
		if (!pageResult.success) {
			continue;
		}
		const baseUrl =
			pageResult.finalUrl && pageResult.finalUrl.length > 0 ? pageResult.finalUrl : pageResult.url;
		for (const link of seoData.links) {
			const trimmedHref = link.href.trim();
			if (
				!link.isInternal ||
				link.hasNofollow ||
				!trimmedHref ||
				trimmedHref.startsWith('#') ||
				/^(?:mailto:|tel:|javascript:|data:)/i.test(trimmedHref)
			) {
				continue;
			}
			const url = normalizeUrlForComparison(link.resolvedUrl ?? trimmedHref, baseUrl);
			const target = url ? targets.get(url) : undefined;
			if (!target || target.pageResult.pageId === pageResult.pageId) {
				continue;
			}
			const linkedFrom = sources.get(target) ?? new Set<string>();
			linkedFrom.add(pageResult.url);
			sources.set(target, linkedFrom);
		}
	}
	const robotsBlockedRule = `${scannerName}-robots-path-blocked`;
	const noindexRule = `${scannerName}-noindex-detected`;
	for (const [target, linkedFrom] of sources) {
		const page = target.pageResult;
		const restrictions = page.issues.filter(
			(i) => i.id === robotsBlockedRule || (i.id === noindexRule && isPageNoindex(target.seoData))
		);
		if (restrictions.length === 0) {
			continue;
		}
		const examples = [...linkedFrom].sort().slice(0, 10);
		const suffix = ` Followed internal links point here from ${linkedFrom.size} scanned page(s), including ${examples.slice(0, 3).join(', ')}. Check whether this destination should appear in search.`;
		for (const restriction of restrictions) {
			restriction.metadata = {
				...restriction.metadata,
				linkedFrom: examples,
				referringPageCount: linkedFrom.size
			};
			restriction.description += suffix;
		}
	}
}
