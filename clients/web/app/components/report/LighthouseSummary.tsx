import type {
	LighthouseCategorySummary,
	PageCoreWebVitals,
	PageSummary
} from '../../lib/types/unified-report';
import { scoreBandFor } from '../../lib/report';
import { Gauge } from '../Gauge';
import { CoreWebVitalsStrip } from './CoreWebVitalsStrip';

interface Props {
	categories: LighthouseCategorySummary[];
	pages?: PageSummary[];
}

const VITAL_KEYS: readonly (keyof PageCoreWebVitals)[] = [
	'lcpMs',
	'cls',
	'tbtMs',
	'fcpMs',
	'ttfbMs'
];

function hasAnyCoreWebVitals(pages: readonly PageSummary[] | undefined): boolean {
	if (!pages) return false;
	return pages.some((page) => {
		const cwv = page.coreWebVitals;
		if (!cwv) return false;
		return VITAL_KEYS.some((key) => {
			const val = cwv[key];
			return typeof val === 'number' && Number.isFinite(val) && val >= 0;
		});
	});
}

const CATEGORY_LABELS: Record<string, string> = {
	performance: 'Performance',
	accessibility: 'Accessibility',
	'best-practices': 'Best Practices',
	seo: 'SEO',
	pwa: 'PWA'
};

/*
 * Lighthouse's category scores sat beside the site score and contradicted it
 * (93 / 99 / 98 next to an F). The caption says why: they grade Lighthouse's
 * own audits, while the site score counts every scanner.
 */
export function LighthouseSummary({ categories, pages }: Props) {
	const hasCategories = Boolean(categories && categories.length > 0);
	const hasVitals = hasAnyCoreWebVitals(pages);

	if (!hasCategories && !hasVitals) {
		return <p className="lh__empty">No Lighthouse averages were collected.</p>;
	}

	return (
		<section className="lh" aria-labelledby="lh-heading">
			{hasCategories ? (
				<>
					<h2 id="lh-heading">Lighthouse averages</h2>
					<p className="lh__caption">
						Lighthouse’s own audits only; the site score also counts axe, security headers, links
						and SEO checks.
					</p>
					<ul className="lh__grid">
						{categories.map((cat) => {
							const raw = cat.avgScore;
							// The contract carries Lighthouse's native 0–1 score; bands are 0–100.
							const score = typeof raw === 'number' ? Math.round(raw * 100) : null;
							const band = scoreBandFor(score);
							const label = CATEGORY_LABELS[cat.id] ?? cat.title ?? cat.id;
							return (
								<li key={cat.id} className="lh__cell" data-tone={band?.tone ?? 'none'}>
									{score !== null ? (
										<Gauge
											value={score}
											caption=""
											size={76}
											valFontSize="1.25rem"
											ariaLabel={`${label} ${score} of 100${band ? `, ${band.label}` : ''}`}
										/>
									) : (
										<p className="lh__cell-score">—</p>
									)}
									<p className="lh__cell-lab">{label}</p>
									{band ? <p className="lh__cell-band">{band.label}</p> : null}
								</li>
							);
						})}
					</ul>
					{hasVitals && (
						<div className="lh__vitals">
							<CoreWebVitalsStrip pages={pages} heading="Core Web Vitals" headingLevel="h3" />
						</div>
					)}
				</>
			) : (
				<CoreWebVitalsStrip
					pages={pages}
					heading="Core Web Vitals"
					headingId="lh-heading"
					headingLevel="h2"
				/>
			)}
		</section>
	);
}
