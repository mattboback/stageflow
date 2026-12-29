import type { RuleEvaluation } from '@stageflow/contracts-report';
import type { TargetValidationPolicy } from '../../core/target-validation';
import type { Provenance } from '../../core/types';
import type { LinkCheckResult } from '../link-checker/types';
import {
	isPathAllowedByRobots,
	parseRobotsTxt,
	type ParsedRobotsResult
} from '../seo/checks/crawler-files';
import { htmlRemediation, normalizeUrlForComparison } from '../seo/remediation';
import type { FetchedBoundedResource } from '../seo/shared/crawler-http';
import {
	fetchBoundedSitemapResource,
	looksLikeHtmlFallback,
	MAX_ROBOTS_BYTES,
	MAX_SITEMAP_XML_BYTES,
	probeSitemapImageLocUrls,
	probeSitemapLocUrls
} from './probes';
import type {
	FetchedSitemapResource,
	SitemapImageEntry,
	SitemapPageContext,
	SitemapUrlEntry
} from './types';
import { isValidSitemapIsoDate, parseDeepSitemapXml } from './xml-parser';

const MAX_DECLARED_SITEMAPS = 5;
const MAX_CHILD_SITEMAPS = 5;
const MAX_LOC_PROBES_PER_ORIGIN = 40;
const MAX_IMAGE_LOC_PROBES_PER_ORIGIN = 25;
const FUTURE_LASTMOD_GRACE_MS = 48 * 60 * 60 * 1000;

const SITEMAP_RULE_SUFFIXES = [
	'xml-validity',
	'deprecated-directives',
	'lastmod-quality',
	'url-health',
	'coverage-gaps',
	'image-entries'
] as const;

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

function isUrlDisallowedByRobots(
	targetUrl: string,
	origin: string,
	parsedRobots: ParsedRobotsResult | null
): boolean {
	if (!parsedRobots) {
		return false;
	}
	try {
		const parsed = new URL(targetUrl);
		if (parsed.origin !== origin) {
			return false;
		}
		const pathAndQuery = `${parsed.pathname}${parsed.search}`;
		return !isPathAllowedByRobots(pathAndQuery, 'googlebot', parsedRobots.groups);
	} catch {
		return false;
	}
}

interface AggregatedOriginSitemaps {
	sitemapUrlsChecked: string[];
	xmlErrors: string[];
	urlEntries: SitemapUrlEntry[];
	totalPriorityCount: number;
	totalChangefreqCount: number;
	missingImageNamespaceOnImageFile: boolean;
	hasCompleteUrlset: boolean;
}

function validateFetchedXmlResource(file: FetchedSitemapResource): string | null {
	if (file.error) {
		return `${file.url}: request failed (${file.error})`;
	}
	if (file.exceededLimit) {
		return `${file.url}: exceeded 5 MiB size limit`;
	}
	if (file.status === null || file.status !== 200) {
		return `${file.url}: returned HTTP ${file.status ?? 'unreachable'}`;
	}
	if (looksLikeHtmlFallback(file.contentType, file.body)) {
		return `${file.url}: returned text/html SPA fallback instead of XML`;
	}
	return null;
}

async function collectOriginSitemaps(
	sitemapFiles: FetchedSitemapResource[],
	targetValidationPolicy: TargetValidationPolicy,
	sharedCrawlerFileCache?: Map<string, Promise<FetchedBoundedResource>>
): Promise<AggregatedOriginSitemaps> {
	const sitemapUrlsChecked: string[] = [];
	const xmlErrors: string[] = [];
	const urlEntries: SitemapUrlEntry[] = [];
	let totalPriorityCount = 0;
	let totalChangefreqCount = 0;
	let missingImageNamespaceOnImageFile = false;
	let hasCompleteUrlset = true;

	for (const smFile of sitemapFiles) {
		sitemapUrlsChecked.push(smFile.url);
		const transportErr = validateFetchedXmlResource(smFile);
		if (transportErr) {
			xmlErrors.push(transportErr);
			hasCompleteUrlset = false;
			continue;
		}

		const parsed = parseDeepSitemapXml(smFile.body);
		if (!parsed.valid) {
			for (const err of parsed.errors) {
				xmlErrors.push(`${smFile.url}: ${err}`);
			}
			hasCompleteUrlset = false;
			continue;
		}

		if (parsed.kind === 'urlset') {
			urlEntries.push(...parsed.urlEntries);
			totalPriorityCount += parsed.totalPriorityCount;
			totalChangefreqCount += parsed.totalChangefreqCount;
			if (!parsed.declaresImageNamespace && parsed.urlEntries.some((u) => u.images.length > 0)) {
				missingImageNamespaceOnImageFile = true;
			}
			continue;
		}

		if (parsed.kind === 'sitemapindex') {
			if (parsed.childSitemaps.length > MAX_CHILD_SITEMAPS) {
				hasCompleteUrlset = false;
			}
			const childSlice = parsed.childSitemaps.slice(0, MAX_CHILD_SITEMAPS);
			const childFiles = await Promise.all(
				childSlice.map((childUrl) =>
					fetchBoundedSitemapResource(childUrl, MAX_SITEMAP_XML_BYTES, targetValidationPolicy, {
						allowGzipDecompress: true,
						...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
					})
				)
			);
			for (const childFile of childFiles) {
				sitemapUrlsChecked.push(childFile.url);
				const childTransportErr = validateFetchedXmlResource(childFile);
				if (childTransportErr) {
					xmlErrors.push(childTransportErr);
					hasCompleteUrlset = false;
					continue;
				}
				const parsedChild = parseDeepSitemapXml(childFile.body);
				if (!parsedChild.valid) {
					for (const err of parsedChild.errors) {
						xmlErrors.push(`${childFile.url}: ${err}`);
					}
					hasCompleteUrlset = false;
					continue;
				}
				if (parsedChild.kind === 'urlset') {
					urlEntries.push(...parsedChild.urlEntries);
					totalPriorityCount += parsedChild.totalPriorityCount;
					totalChangefreqCount += parsedChild.totalChangefreqCount;
					if (
						!parsedChild.declaresImageNamespace &&
						parsedChild.urlEntries.some((u) => u.images.length > 0)
					) {
						missingImageNamespaceOnImageFile = true;
					}
				} else {
					// Nested <sitemapindex> children are not expanded further; coverage is partial.
					hasCompleteUrlset = false;
				}
			}
		}
	}

	return {
		sitemapUrlsChecked,
		xmlErrors,
		urlEntries,
		totalPriorityCount,
		totalChangefreqCount,
		missingImageNamespaceOnImageFile,
		hasCompleteUrlset
	};
}

function evaluateDeprecatedDirectivesRule(params: {
	origin: string;
	agg: AggregatedOriginSitemaps;
	anchor: SitemapPageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
}): void {
	const { origin, agg, anchor, anchorRules, scannerName } = params;
	const ruleId = `${scannerName}-deprecated-directives`;

	if (agg.urlEntries.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	if (agg.totalPriorityCount === 0 && agg.totalChangefreqCount === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
		return;
	}

	upsertRuleOutcome(anchorRules, ruleId, 'fail');
	const sampleLoc = agg.urlEntries[0]?.loc ?? `${origin}/`;
	const sampleDate = agg.urlEntries[0]?.lastmod ?? new Date().toISOString().slice(0, 10);

	const parts: string[] = [];
	if (agg.totalPriorityCount > 0) {
		parts.push(`<priority> (${agg.totalPriorityCount}x)`);
	}
	if (agg.totalChangefreqCount > 0) {
		parts.push(`<changefreq> (${agg.totalChangefreqCount}x)`);
	}

	anchor.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'info',
		category: 'crawler-files',
		scope: 'origin',
		title: 'XML Sitemap Uses Deprecated <priority> / <changefreq> Tags',
		description: `Sitemap contains ${parts.join(' and ')} across ${agg.urlEntries.length} <url> entries. Google Search officially ignores both <priority> and <changefreq>; omitting them keeps sitemaps lean and focused on accurate <lastmod> timestamps.`,
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
		howToFix:
			'Remove <priority> and <changefreq> tags from sitemap <url> entries and retain only <loc> and accurate per-page <lastmod> dates.',
		remediation: htmlRemediation({
			summary: 'Strip ignored <changefreq> and <priority> elements from sitemap <url> entries.',
			language: 'xml',
			beforeCode: `<url>\n  <loc>${sampleLoc}</loc>\n  <lastmod>${sampleDate}</lastmod>\n  <changefreq>weekly</changefreq>\n  <priority>0.8</priority>\n</url>`,
			afterCode: `<url>\n  <loc>${sampleLoc}</loc>\n  <lastmod>${sampleDate}</lastmod>\n</url>`
		}),
		metadata: {
			priorityCount: agg.totalPriorityCount,
			changefreqCount: agg.totalChangefreqCount,
			totalUrlEntries: agg.urlEntries.length
		}
	});
}

function evaluateLastmodQualityRule(params: {
	origin: string;
	agg: AggregatedOriginSitemaps;
	anchor: SitemapPageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
}): void {
	const { origin, agg, anchor, anchorRules, scannerName } = params;
	const ruleId = `${scannerName}-lastmod-quality`;
	const entries = agg.urlEntries;

	if (entries.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	const nowMs = Date.now();
	const invalidDates: { loc: string; lastmod: string }[] = [];
	const futureDates: { loc: string; lastmod: string }[] = [];
	const validLastmodStrings: string[] = [];
	let missingCount = 0;

	for (const entry of entries) {
		if (!entry.lastmod) {
			missingCount += 1;
			continue;
		}
		if (!isValidSitemapIsoDate(entry.lastmod)) {
			invalidDates.push({ loc: entry.loc, lastmod: entry.lastmod });
			continue;
		}
		validLastmodStrings.push(entry.lastmod);
		const parsedTime = Date.parse(entry.lastmod);
		if (Number.isFinite(parsedTime) && parsedTime > nowMs + FUTURE_LASTMOD_GRACE_MS) {
			futureDates.push({ loc: entry.loc, lastmod: entry.lastmod });
		}
	}

	const missingOverHalf = missingCount / entries.length > 0.5;
	const uniqueLastmods = new Set(
		entries.map((e) => e.lastmod).filter((v): v is string => Boolean(v))
	);
	const isUniformBoilerplate =
		entries.length >= 8 &&
		missingCount === 0 &&
		invalidDates.length === 0 &&
		uniqueLastmods.size === 1;
	const uniformLastmodValue = isUniformBoilerplate ? ([...uniqueLastmods][0] ?? null) : null;

	if (
		invalidDates.length === 0 &&
		futureDates.length === 0 &&
		!missingOverHalf &&
		!isUniformBoilerplate
	) {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
		return;
	}

	upsertRuleOutcome(anchorRules, ruleId, 'fail');
	const problems: string[] = [];
	if (invalidDates.length > 0) {
		problems.push(
			`${invalidDates.length} invalid ISO-8601 <lastmod> value(s) (e.g. "${invalidDates[0]?.lastmod ?? ''}")`
		);
	}
	if (futureDates.length > 0) {
		problems.push(
			`${futureDates.length} future-dated <lastmod> timestamp(s) (> 48h ahead, e.g. "${futureDates[0]?.lastmod ?? ''}")`
		);
	}
	if (missingOverHalf) {
		problems.push(
			`${missingCount} of ${entries.length} (${Math.round((missingCount / entries.length) * 100)}%) <url> entries omit <lastmod>`
		);
	}
	if (isUniformBoilerplate && uniformLastmodValue) {
		problems.push(
			`all ${entries.length} <url> entries share the identical build-stamped <lastmod> "${uniformLastmodValue}" (Google ignores uniform boilerplate <lastmod> dates unless every page genuinely changed on that date)`
		);
	}

	anchor.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'minor',
		category: 'crawler-files',
		scope: 'origin',
		title: 'Low-Trust or Invalid Sitemap <lastmod> Timestamps',
		description: `Sitemap <lastmod> quality issue(s): ${problems.join('; ')}.`,
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
		howToFix:
			'Populate <lastmod> with each page’s genuine content modification timestamp (from CMS/git history) in W3C ISO-8601 format (YYYY-MM-DD or YYYY-MM-DDThh:mm:ssZ) rather than stamping the deployment time across all routes.',
		remediation: htmlRemediation({
			summary:
				'Emit accurate per-page ISO-8601 <lastmod> timestamps reflecting actual content edits.',
			language: 'xml',
			...(uniformLastmodValue
				? {
						beforeCode: `<url>\n  <loc>${entries[0]?.loc ?? `${origin}/`}</loc>\n  <lastmod>${uniformLastmodValue}</lastmod>\n</url>`
					}
				: {}),
			afterCode: `<url>\n  <loc>${entries[0]?.loc ?? `${origin}/`}</loc>\n  <lastmod>2026-02-15</lastmod>\n</url>`
		}),
		metadata: {
			totalUrls: entries.length,
			withLastmodCount: entries.length - missingCount,
			missingLastmodCount: missingCount,
			validLastmodCount: validLastmodStrings.length,
			invalidDates: invalidDates.slice(0, 10),
			futureDates: futureDates.slice(0, 10),
			isUniformBoilerplate,
			uniformLastmodValue
		}
	});
}

function diagnoseScannedSitemapEntry(
	scanned: SitemapPageContext,
	normLoc: string | null
): string | null {
	const status = scanned.record.statusCode ?? 200;
	if (status >= 400) {
		return `returned HTTP ${status}`;
	}
	if (
		scanned.record.redirectChain.length > 0 &&
		normalizeUrlForComparison(scanned.record.finalUrl) !== normLoc
	) {
		return `redirects (3xx) to ${scanned.record.finalUrl}`;
	}
	if (scanned.record.isNoindex) {
		return 'marked noindex';
	}
	if (scanned.record.canonicalUrl) {
		const normCan = normalizeUrlForComparison(scanned.record.canonicalUrl, scanned.record.url);
		if (normCan && normLoc && normCan !== normLoc) {
			return `canonicalized to different URL (${scanned.record.canonicalUrl})`;
		}
	}
	return null;
}

async function evaluateUrlHealthRule(params: {
	origin: string;
	agg: AggregatedOriginSitemaps;
	originPages: SitemapPageContext[];
	parsedRobots: ParsedRobotsResult | null;
	anchor: SitemapPageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<Set<string>> {
	const {
		origin,
		agg,
		originPages,
		parsedRobots,
		anchor,
		anchorRules,
		scannerName,
		targetValidationPolicy,
		sharedLinkCache
	} = params;
	const ruleId = `${scannerName}-url-health`;
	const sitemapNormSet = new Set<string>();

	if (agg.urlEntries.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return sitemapNormSet;
	}

	const scannedByNorm = new Map<string, SitemapPageContext>();
	for (const ctx of originPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm) {
			scannedByNorm.set(norm, ctx);
		}
	}

	const unhealthy: { url: string; reason: string }[] = [];
	const unscannedCandidatesToProbe: string[] = [];
	let unverified = 0;
	const seenLocs = new Set<string>();

	for (const entry of agg.urlEntries) {
		const normLoc = normalizeUrlForComparison(entry.loc);
		if (normLoc) {
			sitemapNormSet.add(normLoc);
		}
		if (seenLocs.has(entry.loc)) {
			continue;
		}
		seenLocs.add(entry.loc);

		if (isUrlDisallowedByRobots(entry.loc, origin, parsedRobots)) {
			unhealthy.push({ url: entry.loc, reason: 'blocked by robots.txt' });
			continue;
		}

		const scanned = normLoc ? scannedByNorm.get(normLoc) : undefined;
		if (scanned) {
			const issueReason = diagnoseScannedSitemapEntry(scanned, normLoc);
			if (issueReason) {
				unhealthy.push({ url: entry.loc, reason: issueReason });
			}
		} else if (unscannedCandidatesToProbe.length < MAX_LOC_PROBES_PER_ORIGIN) {
			unscannedCandidatesToProbe.push(entry.loc);
		} else {
			unverified++;
		}
	}

	const probedResults =
		unscannedCandidatesToProbe.length > 0
			? await probeSitemapLocUrls({
					urls: unscannedCandidatesToProbe,
					targetValidationPolicy,
					...(sharedLinkCache ? { sharedLinkCache } : {})
				})
			: [];

	for (const probed of probedResults) {
		const normLoc = normalizeUrlForComparison(probed.url);
		if (probed.error) {
			if (probed.errorKind === 'policy' || probed.errorKind === 'timeout') {
				unverified++;
			} else {
				unhealthy.push({ url: probed.url, reason: `request failed (${probed.error})` });
			}
		} else if (probed.redirects.length > 0) {
			unhealthy.push({
				url: probed.url,
				reason: `redirects (3xx) to ${probed.redirects[0] ?? probed.finalUrl}`
			});
		} else if (probed.status !== null && probed.status >= 400) {
			unhealthy.push({ url: probed.url, reason: `returned HTTP ${probed.status}` });
		} else if (probed.isNoindex) {
			unhealthy.push({ url: probed.url, reason: 'marked noindex' });
		} else if (probed.canonicalHref) {
			const normCan = normalizeUrlForComparison(probed.canonicalHref, probed.finalUrl);
			if (normCan && normLoc && normCan !== normLoc) {
				unhealthy.push({
					url: probed.url,
					reason: `canonicalized to different URL (${probed.canonicalHref})`
				});
			}
		}
	}

	if (unverified) {
		const snapshot = (anchor.pageResult.seo ??= {});
		(snapshot.coverageNotes ??= []).push(
			`${unverified} sitemap URL(s) could not be verified due to request failures or the probe limit.`
		);
	}
	if (unhealthy.length === 0) {
		upsertRuleOutcome(
			anchorRules,
			ruleId,
			unverified || !agg.hasCompleteUrlset ? 'incomplete' : 'pass'
		);
		return sitemapNormSet;
	}

	upsertRuleOutcome(anchorRules, ruleId, 'fail');
	const sampleBad = unhealthy[0];
	anchor.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'serious',
		category: 'crawler-files',
		scope: 'origin',
		title: 'XML Sitemap Contains Broken, Redirecting, or Non-Indexable URLs',
		description: `Found ${unhealthy.length} unhealthy <loc> URL(s) in sitemap: ${unhealthy
			.slice(0, 3)
			.map((u) => `${u.url} (${u.reason})`)
			.join('; ')}. Sitemaps must list only final HTTP 200, indexable, canonical URLs.`,
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
		howToFix:
			'Remove 4xx/5xx, noindex, and robots-blocked URLs from sitemap.xml, and update redirecting or non-canonical <loc> entries to their final HTTP 200 canonical destination.',
		remediation: htmlRemediation({
			summary: 'Include only HTTP 200, self-canonical, indexable URLs in XML sitemaps.',
			language: 'xml',
			...(sampleBad
				? {
						beforeCode: `<url>\n  <loc>${sampleBad.url}</loc>\n</url>`
					}
				: {}),
			afterCode: `<url>\n  <loc>${origin}/</loc>\n</url>`
		}),
		metadata: {
			totalUniqueLocs: seenLocs.size,
			probedUnscannedCount: probedResults.length,
			unhealthyCount: unhealthy.length,
			unhealthyUrls: unhealthy.slice(0, 20)
		}
	});

	return sitemapNormSet;
}

function evaluateCoverageGapsRule(params: {
	origin: string;
	agg: AggregatedOriginSitemaps;
	originPages: SitemapPageContext[];
	sitemapNormSet: Set<string>;
	parsedRobots: ParsedRobotsResult | null;
	anchor: SitemapPageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
}): void {
	const {
		origin,
		agg,
		originPages,
		sitemapNormSet,
		parsedRobots,
		anchor,
		anchorRules,
		scannerName
	} = params;
	const ruleId = `${scannerName}-coverage-gaps`;

	if (!agg.hasCompleteUrlset) {
		upsertRuleOutcome(anchorRules, ruleId, 'incomplete');
		return;
	}

	const missingPages: string[] = [];
	let totalIndexableCanonical = 0;

	for (const ctx of originPages) {
		const normPage = normalizeUrlForComparison(ctx.pageResult.url);
		if (!normPage) {
			continue;
		}
		const status = ctx.record.statusCode ?? 200;
		if (status < 200 || status >= 300 || ctx.record.isNoindex) {
			continue;
		}
		if (
			ctx.record.redirectChain.length > 0 &&
			normalizeUrlForComparison(ctx.record.finalUrl) !== normPage
		) {
			continue;
		}
		if (ctx.record.canonicalUrl) {
			const normCan = normalizeUrlForComparison(ctx.record.canonicalUrl, ctx.record.url);
			if (normCan && normCan !== normPage) {
				continue;
			}
		}
		if (isUrlDisallowedByRobots(ctx.pageResult.url, origin, parsedRobots)) {
			continue;
		}

		totalIndexableCanonical += 1;
		if (!sitemapNormSet.has(normPage)) {
			missingPages.push(ctx.pageResult.url);
			(ctx.pageResult.seo ??= {}).sitemapGap = true;
		}
	}

	if (totalIndexableCanonical === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	if (missingPages.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
		return;
	}

	upsertRuleOutcome(anchorRules, ruleId, 'fail');
	anchor.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'moderate',
		category: 'crawler-files',
		scope: 'origin',
		title: 'Indexable Canonical Pages Missing from XML Sitemap',
		description: `${missingPages.length} of ${totalIndexableCanonical} scanned indexable HTTP 200 canonical page(s) are omitted from sitemap.xml (${missingPages.slice(0, 4).join(', ')}).`,
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
		howToFix:
			'Auto-generate sitemap.xml from your route table / CMS so every public, indexable canonical page is included.',
		remediation: htmlRemediation({
			summary: 'Add missing indexable canonical URLs to sitemap.xml.',
			language: 'xml',
			afterCode: missingPages
				.slice(0, 3)
				.map((u) => `<url>\n  <loc>${u}</loc>\n</url>`)
				.join('\n')
		}),
		metadata: {
			missingCount: missingPages.length,
			totalIndexableScannedPages: totalIndexableCanonical,
			sitemapUrlCount: sitemapNormSet.size,
			missingPages: missingPages.slice(0, 25)
		}
	});
}

async function evaluateImageEntriesRule(params: {
	origin: string;
	agg: AggregatedOriginSitemaps;
	anchor: SitemapPageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
}): Promise<void> {
	const { origin, agg, anchor, anchorRules, scannerName, targetValidationPolicy } = params;
	const ruleId = `${scannerName}-image-entries`;

	const allImageEntries: SitemapImageEntry[] = agg.urlEntries.flatMap((u) => u.images);
	if (allImageEntries.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	const structuralProblems: string[] = [];
	if (agg.missingImageNamespaceOnImageFile) {
		structuralProblems.push(
			'<urlset> uses <image:image> tags without declaring xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'
		);
	}

	let missingLocCount = 0;
	let invalidLocCount = 0;
	let emptyTitleCount = 0;
	let emptyCaptionCount = 0;
	const uniqueImageLocs: string[] = [];
	const seenImageLocs = new Set<string>();

	for (const img of allImageEntries) {
		if (!img.loc) {
			if (img.invalidLoc) {
				invalidLocCount += 1;
			} else {
				missingLocCount += 1;
			}
		} else if (!seenImageLocs.has(img.loc)) {
			seenImageLocs.add(img.loc);
			uniqueImageLocs.push(img.loc);
		}

		if (img.hasEmptyTitle) {
			emptyTitleCount += 1;
		}
		if (img.hasEmptyCaption) {
			emptyCaptionCount += 1;
		}
	}

	if (missingLocCount > 0) {
		structuralProblems.push(`${missingLocCount} <image:image> block(s) missing <image:loc>`);
	}
	if (invalidLocCount > 0) {
		structuralProblems.push(
			`${invalidLocCount} <image:image> block(s) with malformed or non-HTTP <image:loc>`
		);
	}
	if (emptyTitleCount > 0) {
		structuralProblems.push(
			`${emptyTitleCount} <image:image> block(s) contain an empty <image:title>`
		);
	}
	if (emptyCaptionCount > 0) {
		structuralProblems.push(
			`${emptyCaptionCount} <image:image> block(s) contain an empty <image:caption>`
		);
	}

	const locsToProbe = uniqueImageLocs.slice(0, MAX_IMAGE_LOC_PROBES_PER_ORIGIN);
	const probedImages =
		locsToProbe.length > 0
			? await probeSitemapImageLocUrls({
					urls: locsToProbe,
					targetValidationPolicy
				})
			: [];

	const brokenImages: {
		url: string;
		status: number | null;
		contentType: string;
		reason: string;
	}[] = [];
	for (const probed of probedImages) {
		if (probed.error) {
			brokenImages.push({
				url: probed.url,
				status: probed.status,
				contentType: probed.contentType,
				reason: `request failed (${probed.error})`
			});
		} else if (probed.status !== 200) {
			brokenImages.push({
				url: probed.url,
				status: probed.status,
				contentType: probed.contentType,
				reason: `returned HTTP ${probed.status ?? 'unknown'}`
			});
		} else if (!probed.contentType.startsWith('image/')) {
			brokenImages.push({
				url: probed.url,
				status: probed.status,
				contentType: probed.contentType,
				reason: `returned non-image Content-Type "${probed.contentType || 'missing'}"`
			});
		}
	}

	if (structuralProblems.length === 0 && brokenImages.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
		return;
	}

	upsertRuleOutcome(anchorRules, ruleId, 'fail');
	const summaryParts: string[] = [...structuralProblems];
	if (brokenImages.length > 0) {
		summaryParts.push(
			`${brokenImages.length} broken or non-image <image:loc> URL(s) (${brokenImages
				.slice(0, 3)
				.map((b) => `${b.url}: ${b.reason}`)
				.join('; ')})`
		);
	}

	anchor.pageResult.issues.push({
		id: ruleId,
		scanner: scannerName,
		severity: 'moderate',
		category: 'crawler-files',
		scope: 'origin',
		title: 'Invalid or Broken Google Image Sitemap (<image:image>) Entries',
		description: `Google Image Sitemap audit failed: ${summaryParts.join('; ')}.`,
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/image-sitemaps',
		howToFix:
			'Declare xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" on <urlset>, ensure every <image:image> contains an HTTP 200 image/* <image:loc> URL, and remove empty <image:title>/<image:caption> tags.',
		remediation: htmlRemediation({
			summary:
				'Use valid HTTP 200 image/* URLs in <image:loc> under the Google Image Sitemap namespace.',
			language: 'xml',
			afterCode: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n  <url>\n    <loc>${origin}/</loc>\n    <image:image>\n      <image:loc>${origin}/images/project-photo.webp</image:loc>\n    </image:image>\n  </url>\n</urlset>`
		}),
		metadata: {
			totalImageEntries: allImageEntries.length,
			uniqueImageLocCount: uniqueImageLocs.length,
			probedCount: probedImages.length,
			structuralProblems,
			brokenImages: brokenImages.slice(0, 15)
		}
	});
}

export async function evaluateSitemapSEOForOrigins(params: {
	provenance: Provenance;
	pages: SitemapPageContext[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
	sharedCrawlerFileCache?: Map<string, Promise<FetchedBoundedResource>>;
}): Promise<void> {
	const {
		provenance,
		pages,
		scannerName,
		targetValidationPolicy,
		sharedLinkCache,
		sharedCrawlerFileCache
	} = params;
	const successfulPages = pages.filter((p) => p.pageResult.success);
	if (successfulPages.length === 0) {
		return;
	}

	const isStaticMode = provenance.mode === 'static';
	const pagesByOrigin = new Map<string, SitemapPageContext[]>();

	for (const ctx of successfulPages) {
		const rawUrl = ctx.record.finalUrl || ctx.record.url;
		let origin: string;
		try {
			origin = new URL(rawUrl).origin;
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

		const [robotsFile, defaultSitemapFile] = await Promise.all([
			fetchBoundedSitemapResource(
				`${origin}/robots.txt`,
				MAX_ROBOTS_BYTES,
				targetValidationPolicy,
				{
					...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
				}
			),
			fetchBoundedSitemapResource(
				`${origin}/sitemap.xml`,
				MAX_SITEMAP_XML_BYTES,
				targetValidationPolicy,
				{
					allowGzipDecompress: true,
					...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
				}
			)
		]);

		const parsedRobots =
			robotsFile.status === 200 &&
			!robotsFile.error &&
			!robotsFile.exceededLimit &&
			!looksLikeHtmlFallback(robotsFile.contentType, robotsFile.body)
				? parseRobotsTxt(robotsFile.body)
				: null;

		const declaredSitemaps = parsedRobots?.sitemaps.slice(0, MAX_DECLARED_SITEMAPS) ?? [];
		const sitemapFiles: FetchedSitemapResource[] =
			declaredSitemaps.length > 0
				? await Promise.all(
						declaredSitemaps.map((smUrl) =>
							smUrl === `${origin}/sitemap.xml`
								? Promise.resolve(defaultSitemapFile)
								: fetchBoundedSitemapResource(
										smUrl,
										MAX_SITEMAP_XML_BYTES,
										targetValidationPolicy,
										{
											allowGzipDecompress: true,
											...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
										}
									)
						)
					)
				: [defaultSitemapFile];

		const primarySitemap = sitemapFiles[0] ?? defaultSitemapFile;
		if (isStaticMode && primarySitemap.status !== 200) {
			for (const suffix of SITEMAP_RULE_SUFFIXES) {
				upsertRuleOutcome(anchorRules, `${scannerName}-${suffix}`, 'inapplicable');
			}
			continue;
		}

		const agg = await collectOriginSitemaps(
			sitemapFiles,
			targetValidationPolicy,
			sharedCrawlerFileCache
		);
		if ((parsedRobots?.sitemaps.length ?? 0) > MAX_DECLARED_SITEMAPS) {
			agg.hasCompleteUrlset = false;
		}
		const listed = new Set(
			agg.urlEntries.map((entry) => normalizeUrlForComparison(entry.loc)).filter(Boolean)
		);
		for (const page of originPages) {
			const reqKey = normalizeUrlForComparison(page.record.url);
			const finalKey =
				page.record.finalUrl.length > 0 ? normalizeUrlForComparison(page.record.finalUrl) : null;
			const hasKey = Boolean(reqKey ?? finalKey);
			const found =
				(reqKey !== null && listed.has(reqKey)) || (finalKey !== null && listed.has(finalKey));
			page.pageResult.seo = {
				...(found || (hasKey && agg.hasCompleteUrlset) ? { inSitemap: found } : {}),
				...(!agg.hasCompleteUrlset
					? {
							coverageNotes: [
								'Sitemap coverage is incomplete. Some entries were invalid, unavailable or beyond the scan limit.'
							]
						}
					: {})
			};
		}
		const xmlValidityRule = `${scannerName}-xml-validity`;

		if (agg.xmlErrors.length > 0) {
			upsertRuleOutcome(anchorRules, xmlValidityRule, 'fail');
			anchor.pageResult.issues.push({
				id: xmlValidityRule,
				scanner: scannerName,
				severity: 'serious',
				category: 'crawler-files',
				scope: 'origin',
				title: 'Missing or Invalid XML Sitemap',
				description: `XML sitemap validation failed: ${agg.xmlErrors.slice(0, 3).join('; ')}.`,
				helpUrl:
					'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
				howToFix:
					'Serve a well-formed UTF-8 XML sitemap at /sitemap.xml with HTTP 200, application/xml Content-Type, and xmlns="http://www.sitemaps.org/schemas/sitemap/0.9".',
				remediation: htmlRemediation({
					summary:
						'Publish a valid XML sitemap declaring the sitemaps.org/schemas/sitemap/0.9 namespace.',
					language: 'xml',
					afterCode: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${origin}/</loc>\n    <lastmod>${new Date().toISOString().slice(0, 10)}</lastmod>\n  </url>\n</urlset>`
				}),
				metadata: {
					sitemapUrlsChecked: agg.sitemapUrlsChecked,
					errors: agg.xmlErrors.slice(0, 15)
				}
			});

			if (agg.urlEntries.length === 0) {
				for (const suffix of SITEMAP_RULE_SUFFIXES) {
					if (suffix !== 'xml-validity') {
						upsertRuleOutcome(anchorRules, `${scannerName}-${suffix}`, 'inapplicable');
					}
				}
				continue;
			}
		} else {
			upsertRuleOutcome(anchorRules, xmlValidityRule, 'pass');
		}

		evaluateDeprecatedDirectivesRule({
			origin,
			agg,
			anchor,
			anchorRules,
			scannerName
		});

		evaluateLastmodQualityRule({
			origin,
			agg,
			anchor,
			anchorRules,
			scannerName
		});

		const sitemapNormSet = await evaluateUrlHealthRule({
			origin,
			agg,
			originPages,
			parsedRobots,
			anchor,
			anchorRules,
			scannerName,
			targetValidationPolicy,
			...(sharedLinkCache ? { sharedLinkCache } : {})
		});

		evaluateCoverageGapsRule({
			origin,
			agg,
			originPages,
			sitemapNormSet,
			parsedRobots,
			anchor,
			anchorRules,
			scannerName
		});

		await evaluateImageEntriesRule({
			origin,
			agg,
			anchor,
			anchorRules,
			scannerName,
			targetValidationPolicy
		});
	}
}
