import type { IssueDetail } from '../../../lib/types/unified-report';
import { EvidenceField } from '../EvidenceCode';
import { asStringArray } from './parse';

export function SeoScannerEvidence({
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
