import type { ReactNode } from 'react';

import {
	computeCategoryScores,
	formatScannerStatus,
	getScannerStatusTone,
	scannerLabel,
	scoreBandFor,
	severityCounts,
	shownSiteScore,
	type ScoreModel
} from '../../lib/report';
import type { DomainCategory, UnifiedReport } from '../../lib/types/unified-report';
import { ScoreExplainer } from './ScoreExplainer';

interface Props {
	report: UnifiedReport;
	/** explainScore of the report as stored; with it the score says what lowers it. */
	scoreModel?: ScoreModel | null | undefined;
	/** Scanner names become filters for the findings list. */
	onSelectScanner?: ((scannerId: string) => void) | undefined;
	/** Area names become filters for the findings list. */
	onSelectDomain?: ((domain: DomainCategory) => void) | undefined;
}

function scannerSeverityTone(
	scanner: UnifiedReport['scanners'][number],
	issueCount: number
): 'success' | 'warning' | 'danger' {
	if (issueCount === 0) return 'success';
	const worst = severityCounts(scanner.severity)[0]?.severity;
	return worst === 'critical' || worst === 'serious' ? 'danger' : 'warning';
}

/** A row's name: a filter where there is a list to filter, plain text otherwise. */
function RowName({
	onSelect,
	title,
	children
}: {
	onSelect?: (() => void) | undefined;
	title: string;
	children: ReactNode;
}) {
	return onSelect ? (
		<button type="button" className="rbreak__name" onClick={onSelect} title={title}>
			{children}
		</button>
	) : (
		<span className="rbreak__name">{children}</span>
	);
}

/* Where the site score comes from: the score of each area, what each scanner
   reported, and how the two add up. */
export function ReportBreakdown({ report, scoreModel, onSelectScanner, onSelectDomain }: Props) {
	const categoryScores = computeCategoryScores(report);

	return (
		<>
			{categoryScores.length > 0 && (
				<section className="rbreak" role="group" aria-label="Domain sub-scores">
					<h2>Scores by area</h2>
					<table className="table">
						<thead>
							<tr>
								<th scope="col">Area</th>
								<th scope="col" className="table__num">
									Findings
								</th>
								<th scope="col" className="table__num">
									Score
								</th>
							</tr>
						</thead>
						<tbody>
							{categoryScores.map((item) => (
								<tr key={item.category}>
									<th scope="row">
										<RowName
											onSelect={onSelectDomain && (() => onSelectDomain(item.category))}
											title={`Filter findings by ${item.label}`}
										>
											{item.label}
										</RowName>
									</th>
									<td className="table__num">{item.issueCount.toLocaleString()}</td>
									<td className="table__num">
										<b>{item.score}</b>{' '}
										<span
											className="rbreak__grade"
											data-tone={scoreBandFor(item.score)?.tone ?? 'watch'}
										>
											{item.scoreGrade}
										</span>
									</td>
								</tr>
							))}
						</tbody>
					</table>
					{shownSiteScore(report) !== null && (
						<ScoreExplainer
							model={scoreModel}
							scanners={report.scanners}
							excludesExpected={report.assessment?.score !== undefined}
						/>
					)}
				</section>
			)}

			{report.scanners.length > 0 && (
				<section className="rbreak" role="group" aria-label="Scanners">
					<h2>Scanners</h2>
					<table className="table">
						<thead>
							<tr>
								<th scope="col">Scanner</th>
								<th scope="col" className="table__num">
									Findings
								</th>
							</tr>
						</thead>
						<tbody>
							{report.scanners.map((scanner) => {
								const issueCount =
									scanner.issueCount ?? report.summary.byScanner?.[scanner.id] ?? 0;
								const failed = scanner.status === 'failed' || !!scanner.error;
								const name = scannerLabel(scanner.id, scanner.name);
								return (
									<tr key={scanner.id}>
										<th scope="row">
											<span
												className="rbreak__led"
												data-tone={
													failed
														? getScannerStatusTone(scanner.status)
														: scannerSeverityTone(scanner, issueCount)
												}
												aria-hidden="true"
											/>
											<RowName
												onSelect={onSelectScanner && (() => onSelectScanner(scanner.id))}
												title={
													failed
														? scanner.error || 'Scanner failed'
														: `${formatScannerStatus(scanner.status)} · filter findings by ${name}`
												}
											>
												{name}
											</RowName>
										</th>
										<td className={failed ? 'table__num rbreak__failed' : 'table__num'}>
											{failed ? formatScannerStatus(scanner.status) : issueCount.toLocaleString()}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</section>
			)}
		</>
	);
}
