import type { IssueDetail } from '../../../lib/types/unified-report';
import { EvidenceField } from '../EvidenceCode';
import { asNumber, asRecord, asString, asStringArray } from './parse';

export function MarketingSeoEvidence({
	issue,
	data
}: {
	issue: IssueDetail;
	data: Record<string, unknown>;
}) {
	const ruleId = issue.ruleId.toLowerCase();
	const pixelWidth = asNumber(
		data.pixelWidth ?? data.estimatedPixelWidth ?? data.measuredPx ?? data.widthPx
	);
	const rawMaxPx = asNumber(
		data.maxRecommendedPx ?? data.maxPixelWidth ?? data.recommendedMaxPx ?? data.limitPx
	);
	const maxRecommendedPx =
		rawMaxPx ?? (pixelWidth !== null ? (ruleId.includes('desc') ? 920 : 580) : null);
	const minRecommendedPx = asNumber(data.minRecommendedPx ?? data.minPixelWidth);
	const snippetText = asString(
		data.text ?? data.title ?? data.description ?? data.snippet ?? data.value
	);

	// NAP phone comparison
	const nap = asRecord(data.nap) ?? data;
	const displayedPhones = asStringArray(
		nap.displayedPhones ??
			nap.displayedPhone ??
			nap.visiblePhones ??
			nap.visiblePhone ??
			nap.pagePhones ??
			nap.pagePhone ??
			nap.bodyPhones ??
			nap.bodyPhone
	);
	const telPhones = asStringArray(
		nap.telPhones ??
			nap.telPhone ??
			nap.telLinks ??
			nap.hrefPhones ??
			nap.hrefPhone ??
			nap.clickablePhones
	);
	const schemaPhones = asStringArray(
		nap.schemaPhones ??
			nap.schemaPhone ??
			nap.jsonLdPhones ??
			nap.jsonLdPhone ??
			nap.expectedPhone ??
			nap.canonicalPhone
	);
	const mismatchedPhones = asStringArray(
		nap.mismatchedPhones ?? nap.unlinkedPhones ?? nap.conflictingPhones
	);
	const structuredPhones = Array.isArray(nap.phones)
		? nap.phones.flatMap((entry) => {
				if (typeof entry === 'string' && entry.trim()) {
					return [{ source: 'Detected', value: entry.trim() }];
				}
				const rec = asRecord(entry);
				if (!rec) return [];
				const val = asString(rec.phone ?? rec.raw ?? rec.value ?? rec.normalized);
				if (!val) return [];
				const source = asString(rec.source ?? rec.location) ?? 'Detected';
				const normalized = asString(rec.normalized ?? rec.e164);
				return [
					{
						source,
						value: normalized && normalized !== val ? `${val} (${normalized})` : val
					}
				];
			})
		: [];
	const hasNapComparison =
		displayedPhones.length > 0 ||
		telPhones.length > 0 ||
		schemaPhones.length > 0 ||
		mismatchedPhones.length > 0 ||
		structuredPhones.length > 0;

	// Duplicate og:image peer URLs
	const socialImage = asString(
		data.ogImage ?? data['og:image'] ?? data.socialImage ?? data.imageUrl
	);
	const peerUrls = asStringArray(
		data.peerUrls ??
			data.duplicateUrls ??
			data.sharedWithUrls ??
			data.pagesSharingImage ??
			data.duplicates
	);

	// Slug / topic / geo alignment
	const missingSlugTokens = asStringArray(
		data.missingSlugTokens ?? data.missingTokens ?? data.unmatchedSlugTokens ?? data.missingKeywords
	);
	const matchedTokens = asStringArray(
		data.matchedTokens ?? data.presentTokens ?? data.sharedTokens
	);
	const missingGeoTerms = asStringArray(data.missingGeoTerms ?? data.missingGeoTokens);
	const h1Text = asString(data.h1 ?? data.h1Text);
	const missingAttributes = asStringArray(data.missingAttributes);

	const hasAny =
		pixelWidth !== null ||
		snippetText !== null ||
		hasNapComparison ||
		socialImage !== null ||
		peerUrls.length > 0 ||
		missingSlugTokens.length > 0 ||
		matchedTokens.length > 0 ||
		missingGeoTerms.length > 0 ||
		h1Text !== null ||
		missingAttributes.length > 0;

	if (!hasAny) return null;

	const pxCeiling =
		pixelWidth !== null && maxRecommendedPx !== null
			? Math.max(maxRecommendedPx * 1.25, pixelWidth, 1)
			: 100;
	const pxPercent =
		pixelWidth !== null ? Math.min(100, Math.round((pixelWidth / pxCeiling) * 100)) : 0;
	const limitPercent =
		maxRecommendedPx !== null
			? Math.min(100, Math.round((maxRecommendedPx / pxCeiling) * 100))
			: 100;
	const pxInRange =
		pixelWidth !== null &&
		maxRecommendedPx !== null &&
		pixelWidth <= maxRecommendedPx &&
		(minRecommendedPx === null || pixelWidth >= minRecommendedPx);

	return (
		<section className="evcard" aria-label="Local & marketing SEO evidence">
			<h3 className="imodal__pane-h">Local &amp; marketing SEO evidence</h3>

			{pixelWidth !== null && maxRecommendedPx !== null && (
				<div className="evcard__meter-block">
					<div className="evcard__meter-head">
						<span>
							SERP pixel width: <strong className="num">{Math.round(pixelWidth)}px</strong>
							{pixelWidth > maxRecommendedPx && (
								<span className="muted num">
									{' '}
									(+{Math.round(pixelWidth - maxRecommendedPx)}px over limit)
								</span>
							)}
						</span>
						<span className="muted num">
							{minRecommendedPx !== null
								? `Recommended: ${Math.round(minRecommendedPx)}–${Math.round(maxRecommendedPx)}px`
								: `Max recommended: ${Math.round(maxRecommendedPx)}px`}
						</span>
					</div>
					<div
						className="evcard__meter evcard__meter--marked"
						role="meter"
						aria-label="SERP pixel width"
						aria-valuenow={Math.round(pixelWidth)}
						aria-valuemin={0}
						aria-valuemax={Math.round(pxCeiling)}
					>
						<span
							className={`evcard__meter-fill ${pxInRange ? 'evcard__meter-fill--ok' : 'evcard__meter-fill--warn'}`}
							style={{ width: `${Math.max(4, pxPercent)}%` }}
						/>
						{pixelWidth > maxRecommendedPx && (
							<span
								className="evcard__meter-limit"
								style={{ left: `${limitPercent}%` }}
								aria-hidden="true"
							/>
						)}
					</div>
				</div>
			)}

			{snippetText && (
				<EvidenceField
					label="Evaluated SERP text"
					value={snippetText}
					multiline={snippetText.length > 80}
				/>
			)}

			{hasNapComparison && (
				<div className="evcard__group">
					<span className="evcard__label">NAP phone &amp; tel: comparison</span>
					<dl className="evcard__kv">
						{displayedPhones.length > 0 && (
							<div className="evcard__kv-row">
								<dt>Displayed on page</dt>
								<dd className="mono">{displayedPhones.join(', ')}</dd>
							</div>
						)}
						{telPhones.length > 0 && (
							<div className="evcard__kv-row">
								<dt>Clickable tel: links</dt>
								<dd className="mono">{telPhones.join(', ')}</dd>
							</div>
						)}
						{displayedPhones.length > 0 && telPhones.length === 0 && ruleId.includes('tel') && (
							<div className="evcard__kv-row">
								<dt>Clickable tel: links</dt>
								<dd>
									<span className="seopill seopill--warn">None linked</span>
								</dd>
							</div>
						)}
						{schemaPhones.length > 0 && (
							<div className="evcard__kv-row">
								<dt>Schema / expected</dt>
								<dd className="mono">{schemaPhones.join(', ')}</dd>
							</div>
						)}
						{mismatchedPhones.length > 0 && (
							<div className="evcard__kv-row">
								<dt>Mismatched / unlinked</dt>
								<dd className="mono">{mismatchedPhones.join(', ')}</dd>
							</div>
						)}
						{structuredPhones.map((item, idx) => (
							<div key={`${idx}-${item.source}-${item.value}`} className="evcard__kv-row">
								<dt>{item.source}</dt>
								<dd className="mono">{item.value}</dd>
							</div>
						))}
					</dl>
				</div>
			)}

			{socialImage && <EvidenceField label="Social card image (og:image)" value={socialImage} />}

			{peerUrls.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Duplicate og:image peer URLs ({peerUrls.length})</span>
					<ul className="evcard__list mono">
						{peerUrls.slice(0, 15).map((url) => (
							<li key={url}>{url}</li>
						))}
					</ul>
				</div>
			)}

			{(missingSlugTokens.length > 0 || matchedTokens.length > 0 || missingGeoTerms.length > 0) && (
				<div className="evcard__group">
					<span className="evcard__label">URL slug, topic &amp; geo alignment</span>
					<div className="seocard__pills">
						{missingSlugTokens.map((token) => (
							<span key={`miss-${token}`} className="seopill seopill--warn mono">
								Missing slug token: {token}
							</span>
						))}
						{missingGeoTerms.map((term) => (
							<span key={`geo-${term}`} className="seopill seopill--warn mono">
								Missing geo: {term}
							</span>
						))}
						{matchedTokens.map((token) => (
							<span key={`ok-${token}`} className="seopill seopill--ok mono">
								✓ {token}
							</span>
						))}
					</div>
				</div>
			)}

			{h1Text && <EvidenceField label="Primary H1 heading" value={h1Text} />}

			{missingAttributes.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Missing hero image attributes</span>
					<div className="seocard__pills">
						{missingAttributes.map((attr) => (
							<span key={attr} className="seopill seopill--warn mono">
								Missing {attr}
							</span>
						))}
					</div>
				</div>
			)}
		</section>
	);
}
