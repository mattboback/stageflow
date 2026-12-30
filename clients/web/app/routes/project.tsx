import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, type MetaFunction } from 'react-router';
import { Download, MoreHorizontal, Play, SlidersHorizontal, Upload } from 'lucide-react';
import { AppShell } from '../components/AppShell';
import { ActionMenu } from '../components/ActionMenu';
import { Delta } from '../components/Delta';
import { Pill } from '../components/Pill';
import { ScoreHistory } from '../components/ScoreHistory';
import { BaselineDiffSummary } from '../components/report/BaselineDiffSummary';
import {
	getLocalProject,
	getLocalBaseline,
	listLocalProjectRuns,
	exportLocalProject,
	importCliReport
} from '../lib/local-project-store';
import {
	computeProjectDiff,
	hasStableReportIdentity,
	type LocalProject,
	type LocalBaseline,
	type LocalRun
} from '../lib/projects';
import { pageTitle } from '../lib/site-metadata';
import { MAX_AUDIT_BYTES, downloadAuditFile } from '../lib/portable-audit';
import { scannerLabel, scoreBandFor, shownSiteScore } from '../lib/report';
import { safeHttpUrl } from '../lib/url';
import projectsStyles from './projects.css?url';
import reportStyles from './scan-report.css?url';

export const links = () => [
	{ rel: 'stylesheet', href: projectsStyles },
	{ rel: 'stylesheet', href: reportStyles }
];

export const meta: MetaFunction = () => [
	{ title: pageTitle('Project workspace') },
	{
		name: 'description',
		content:
			'Review saved scan settings, findings, and baseline comparisons for this browser-local project.'
	},
	{ name: 'robots', content: 'noindex' }
];

interface Workspace {
	project: LocalProject;
	baseline: LocalBaseline | null;
	runs: LocalRun[];
}
async function loadWorkspace(id: string): Promise<Workspace | null> {
	const [project, baseline, runs] = await Promise.all([
		getLocalProject(id),
		getLocalBaseline(id),
		listLocalProjectRuns(id)
	]);
	return project ? { project, baseline, runs } : null;
}
function runPath(projectId: string, run: LocalRun): string {
	return `/scan/${encodeURIComponent(run.jobId)}${run.report || run.status === 'complete' ? '/report' : ''}?project=${encodeURIComponent(projectId)}`;
}

export default function Project() {
	const { projectId = '' } = useParams();
	// Key the session so a late import or export cannot update another project.
	return <ProjectSession key={projectId} projectId={projectId} />;
}
function ProjectSession({ projectId }: { projectId: string }) {
	const navigate = useNavigate();
	const [workspace, setWorkspace] = useState<Workspace | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [message, setMessage] = useState<string | null>(null);
	const [importing, setImporting] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		let cancelled = false;
		const refresh = () => {
			void loadWorkspace(projectId)
				.then((value) => {
					if (!cancelled) {
						setWorkspace(value);
						setError(null);
					}
				})
				.catch((reason: unknown) => {
					if (!cancelled)
						setError(reason instanceof Error ? reason.message : 'Could not load this project.');
				})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		};
		refresh();
		window.addEventListener('focus', refresh);
		return () => {
			cancelled = true;
			window.removeEventListener('focus', refresh);
		};
	}, [projectId]);
	async function exportProject() {
		try {
			const payload = await exportLocalProject(projectId);
			downloadAuditFile(
				`${workspace?.project.name.replaceAll(/[^\w.-]+/g, '-') || 'project'}.stageflow.json`,
				JSON.stringify(payload, null, 2),
				'application/json'
			);
			setMessage('Project exported with its saved baseline and recent reports.');
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : 'Could not export this project.');
		}
	}
	async function importReport(file: File | undefined) {
		if (!file) return;
		setImporting(true);
		setError(null);
		setMessage(null);
		try {
			if (file.size > MAX_AUDIT_BYTES)
				throw new Error('Report imports must be no larger than 96 MiB.');
			const value: unknown = JSON.parse(await file.text());
			await importCliReport(projectId, value);
			setWorkspace(await loadWorkspace(projectId));
			setMessage('CLI report saved. Your configuration and accepted baseline have not changed.');
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : 'Could not import this report.');
		} finally {
			setImporting(false);
		}
	}
	const project = workspace?.project;
	const baseline = workspace?.baseline;
	const latest = workspace?.runs.find(
		(run) =>
			run.report && !run.verification && run.report.meta.scanContext?.purpose !== 'verification'
	);
	const report = latest?.report;
	const compatible =
		baseline &&
		latest &&
		report &&
		(baseline.configFingerprint === latest.configFingerprint ||
			Boolean(baseline.report.meta.scanContext && report.meta.scanContext)) &&
		hasStableReportIdentity(baseline.report) === hasStableReportIdentity(report);
	const diff = useMemo(
		() =>
			compatible && baseline && latest && report
				? computeProjectDiff(baseline.jobId, baseline.report, latest.jobId, report)
				: null,
		[compatible, baseline, latest, report]
	);
	const scoreHistory = (workspace?.runs ?? [])
		.flatMap((run) => {
			if (run.verification || run.report?.meta.scanContext?.purpose === 'verification') return [];
			const score = run.report ? shownSiteScore(run.report) : run.score;
			return score == null ? [] : [{ id: run.jobId, score, at: run.completedAt ?? run.createdAt }];
		})
		.reverse();
	const baselineScore = baseline ? (shownSiteScore(baseline.report) ?? undefined) : undefined;
	const latestScore = report ? (shownSiteScore(report) ?? undefined) : undefined;
	const setupPath = `/playground?project=${encodeURIComponent(projectId)}`;
	const enabledScanners = project?.configuration.scanners.filter((scanner) => scanner.enabled);
	return (
		<AppShell
			section="projects"
			breadcrumbs={[{ label: 'Projects', to: '/projects' }, { label: project?.name ?? 'Project' }]}
			actions={
				project && (
					<>
						<Link className="btn btn--primary btn--sm" to={setupPath}>
							<Play size={14} aria-hidden="true" /> Run scan
						</Link>
						<ActionMenu
							label="More actions"
							triggerClassName="btn btn--ghost btn--sm"
							trigger={<MoreHorizontal size={16} aria-hidden="true" />}
						>
							<Link className="amenu__item" to={setupPath}>
								<SlidersHorizontal size={15} aria-hidden="true" /> Edit scan settings
							</Link>
							<button
								className="amenu__item"
								type="button"
								disabled={importing}
								onClick={() => input.current?.click()}
							>
								<Upload size={15} aria-hidden="true" />{' '}
								{importing ? 'Importing…' : 'Import CLI report'}
							</button>
							<button className="amenu__item" type="button" onClick={() => void exportProject()}>
								<Download size={15} aria-hidden="true" /> Export project
							</button>
						</ActionMenu>
					</>
				)
			}
		>
			<main id="main" className="projects-page">
				<div className="wrap wrap--app projects-page__wrap">
					{error && (
						<p className="note note--err" role="alert">
							{error}
						</p>
					)}
					{message && (
						<p className="note" role="status">
							{message}
						</p>
					)}
					{loading ? (
						<p role="status">Loading project…</p>
					) : !project ? (
						<section className="blankslate blankslate--framed">
							<h1>Project unavailable</h1>
							<p>
								This project is not stored in this browser. Import its project export from the
								projects page to restore it.
							</p>
							<Link className="btn btn--ghost" to="/projects">
								All projects
							</Link>
						</section>
					) : (
						<>
							<header className="page-head">
								<div>
									<h1>{project.name}</h1>
									<p className="page-head__lede">
										Stored only in this browser. Browser data can be cleared or evicted.{' '}
										<button className="linkbtn" type="button" onClick={() => void exportProject()}>
											Download a backup
										</button>
									</p>
								</div>
							</header>
							<input
								ref={input}
								type="file"
								hidden
								accept="application/json,.json"
								aria-label="CLI report file"
								disabled={importing}
								onChange={(event) => {
									const file = event.target.files?.[0];
									event.target.value = '';
									void importReport(file);
								}}
							/>
							<div className="panel workspace-summary">
								<dl className="stat-row">
									<div>
										<dt>Latest score</dt>
										<dd>
											{latestScore ?? '—'}{' '}
											{latestScore !== undefined && (
												<small>{scoreBandFor(latestScore)?.label}</small>
											)}
										</dd>
									</div>
									<div>
										<dt>Baseline</dt>
										<dd>
											{baselineScore ?? '—'}{' '}
											{latestScore !== undefined && baselineScore !== undefined && (
												<small>
													<Delta value={latestScore - baselineScore} />
												</small>
											)}
										</dd>
									</div>
									<div>
										<dt>Findings</dt>
										<dd>{report ? report.summary.totalIssues.toLocaleString() : '—'}</dd>
									</div>
									<div>
										<dt>Last full scan</dt>
										<dd>
											{latest
												? new Date(latest.completedAt ?? latest.createdAt).toLocaleDateString()
												: '—'}
										</dd>
									</div>
								</dl>
								<ScoreHistory
									points={scoreHistory}
									baselineId={baseline?.jobId}
									baselineScore={baselineScore}
								/>
							</div>
							<div className="workspace-grid">
								<div className="workspace-grid__col">
									<section className="panel" aria-labelledby="comparison-heading">
										<div className="panel__head">
											<h2 id="comparison-heading">Latest full scan vs baseline</h2>
											{latest && <Link to={runPath(projectId, latest)}>Review findings</Link>}
										</div>
										<div className="panel__body">
											{!latest ? (
												<p>
													No full scan report saved yet. Run a scan or import a CLI report to begin.
												</p>
											) : !baseline ? (
												<p>Review your findings and accept a baseline to see what changes next.</p>
											) : baseline.jobId === latest.jobId ? (
												<p>
													The latest scan is your accepted baseline. Deploy your changes and run the
													same saved pages again.
												</p>
											) : diff && report ? (
												<BaselineDiffSummary
													diff={diff}
													shownScore={shownSiteScore(report)}
													onOpenIssue={(issueId) => {
														void navigate(
															`${runPath(projectId, latest)}&section=issues&issue=${encodeURIComponent(issueId)}`
														);
													}}
												/>
											) : (
												<p role="status">
													Comparison unavailable: scan configuration or finding identities changed.
													Review both reports before accepting a new baseline. Missing findings are
													not verified fixes.
												</p>
											)}
										</div>
									</section>
									<section className="panel" aria-labelledby="recent-runs">
										<div className="panel__head">
											<h2 id="recent-runs">Recent runs</h2>
											<span className="muted">Up to 10 runs</span>
										</div>
										{workspace.runs.length === 0 ? (
											<p className="panel__body">
												No runs yet. Your first scan starts the history.
											</p>
										) : (
											<table className="table table--stack" aria-labelledby="recent-runs">
												<thead>
													<tr>
														<th scope="col">Started</th>
														<th scope="col">Type</th>
														<th scope="col">Status</th>
														<th scope="col" className="table__num">
															Score
														</th>
														<th scope="col">
															<span className="sr-only">Report</span>
														</th>
													</tr>
												</thead>
												<tbody>
													{workspace.runs.map((run) => (
														<tr key={run.jobId}>
															<th scope="row">{new Date(run.createdAt).toLocaleString()}</th>
															<td data-label="Type">
																<span>
																	{run.verification ? 'Targeted fix verification' : 'Full scan'}
																	{baseline?.jobId === run.jobId && (
																		<span className="muted"> · Accepted baseline</span>
																	)}
																</span>
															</td>
															<td data-label="Status">
																{run.status === 'submitted' ? (
																	<Pill variant="queued">Submitted</Pill>
																) : run.status === 'failed' ? (
																	<Pill variant="error">Failed</Pill>
																) : (
																	<Pill variant="done">Complete</Pill>
																)}
															</td>
															<td className="table__num" data-label="Score">
																{(run.report ? shownSiteScore(run.report) : run.score) ?? '—'}
															</td>
															<td className="table__actions">
																<Link to={runPath(projectId, run)}>
																	{run.report || run.status === 'complete'
																		? 'Open report'
																		: 'View progress'}
																</Link>
															</td>
														</tr>
													))}
												</tbody>
											</table>
										)}
									</section>
								</div>
								<div className="workspace-grid__col">
									<section className="panel" aria-labelledby="accepted-baseline">
										<div className="panel__head">
											<h2 id="accepted-baseline">Accepted baseline</h2>
										</div>
										<div className="panel__body workspace-content">
											{baseline ? (
												<>
													<p>Accepted {new Date(baseline.createdAt).toLocaleString()}</p>
													<Link
														to={`/scan/${encodeURIComponent(baseline.jobId)}/report?project=${encodeURIComponent(projectId)}`}
													>
														Review baseline report
													</Link>
												</>
											) : (
												<>
													<p>No baseline yet</p>
													<p className="muted">
														Review a complete report and choose “Promote as baseline” to start
														comparing deployments.
													</p>
												</>
											)}
										</div>
									</section>
									<section className="panel" aria-labelledby="saved-settings">
										<div className="panel__head">
											<h2 id="saved-settings">Scan settings</h2>
											<Link to={setupPath}>Edit settings</Link>
										</div>
										<div className="panel__body workspace-content">
											<p>
												<strong>
													{project.configuration.profile === 'staging' ? 'Staging' : 'Production'}
												</strong>{' '}
												assessment · Chromium
											</p>
											<p>
												Scanners:{' '}
												{project.configuration.scanners.length
													? enabledScanners
															?.map((scanner) => scannerLabel(scanner.id))
															.join(', ') || 'No scanners enabled'
													: 'All available scanners'}
											</p>
											<h3>
												{project.configuration.urls.length} saved page
												{project.configuration.urls.length === 1 ? '' : 's'}
											</h3>
											<ul className="workspace-pages">
												{project.configuration.urls.map((url) => {
													const safeUrl = safeHttpUrl(url);
													return (
														<li key={url}>
															{safeUrl ? (
																<a href={safeUrl} target="_blank" rel="noopener noreferrer">
																	{url}
																</a>
															) : (
																<span>{url}</span>
															)}
														</li>
													);
												})}
											</ul>
										</div>
									</section>
								</div>
							</div>
						</>
					)}
				</div>
			</main>
		</AppShell>
	);
}
