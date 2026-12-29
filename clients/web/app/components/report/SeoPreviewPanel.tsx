import { useMemo, useState } from 'react';
import { Check, AlertTriangle, Globe, Monitor, Smartphone, Share2, Shield } from 'lucide-react';

import type {
	IssueDetail,
	PageSEOHeading,
	PageSEOSnapshot,
	PageSecuritySnapshot,
	PageSummary,
	UnifiedReport
} from '../../lib/types/unified-report';
import {
	getSeverityBadgeClass,
	isOriginScopedIssue,
	isSeoScanner,
	scannerLabel
} from '../../lib/report';
import {
	googlebotNoindexState,
	hasSeoContentSnapshot,
	resolveCanonicalSummary,
	seoOrigin
} from '../../lib/report/seo-dashboard';
import { safeHttpsUrl } from '../../lib/url';
import { CoreWebVitalsStrip } from './CoreWebVitalsStrip';

interface Props {
	report: UnifiedReport;
	sourceUrlMode?: 'link' | 'label';
	activePage: string | null;
	onSelectPage: (pageId: string) => void;
	onIssueSelect: (issue: IssueDetail) => void;
}

const STANDARD_SECURITY_HEADERS = [
	'content-security-policy',
	'strict-transport-security',
	'x-frame-options',
	'x-content-type-options',
	'referrer-policy',
	'permissions-policy'
] as const;

const HEADER_DISPLAY_NAMES: Record<string, string> = {
	'content-security-policy': 'Content-Security-Policy',
	'strict-transport-security': 'Strict-Transport-Security',
	'x-frame-options': 'X-Frame-Options',
	'x-content-type-options': 'X-Content-Type-Options',
	'referrer-policy': 'Referrer-Policy',
	'permissions-policy': 'Permissions-Policy'
};

function truncateSerp(text: string, maxChars: number): string {
	const clean = text.replace(/\s+/g, ' ').trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatSerpBreadcrumb(rawUrl: string): { host: string; crumb: string } {
	try {
		const parsed = new URL(rawUrl);
		const segments = parsed.pathname
			.split('/')
			.filter(Boolean)
			.map((seg) => decodeURIComponent(seg));
		return {
			host: parsed.host,
			crumb: segments.length > 0 ? `${parsed.origin} › ${segments.join(' › ')}` : parsed.origin
		};
	} catch {
		return { host: rawUrl, crumb: rawUrl };
	}
}

function fallbackTitleFromPage(page: PageSummary): string {
	const rawPath = page.path ?? page.url;
	try {
		const parsed = new URL(page.url);
		const pathname = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.html?$/i, '');
		if (!pathname || pathname === 'index') {
			return parsed.host;
		}
		const slug = pathname.split('/').pop() ?? pathname;
		const label = slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
		return `${label} — ${parsed.host}`;
	} catch {
		return rawPath;
	}
}

function isLocalSocialImage(url: string | undefined): boolean {
	if (!url) return false;
	const trimmed = url.trim();
	return /^data:image\//i.test(trimmed) || /^blob:/i.test(trimmed);
}

function isRelativeOrInvalidUrl(url: string | undefined): boolean {
	if (!url) return false;
	const trimmed = url.trim();
	if (!trimmed) return true;
	return !/^(?:https?:\/\/|data:image\/)/i.test(trimmed);
}

interface DerivedHeadingAnalysis {
	headings: PageSEOHeading[];
	h1Count: number;
	skippedIndices: Set<number>;
}

function analyzeHeadings(headings: PageSEOHeading[]): DerivedHeadingAnalysis {
	const skipped = new Set<number>();
	let prevLevel = 0;
	let h1Count = 0;
	headings.forEach((heading, idx) => {
		if (heading.level === 1) h1Count += 1;
		if (prevLevel > 0 && heading.level > prevLevel + 1) {
			skipped.add(idx);
		}
		prevLevel = heading.level;
	});
	return { headings, h1Count, skippedIndices: skipped };
}

export function SeoPreviewPanel({
	report,
	sourceUrlMode = 'link',
	activePage,
	onSelectPage,
	onIssueSelect
}: Props) {
	const [serpDevice, setSerpDevice] = useState<'desktop' | 'mobile'>('desktop');
	const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
	const [approvedImageUrls, setApprovedImageUrls] = useState<ReadonlySet<string>>(() => new Set());

	const selectedPage =
		report.pages.find((page) => page.id === activePage) ?? report.pages[0] ?? null;

	const pageIssues = useMemo(() => {
		if (!selectedPage) return [];
		return report.issues.filter((issue) => issue.pageId === selectedPage.id);
	}, [report.issues, selectedPage]);

	const seoIssues = useMemo(() => {
		if (!selectedPage) return [];
		const list: IssueDetail[] = [];
		const seenIds = new Set<string>();
		const seenOriginRules = new Set<string>();
		const origin = seoOrigin(selectedPage.url);

		for (const issue of pageIssues) {
			if (
				isSeoScanner(issue.scanner) ||
				(issue.scanner === 'lighthouse' && issue.category === 'seo') ||
				issue.ruleId === 'document-title' ||
				issue.ruleId === 'heading-order'
			) {
				seenIds.add(issue.id);
				if (isOriginScopedIssue(issue)) {
					seenOriginRules.add(`${issue.scanner}|${issue.ruleId}`);
				}
				list.push(issue);
			}
		}

		for (const issue of report.issues) {
			if (seenIds.has(issue.id)) continue;
			if (
				isSeoScanner(issue.scanner) &&
				isOriginScopedIssue(issue) &&
				seoOrigin(issue.pageUrl) === origin
			) {
				const ruleKey = `${issue.scanner}|${issue.ruleId}`;
				if (seenOriginRules.has(ruleKey)) continue;
				seenOriginRules.add(ruleKey);
				seenIds.add(issue.id);
				list.push(issue);
			}
		}

		return list;
	}, [pageIssues, report.issues, selectedPage]);

	const securityIssues = useMemo(
		() => pageIssues.filter((issue) => issue.scanner === 'security-headers'),
		[pageIssues]
	);

	if (!selectedPage) {
		return (
			<div className="blankslate">
				<p>No scanned pages available for SEO preview.</p>
			</div>
		);
	}

	const snapshot: PageSEOSnapshot | undefined = selectedPage.seo;
	const hasSnapshot = hasSeoContentSnapshot(snapshot);

	const missingTitleIssue = seoIssues.find(
		(issue) => issue.ruleId === 'seo-missing-title' || issue.ruleId === 'document-title'
	);
	const missingDescIssue = seoIssues.find(
		(issue) => issue.ruleId === 'seo-missing-description' || issue.ruleId === 'meta-description'
	);
	const missingCanonicalIssue = seoIssues.find(
		(issue) => issue.ruleId === 'seo-missing-canonical' || issue.ruleId === 'canonical'
	);
	const crawlableIssue = pageIssues.find((issue) => issue.ruleId === 'is-crawlable');
	const missingOgIssue = seoIssues.find((issue) => issue.ruleId === 'seo-missing-og-tags');
	const missingH1Issue = seoIssues.find((issue) => issue.ruleId === 'seo-missing-h1');
	const multipleH1Issue = seoIssues.find((issue) => issue.ruleId === 'seo-multiple-h1');
	const hierarchyIssue = seoIssues.find(
		(issue) => issue.ruleId === 'seo-heading-hierarchy' || issue.ruleId === 'heading-order'
	);
	const structuredDataIssue = seoIssues.find(
		(issue) => issue.ruleId === 'seo-missing-structured-data'
	);
	const schemaIssues = seoIssues.filter(
		(issue) =>
			issue.scanner === 'schema-seo' ||
			(issue.id !== structuredDataIssue?.id &&
				/\b(?:schema|structured|json-ld|rich-result)/i.test(issue.ruleId))
	);
	const serpMarketingIssues = seoIssues.filter((issue) => {
		if (issue.scanner !== 'marketing-seo') return false;
		const rule = issue.ruleId.toLowerCase();
		const isSocial =
			issue.category === 'social' ||
			rule.includes('og') ||
			rule.includes('social') ||
			rule.includes('twitter');
		return !isSocial;
	});
	const socialMarketingIssues = seoIssues.filter((issue) => {
		if (issue.scanner !== 'marketing-seo') return false;
		const rule = issue.ruleId.toLowerCase();
		return (
			issue.category === 'social' ||
			rule.includes('og') ||
			rule.includes('social') ||
			rule.includes('twitter')
		);
	});
	const robotsTxtIssue = seoIssues.find(
		(issue) => issue.ruleId === 'robots-txt' || issue.ruleId.startsWith('seo-robots-')
	);
	const sitemapIssues = (() => {
		const seen = new Set<string>();
		return seoIssues.filter((issue) => {
			if (
				issue.ruleId.startsWith('seo-robots-') ||
				(issue.scanner !== 'sitemap-seo' && !issue.ruleId.toLowerCase().includes('sitemap'))
			) {
				return false;
			}
			const dedupeKey = isOriginScopedIssue(issue) ? `${issue.scanner}|${issue.ruleId}` : issue.id;
			if (seen.has(dedupeKey)) return false;
			seen.add(dedupeKey);
			return true;
		});
	})();
	const llmsIssues = seoIssues.filter((issue) => issue.ruleId.toLowerCase().includes('llms'));
	const schemaScannerSucceeded = report.scanners.some(
		(scanner) => scanner.id === 'schema-seo' && scanner.status === 'success'
	);
	const detectedSchemaTypes = (() => {
		const types = new Set<string>(snapshot?.structuredDataTypes ?? []);
		for (const issue of schemaIssues) {
			const raw = issue.scannerData?.['@type'] ?? issue.scannerData?.schemaType;
			if (typeof raw === 'string' && raw.trim()) types.add(raw.trim());
			if (Array.isArray(raw)) {
				for (const entry of raw) {
					if (typeof entry === 'string' && entry.trim()) types.add(entry.trim());
				}
			}
		}
		return [...types];
	})();

	const rawTitle = snapshot?.title?.trim() ?? '';
	const effectiveTitle = rawTitle
		? rawTitle
		: missingTitleIssue
			? ''
			: fallbackTitleFromPage(selectedPage);
	const titleIsFallback = !hasSnapshot && !rawTitle && !missingTitleIssue;

	const rawDescription = snapshot?.description?.trim() ?? '';
	const serpTitleLimit = serpDevice === 'mobile' ? 55 : 60;
	const serpDescLimit = serpDevice === 'mobile' ? 120 : 158;
	const { host, crumb } = formatSerpBreadcrumb(selectedPage.url);

	const canonicalState = resolveCanonicalSummary(snapshot, Boolean(missingCanonicalIssue));
	const canonicalUrl = canonicalState.kind === 'url' ? canonicalState.url : null;
	const isNoindex = googlebotNoindexState(snapshot);

	// Social preview tags
	const ogTags = snapshot?.ogTags ?? {};
	const twitterTags = snapshot?.twitterTags ?? {};
	const socialTitle =
		ogTags['og:title'] || twitterTags['twitter:title'] || rawTitle || effectiveTitle || host;
	const socialDesc =
		ogTags['og:description'] ||
		twitterTags['twitter:description'] ||
		rawDescription ||
		(missingDescIssue
			? 'No meta or Open Graph description found on this page.'
			: 'Open Graph description preview.');
	const socialImage = ogTags['og:image'] || twitterTags['twitter:image'];
	const socialImageRelative = isRelativeOrInvalidUrl(socialImage);
	const localSocialImage = isLocalSocialImage(socialImage) ? (socialImage?.trim() ?? null) : null;
	const remoteHttpsSocialImage =
		sourceUrlMode === 'link' && !localSocialImage ? safeHttpsUrl(socialImage) : null;
	const renderableSocialImageSrc =
		localSocialImage ??
		(remoteHttpsSocialImage && approvedImageUrls.has(remoteHttpsSocialImage)
			? remoteHttpsSocialImage
			: null);
	const canRenderSocialImage =
		Boolean(renderableSocialImageSrc) && failedImageUrl !== renderableSocialImageSrc;

	const socialWarnings: string[] = [];
	if (hasSnapshot) {
		if (!ogTags['og:title'] && !twitterTags['twitter:title']) {
			socialWarnings.push('Missing og:title (falling back to <title>)');
		}
		if (!ogTags['og:description'] && !twitterTags['twitter:description']) {
			socialWarnings.push('Missing og:description');
		}
		if (!socialImage) {
			socialWarnings.push('Missing og:image / twitter:image');
		} else if (socialImageRelative) {
			socialWarnings.push(`Relative or invalid social image URL: ${socialImage}`);
		}
	} else if (missingOgIssue) {
		socialWarnings.push(missingOgIssue.title);
	}

	// Heading outline
	const headingAnalysis = analyzeHeadings(snapshot?.headings ?? []);

	// Security headers scorecard
	const secSnapshot: PageSecuritySnapshot | undefined = selectedPage.securityHeaders;
	const securityRan =
		Boolean(secSnapshot) ||
		report.scanners.some((scanner) => scanner.id === 'security-headers') ||
		securityIssues.length > 0;

	const failedHeaderMap = new Map<string, IssueDetail>();
	for (const issue of securityIssues) {
		const fromData =
			typeof issue.scannerData?.headerName === 'string'
				? issue.scannerData.headerName.toLowerCase()
				: issue.ruleId.toLowerCase().replace(/^security-headers-(?:missing|invalid)-/, '');
		if (fromData) failedHeaderMap.set(fromData, issue);
	}

	const headerRows = STANDARD_SECURITY_HEADERS.map((headerKey) => {
		const presentVal =
			secSnapshot?.presentHeaders?.[headerKey] ??
			secSnapshot?.presentHeaders?.[HEADER_DISPLAY_NAMES[headerKey] ?? headerKey];
		const explicitlyMissing = secSnapshot?.missingHeaders?.some(
			(h) => h.toLowerCase() === headerKey
		);
		const matchingIssue = failedHeaderMap.get(headerKey);
		const statusKnown = Boolean(secSnapshot) || securityRan;
		return {
			key: headerKey,
			label: HEADER_DISPLAY_NAMES[headerKey] ?? headerKey,
			value: presentVal,
			passed: statusKnown && !matchingIssue && !explicitlyMissing,
			issue: matchingIssue ?? null
		};
	});

	return (
		<div className="seopanel">
			<div className="seopanel__toolbar">
				<div className="seopanel__intro">
					<h2 tabIndex={-1} id="seo-preview-heading">
						Search, Social &amp; Header Previews
					</h2>
					<p>
						Inspect how search engines, social platforms, and browsers interpret metadata and
						response headers on each scanned page.
					</p>
				</div>
				{report.pages.length > 1 && (
					<label className="seopanel__page-pick">
						<span>Page</span>
						<select
							className="isidebar__select"
							aria-label="Preview page"
							value={selectedPage.id}
							onChange={(e) => onSelectPage(e.target.value)}
						>
							{report.pages.map((page) => (
								<option key={page.id} value={page.id}>
									{page.path || page.url}
								</option>
							))}
						</select>
					</label>
				)}
			</div>

			{selectedPage.coreWebVitals && (
				<section className="seocard seocard--vitals" aria-labelledby="page-cwv-heading">
					<CoreWebVitalsStrip
						vitals={selectedPage.coreWebVitals}
						heading="Core Web Vitals"
						headingId="page-cwv-heading"
						headingLevel="h3"
						caption={`Lighthouse lab metrics captured on ${selectedPage.path || host}`}
					/>
				</section>
			)}

			<div className="seopanel__grid">
				{/* 1. Google SERP Snippet Preview */}
				<section className="seocard" aria-labelledby="serp-preview-heading">
					<header className="seocard__head">
						<div>
							<h3 id="serp-preview-heading">
								<Globe size={16} aria-hidden="true" /> Google Search Snippet
							</h3>
							<p className="seocard__sub">
								Simulated SERP result ({serpDevice === 'mobile' ? 'mobile ~55' : 'desktop ~60'} char
								title limit)
							</p>
						</div>
						<div className="seg" role="group" aria-label="SERP viewport">
							<button
								type="button"
								aria-pressed={serpDevice === 'desktop'}
								onClick={() => setSerpDevice('desktop')}
							>
								<Monitor size={14} aria-hidden="true" /> Desktop
							</button>
							<button
								type="button"
								aria-pressed={serpDevice === 'mobile'}
								onClick={() => setSerpDevice('mobile')}
							>
								<Smartphone size={14} aria-hidden="true" /> Mobile
							</button>
						</div>
					</header>

					<div className={`serp-box${serpDevice === 'mobile' ? ' serp-box--mobile' : ''}`}>
						<div className="serp-box__site">
							<span className="serp-box__favicon" aria-hidden="true">
								{host.charAt(0).toUpperCase()}
							</span>
							<div className="serp-box__crumb-wrap">
								<span className="serp-box__host">{host}</span>
								<span className="serp-box__crumb">{crumb}</span>
							</div>
						</div>
						<p className={`serp-box__title${!effectiveTitle ? ' serp-box__title--missing' : ''}`}>
							{effectiveTitle
								? truncateSerp(effectiveTitle, serpTitleLimit)
								: 'Missing <title> tag — search engines will synthesize a heading'}
						</p>
						<p
							className={`serp-box__desc${!rawDescription && missingDescIssue ? ' serp-box__desc--missing' : ''}`}
						>
							{rawDescription
								? truncateSerp(rawDescription, serpDescLimit)
								: missingDescIssue
									? 'No <meta name="description"> tag found. Search engines will extract body text snippets automatically.'
									: 'No description available for this preview.'}
						</p>
					</div>

					<div className="seocard__pills">
						<span
							className={`seopill ${isNoindex || snapshot?.googlebotAllowed === false || crawlableIssue ? 'seopill--warn' : ''}`}
						>
							{isNoindex
								? 'Googlebot noindex'
								: snapshot?.googlebotAllowed === false
									? 'Googlebot blocked by robots.txt'
									: crawlableIssue
										? 'Check crawlability'
										: isNoindex === false
											? 'No Googlebot exclusion detected'
											: 'Indexing directives unknown'}
						</span>
						{canonicalUrl ? (
							<span className="seopill seopill--ok" title={canonicalUrl}>
								Canonical: {truncateSerp(canonicalUrl, 44)}
							</span>
						) : missingCanonicalIssue ? (
							<button
								type="button"
								className="seopill seopill--warn seopill--btn"
								onClick={() => onIssueSelect(missingCanonicalIssue)}
							>
								Missing canonical ↗
							</button>
						) : (
							<span className="seopill">
								{canonicalState.kind === 'none' ? 'No canonical tag' : 'Canonical unknown'}
							</span>
						)}
						{rawTitle && (
							<span
								className={`seopill num ${rawTitle.length < 30 || rawTitle.length > 60 ? 'seopill--warn' : 'seopill--ok'}`}
							>
								Title: {rawTitle.length} chars
							</span>
						)}
						{rawDescription && (
							<span
								className={`seopill num ${rawDescription.length < 70 || rawDescription.length > 160 ? 'seopill--warn' : 'seopill--ok'}`}
							>
								Description: {rawDescription.length} chars
							</span>
						)}
						{titleIsFallback && <span className="seopill">Derived from URL (v2.2 report)</span>}
						{serpMarketingIssues.map((issue) => {
							const px =
								typeof issue.scannerData?.pixelWidth === 'number'
									? Math.round(issue.scannerData.pixelWidth)
									: null;
							const maxPx =
								typeof issue.scannerData?.maxRecommendedPx === 'number'
									? Math.round(issue.scannerData.maxRecommendedPx)
									: null;
							const pillText =
								px !== null && maxPx !== null
									? `SERP width: ${px}px / ${maxPx}px ↗`
									: `${truncateSerp(issue.title, 42)} ↗`;
							return (
								<button
									key={issue.id}
									type="button"
									className="seopill seopill--warn seopill--btn"
									onClick={() => onIssueSelect(issue)}
								>
									{pillText}
								</button>
							);
						})}
					</div>
				</section>

				{/* 2. Social Share Preview Card */}
				<section className="seocard" aria-labelledby="social-preview-heading">
					<header className="seocard__head">
						<div>
							<h3 id="social-preview-heading">
								<Share2 size={16} aria-hidden="true" /> Social Share Card
							</h3>
							<p className="seocard__sub">Open Graph &amp; X / Slack link unfurl preview</p>
						</div>
					</header>

					<div className="og-card">
						<div className="og-card__media">
							{canRenderSocialImage && renderableSocialImageSrc ? (
								<img
									src={renderableSocialImageSrc}
									alt=""
									loading="lazy"
									referrerPolicy="no-referrer"
									onError={() => setFailedImageUrl(renderableSocialImageSrc)}
								/>
							) : (
								<div className="og-card__placeholder">
									<span>
										{socialImageRelative
											? 'Invalid / relative og:image URL'
											: socialImage
												? 'External social image preview'
												: hasSnapshot || missingOgIssue
													? 'No og:image configured'
													: 'Social image preview'}
									</span>
									{socialImage && <code className="mono">{truncateSerp(socialImage, 56)}</code>}
									{remoteHttpsSocialImage && failedImageUrl !== remoteHttpsSocialImage && (
										<button
											type="button"
											className="btn btn--ghost btn--sm"
											onClick={() =>
												setApprovedImageUrls((prev) => {
													const next = new Set(prev);
													next.add(remoteHttpsSocialImage);
													return next;
												})
											}
										>
											Load external preview
										</button>
									)}
								</div>
							)}
						</div>
						<div className="og-card__body">
							<span className="og-card__domain">{host}</span>
							<p className="og-card__title">{truncateSerp(socialTitle, 70)}</p>
							<p className="og-card__desc">{truncateSerp(socialDesc, 125)}</p>
						</div>
					</div>

					{socialWarnings.length > 0 && (
						<ul className="seocard__callouts" aria-label="Social tag warnings">
							{socialWarnings.map((warning) => (
								<li key={warning} className="seocard__callout">
									<AlertTriangle size={14} aria-hidden="true" />
									<span>{warning}</span>
								</li>
							))}
						</ul>
					)}
					{socialMarketingIssues.length > 0 && (
						<div className="seocard__issue-links">
							{socialMarketingIssues.map((issue) => (
								<button
									key={issue.id}
									type="button"
									className="seocard__issue-btn"
									onClick={() => onIssueSelect(issue)}
								>
									<span className={getSeverityBadgeClass(issue.severity)}>{issue.severity}</span>
									<span className="seocard__issue-title">{issue.title}</span>
								</button>
							))}
						</div>
					)}
				</section>

				{/* 3. Heading Structure & Structured Data / Crawler Files */}
				<section className="seocard" aria-labelledby="heading-outline-heading">
					<header className="seocard__head">
						<div>
							<h3 id="heading-outline-heading">Heading Outline &amp; Discovery</h3>
							<p className="seocard__sub">
								Document hierarchy (<code>H1–H6</code>), JSON-LD entities &amp; crawler files
							</p>
						</div>
					</header>

					{headingAnalysis.headings.length > 0 ? (
						<>
							<div className="seocard__pills">
								<span
									className={`seopill num ${headingAnalysis.h1Count === 1 ? 'seopill--ok' : 'seopill--warn'}`}
								>
									{headingAnalysis.h1Count === 0
										? 'Missing H1'
										: headingAnalysis.h1Count === 1
											? '1 H1 heading'
											: `${headingAnalysis.h1Count} H1 headings (multiple)`}
								</span>
								{headingAnalysis.skippedIndices.size > 0 && (
									<span className="seopill seopill--warn num">
										{headingAnalysis.skippedIndices.size} skipped heading{' '}
										{headingAnalysis.skippedIndices.size === 1 ? 'level' : 'levels'}
									</span>
								)}
								{typeof snapshot?.wordCount === 'number' && (
									<span className="seopill num">{snapshot.wordCount.toLocaleString()} words</span>
								)}
							</div>
							<ol className="heading-tree" aria-label="Heading hierarchy">
								{headingAnalysis.headings.slice(0, 25).map((heading, index) => {
									const isSkipped = headingAnalysis.skippedIndices.has(index);
									const isExtraH1 = heading.level === 1 && headingAnalysis.h1Count > 1;
									return (
										<li
											key={`${index}-${heading.level}`}
											className={`heading-tree__item${isSkipped || isExtraH1 ? ' heading-tree__item--warn' : ''}`}
											style={{ paddingLeft: `${Math.max(0, heading.level - 1) * 0.9}rem` }}
										>
											<span className="heading-tree__tag mono">H{heading.level}</span>
											<span className="heading-tree__text">
												{heading.text.trim() || <em>(Empty heading)</em>}
											</span>
											{isSkipped && <span className="heading-tree__flag">Skipped level</span>}
											{isExtraH1 && <span className="heading-tree__flag">Multiple H1</span>}
										</li>
									);
								})}
							</ol>
						</>
					) : (
						<div className="seocard__fallback">
							{missingH1Issue || multipleH1Issue || hierarchyIssue ? (
								<div className="seocard__issue-links">
									{[missingH1Issue, multipleH1Issue, hierarchyIssue]
										.filter((item): item is IssueDetail => Boolean(item))
										.map((issue) => (
											<button
												key={issue.id}
												type="button"
												className="seocard__issue-btn"
												onClick={() => onIssueSelect(issue)}
											>
												<span className={getSeverityBadgeClass(issue.severity)}>
													{issue.severity}
												</span>
												<span>{issue.title}</span>
											</button>
										))}
								</div>
							) : (
								<p className="muted">
									{hasSnapshot
										? 'No headings were found on this page.'
										: 'No heading structure errors flagged on this page.'}
								</p>
							)}
						</div>
					)}

					<div className="seocard__divider" />
					<div className="seocard__meta-grid">
						<div>
							<span className="seocard__meta-lab">
								Structured Data (JSON-LD &amp; Rich Results)
							</span>
							{detectedSchemaTypes.length > 0 ? (
								<div className="seocard__pills">
									{detectedSchemaTypes.map((schemaType) => (
										<span key={schemaType} className="seopill seopill--ok mono">
											{schemaType}
										</span>
									))}
									{schemaScannerSucceeded && schemaIssues.length === 0 && (
										<span className="seopill seopill--ok">Rich Results valid</span>
									)}
								</div>
							) : structuredDataIssue ? (
								<button
									type="button"
									className="seopill seopill--warn seopill--btn"
									onClick={() => onIssueSelect(structuredDataIssue)}
								>
									No JSON-LD structured data ↗
								</button>
							) : (
								<p className="seocard__meta-val muted">
									{hasSnapshot ? 'None detected' : 'No structured data issues flagged'}
								</p>
							)}
							{schemaIssues.length > 0 && (
								<div className="seocard__issue-links seocard__issue-links--compact">
									{schemaIssues.map((issue) => (
										<button
											key={issue.id}
											type="button"
											className="seocard__issue-btn"
											onClick={() => onIssueSelect(issue)}
										>
											<span className={getSeverityBadgeClass(issue.severity)}>
												{issue.severity}
											</span>
											<span className="seocard__issue-title">{issue.title}</span>
										</button>
									))}
								</div>
							)}
						</div>
						<div>
							<span className="seocard__meta-lab">Crawler &amp; Sitemap Files</span>
							<div className="seocard__pills">
								{robotsTxtIssue ? (
									<button
										type="button"
										className="seopill seopill--warn seopill--btn"
										onClick={() => onIssueSelect(robotsTxtIssue)}
									>
										robots.txt issue ↗
									</button>
								) : (
									<span className="seopill">
										{snapshot?.googlebotAllowed === undefined
											? 'Crawl access unknown'
											: snapshot.googlebotAllowed
												? 'Googlebot allowed'
												: 'Googlebot blocked'}
									</span>
								)}
								{sitemapIssues[0] ? (
									<button
										type="button"
										className="seopill seopill--warn seopill--btn"
										onClick={() => {
											if (sitemapIssues[0]) onIssueSelect(sitemapIssues[0]);
										}}
									>
										sitemap.xml ({sitemapIssues.length}) ↗
									</button>
								) : (
									<span className="seopill">
										{snapshot?.inSitemap === undefined
											? 'Sitemap coverage unknown'
											: snapshot.inSitemap
												? 'Listed in sitemap'
												: 'Not listed in sitemap'}
									</span>
								)}
								{llmsIssues[0] && (
									<button
										type="button"
										className="seopill seopill--warn seopill--btn"
										onClick={() => {
											if (llmsIssues[0]) onIssueSelect(llmsIssues[0]);
										}}
									>
										llms.txt ({llmsIssues.length}) ↗
									</button>
								)}
							</div>
							{sitemapIssues.length > 0 && (
								<div className="seocard__issue-links seocard__issue-links--compact">
									{sitemapIssues.slice(0, 4).map((issue) => (
										<button
											key={issue.id}
											type="button"
											className="seocard__issue-btn"
											onClick={() => onIssueSelect(issue)}
										>
											<span className={getSeverityBadgeClass(issue.severity)}>
												{issue.severity}
											</span>
											<span className="seocard__issue-title">{issue.title}</span>
										</button>
									))}
								</div>
							)}
						</div>
					</div>
				</section>

				{/* 4. Security Header Scorecard */}
				{securityRan && (
					<section className="seocard" aria-labelledby="security-scorecard-heading">
						<header className="seocard__head">
							<div>
								<h3 id="security-scorecard-heading">
									<Shield size={16} aria-hidden="true" /> Security Header Scorecard
								</h3>
								<p className="seocard__sub">
									HTTP response protections evaluated on {selectedPage.path || host}
								</p>
							</div>
						</header>

						<ul className="sec-scorecard" aria-label="Security headers">
							{headerRows.map((row) => (
								<li key={row.key} className="sec-scorecard__row">
									<div className="sec-scorecard__main">
										<span
											className={`sec-scorecard__icon ${row.passed ? 'sec-scorecard__icon--ok' : 'sec-scorecard__icon--miss'}`}
											aria-hidden="true"
										>
											{row.passed ? <Check size={14} /> : '✕'}
										</span>
										<div className="sec-scorecard__info">
											<span className="sec-scorecard__name mono">{row.label}</span>
											{row.value && (
												<span className="sec-scorecard__val mono" title={row.value}>
													{truncateSerp(row.value, 64)}
												</span>
											)}
										</div>
									</div>
									{row.issue ? (
										<button
											type="button"
											className="seopill seopill--warn seopill--btn"
											onClick={() => {
												if (row.issue) onIssueSelect(row.issue);
											}}
										>
											{row.issue.ruleId.includes('invalid') ? 'Invalid' : 'Missing'} ↗
										</button>
									) : row.passed ? (
										<span className="seopill seopill--ok">Present</span>
									) : (
										<span className="seopill seopill--warn">Missing</span>
									)}
								</li>
							))}
						</ul>
					</section>
				)}
			</div>

			{seoIssues.length > 0 && (
				<section className="seocard seocard--findings" aria-labelledby="seo-page-findings">
					<h3 id="seo-page-findings">SEO findings on this page ({seoIssues.length})</h3>
					<div className="seocard__issue-links">
						{seoIssues.map((issue) => (
							<button
								key={issue.id}
								type="button"
								className="seocard__issue-btn"
								onClick={() => onIssueSelect(issue)}
							>
								<span className={getSeverityBadgeClass(issue.severity)}>{issue.severity}</span>
								<span className="seocard__issue-title">{issue.title}</span>
								<span className="seopill">{scannerLabel(issue.scanner)}</span>
								<span className="mono muted">{issue.ruleId}</span>
							</button>
						))}
					</div>
				</section>
			)}
		</div>
	);
}
