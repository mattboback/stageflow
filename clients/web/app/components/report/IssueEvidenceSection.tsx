import type { IssueDetail, PageSummary } from '../../lib/types/unified-report';

import {
	findOverviewElement,
	getIssueKind,
	hasScannerDataEvidence,
	isOriginScopedIssue
} from '../../lib/report';

import { GuidanceText } from './GuidanceText';
import { TruncatedEvidence } from './TruncatedEvidence';
import { LighthouseDetails } from './LighthouseDetails';
import { ElementCrop } from './ElementCrop';
import { CopyButton, EvidenceField } from './EvidenceCode';

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function SeoScannerEvidence({
	issue,
	data
}: {
	issue: IssueDetail;
	data: Record<string, unknown>;
}) {
	const ruleId = issue.ruleId.toLowerCase();
	const isTitleRule = ruleId.includes('title');
	const isDescRule = ruleId.includes('description');

	const rawText =
		typeof data.title === 'string'
			? data.title
			: typeof data.description === 'string'
				? data.description
				: typeof data.value === 'string'
					? data.value
					: null;

	const measuredLength =
		typeof data.length === 'number'
			? data.length
			: typeof data.currentLength === 'number'
				? data.currentLength
				: typeof data.titleLength === 'number'
					? data.titleLength
					: typeof data.descriptionLength === 'number'
						? data.descriptionLength
						: rawText !== null
							? rawText.length
							: null;

	const minRecommended =
		typeof data.minLength === 'number'
			? data.minLength
			: typeof data.recommendedMin === 'number'
				? data.recommendedMin
				: isTitleRule
					? 30
					: isDescRule
						? 70
						: null;

	const maxRecommended =
		typeof data.maxLength === 'number'
			? data.maxLength
			: typeof data.recommendedMax === 'number'
				? data.recommendedMax
				: isTitleRule
					? 60
					: isDescRule
						? 160
						: null;

	const presentTags = [
		...asStringArray(data.presentTags),
		...(data.ogTags && typeof data.ogTags === 'object' && !Array.isArray(data.ogTags)
			? Object.keys(data.ogTags)
			: [])
	];
	const missingTags = asStringArray(data.missingTags ?? data.missingOgTags);
	const duplicateUrls = asStringArray(data.duplicateUrls ?? data.duplicates ?? data.peerUrls);
	const h1List = asStringArray(data.h1s ?? data.h1Texts);
	const structuredTypes = asStringArray(data.structuredDataTypes ?? data.schemaTypes ?? data.types);
	const wordCount = typeof data.wordCount === 'number' ? data.wordCount : null;

	const rawHeadings = Array.isArray(data.headings)
		? data.headings.flatMap((entry) => {
				if (!entry || typeof entry !== 'object') return [];
				const rec = entry as Record<string, unknown>;
				if (typeof rec.level === 'number' && typeof rec.text === 'string') {
					return [{ level: rec.level, text: rec.text }];
				}
				return [];
			})
		: [];

	const hasRenderedField =
		measuredLength !== null ||
		rawText !== null ||
		presentTags.length > 0 ||
		missingTags.length > 0 ||
		duplicateUrls.length > 0 ||
		h1List.length > 0 ||
		rawHeadings.length > 0 ||
		structuredTypes.length > 0 ||
		wordCount !== null;

	if (!hasRenderedField) return null;

	const meterCeiling = maxRecommended
		? Math.max(maxRecommended * 1.4, measuredLength ?? 0, 1)
		: 100;
	const meterPercent =
		measuredLength !== null ? Math.min(100, Math.round((measuredLength / meterCeiling) * 100)) : 0;
	const inRange =
		measuredLength !== null &&
		minRecommended !== null &&
		maxRecommended !== null &&
		measuredLength >= minRecommended &&
		measuredLength <= maxRecommended;

	return (
		<section className="evcard" aria-label="SEO evidence">
			<h3 className="imodal__pane-h">SEO audit evidence</h3>
			{measuredLength !== null && minRecommended !== null && maxRecommended !== null && (
				<div className="evcard__meter-block">
					<div className="evcard__meter-head">
						<span>
							Measured length: <strong className="num">{measuredLength}</strong> characters
						</span>
						<span className="muted num">
							Recommended: {minRecommended}–{maxRecommended} chars
						</span>
					</div>
					<div className="evcard__meter" aria-hidden="true">
						<span
							className={`evcard__meter-fill ${inRange ? 'evcard__meter-fill--ok' : 'evcard__meter-fill--warn'}`}
							style={{ width: `${Math.max(4, meterPercent)}%` }}
						/>
					</div>
				</div>
			)}
			{rawText && (
				<EvidenceField label="Captured text" value={rawText} multiline={rawText.length > 80} />
			)}
			{(presentTags.length > 0 || missingTags.length > 0) && (
				<div className="evcard__group">
					<span className="evcard__label">Social &amp; Open Graph tags</span>
					<div className="seocard__pills">
						{presentTags.map((tag) => (
							<span key={`p-${tag}`} className="seopill seopill--ok mono">
								✓ {tag}
							</span>
						))}
						{missingTags.map((tag) => (
							<span key={`m-${tag}`} className="seopill seopill--warn mono">
								Missing {tag}
							</span>
						))}
					</div>
				</div>
			)}
			{duplicateUrls.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Duplicate peer URLs ({duplicateUrls.length})</span>
					<ul className="evcard__list mono">
						{duplicateUrls.slice(0, 12).map((url) => (
							<li key={url}>{url}</li>
						))}
					</ul>
				</div>
			)}
			{h1List.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">H1 headings found ({h1List.length})</span>
					<ul className="evcard__list">
						{h1List.map((text, idx) => (
							<li key={`${idx}-${text}`}>{text}</li>
						))}
					</ul>
				</div>
			)}
			{rawHeadings.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Heading structure</span>
					<ol className="heading-tree">
						{rawHeadings.slice(0, 15).map((h, idx) => (
							<li
								key={`${idx}-${h.level}`}
								className="heading-tree__item"
								style={{ paddingLeft: `${Math.max(0, h.level - 1) * 0.85}rem` }}
							>
								<span className="heading-tree__tag mono">H{h.level}</span>
								<span className="heading-tree__text">{h.text}</span>
							</li>
						))}
					</ol>
				</div>
			)}
			{structuredTypes.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Schema.org / JSON-LD types</span>
					<div className="seocard__pills">
						{structuredTypes.map((t) => (
							<span key={t} className="seopill seopill--ok mono">
								{t}
							</span>
						))}
					</div>
				</div>
			)}
			{wordCount !== null && (
				<p className="evcard__stat">
					Word count: <strong className="num">{wordCount.toLocaleString()}</strong> words
				</p>
			)}
		</section>
	);
}

function SecurityScannerEvidence({
	issue,
	data
}: {
	issue: IssueDetail;
	data: Record<string, unknown>;
}) {
	const headerName = typeof data.headerName === 'string' ? data.headerName : null;
	const headerValue =
		typeof data.headerValue === 'string'
			? data.headerValue
			: typeof data.value === 'string'
				? data.value
				: null;
	const affectedPages =
		typeof data.affectedPages === 'number'
			? data.affectedPages
			: typeof data.pageCount === 'number'
				? data.pageCount
				: null;
	const resources = asStringArray(data.resources);
	const cookies = Array.isArray(data.cookies)
		? data.cookies.flatMap((item) => {
				if (!item || typeof item !== 'object') return [];
				const rec = item as Record<string, unknown>;
				const name = typeof rec.name === 'string' ? rec.name : 'cookie';
				const issues = asStringArray(rec.issues);
				return [{ name, issues }];
			})
		: [];

	if (!headerName && !headerValue && resources.length === 0 && cookies.length === 0) {
		return null;
	}

	return (
		<section className="evcard" aria-label="Security header evidence">
			<h3 className="imodal__pane-h">HTTP security evidence</h3>
			<dl className="evidence__meta">
				{headerName && (
					<div className="evidence__field evidence__field--inline">
						<dt>Header</dt>
						<dd className="mono">{headerName}</dd>
						<dt>Scope</dt>
						<dd>{isOriginScopedIssue(issue) ? 'Origin-wide response header' : 'Page response'}</dd>
						{affectedPages !== null && (
							<>
								<dt>Affected pages</dt>
								<dd className="num">{affectedPages}</dd>
							</>
						)}
					</div>
				)}
				{headerValue ? (
					<EvidenceField label="Received header value" value={headerValue} />
				) : (
					headerName && (
						<div className="evidence__field evidence__field--inline">
							<dt>Status</dt>
							<dd>
								<span className="seopill seopill--warn">Missing from HTTP response</span>
							</dd>
						</div>
					)
				)}
			</dl>
			{cookies.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Insecure cookies ({cookies.length})</span>
					<ul className="evcard__list">
						{cookies.map((cookie, idx) => (
							<li key={`${idx}-${cookie.name}`}>
								<code className="mono">{cookie.name}</code>
								{cookie.issues.length > 0 && (
									<span className="muted"> — {cookie.issues.join(', ')}</span>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
			{resources.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Mixed-content HTTP resources (
						{typeof data.totalCount === 'number' ? data.totalCount : resources.length})
					</span>
					<ul className="evcard__list mono">
						{resources.map((res) => (
							<li key={res}>{res}</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}

interface LinkEvidenceEntry {
	url: string;
	status: number | null;
	error: string | null;
	chain: string[];
}

function LinkCheckerEvidence({ data }: { data: Record<string, unknown> }) {
	const rawLinks = Array.isArray(data.links) ? data.links : [];
	const structuredLinks: LinkEvidenceEntry[] = [];
	const snippetLinks: string[] = [];

	for (const item of rawLinks) {
		if (typeof item === 'string') {
			snippetLinks.push(item);
		} else if (item && typeof item === 'object') {
			const rec = item as Record<string, unknown>;
			const url = typeof rec.url === 'string' ? rec.url : '';
			if (!url) continue;
			const status = typeof rec.status === 'number' ? rec.status : null;
			const error = typeof rec.error === 'string' ? rec.error : null;
			const chain = asStringArray(rec.chain ?? rec.redirects);
			structuredLinks.push({ url, status, error, chain });
		}
	}

	if (structuredLinks.length === 0 && snippetLinks.length === 0) return null;

	return (
		<section className="evcard" aria-label="Link check evidence">
			<h3 className="imodal__pane-h">Link &amp; redirect evidence</h3>
			{structuredLinks.length > 0 && (
				<ul className="evcard__links">
					{structuredLinks.map((entry, idx) => {
						const statusBadge =
							entry.status && entry.status >= 400
								? `HTTP ${entry.status}`
								: entry.error
									? `Error: ${entry.error}`
									: entry.status
										? `HTTP ${entry.status}`
										: entry.chain.length > 0
											? `${entry.chain.length} redirects`
											: 'Unverified';
						const hops =
							entry.chain.length > 0
								? entry.chain[0] === entry.url
									? entry.chain
									: [entry.url, ...entry.chain]
								: [];
						return (
							<li key={`${idx}-${entry.url}`} className="evcard__link-item">
								<div className="evcard__link-head">
									<span className="seopill seopill--warn mono">{statusBadge}</span>
									<code className="evcard__link-url mono">{entry.url}</code>
								</div>
								{hops.length > 1 && (
									<div className="evcard__chain" aria-label="Redirect chain">
										{hops.map((hop, hopIndex) => (
											<span key={`${hopIndex}-${hop}`} className="evcard__hop">
												{hopIndex > 0 && (
													<span className="evcard__hop-arrow" aria-hidden="true">
														→
													</span>
												)}
												<code className="mono">{hop}</code>
											</span>
										))}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
			{snippetLinks.length > 0 && (
				<ul className="evcard__list mono">
					{snippetLinks.map((snippet, idx) => (
						<li key={`${idx}-${snippet}`}>{snippet}</li>
					))}
				</ul>
			)}
		</section>
	);
}

interface Props {
	issue: IssueDetail;
	page: PageSummary | null;
	pageOverviewUrl: string | null;
}

export function IssueEvidenceSection({ issue, page, pageOverviewUrl }: Props) {
	const primary = issue.occurrences?.[0] ?? null;
	const selector = primary?.selector?.trim() || null;
	const ancestorPath = primary?.ancestorPath?.trim() || null;
	const ancestorAddsContext =
		Boolean(ancestorPath) &&
		ancestorPath !== selector &&
		!(selector && selector.endsWith(ancestorPath ?? ''));
	const rawHtml = primary?.html?.trim() || null;
	const rawContextHtml = primary?.contextHtml?.trim() || null;
	const html = rawHtml ?? rawContextHtml;
	const distinctContextHtml =
		rawHtml && rawContextHtml && rawContextHtml !== rawHtml ? rawContextHtml : null;
	const failureSummary = primary?.failureSummary?.trim() || null;
	const pageLabel = page?.path ?? page?.url ?? issue.pageUrl ?? null;

	const overviewElement = findOverviewElement(page, issue.id);
	const canCrop = Boolean(page && pageOverviewUrl && overviewElement);

	/* Evidence order follows the rule kind: element findings are visual, so
	   the crop leads; document/page findings are structural, so markup leads. */
	const kind = getIssueKind(issue);
	const screenshotLeads = kind === 'element' && canCrop;
	const scannerEvidence = hasScannerDataEvidence(issue);

	const hasAny =
		canCrop ||
		selector ||
		ancestorAddsContext ||
		html ||
		failureSummary ||
		pageLabel ||
		scannerEvidence;

	if (!hasAny) {
		return <p className="evidence__empty">No DOM evidence was captured for this finding.</p>;
	}

	const shot =
		canCrop && page && pageOverviewUrl && overviewElement ? (
			<figure className="evidence__shot">
				<ElementCrop
					page={page}
					overviewUrl={pageOverviewUrl}
					element={overviewElement}
					ariaLabel={`Screenshot of the flagged element for ${issue.title}`}
				/>
				<figcaption>
					Element in context ·{' '}
					<a href={pageOverviewUrl} target="_blank" rel="noopener noreferrer">
						Full screenshot ↗
					</a>
				</figcaption>
			</figure>
		) : null;

	return (
		<div className="evidence">
			{failureSummary && (
				<section>
					<h3 className="imodal__pane-h">What failed</h3>
					<GuidanceText text={failureSummary} className="evidence__summary" />
				</section>
			)}

			{screenshotLeads && shot}

			<dl className="evidence__meta">
				<div className="evidence__field evidence__field--inline">
					{pageLabel && (
						<>
							<dt>Page</dt>
							<dd>{pageLabel}</dd>
						</>
					)}
					<dt>Rule</dt>
					<dd>
						{issue.scanner} · <span className="mono">{issue.ruleId}</span>
					</dd>
				</div>
				{selector && <EvidenceField label="Selector" value={selector} />}
				{ancestorAddsContext && ancestorPath && (
					<EvidenceField label="DOM breadcrumb" value={ancestorPath} />
				)}
				{html && (
					<EvidenceField
						label={kind === 'url' && !html.startsWith('<') ? 'Target URL' : 'HTML'}
						value={html}
						multiline={html.includes('\n') || html.startsWith('<')}
					/>
				)}
			</dl>

			{distinctContextHtml && (
				<details className="occ__dom">
					<summary>
						DOM context (<code>&lt;!-- TARGET --&gt;</code>)
					</summary>
					<div className="codebox">
						<pre className="code-well">
							<code>{distinctContextHtml}</code>
						</pre>
						<CopyButton value={distinctContextHtml} label="Copy DOM context" />
					</div>
				</details>
			)}

			{issue.scanner === 'seo' && issue.scannerData && (
				<SeoScannerEvidence issue={issue} data={issue.scannerData} />
			)}
			{issue.scanner === 'security-headers' && issue.scannerData && (
				<SecurityScannerEvidence issue={issue} data={issue.scannerData} />
			)}
			{issue.scanner === 'link-checker' && issue.scannerData && (
				<LinkCheckerEvidence data={issue.scannerData} />
			)}
			{issue.scanner === 'lighthouse' && <LighthouseDetails details={issue.scannerData?.details} />}
			<TruncatedEvidence issue={issue} />
			{!screenshotLeads && shot}
		</div>
	);
}
