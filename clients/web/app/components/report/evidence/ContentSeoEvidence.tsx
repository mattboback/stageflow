import type { IssueDetail } from '../../../lib/types/unified-report';
import { isOriginScopedIssue } from '../../../lib/report';
import { asNumber, asRecord, asString, asStringArray } from './parse';

interface SimilarPageEntry {
	url: string;
	similarityPct: number | null;
}

interface CompetingPageEntry {
	url: string;
	overlapPct: number | null;
	title: string | null;
}

interface FlaggedImageEntry {
	src: string;
	byteWeight: number | null;
	naturalWidth: number | null;
	naturalHeight: number | null;
	displayWidth: number | null;
	displayHeight: number | null;
	reasons: string[];
}

interface DiscrepancyEntry {
	value: string;
	detail: string | null;
}

function formatByteWeight(bytes: number): string {
	if (bytes >= 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	}
	if (bytes >= 1024) {
		return `${Math.round(bytes / 1024).toLocaleString()} KB`;
	}
	return `${Math.round(bytes)} B`;
}

function formatCommercialSignal(value: unknown): string | null {
	if (typeof value === 'boolean') {
		return value ? 'Detected (commercial / conversion intent)' : 'None';
	}
	if (typeof value === 'string' && value.trim().length > 0) {
		return value.trim();
	}
	const arr = asStringArray(value);
	return arr.length > 0 ? arr.join(', ') : null;
}

function parseDiscrepancyEntries(raw: unknown): DiscrepancyEntry[] {
	if (!raw) return [];
	if (Array.isArray(raw)) {
		return raw.flatMap((entry) => {
			if (typeof entry === 'string' && entry.trim()) {
				return [{ value: entry.trim(), detail: null }];
			}
			const rec = asRecord(entry);
			if (!rec) return [];
			const primary =
				asString(
					rec.value ?? rec.phone ?? rec.email ?? rec.normalized ?? rec.found ?? rec.actual
				) ??
				(asStringArray(rec.values ?? rec.phones ?? rec.emails ?? rec.found).join(', ') || null);
			const url = asString(rec.url ?? rec.pageUrl ?? rec.page);
			const pages = asStringArray(rec.pages ?? rec.urls ?? rec.pageUrls);
			const expected = asString(rec.expected ?? rec.dominant ?? rec.canonical ?? rec.primary);
			const rawForms = asStringArray(rec.rawValues ?? rec.raw);
			const count = asNumber(rec.count ?? rec.pageCount);
			const detailParts = [
				rawForms.length > 0 && (!primary || !rawForms.includes(primary))
					? `raw: ${rawForms.join(', ')}`
					: null,
				expected ? `expected ${expected}` : null,
				url ? `on ${url}` : null,
				pages.length > 0
					? `on ${pages.slice(0, 4).join(', ')}${pages.length > 4 ? ` (+${pages.length - 4} more)` : ''}`
					: null,
				count !== null && pages.length === 0 ? `${count} ${count === 1 ? 'page' : 'pages'}` : null
			].filter(Boolean);

			if (primary) {
				return [
					{
						value: primary,
						detail: detailParts.length > 0 ? detailParts.join(' · ') : null
					}
				];
			}
			if (url) {
				return [
					{
						value: url,
						detail: detailParts.filter((part) => part !== `on ${url}`).join(' · ') || null
					}
				];
			}
			return [];
		});
	}
	const rec = asRecord(raw);
	if (rec) {
		return Object.entries(rec).map(([key, val]) => {
			const pages = asStringArray(val);
			return {
				value: key,
				detail:
					pages.length > 0
						? `on ${pages.slice(0, 4).join(', ')}${pages.length > 4 ? ` (+${pages.length - 4} more)` : ''}`
						: typeof val === 'string' || typeof val === 'number'
							? String(val)
							: null
			};
		});
	}
	return [];
}

export function ContentSeoEvidence({
	issue,
	data
}: {
	issue: IssueDetail;
	data: Record<string, unknown>;
}) {
	const editorialWordCount = asNumber(data.editorialWordCount);
	const totalWordCount = asNumber(data.totalWordCount);
	const minRecommendedWords = asNumber(data.minRecommendedWords);

	const maxSimilarityPct = asNumber(data.maxSimilarityPct);
	const similarPages: SimilarPageEntry[] = Array.isArray(data.similarPages)
		? data.similarPages.flatMap((entry) => {
				if (typeof entry === 'string' && entry.trim()) {
					return [{ url: entry.trim(), similarityPct: null }];
				}
				const rec = asRecord(entry);
				if (!rec) return [];
				const url = asString(rec.url ?? rec.pageUrl);
				if (!url) return [];
				return [
					{
						url,
						similarityPct: asNumber(rec.similarityPct ?? rec.similarity)
					}
				];
			})
		: [];

	const primaryKeywordStems = asStringArray(data.primaryKeywordStems);
	const sharedKeywordStems = asStringArray(data.sharedKeywordStems);
	const competingPages: CompetingPageEntry[] = Array.isArray(data.competingPages)
		? data.competingPages.flatMap((entry) => {
				if (typeof entry === 'string' && entry.trim()) {
					return [{ url: entry.trim(), overlapPct: null, title: null }];
				}
				const rec = asRecord(entry);
				if (!rec) return [];
				const url = asString(rec.url ?? rec.pageUrl);
				if (!url) return [];
				return [
					{
						url,
						overlapPct: asNumber(rec.overlapPct ?? rec.overlap),
						title: asString(rec.title)
					}
				];
			})
		: [];

	const crawlDepth = asNumber(data.crawlDepth);
	const maxRecommendedDepth = asNumber(data.maxRecommendedDepth);
	const shortestPath = asStringArray(data.shortestPath);

	const incomingContextualLinks = asNumber(data.incomingContextualLinks);
	const incomingChromeLinks = asNumber(data.incomingChromeLinks);
	const commercialSignal = formatCommercialSignal(data.commercialSignal);

	const flaggedImages: FlaggedImageEntry[] = Array.isArray(data.flaggedImages)
		? data.flaggedImages.flatMap((entry) => {
				const rec = asRecord(entry);
				if (!rec) return [];
				const src = asString(rec.src ?? rec.url);
				if (!src) return [];
				return [
					{
						src,
						byteWeight: asNumber(rec.byteWeight ?? rec.bytes ?? rec.sizeBytes),
						naturalWidth: asNumber(rec.naturalWidth),
						naturalHeight: asNumber(rec.naturalHeight),
						displayWidth: asNumber(rec.displayWidth),
						displayHeight: asNumber(rec.displayHeight),
						reasons: asStringArray(rec.reasons ?? rec.reason)
					}
				];
			})
		: [];

	const missingTrustSignals = Array.isArray(data.missingTrustSignals)
		? data.missingTrustSignals.flatMap((entry) => {
				if (typeof entry === 'string' && entry.trim()) return [entry.trim()];
				const rec = asRecord(entry);
				if (!rec) return [];
				const label = asString(rec.signal ?? rec.label ?? rec.name);
				return label ? [label] : [];
			})
		: asStringArray(data.missingTrustSignals);
	const phoneDiscrepancies = parseDiscrepancyEntries(data.phoneDiscrepancies);
	const emailDiscrepancies = parseDiscrepancyEntries(data.emailDiscrepancies);

	const hasWordMeter = editorialWordCount !== null && minRecommendedWords !== null;
	const hasFallbackWordKv =
		!hasWordMeter &&
		(editorialWordCount !== null || totalWordCount !== null || minRecommendedWords !== null);
	const hasLinkGraphKv =
		crawlDepth !== null ||
		incomingContextualLinks !== null ||
		incomingChromeLinks !== null ||
		commercialSignal !== null;

	const hasAny =
		hasWordMeter ||
		hasFallbackWordKv ||
		maxSimilarityPct !== null ||
		similarPages.length > 0 ||
		primaryKeywordStems.length > 0 ||
		sharedKeywordStems.length > 0 ||
		competingPages.length > 0 ||
		hasLinkGraphKv ||
		shortestPath.length > 0 ||
		flaggedImages.length > 0 ||
		missingTrustSignals.length > 0 ||
		phoneDiscrepancies.length > 0 ||
		emailDiscrepancies.length > 0;

	if (!hasAny) return null;

	const wordCeiling =
		editorialWordCount !== null && minRecommendedWords !== null
			? Math.max(minRecommendedWords, editorialWordCount, 1)
			: 100;
	const wordPercent =
		editorialWordCount !== null
			? Math.min(100, Math.round((editorialWordCount / wordCeiling) * 100))
			: 0;
	const wordsPass =
		editorialWordCount !== null &&
		minRecommendedWords !== null &&
		editorialWordCount >= minRecommendedWords;
	const originScoped = isOriginScopedIssue(issue);

	return (
		<section className="evcard" aria-label="Content & link graph SEO evidence">
			<h3 className="imodal__pane-h">
				Content &amp; link graph evidence{originScoped ? ' (site-wide)' : ''}
			</h3>

			{hasWordMeter && editorialWordCount !== null && minRecommendedWords !== null && (
				<div className="evcard__meter-block">
					<div className="evcard__meter-head">
						<span>
							Editorial words:{' '}
							<strong className="num">{editorialWordCount.toLocaleString()}</strong>
							{totalWordCount !== null && (
								<span className="muted num"> ({totalWordCount.toLocaleString()} total words)</span>
							)}
						</span>
						<span className="muted num">
							Min recommended: {minRecommendedWords.toLocaleString()} words
						</span>
					</div>
					<div
						className="evcard__meter"
						role="meter"
						aria-label="Editorial word depth"
						aria-valuenow={editorialWordCount}
						aria-valuemin={0}
						aria-valuemax={wordCeiling}
					>
						<span
							className={`evcard__meter-fill ${wordsPass ? 'evcard__meter-fill--ok' : 'evcard__meter-fill--warn'}`}
							style={{ width: `${Math.max(4, wordPercent)}%` }}
						/>
					</div>
				</div>
			)}

			{(hasFallbackWordKv || hasLinkGraphKv) && (
				<dl className="evcard__kv">
					{hasFallbackWordKv && editorialWordCount !== null && (
						<div className="evcard__kv-row">
							<dt>Editorial words</dt>
							<dd className="num">{editorialWordCount.toLocaleString()}</dd>
						</div>
					)}
					{hasFallbackWordKv && totalWordCount !== null && (
						<div className="evcard__kv-row">
							<dt>Total words</dt>
							<dd className="num">{totalWordCount.toLocaleString()}</dd>
						</div>
					)}
					{hasFallbackWordKv && minRecommendedWords !== null && (
						<div className="evcard__kv-row">
							<dt>Min recommended words</dt>
							<dd className="num">{minRecommendedWords.toLocaleString()}</dd>
						</div>
					)}
					{crawlDepth !== null && (
						<div className="evcard__kv-row">
							<dt>Crawl depth</dt>
							<dd className="num">
								{crawlDepth} {crawlDepth === 1 ? 'click' : 'clicks'}
								{maxRecommendedDepth !== null && (
									<span className="muted"> (max recommended: {maxRecommendedDepth})</span>
								)}
							</dd>
						</div>
					)}
					{incomingContextualLinks !== null && (
						<div className="evcard__kv-row">
							<dt>Contextual inbound links</dt>
							<dd className="num">{incomingContextualLinks.toLocaleString()}</dd>
						</div>
					)}
					{incomingChromeLinks !== null && (
						<div className="evcard__kv-row">
							<dt>Chrome / nav inbound links</dt>
							<dd className="num">{incomingChromeLinks.toLocaleString()}</dd>
						</div>
					)}
					{commercialSignal !== null && (
						<div className="evcard__kv-row">
							<dt>Commercial signal</dt>
							<dd className="mono">{commercialSignal}</dd>
						</div>
					)}
				</dl>
			)}

			{shortestPath.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Shortest internal crawl path</span>
					<div className="evcard__chain" aria-label="Shortest crawl path">
						{shortestPath.map((hop, idx) => (
							<span key={`${idx}-${hop}`} className="evcard__hop">
								{idx > 0 && (
									<span className="evcard__hop-arrow" aria-hidden="true">
										→
									</span>
								)}
								<code className="mono">{hop}</code>
							</span>
						))}
					</div>
				</div>
			)}

			{(maxSimilarityPct !== null || similarPages.length > 0) && (
				<div className="evcard__group">
					<span className="evcard__label">
						Near-duplicate pages
						{similarPages.length > 0 ? ` (${similarPages.length})` : ''}
						{maxSimilarityPct !== null ? ` · Max similarity ${Math.round(maxSimilarityPct)}%` : ''}
					</span>
					{similarPages.length > 0 && (
						<ul className="evcard__links">
							{similarPages.slice(0, 15).map((entry, idx) => (
								<li key={`${idx}-${entry.url}`} className="evcard__link-item">
									<div className="evcard__link-head">
										{entry.similarityPct !== null && (
											<span className="seopill seopill--warn mono num">
												{Math.round(entry.similarityPct)}% similar
											</span>
										)}
										<code className="evcard__link-url mono">{entry.url}</code>
									</div>
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{(primaryKeywordStems.length > 0 || sharedKeywordStems.length > 0) && (
				<div className="evcard__group">
					<span className="evcard__label">Keyword stems</span>
					<div className="seocard__pills">
						{sharedKeywordStems.map((stem) => (
							<span key={`shared-${stem}`} className="seopill seopill--warn mono">
								Shared stem: {stem}
							</span>
						))}
						{primaryKeywordStems.map((stem) => (
							<span key={`primary-${stem}`} className="seopill mono">
								Primary stem: {stem}
							</span>
						))}
					</div>
				</div>
			)}

			{competingPages.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Competing pages ({competingPages.length})</span>
					<ul className="evcard__links">
						{competingPages.slice(0, 15).map((entry, idx) => (
							<li key={`${idx}-${entry.url}`} className="evcard__link-item">
								<div className="evcard__link-head">
									{entry.overlapPct !== null && (
										<span className="seopill seopill--warn mono num">
											{Math.round(entry.overlapPct)}% overlap
										</span>
									)}
									<code className="evcard__link-url mono">{entry.url}</code>
								</div>
								{entry.title && <p className="evcard__link-detail muted">{entry.title}</p>}
							</li>
						))}
					</ul>
				</div>
			)}

			{flaggedImages.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Flagged images ({flaggedImages.length})</span>
					<ul className="evcard__links">
						{flaggedImages.slice(0, 15).map((img, idx) => (
							<li key={`${idx}-${img.src}`} className="evcard__link-item">
								<div className="evcard__link-head">
									{img.byteWeight !== null && (
										<span className="seopill seopill--warn mono num">
											{formatByteWeight(img.byteWeight)}
										</span>
									)}
									{img.naturalWidth !== null && img.naturalHeight !== null && (
										<span className="seopill mono num">
											{Math.round(img.naturalWidth)}×{Math.round(img.naturalHeight)} natural
										</span>
									)}
									{img.displayWidth !== null && img.displayHeight !== null && (
										<span className="seopill mono num">
											{Math.round(img.displayWidth)}×{Math.round(img.displayHeight)} displayed
										</span>
									)}
									<code className="evcard__link-url mono">{img.src}</code>
								</div>
								{img.reasons.length > 0 && (
									<p className="evcard__link-detail muted">{img.reasons.join(' · ')}</p>
								)}
							</li>
						))}
					</ul>
				</div>
			)}

			{missingTrustSignals.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Missing E-E-A-T trust signals ({missingTrustSignals.length})
					</span>
					<div className="seocard__pills">
						{missingTrustSignals.map((signal) => (
							<span key={signal} className="seopill seopill--warn mono">
								{/^missing\b/i.test(signal) ? signal : `Missing ${signal}`}
							</span>
						))}
					</div>
				</div>
			)}

			{phoneDiscrepancies.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Sitewide phone discrepancies ({phoneDiscrepancies.length})
					</span>
					<ul className="evcard__list mono">
						{phoneDiscrepancies.map((item, idx) => (
							<li key={`${idx}-${item.value}`}>
								<code>{item.value}</code>
								{item.detail && <span className="muted"> ({item.detail})</span>}
							</li>
						))}
					</ul>
				</div>
			)}

			{emailDiscrepancies.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Sitewide email discrepancies ({emailDiscrepancies.length})
					</span>
					<ul className="evcard__list mono">
						{emailDiscrepancies.map((item, idx) => (
							<li key={`${idx}-${item.value}`}>
								<code>{item.value}</code>
								{item.detail && <span className="muted"> ({item.detail})</span>}
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
