import type { IssueDetail, PageSummary } from '../../lib/types/unified-report';

import { findOverviewElement, getIssueKind, hasScannerDataEvidence } from '../../lib/report';

import { GuidanceText } from './GuidanceText';
import { TruncatedEvidence } from './TruncatedEvidence';
import { LighthouseDetails } from './LighthouseDetails';
import { ElementCrop } from './ElementCrop';
import { CopyButton, EvidenceField } from './EvidenceCode';
import { SeoScannerEvidence } from './evidence/SeoScannerEvidence';
import { ContentSeoEvidence } from './evidence/ContentSeoEvidence';
import { MarketingSeoEvidence } from './evidence/MarketingSeoEvidence';
import { SchemaSeoEvidence } from './evidence/SchemaSeoEvidence';
import { SitemapSeoEvidence } from './evidence/SitemapSeoEvidence';
import { SecurityScannerEvidence } from './evidence/SecurityScannerEvidence';
import { LinkCheckerEvidence } from './evidence/LinkCheckerEvidence';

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
			{issue.scanner === 'content-seo' && issue.scannerData && (
				<ContentSeoEvidence issue={issue} data={issue.scannerData} />
			)}
			{issue.scanner === 'marketing-seo' && issue.scannerData && (
				<MarketingSeoEvidence issue={issue} data={issue.scannerData} />
			)}
			{issue.scanner === 'schema-seo' && issue.scannerData && (
				<SchemaSeoEvidence data={issue.scannerData} />
			)}
			{issue.scanner === 'sitemap-seo' && issue.scannerData && (
				<SitemapSeoEvidence data={issue.scannerData} />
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
