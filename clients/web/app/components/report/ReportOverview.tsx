import type { ReactNode } from 'react';

import { incompleteScanners, type ScoreModel } from '../../lib/report';
import type { ScreenshotArtifact } from '../../lib/types/scan';
import type { DomainCategory, IssueDetail, UnifiedReport } from '../../lib/types/unified-report';
import { AllClearBanner } from './AllClearBanner';
import { FixTheseFirst } from './FixTheseFirst';
import { LighthouseSummary } from './LighthouseSummary';
import { ReportBreakdown } from './ReportBreakdown';

export type TriageKind = 'actionable' | 'needs-review' | 'expected';

interface Props {
	report: UnifiedReport;
	screenshots: ScreenshotArtifact[];
	scoreModel: ScoreModel | null;
	/** What changed since the baseline, or null without one. */
	comparisonPanel: ReactNode;
	newIssueIds: ReadonlySet<string>;
	/** Findings that belong to the SEO tab's own review, left out of the fix list. */
	excludedIds: ReadonlySet<string>;
	/** Findings that need a person, worst first, and how far along they are. */
	reviewProgress: { reviewed: number; total: number; pending: number };
	nextReviewIssue: IssueDetail | null;
	/** Whether this run can still be saved, which is what a clean one offers. */
	canSave: boolean;
	onIssueSelect: (issue: IssueDetail) => void;
	onSelectScanner: (scannerId: string) => void;
	onSelectDomain: (domain: DomainCategory) => void;
	onSelectTriage: (kind: TriageKind) => void;
}

/*
 * The landing tab: what changed, what to fix first and what still needs a
 * person, with the numbers behind the score beside them.
 */
export function ReportOverview({
	report,
	screenshots,
	scoreModel,
	comparisonPanel,
	newIssueIds,
	excludedIds,
	reviewProgress,
	nextReviewIssue,
	canSave,
	onIssueSelect,
	onSelectScanner,
	onSelectDomain,
	onSelectTriage
}: Props) {
	const { assessment } = report;
	const dispositionOf = (issue: IssueDetail) => assessment?.dispositionByIssue[issue.id];
	const { reviewed, total, pending } = reviewProgress;
	const hasLighthouse =
		(report.summary.lighthouseCategories?.length ?? 0) > 0 ||
		report.pages.some((page) => Boolean(page.coreWebVitals));

	return (
		<div className="roverview">
			<div className="roverview__grid">
				<div className="roverview__main">
					{report.summary.totalIssues === 0 && incompleteScanners(report.scanners).length === 0 && (
						<AllClearBanner report={report} canSave={canSave} />
					)}
					{comparisonPanel}
					<FixTheseFirst
						issues={report.issues.filter(
							(issue) => dispositionOf(issue) !== 'expected' && !excludedIds.has(issue.id)
						)}
						newIssueIds={newIssueIds}
						scoreModel={scoreModel}
						pages={report.pages}
						screenshots={screenshots}
						onIssueSelect={onIssueSelect}
					/>
				</div>

				<div className="roverview__side">
					{total > 0 && (
						<section className="rnext" aria-label="Human review">
							<p className="rnext__count">
								{pending === 0
									? `All ${total} findings reviewed`
									: reviewed > 0
										? `${pending} of ${total} findings still need review`
										: `${total} findings need review`}
							</p>
							<p className="rnext__sub">
								A scanner could not decide these. Evidence and decision tools open in place.
							</p>
							<span
								className="rnext__bar"
								role="progressbar"
								aria-valuenow={reviewed}
								aria-valuemin={0}
								aria-valuemax={total}
								aria-label="Human review progress"
							>
								<i style={{ transform: `scaleX(${reviewed / total})` }} />
							</span>
							{nextReviewIssue && pending > 0 && (
								<button
									type="button"
									className="btn btn--ghost btn--sm"
									onClick={() => onIssueSelect(nextReviewIssue)}
								>
									{reviewed > 0 ? 'Continue review' : 'Review human checks'}{' '}
									<span className="ar" aria-hidden="true">
										→
									</span>
								</button>
							)}
						</section>
					)}
					{assessment && assessment.expected + assessment.needsReview > 0 && (
						<section className="rbreak" role="group" aria-label="Triage breakdown">
							<h2>Triage</h2>
							<ul className="rtriage">
								{(
									[
										['actionable', 'Actionable', assessment.actionable],
										['needs-review', 'Need human review', assessment.needsReview],
										['expected', 'Expected / ignored', assessment.expected]
									] as const
								).map(([kind, label, count]) => (
									<li key={kind}>
										<button
											type="button"
											className="rbreak__name"
											onClick={() => onSelectTriage(kind)}
										>
											{label}
										</button>
										<span className="num">{count}</span>
									</li>
								))}
							</ul>
						</section>
					)}
					{assessment && assessment.expected > 0 && (
						<section className="rbreak" aria-labelledby="expected-heading">
							<h2 id="expected-heading">Expected on staging ({assessment.expected})</h2>
							<p className="rbreak__text">
								These pages intentionally block indexing. Check their robots directives again before
								production. The raw observations stay in Findings.
							</p>
							<button
								className="btn btn--ghost btn--sm"
								type="button"
								onClick={() => {
									const issue = report.issues.find((item) => dispositionOf(item) === 'expected');
									if (issue) onIssueSelect(issue);
								}}
							>
								Inspect indexing evidence
							</button>
						</section>
					)}
					<ReportBreakdown
						report={report}
						scoreModel={scoreModel}
						onSelectScanner={onSelectScanner}
						onSelectDomain={onSelectDomain}
					/>
				</div>
			</div>

			{hasLighthouse && (
				<LighthouseSummary
					categories={report.summary.lighthouseCategories ?? []}
					pages={report.pages}
				/>
			)}
		</div>
	);
}
