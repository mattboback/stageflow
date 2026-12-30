import { useEffect, useMemo, useRef } from 'react';
import {
	Link,
	isRouteErrorResponse,
	useLocation,
	useNavigate,
	useParams,
	useRouteError,
	useSearchParams,
	type MetaFunction
} from 'react-router';
import { AppShell } from '../components/AppShell';
import { Pill } from '../components/Pill';
import { RouteFault } from '../components/RouteFault';
import { useScanStatus } from '../lib/hooks/useScanMonitor';
import { queueLabel } from '../lib/stores/scan-status/log-messages';
import { IS_HOSTED_DEMO, pageTitle } from '../lib/site-metadata';
import { scannerLabel } from '../lib/report';
import scanStyles from './scan.css?url';

export const links = () => [{ rel: 'stylesheet', href: scanStyles }];

export const meta: MetaFunction = () => [
	{ title: pageTitle('Scan running') },
	{ name: 'robots', content: 'noindex' }
];

const RUNNING_STATES = new Set([
	'pending',
	'processing',
	'extracting',
	'scanning',
	'completing',
	'loading'
]);

type ChannelState = 'done' | 'run' | 'queue' | 'err';

function fmtElapsed(totalSeconds: number): string {
	const s = Math.max(0, Math.floor(totalSeconds));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

const TAG_LABEL: Record<ChannelState, string> = {
	done: 'Done',
	run: 'Running',
	queue: 'Waiting',
	err: 'Failed'
};

const SUB_LABEL: Record<ChannelState, string> = {
	done: 'Complete',
	run: 'Scanning…',
	queue: 'Waiting',
	err: 'Did not finish'
};

export default function Scan() {
	const { id = '' } = useParams();
	const navigate = useNavigate();
	const [searchParams] = useSearchParams();
	const projectId = searchParams.get('project');
	const projectQuery = projectId ? `?project=${encodeURIComponent(projectId)}` : '';
	const playgroundPath = projectId
		? `/playground?project=${encodeURIComponent(projectId)}`
		: '/playground';
	const { status, result, elapsed, logs, transport, error, retry } = useScanStatus(id);

	const logBodyRef = useRef<HTMLDivElement>(null);

	const isRunning = RUNNING_STATES.has(status);
	const isComplete = status === 'complete';
	const isFailed = status === 'failed' || status === 'error';
	const isCancelled = status === 'cancelled';

	// On completion, hand off to the report surface.
	useEffect(() => {
		if (isComplete) {
			void navigate(`/scan/${encodeURIComponent(id)}/report${projectQuery}`, { replace: true });
		}
	}, [isComplete, id, navigate, projectQuery]);

	// Keep the log stream pinned to the latest line.
	useEffect(() => {
		const el = logBodyRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [logs.length]);

	const expected = result?.expected_scanners ?? [];
	const completed = useMemo(
		() => new Set(result?.completed_scanners ?? []),
		[result?.completed_scanners]
	);
	const remaining = useMemo(
		() => new Set(result?.remaining_scanners ?? []),
		[result?.remaining_scanners]
	);

	const scannersLaunched = status === 'scanning' || status === 'completing';
	const channels = expected.map((scannerId) => {
		const scanner = result?.scanner_statuses?.[scannerId];
		let state: ChannelState;
		if (scanner?.state === 'failed') state = 'err';
		else if (scanner?.state === 'completed' || completed.has(scannerId)) state = 'done';
		else if (isFailed) state = 'err';
		else if (
			scanner?.state === 'running' ||
			(!scanner && scannersLaunched && remaining.has(scannerId))
		)
			state = 'run';
		else state = 'queue';
		const detail =
			scanner?.state === 'failed'
				? (scanner.error ?? 'Scanner failed')
				: state === 'done' && scanner
					? [
							scanner.total_ms !== undefined
								? `Complete in ${(scanner.total_ms / 1000).toFixed(1)}s`
								: 'Complete',
							scanner.total_pages > 0
								? `${scanner.pages_scanned} of ${scanner.total_pages} pages`
								: null
						]
							.filter(Boolean)
							.join(' · ')
					: scanner && scanner.total_pages > 0
						? `Page progress: ${scanner.pages_scanned} of ${scanner.total_pages}`
						: SUB_LABEL[state];
		// How far this scanner is: settled ones count in full, a running one
		// by the pages it has finished, a waiting one not at all.
		const fraction =
			state === 'done' || state === 'err'
				? 1
				: state === 'run' && scanner && scanner.total_pages > 0
					? Math.min(1, scanner.pages_scanned / scanner.total_pages)
					: 0;
		return {
			id: scannerId,
			state,
			detail,
			fraction,
			violations: scanner?.violations,
			totalMs: scanner?.total_ms
		};
	});
	const doneCount = channels.filter((ch) => ch.state === 'done').length;
	const failedCount = channels.filter((ch) => ch.state === 'err').length;
	const settledCount = doneCount + failedCount;
	const totalCount = expected.length;
	// Page progress, not just settled scanners, so the bar moves while
	// scanners are still working through pages.
	const rawPct =
		totalCount > 0
			? Math.round((channels.reduce((sum, ch) => sum + ch.fraction, 0) / totalCount) * 100)
			: Math.round(result?.progress?.percentage ?? 0);
	const pct = isComplete ? 100 : Math.min(99, rawPct);

	/* Render every expected scanner from the first paint in Queued state so
	   the Scanners card height never changes as runners start (no CLS). */
	/* Set only while the job waits for a free slot; claiming the job clears it. */
	const queuePosition = result?.state === 'PENDING' ? result.queue_position : undefined;

	const shots = result?.artifacts?.screenshots?.length ?? 0;
	const lastLogLine = logs.length > 0 ? logs[logs.length - 1] : null;

	const statusPill = isComplete ? (
		<Pill variant="done">Complete</Pill>
	) : isFailed ? (
		<Pill variant="error">Failed</Pill>
	) : isCancelled ? (
		<Pill variant="queued">Cancelled</Pill>
	) : status === 'loading' ? (
		<Pill variant="queued">Connecting</Pill>
	) : queuePosition !== undefined ? (
		<Pill variant="queued">Queued</Pill>
	) : (
		<Pill variant="live">Running</Pill>
	);

	const transportLabel =
		transport === 'streaming'
			? 'Live updates on'
			: transport === 'reconnecting'
				? 'Reconnecting…'
				: transport === 'polling'
					? 'Checking periodically'
					: 'Connecting…';

	const heading = isFailed
		? 'Scan failed'
		: isCancelled
			? 'Scan cancelled'
			: isComplete
				? 'Scan complete'
				: status === 'completing' || (totalCount > 0 && settledCount === totalCount)
					? 'Finalizing report'
					: queuePosition !== undefined
						? 'Waiting in the queue'
						: 'Scan in progress';

	return (
		<AppShell
			breadcrumbs={
				projectId
					? [
							{ label: 'Projects', to: '/projects' },
							{ label: 'Project', to: `/projects/${encodeURIComponent(projectId)}` },
							{ label: 'Scan' }
						]
					: [{ label: 'New scan', to: playgroundPath }, { label: 'Scan' }]
			}
		>
			<main id="main" className="run">
				<div className="wrap wrap--app run__stack">
					{/* status header: the one progress model */}
					<div className={`panel shead${isFailed ? ' shead--failed' : ''}`}>
						<div className="shead__top">
							<h1>{heading}</h1>
							{statusPill}
							<span className="shead__time">
								<b className="num">{fmtElapsed(elapsed)}</b> elapsed
							</span>
							{isComplete && (
								<Link
									className="btn btn--primary btn--sm"
									to={`/scan/${encodeURIComponent(id)}/report${projectQuery}`}
								>
									View report
								</Link>
							)}
						</div>
						<div
							className="meter"
							role="progressbar"
							aria-valuenow={pct}
							aria-valuemin={0}
							aria-valuemax={100}
							aria-label="Overall scan progress"
						>
							<i
								className={isRunning ? 'live' : undefined}
								style={{ transform: `scaleX(${pct / 100})` }}
							/>
						</div>
						<div className="shead__meta">
							<span className="num">
								{totalCount > 0
									? `${settledCount} of ${totalCount} scanners finished${failedCount > 0 ? ` · ${failedCount} failed` : ''}`
									: `${pct}%`}
							</span>
							{shots > 0 && (
								<span className="num">
									{shots} page {shots === 1 ? 'screenshot' : 'screenshots'}
								</span>
							)}
							<span className="mono shead__job" title={id}>
								job {id}
							</span>
						</div>
						{(isRunning || IS_HOSTED_DEMO) && (
							<p className="shead__leave">
								{isRunning && 'Safe to leave — this page reconnects to the run. '}
								{IS_HOSTED_DEMO &&
									'On the hosted demo, this report stays available for 24 hours. Save it to a local project if you want to come back later.'}
							</p>
						)}
					</div>

					{isFailed && (
						<div className="note note--err" role="alert">
							<span className="note__ic" aria-hidden="true">
								!
							</span>
							<div>
								<span>{error ?? 'The scan did not complete. Check the stream for details.'}</span>
								<div className="note__actions">
									<Link className="btn btn--ghost btn--sm" to={playgroundPath}>
										Back to scan setup
									</Link>
									{id && (
										<button type="button" className="btn btn--ghost btn--sm" onClick={retry}>
											Retry connection
										</button>
									)}
								</div>
							</div>
						</div>
					)}

					{isCancelled && (
						<div className="note" role="status">
							<span className="note__ic" aria-hidden="true">
								i
							</span>
							<div>
								<span>This scan was cancelled before completion.</span>
								<div className="note__actions">
									<Link className="btn btn--ghost btn--sm" to={playgroundPath}>
										Back to scan setup
									</Link>
								</div>
							</div>
						</div>
					)}

					<section className="panel" aria-labelledby="scan-scanners">
						<div className="panel__head">
							<h2 id="scan-scanners">Scanners</h2>
							<span className={`transport${transport === 'streaming' ? ' transport--live' : ''}`}>
								{transportLabel}
							</span>
						</div>
						{queuePosition !== undefined ? (
							<div className="chwait">
								<span className="ch__led" aria-hidden="true" />
								<div>
									<strong>{queueLabel(queuePosition)}</strong>
									<p>Scans run one at a time.</p>
								</div>
							</div>
						) : channels.length === 0 ? (
							<div className="chwait">
								<span className="ch__led" aria-hidden="true" />
								<div>
									<strong>Waiting for the orchestrator…</strong>
									<p>Scheduling containers</p>
								</div>
							</div>
						) : (
							<table className="table table--stack chtable" aria-labelledby="scan-scanners">
								<thead>
									<tr>
										<th scope="col">Scanner</th>
										<th scope="col">Progress</th>
										<th scope="col" className="table__num">
											Issues
										</th>
										<th scope="col">Status</th>
									</tr>
								</thead>
								<tbody>
									{channels.map((ch) => (
										<tr className={`ch ch--${ch.state}`} key={ch.id}>
											<th scope="row">{scannerLabel(ch.id)}</th>
											<td data-label="Progress">
												<span className="ch__detail">
													{ch.detail}
													{/* Track mounted in every state so row height is constant;
													    done fills fully, queued stays empty. */}
													<span className="ch__bar" aria-hidden="true">
														<i style={{ transform: `scaleX(${ch.fraction})` }} />
													</span>
												</span>
											</td>
											<td className="table__num" data-label="Issues">
												{ch.state === 'done' && ch.violations !== undefined ? ch.violations : '—'}
											</td>
											<td data-label="Status">
												<span className="ch__tag">
													<span className="ch__led" aria-hidden="true" /> {TAG_LABEL[ch.state]}
												</span>
											</td>
										</tr>
									))}
								</tbody>
							</table>
						)}
					</section>

					{/* Diagnostic detail: collapsed by default, never the main event */}
					<details className="log">
						<summary className="log__summary">
							<span className="log__summary-title">Technical log</span>
							{lastLogLine && <span className="log__summary-last mono">{lastLogLine}</span>}
							<span className="log__summary-toggle" aria-hidden="true" />
						</summary>
						<div className="log__body" ref={logBodyRef} aria-live="polite">
							{logs.length === 0 ? (
								<div className="log__line">
									<span className="log__m log__empty">waiting for output…</span>
								</div>
							) : (
								logs.map((line, i) => (
									<div className="log__line" key={i}>
										<span className="log__m">{line}</span>
									</div>
								))
							)}
						</div>
					</details>
				</div>
			</main>
		</AppShell>
	);
}

export function ErrorBoundary() {
	const error = useRouteError();
	const { pathname } = useLocation();
	const status = isRouteErrorResponse(error) ? error.status : 500;

	return (
		<AppShell breadcrumbs={[{ label: 'Scan' }]}>
			<RouteFault
				status={status}
				title="This scan can't be shown."
				detail="Scan jobs are kept for a limited window after they complete. The job id may have expired, or the live view failed to load."
				traceLine={`scan view ${pathname} failed to load`}
				traceHint="check the job id · try again or run a new scan"
				actions={
					<>
						<Link className="btn btn--primary" to="/playground">
							New scan{' '}
							<span className="ar" aria-hidden="true">
								→
							</span>
						</Link>
						<a className="btn btn--ghost" href={pathname}>
							Try again
						</a>
					</>
				}
			/>
		</AppShell>
	);
}
