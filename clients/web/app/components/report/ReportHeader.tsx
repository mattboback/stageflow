import type { ProjectDiff } from '../../lib/projects';
import type { UnifiedReport } from '../../lib/types/unified-report';
import { Delta } from '../Delta';
import { Gauge } from '../Gauge';
import { Pill } from '../Pill';
import {
	getPassedRulesCount,
	groupIssuesByRule,
	incompleteScanners,
	scannerLabel,
	scoreBandFor,
	severityCounts,
	shownSiteScore
} from '../../lib/report';
import { SeverityBar, SeverityLegend } from './SeverityBar';
import { safeHttpUrl } from '../../lib/url';

/** A break opportunity before each dot, so a long host wraps between labels, not mid-word. */
function breakableHost(host: string) {
	return host
		.split('.')
		.flatMap((label, index) => (index === 0 ? [label] : [<wbr key={index} />, `.${label}`]));
}

interface Props {
	sourceUrlMode?: 'link' | 'label';
	report: UnifiedReport;
	/** A baseline comparison: the dial marks the baseline score and the change. */
	comparison?: ProjectDiff | null | undefined;
	/** How long this copy of the run lasts, when that is worth knowing. */
	note?: string | null | undefined;
	/** Severity legend entries become filters for the findings list. */
	onReviewSeverity?: ((severity: string) => void) | undefined;
}

function formatDuration(ms: number | undefined): string | null {
	if (typeof ms !== 'number' || ms <= 0) return null;
	const totalSeconds = Math.round(ms / 1000);
	const m = Math.floor(totalSeconds / 60);
	const s = totalSeconds % 60;
	return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function formatScannedAt(iso: string | undefined): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return null;
	return date.toLocaleString('en-US', {
		timeZone: 'UTC',
		month: 'short',
		day: 'numeric',
		year: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		timeZoneName: 'short'
	});
}

/*
 * Which run this is and how it did, in about 120px: the tabs follow directly.
 * The scores behind the number live in the Overview tab (ReportBreakdown).
 */
export function ReportHeader({
	sourceUrlMode = 'link',
	report,
	comparison,
	note,
	onReviewSeverity
}: Props) {
	const shownScore = shownSiteScore(report);
	const band = scoreBandFor(shownScore);
	const passedRulesCount = getPassedRulesCount(report);
	const counts = severityCounts(report.summary.bySeverity);
	const total = report.summary.totalIssues ?? 0;
	const ruleGroups = groupIssuesByRule(report.issues).length;
	const pagesScanned = report.summary.pagesScanned;
	const scannedAt = formatScannedAt(report.meta.completedAt ?? report.meta.scannedAt);
	const duration = formatDuration(report.meta.durationMs);
	const baseUrl = (() => {
		if (report.meta.baseUrl) return report.meta.baseUrl;
		const firstPage = report.pages[0]?.url;
		if (!firstPage) return undefined;
		try {
			return new URL(firstPage).origin;
		} catch {
			return firstPage;
		}
	})();
	const host = (() => {
		if (!baseUrl) return null;
		try {
			return new URL(baseUrl).host;
		} catch {
			return baseUrl;
		}
	})();

	const safeBaseUrl = safeHttpUrl(baseUrl);
	const grade = report.assessment?.scoreGrade ?? report.summary.scoreGrade ?? band?.label ?? null;
	const missing = incompleteScanners(report.scanners).map((id) =>
		scannerLabel(id, report.scanners.find((scanner) => scanner.id === id)?.name)
	);
	// The diff compares summary scores. Mark the baseline only when the
	// current side is the number on the dial, so the two can't disagree.
	const baselineScore =
		shownScore !== null && comparison?.current.score === shownScore
			? comparison.baseline.score
			: undefined;

	return (
		<header className="rhead">
			<div className="rhead__score">
				{shownScore !== null && (
					<div className="rhead__dial">
						<Gauge
							value={shownScore}
							// The ring only has room for the grade; its name says what it scores.
							caption={grade ? `Grade ${grade}` : 'Score'}
							label={grade ? `${grade} · Site score` : 'Site score'}
							size={84}
							valFontSize="1.5rem"
							baseline={baselineScore}
						/>
					</div>
				)}
				<div className="rhead__score-meta">
					<h1>{host ? breakableHost(host) : 'Scan report'}</h1>
					{baseUrl &&
						(sourceUrlMode === 'label' ? (
							<span className="rhead__url">Example site · {baseUrl}</span>
						) : safeBaseUrl ? (
							<a
								className="rhead__url"
								href={safeBaseUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								{baseUrl} ↗
							</a>
						) : (
							<span className="rhead__url">{baseUrl}</span>
						))}
					<div className="rhead__meta">
						{missing.length > 0 ? (
							<Pill variant="error">Partial</Pill>
						) : (
							<Pill variant="done">Completed</Pill>
						)}
						{report.meta.scanContext?.purpose === 'verification' && (
							<Pill variant="error">Targeted verification</Pill>
						)}
						{baselineScore !== undefined && shownScore !== null && (
							// The dial's accessible name already carries the change.
							<span className="rhead__delta" aria-hidden="true">
								<Delta value={shownScore - baselineScore} /> vs {baselineScore}
							</span>
						)}
						{report.meta.profile && (
							<span>
								{report.meta.profile === 'staging' ? 'Staging profile' : 'Production profile'}
							</span>
						)}
						{passedRulesCount > 0 && (
							<span className="num">{passedRulesCount.toLocaleString()} checks passed</span>
						)}
						{(scannedAt || duration || report.meta.jobId) && (
							<details className="rhead__details">
								<summary>Run details</summary>
								<span className="rhead__details-body">
									{[scannedAt, duration].filter(Boolean).join(' · ')}
									{report.meta.jobId && (
										<>
											{scannedAt || duration ? ' · ' : ''}
											<span className="rhead__jobid mono">job {report.meta.jobId}</span>
										</>
									)}
								</span>
							</details>
						)}
					</div>
					{note && <p className="rhead__note">{note}</p>}
					{missing.length > 0 && (
						<p className="rhead__note" role="status">
							{missing.join(', ')} did not finish, so {missing.length === 1 ? 'its' : 'their'}{' '}
							findings are missing and no site score is given.
						</p>
					)}
				</div>
			</div>
			<div className="rhead__totals" role="group" aria-label="Scan totals">
				<div className="rhead__totals-grid">
					<p className="rhead__total">
						<span className="rhead__total-val num">{ruleGroups.toLocaleString()}</span>{' '}
						{ruleGroups === 1 ? 'rule group failed' : 'rule groups failed'}
					</p>
					<p className="rhead__total">
						<span className="rhead__total-val num">{total.toLocaleString()}</span>{' '}
						{total === 1 ? 'occurrence' : 'occurrences'}
					</p>
				</div>
				<p className="rhead__total-sub">
					{pagesScanned.toLocaleString()} {pagesScanned === 1 ? 'page' : 'pages'} scanned ·{' '}
					{total > 0
						? `${report.summary.pagesWithIssues.toLocaleString()} with findings`
						: missing.length > 0
							? 'coverage incomplete'
							: 'nothing to fix'}
				</p>
				{counts.length > 0 && (
					<>
						<SeverityBar counts={counts} size="lg" />
						<SeverityLegend
							counts={counts}
							onSelect={onReviewSeverity}
							selectTitle={(severity) => `View ${severity} findings`}
						/>
					</>
				)}
			</div>
		</header>
	);
}
