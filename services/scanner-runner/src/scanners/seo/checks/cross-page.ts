import type { RuleEvaluation } from '@stageflow/contracts-report';
import { followValidatedRedirects } from '../../../core/redirect-guard';
import { BlockedTargetError, type TargetValidationPolicy } from '../../../core/target-validation';
import type { Issue, PageScanResult, Provenance } from '../../../core/types';
import type { LinkCheckResult } from '../../link-checker/types';
import { SEO_FIXES } from '../fix-guidance';
import {
	cleanCanonicalUrl,
	escapeHtmlAttr,
	escapeHtmlText,
	htmlRemediation,
	normalizeUrlForComparison
} from '../remediation';
import type { PageSEOData } from '../types';
import { isPageNoindex } from './indexing';

const PROBE_TIMEOUT_MS = 5_000;
const HEAD_SNIPPET_MAX_BYTES = 128 * 1024;
const USER_AGENT = 'Stageflow-SEO/1.0';

export interface CrossPagePageContext {
	pageResult: PageScanResult;
	seoData: PageSEOData;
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

export function evaluateCrossPageSEOChecks(params: {
	provenance: Provenance;
	pages: CrossPagePageContext[];
	scannerName: string;
}): void {
	const { provenance, pages, scannerName } = params;
	const isVerification = process.env.SCAN_PURPOSE === 'verification';
	const successfulPages = pages.filter((p) => p.pageResult.success);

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
	metaRobots: string | null;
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

function extractHeadSignalsFromHtml(html: string): {
	canonicalHref: string | null;
	metaRobots: string | null;
} {
	const canonicalMatch =
		/<link\b[^>]*\brel\s*=\s*["']?canonical["']?[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
			html
		) ??
		/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["']?canonical["']?[^>]*>/i.exec(
			html
		);
	const robotsMatch =
		/<meta\b[^>]*\bname\s*=\s*["']?(?:robots|googlebot)["']?[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
			html
		) ??
		/<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']?(?:robots|googlebot)["']?[^>]*>/i.exec(
			html
		);
	return {
		canonicalHref: canonicalMatch?.[1]?.trim() ?? null,
		metaRobots: robotsMatch?.[1]?.trim() ?? null
	};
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
		const sharedEntry = sharedLinkCache?.get(`${url}\n`);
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
					metaRobots: null,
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
					metaRobots: null,
					error: null
				};
			}

			const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
			let canonicalHref: string | null = null;
			let metaRobots: string | null = null;
			if (needHtmlSignals && response.status < 400 && contentType.includes('html')) {
				const snippet = await readBoundedText(response, HEAD_SNIPPET_MAX_BYTES);
				const parsed = extractHeadSignalsFromHtml(snippet);
				canonicalHref = parsed.canonicalHref;
				metaRobots = parsed.metaRobots;
			} else {
				void response.body?.cancel();
			}

			return {
				status: response.status,
				contentType,
				redirects,
				finalUrl: finalURL,
				canonicalHref,
				xRobotsTag: response.headers.get('x-robots-tag'),
				metaRobots,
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
					metaRobots: null,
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
				metaRobots: null,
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
	resolvedCanonical: string,
	selfNorm: string | null,
	targetNorm: string | null,
	scannedTarget: CrossPagePageContext
): string[] {
	const targetStatus = scannedTarget.seoData.statusCode ?? 200;
	if (targetStatus >= 400) {
		return [`canonical target ${resolvedCanonical} returned HTTP ${targetStatus}`];
	}
	if (
		(scannedTarget.seoData.redirectChain?.length ?? 0) > 0 &&
		scannedTarget.pageResult.finalUrl &&
		normalizeUrlForComparison(scannedTarget.pageResult.finalUrl) !== targetNorm
	) {
		return [
			`canonical target ${resolvedCanonical} redirects (${scannedTarget.pageResult.finalUrl})`
		];
	}
	if (!scannedTarget.seoData.canonical) {
		return [];
	}
	const secondHopNorm = normalizeUrlForComparison(
		scannedTarget.seoData.canonical,
		scannedTarget.seoData.url
	);
	if (!secondHopNorm || secondHopNorm === targetNorm) {
		return [];
	}
	const kind = secondHopNorm === selfNorm ? 'loop' : 'chain';
	return [
		`canonical ${kind} detected (${ctx.seoData.url} -> ${resolvedCanonical} -> ${scannedTarget.seoData.canonical})`
	];
}

function collectProbedCanonicalProblems(
	ctx: CrossPagePageContext,
	resolvedCanonical: string,
	selfNorm: string | null,
	targetNorm: string | null,
	probed: ProbedResource
): string[] {
	if (probed.error) {
		return [`canonical target ${resolvedCanonical} could not be reached (${probed.error})`];
	}
	if (probed.status !== null && probed.status >= 400) {
		return [`canonical target ${resolvedCanonical} returned HTTP ${probed.status}`];
	}
	if (probed.redirects.length > 0) {
		return [`canonical target ${resolvedCanonical} redirects (${probed.redirects[0]})`];
	}
	if (!probed.canonicalHref) {
		return [];
	}
	const secondHopNorm = normalizeUrlForComparison(probed.canonicalHref, probed.finalUrl);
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
	scannedByNormUrl: Map<string, CrossPagePageContext>;
	targetValidationPolicy: TargetValidationPolicy;
	probeCache: Map<string, Promise<ProbedResource>>;
	sharedLinkCache?: Map<string, Promise<LinkCheckResult>>;
}): Promise<void> {
	const {
		ctx,
		canonicalRuleId,
		scannerName,
		scannedByNormUrl,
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

	const selfNorm = normalizeUrlForComparison(ctx.seoData.url);
	const targetNorm = normalizeUrlForComparison(resolvedCanonical);
	let problems: string[] = [];

	if (selfNorm && targetNorm === selfNorm) {
		if ((ctx.seoData.statusCode ?? 200) >= 400) {
			problems = [`canonical target ${resolvedCanonical} returned HTTP ${ctx.seoData.statusCode}`];
		} else if ((ctx.seoData.redirectChain?.length ?? 0) > 0) {
			const finalNorm = ctx.pageResult.finalUrl
				? normalizeUrlForComparison(ctx.pageResult.finalUrl)
				: null;
			if (finalNorm && finalNorm !== targetNorm) {
				problems = [
					`canonical target ${resolvedCanonical} redirects to ${ctx.pageResult.finalUrl}`
				];
			}
		}
	} else {
		const scannedTarget = targetNorm ? scannedByNormUrl.get(targetNorm) : undefined;
		if (scannedTarget) {
			problems = collectScannedCanonicalProblems(
				ctx,
				resolvedCanonical,
				selfNorm,
				targetNorm,
				scannedTarget
			);
		} else {
			const probed = await probeUrlResource({
				url: resolvedCanonical,
				needHtmlSignals: true,
				targetValidationPolicy,
				probeCache,
				...(sharedLinkCache ? { sharedLinkCache } : {})
			});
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

/**
 * Evaluates post-page network checks for `seo-canonical-target-unhealthy` and
 * HTTP-level `seo-invalid-social-image` (4xx/5xx or `text/html` fallback on social images).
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
	const successfulPages = pages.filter((p) => p.pageResult.success);

	if (provenance.mode === 'static') {
		for (const ctx of successfulPages) {
			const rules = (ctx.pageResult.rules ??= []);
			upsertRuleOutcome(rules, canonicalRuleId, 'inapplicable');
		}
		return;
	}

	const probeCache = new Map<string, Promise<ProbedResource>>();
	const scannedByNormUrl = new Map<string, CrossPagePageContext>();
	for (const ctx of successfulPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm) {
			scannedByNormUrl.set(norm, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeUrlForComparison(ctx.pageResult.finalUrl);
			if (normFinal) {
				scannedByNormUrl.set(normFinal, ctx);
			}
		}
	}

	for (const ctx of successfulPages) {
		await evaluateCanonicalProbeForPage({
			ctx,
			canonicalRuleId,
			scannerName,
			scannedByNormUrl,
			targetValidationPolicy,
			probeCache,
			...(sharedLinkCache ? { sharedLinkCache } : {})
		});
		await evaluateSocialImageProbeForPage({
			ctx,
			socialRuleId,
			scannerName,
			targetValidationPolicy,
			probeCache,
			...(sharedLinkCache ? { sharedLinkCache } : {})
		});
	}
}
