import type { PageCoreWebVitals, PageSummary } from '../../lib/types/unified-report';

type VitalRating = 'good' | 'needs-improvement' | 'poor';

interface VitalSpec {
	key: keyof Pick<PageCoreWebVitals, 'lcpMs' | 'cls' | 'tbtMs' | 'fcpMs' | 'ttfbMs'>;
	acronym: string;
	name: string;
	goodMax: number;
	needsImprovementMax: number;
	targetLabel: string;
	format: (value: number) => string;
}

function formatSecondsOrMs(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const seconds = (ms / 1000).toFixed(2).replace(/\.?0+$/, '');
	return `${seconds} s`;
}

function formatMilliseconds(ms: number): string {
	return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

function formatCls(cls: number): string {
	if (cls > 0 && cls < 0.01) return cls.toFixed(3);
	return cls.toFixed(2);
}

const VITAL_SPECS: readonly VitalSpec[] = [
	{
		key: 'lcpMs',
		acronym: 'LCP',
		name: 'Largest Contentful Paint',
		goodMax: 2500,
		needsImprovementMax: 4000,
		targetLabel: 'Good ≤ 2.5 s',
		format: formatSecondsOrMs
	},
	{
		key: 'cls',
		acronym: 'CLS',
		name: 'Cumulative Layout Shift',
		goodMax: 0.1,
		needsImprovementMax: 0.25,
		targetLabel: 'Good ≤ 0.10',
		format: formatCls
	},
	{
		key: 'tbtMs',
		acronym: 'TBT',
		name: 'Total Blocking Time',
		goodMax: 200,
		needsImprovementMax: 600,
		targetLabel: 'Good ≤ 200 ms',
		format: formatMilliseconds
	},
	{
		key: 'fcpMs',
		acronym: 'FCP',
		name: 'First Contentful Paint',
		goodMax: 1800,
		needsImprovementMax: 3000,
		targetLabel: 'Good ≤ 1.8 s',
		format: formatSecondsOrMs
	},
	{
		key: 'ttfbMs',
		acronym: 'TTFB',
		name: 'Time to First Byte',
		goodMax: 800,
		needsImprovementMax: 1800,
		targetLabel: 'Good ≤ 800 ms',
		format: formatMilliseconds
	}
];

function rateVital(value: number, spec: VitalSpec): VitalRating {
	if (value <= spec.goodMax) return 'good';
	if (value <= spec.needsImprovementMax) return 'needs-improvement';
	return 'poor';
}

const RATING_LABELS: Record<VitalRating, string> = {
	good: 'Good',
	'needs-improvement': 'Needs Improvement',
	poor: 'Poor'
};

function isValidMetric(value: number | undefined): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function aggregateCoreWebVitals(
	pages: readonly PageSummary[]
): { vitals: PageCoreWebVitals; pageCount: number } | null {
	let pageCount = 0;
	const worst: PageCoreWebVitals = {};

	for (const page of pages) {
		const cwv = page.coreWebVitals;
		if (!cwv) continue;
		let hasMetric = false;
		for (const spec of VITAL_SPECS) {
			const val = cwv[spec.key];
			if (!isValidMetric(val)) continue;
			hasMetric = true;
			const current = worst[spec.key];
			if (current === undefined || val > current) {
				worst[spec.key] = val;
			}
		}
		if (hasMetric) pageCount += 1;
	}

	return pageCount > 0 ? { vitals: worst, pageCount } : null;
}

interface Props {
	vitals?: PageCoreWebVitals | undefined;
	pages?: readonly PageSummary[] | undefined;
	heading?: string;
	headingId?: string;
	headingLevel?: 'h2' | 'h3';
	caption?: string;
}

export function CoreWebVitalsStrip({
	vitals,
	pages,
	heading = 'Core Web Vitals',
	headingId,
	headingLevel = 'h3',
	caption
}: Props) {
	const aggregated = !vitals && pages ? aggregateCoreWebVitals(pages) : null;
	const resolvedVitals = vitals ?? aggregated?.vitals;
	if (!resolvedVitals) return null;

	const resolvedCaption =
		caption ??
		(aggregated
			? aggregated.pageCount > 1
				? `Worst-page lab metrics across ${aggregated.pageCount} scanned pages`
				: 'Lighthouse lab metrics'
			: undefined);

	const items = VITAL_SPECS.flatMap((spec) => {
		const raw = resolvedVitals[spec.key];
		if (!isValidMetric(raw)) return [];
		const rating = rateVital(raw, spec);
		return [
			{
				spec,
				raw,
				formatted: spec.format(raw),
				rating,
				ratingLabel: RATING_LABELS[rating]
			}
		];
	});

	if (items.length === 0) return null;

	const HeadingTag = headingLevel;

	return (
		<div className="cwv">
			<div className="cwv__head">
				<HeadingTag id={headingId} className="cwv__heading">
					{heading}
				</HeadingTag>
				{resolvedCaption && <p className="cwv__sub">{resolvedCaption}</p>}
			</div>
			<ul className="cwv__grid" aria-label="Core Web Vitals metrics">
				{items.map(({ spec, formatted, rating, ratingLabel }) => (
					<li key={spec.key} className="cwv__card" data-rating={rating}>
						<div className="cwv__top">
							<span className="cwv__acronym">{spec.acronym}</span>
							<span className={`cwv__badge cwv__badge--${rating}`}>{ratingLabel}</span>
						</div>
						<p className="cwv__val num">{formatted}</p>
						<div className="cwv__meta">
							<span className="cwv__name">{spec.name}</span>
							<span className="cwv__target num">{spec.targetLabel}</span>
						</div>
					</li>
				))}
			</ul>
		</div>
	);
}
