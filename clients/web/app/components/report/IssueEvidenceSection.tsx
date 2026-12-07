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

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asStringArray(value: unknown): string[] {
	if (typeof value === 'string' && value.trim().length > 0) return [value.trim()];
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

function MarketingSeoEvidence({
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

interface UnresolvedIdTarget {
	id: string;
	detail: string | null;
}

function parseUnresolvedIdTargets(value: unknown): UnresolvedIdTarget[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (typeof entry === 'string' && entry.trim()) {
			return [{ id: entry.trim(), detail: null }];
		}
		const rec = asRecord(entry);
		if (!rec) return [];
		const id = asString(rec['@id'] ?? rec.id ?? rec.targetId ?? rec.target);
		if (!id) return [];
		const prop = asString(rec.property ?? rec.field);
		const from = asString(rec.referencedFrom ?? rec.sourceId ?? rec.pageUrl);
		const parts = [prop ? `via ${prop}` : null, from ? `from ${from}` : null].filter(Boolean);
		return [{ id, detail: parts.length > 0 ? parts.join(' ') : null }];
	});
}

function SchemaSeoEvidence({ data }: { data: Record<string, unknown> }) {
	const schemaTypes = [
		...new Set([
			...asStringArray(data['@type']),
			...asStringArray(data.schemaType ?? data.entityType ?? data.type),
			...asStringArray(data.schemaTypes ?? data.types)
		])
	];
	const schemaId = asString(data['@id'] ?? data.schemaId ?? data.entityId ?? data.nodeId);
	const missingFields = asStringArray(
		data.missingFields ?? data.missingRequiredFields ?? data.missingRequired ?? data.requiredFields
	);
	const recommendedFields = asStringArray(
		data.recommendedFields ?? data.missingRecommendedFields ?? data.missingRecommended
	);
	const unresolvedTargets = parseUnresolvedIdTargets(
		data.unresolvedIds ??
			data.unresolvedIdTargets ??
			data.unresolvedTargets ??
			data.danglingIds ??
			data.brokenIdReferences
	);
	const telephone = asString(data.telephone ?? data.phone ?? data.rawPhone);
	const expectedFormat = asString(data.expectedFormat ?? data.suggestedE164 ?? data.expected);
	const parseError = asString(data.parseError ?? data.syntaxError ?? data.error);
	const invalidFields = Array.isArray(data.invalidFields ?? data.fieldErrors)
		? ((data.invalidFields ?? data.fieldErrors) as unknown[]).flatMap((item) => {
				if (typeof item === 'string' && item.trim()) return [item.trim()];
				const rec = asRecord(item);
				if (!rec) return [];
				const field = asString(rec.field ?? rec.property ?? rec.path);
				const reason = asString(rec.reason ?? rec.message ?? rec.expected);
				const val = asString(rec.value);
				if (field && reason) return [`${field}${val ? ` (${val})` : ''}: ${reason}`];
				return field ? [field] : reason ? [reason] : [];
			})
		: [];
	const rawJsonLd = asString(data.rawJsonLd ?? data.jsonLd ?? data.snippet);

	const hasAny =
		schemaTypes.length > 0 ||
		schemaId !== null ||
		missingFields.length > 0 ||
		recommendedFields.length > 0 ||
		unresolvedTargets.length > 0 ||
		telephone !== null ||
		parseError !== null ||
		invalidFields.length > 0 ||
		rawJsonLd !== null;

	if (!hasAny) return null;

	return (
		<section className="evcard" aria-label="Rich Results & Schema.org evidence">
			<h3 className="imodal__pane-h">Rich Results &amp; Schema.org evidence</h3>

			{(schemaTypes.length > 0 || schemaId || telephone) && (
				<dl className="evcard__kv">
					{schemaTypes.length > 0 && (
						<div className="evcard__kv-row">
							<dt>@type</dt>
							<dd>
								<div className="seocard__pills">
									{schemaTypes.map((type) => (
										<span key={type} className="seopill mono">
											{type}
										</span>
									))}
								</div>
							</dd>
						</div>
					)}
					{schemaId && (
						<div className="evcard__kv-row">
							<dt>@id</dt>
							<dd className="mono">{schemaId}</dd>
						</div>
					)}
					{telephone && (
						<div className="evcard__kv-row">
							<dt>telephone</dt>
							<dd className="mono">
								{telephone}
								{expectedFormat && <span className="muted"> (expected: {expectedFormat})</span>}
							</dd>
						</div>
					)}
				</dl>
			)}

			{parseError && <EvidenceField label="JSON-LD parse error" value={parseError} />}

			{missingFields.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Missing required fields ({missingFields.length})</span>
					<div className="seocard__pills">
						{missingFields.map((field) => (
							<span key={field} className="seopill seopill--warn mono">
								Missing {field}
							</span>
						))}
					</div>
				</div>
			)}

			{recommendedFields.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Missing recommended fields ({recommendedFields.length})
					</span>
					<div className="seocard__pills">
						{recommendedFields.map((field) => (
							<span key={field} className="seopill mono">
								Recommended: {field}
							</span>
						))}
					</div>
				</div>
			)}

			{invalidFields.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Invalid field values ({invalidFields.length})</span>
					<ul className="evcard__list mono">
						{invalidFields.map((entry) => (
							<li key={entry}>{entry}</li>
						))}
					</ul>
				</div>
			)}

			{unresolvedTargets.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Unresolved @id targets ({unresolvedTargets.length})</span>
					<ul className="evcard__list mono">
						{unresolvedTargets.map((target, idx) => (
							<li key={`${idx}-${target.id}`}>
								<code>{target.id}</code>
								{target.detail && <span className="muted"> ({target.detail})</span>}
							</li>
						))}
					</ul>
				</div>
			)}

			{rawJsonLd && <EvidenceField label="JSON-LD block" value={rawJsonLd} multiline />}
		</section>
	);
}

interface SitemapLocEntry {
	tag: 'loc' | 'image:loc';
	url: string;
	badge: string;
	detail: string | null;
}

function SitemapSeoEvidence({ data }: { data: Record<string, unknown> }) {
	const sitemapUrl = asString(data.sitemapUrl ?? data.sitemap ?? data.sourceSitemap);
	const uniformLastmod = asString(
		data.uniformLastmod ?? data.lastmod ?? data.lastmodValue ?? data.sharedLastmod
	);
	const lastmodCount = asNumber(
		data.uniformLastmodCount ?? data.lastmodCount ?? data.affectedUrls ?? data.urlCount
	);
	const priorityCount = asNumber(data.priorityCount ?? data.deprecatedPriorityCount);
	const changefreqCount = asNumber(
		data.changefreqCount ?? data.changeFreqCount ?? data.deprecatedChangefreqCount
	);
	const invalidLastmods = asStringArray(data.invalidLastmods ?? data.invalidLastmodValues);

	const locEntries: SitemapLocEntry[] = [];

	const singleImageLoc = asString(data.imageLoc ?? data['image:loc'] ?? data.imageUrl);
	const singleLoc = asString(data.loc ?? data.pageLoc ?? (singleImageLoc ? null : data.url));
	const singleStatus = asNumber(data.status ?? data.statusCode ?? data.httpStatus);
	const singleContentType = asString(data.contentType ?? data.mimeType);
	const singleError = asString(data.error ?? data.reason ?? data.statusError);
	const singleCanonical = asString(data.canonicalUrl ?? data.canonical);

	const singleTargetUrl = singleImageLoc ?? singleLoc;
	if (singleTargetUrl) {
		const isImage = Boolean(singleImageLoc);
		const badgeParts = [
			singleStatus !== null ? `HTTP ${singleStatus}` : null,
			singleContentType ? singleContentType : null,
			singleError ? singleError : null
		].filter(Boolean);
		const detailParts = [
			isImage && singleLoc ? `in <loc> ${singleLoc}` : null,
			singleCanonical ? `canonical → ${singleCanonical}` : null
		].filter(Boolean);
		locEntries.push({
			tag: isImage ? 'image:loc' : 'loc',
			url: singleTargetUrl,
			badge: badgeParts.length > 0 ? badgeParts.join(' · ') : 'Flagged',
			detail: detailParts.length > 0 ? detailParts.join(' · ') : null
		});
	}

	const rawCollections: { items: unknown; defaultTag: 'loc' | 'image:loc' }[] = [
		{ items: data.entries ?? data.urls ?? data.brokenUrls ?? data.locErrors, defaultTag: 'loc' },
		{
			items: data.images ?? data.brokenImages ?? data.imageLocErrors,
			defaultTag: 'image:loc'
		},
		{ items: data.canonicalMismatches, defaultTag: 'loc' }
	];

	for (const { items, defaultTag } of rawCollections) {
		if (!Array.isArray(items)) continue;
		for (const item of items) {
			if (typeof item === 'string' && item.trim()) {
				locEntries.push({
					tag: defaultTag,
					url: item.trim(),
					badge: defaultTag === 'image:loc' ? '<image:loc>' : '<loc>',
					detail: null
				});
				continue;
			}
			const rec = asRecord(item);
			if (!rec) continue;
			const imgUrl = asString(rec.imageLoc ?? rec['image:loc'] ?? rec.imageUrl);
			const pageUrl = asString(rec.loc ?? rec.pageLoc ?? rec.url);
			const tag: 'loc' | 'image:loc' = imgUrl ? 'image:loc' : defaultTag;
			const url = imgUrl ?? pageUrl;
			if (!url) continue;
			const st = asNumber(rec.status ?? rec.statusCode ?? rec.httpStatus);
			const ct = asString(rec.contentType ?? rec.mimeType);
			const err = asString(rec.error ?? rec.reason ?? rec.statusError);
			const canon = asString(rec.canonical ?? rec.canonicalUrl);
			const badgeParts = [st !== null ? `HTTP ${st}` : null, ct, err].filter(Boolean);
			const detailParts = [
				imgUrl && pageUrl ? `in <loc> ${pageUrl}` : null,
				canon ? `canonical → ${canon}` : null
			].filter(Boolean);
			locEntries.push({
				tag,
				url,
				badge:
					badgeParts.length > 0 ? badgeParts.join(' · ') : canon ? 'Canonical mismatch' : 'Flagged',
				detail: detailParts.length > 0 ? detailParts.join(' · ') : null
			});
		}
	}

	const missingPages = asStringArray(data.missingPages ?? data.unlistedPages);

	const hasAny =
		sitemapUrl !== null ||
		locEntries.length > 0 ||
		missingPages.length > 0 ||
		priorityCount !== null ||
		changefreqCount !== null ||
		uniformLastmod !== null ||
		invalidLastmods.length > 0;

	if (!hasAny) return null;

	return (
		<section className="evcard" aria-label="Sitemap & image SEO evidence">
			<h3 className="imodal__pane-h">Sitemap &amp; image-sitemap evidence</h3>

			{sitemapUrl && <EvidenceField label="Sitemap URL" value={sitemapUrl} />}

			{(priorityCount !== null || changefreqCount !== null || uniformLastmod !== null) && (
				<div className="evcard__group">
					<span className="evcard__label">Sitemap tag hygiene</span>
					<div className="seocard__pills">
						{priorityCount !== null && (
							<span className="seopill seopill--warn mono num">
								&lt;priority&gt; tags: {priorityCount.toLocaleString()}
							</span>
						)}
						{changefreqCount !== null && (
							<span className="seopill seopill--warn mono num">
								&lt;changefreq&gt; tags: {changefreqCount.toLocaleString()}
							</span>
						)}
						{uniformLastmod !== null && (
							<span className="seopill seopill--warn mono">
								Uniform &lt;lastmod&gt;: {uniformLastmod}
								{lastmodCount !== null ? ` (${lastmodCount.toLocaleString()} URLs)` : ''}
							</span>
						)}
					</div>
				</div>
			)}

			{invalidLastmods.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Invalid &lt;lastmod&gt; values ({invalidLastmods.length})
					</span>
					<ul className="evcard__list mono">
						{invalidLastmods.slice(0, 12).map((val) => (
							<li key={val}>{val}</li>
						))}
					</ul>
				</div>
			)}

			{locEntries.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						&lt;loc&gt; &amp; &lt;image:loc&gt; checks ({locEntries.length})
					</span>
					<ul className="evcard__links">
						{locEntries.slice(0, 15).map((entry, idx) => (
							<li key={`${idx}-${entry.tag}-${entry.url}`} className="evcard__link-item">
								<div className="evcard__link-head">
									<span className="seopill mono">&lt;{entry.tag}&gt;</span>
									<span className="seopill seopill--warn mono">{entry.badge}</span>
									<code className="evcard__link-url mono">{entry.url}</code>
								</div>
								{entry.detail && <p className="evcard__link-detail mono muted">{entry.detail}</p>}
							</li>
						))}
					</ul>
				</div>
			)}

			{missingPages.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Indexable pages missing from sitemap ({missingPages.length})
					</span>
					<ul className="evcard__list mono">
						{missingPages.slice(0, 15).map((url) => (
							<li key={url}>{url}</li>
						))}
					</ul>
				</div>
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
