import { MAX_AUDIT_BYTES, downloadAuditFile } from '../lib/portable-audit';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, type MetaFunction } from 'react-router';
import { Download, FolderKanban, FolderPlus, MoreHorizontal, Trash2, Upload } from 'lucide-react';

import { ActionMenu } from '../components/ActionMenu';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Delta } from '../components/Delta';
import { NewProjectDialog } from '../components/NewProjectDialog';
import { ScoreHistory } from '../components/ScoreHistory';
import { AppShell } from '../components/AppShell';
import {
	deleteLocalProject,
	exportLocalProject,
	getLocalBaseline,
	importLocalProject,
	listLocalProjects,
	listLocalProjectRuns
} from '../lib/local-project-store';
import { getSeverityDotClass, scoreBandFor, severityCounts, shownSiteScore } from '../lib/report';
import type { LocalProject, LocalRun } from '../lib/projects';
import { buildSiteMeta, pageTitle, SITE_NAME } from '../lib/site-metadata';
import projectsStyles from './projects.css?url';

export const links = () => [{ rel: 'stylesheet', href: projectsStyles }];

export const meta: MetaFunction = () =>
	buildSiteMeta({
		title: pageTitle('Local projects'),
		description: `Track ${SITE_NAME} scans and compare releases against a browser-local baseline.`,
		path: '/projects'
	});

interface ProjectListItem {
	project: LocalProject;
	runs: LocalRun[];
	/** Only what the row shows: a stored baseline holds a whole report. */
	baseline: { jobId: string; score: number | undefined } | null;
}

async function loadProjectList(): Promise<ProjectListItem[]> {
	const projects = await listLocalProjects();
	const [runs, baselines] = await Promise.all([
		Promise.all(projects.map((project) => listLocalProjectRuns(project.id))),
		Promise.all(projects.map((project) => getLocalBaseline(project.id)))
	]);
	// Promise.all preserves order, so runs[index] always pairs with projects[index].
	return projects.map((project, index) => {
		const baseline = baselines[index];
		return {
			project,
			runs: runs[index] ?? [],
			baseline: baseline
				? { jobId: baseline.jobId, score: shownSiteScore(baseline.report) ?? undefined }
				: null
		};
	});
}

export default function Projects() {
	const navigate = useNavigate();
	const [items, setItems] = useState<ProjectListItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [storageError, setStorageError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [pendingDelete, setPendingDelete] = useState<LocalProject | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [importing, setImporting] = useState(false);
	const importInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		let cancelled = false;
		loadProjectList()
			.then((projects) => {
				if (cancelled) return;
				setItems(projects);
				setStorageError(null);
			})
			.catch((error: unknown) => {
				if (!cancelled) {
					setStorageError(error instanceof Error ? error.message : 'Local project storage failed.');
				}
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	async function onExport(project: LocalProject) {
		try {
			const payload = await exportLocalProject(project.id);
			downloadAuditFile(
				`${project.name.replaceAll(/[^\w.-]+/g, '-') || 'project'}.stageflow.json`,
				JSON.stringify(payload, null, 2),
				'application/json'
			);
		} catch (error) {
			setStorageError(error instanceof Error ? error.message : 'Could not export the project.');
		}
	}

	async function onImport(file: File | undefined) {
		if (!file) return;
		setImporting(true);
		try {
			if (file.size > MAX_AUDIT_BYTES)
				throw new Error('Project imports must be no larger than 96 MiB.');
			const parsed: unknown = JSON.parse(await file.text());
			await importLocalProject(parsed);
			setItems(await loadProjectList());
			setStorageError(null);
		} catch (error) {
			setStorageError(
				error instanceof Error ? error.message : 'Could not import that project file.'
			);
		} finally {
			setImporting(false);
		}
	}

	async function onDelete(project: LocalProject) {
		setDeleting(true);
		try {
			await deleteLocalProject(project.id);
			setItems(await loadProjectList());
			setStorageError(null);
		} catch (error) {
			setStorageError(error instanceof Error ? error.message : 'Could not delete the project.');
		} finally {
			setDeleting(false);
			setPendingDelete(null);
		}
	}

	const importButton = (
		<button
			type="button"
			className="btn btn--ghost btn--sm"
			disabled={importing}
			onClick={() => importInputRef.current?.click()}
		>
			<Upload size={15} aria-hidden="true" />
			<span className="btn__label">{importing ? 'Importing…' : 'Import'}</span>
		</button>
	);

	return (
		<AppShell
			section="projects"
			breadcrumbs={[{ label: 'Projects' }]}
			actions={
				<>
					{importButton}
					<button
						type="button"
						className="btn btn--primary btn--sm"
						onClick={() => setCreating(true)}
					>
						<FolderPlus size={15} aria-hidden="true" />
						<span className="btn__label">New project</span>
					</button>
				</>
			}
		>
			<main id="main" className="projects-page">
				<div className="wrap wrap--app projects-page__wrap">
					<header className="page-head">
						<div>
							<h1>Projects</h1>
							<p className="page-head__lede">
								Repeat scans of a site, compared with a report you accepted. Stored only in this
								browser; export a project to back it up or move it.
							</p>
						</div>
					</header>

					{storageError && (
						<div className="note note--err" role="alert">
							<strong>Local storage is unavailable.</strong> {storageError}
						</div>
					)}

					<div className="project-import">
						<input
							ref={importInputRef}
							type="file"
							accept="application/json,.json"
							aria-label="Project file"
							hidden
							disabled={importing}
							onChange={(event) => {
								const file = event.target.files?.[0];
								event.target.value = '';
								void onImport(file);
							}}
						/>
					</div>

					{loading ? (
						<div className="blankslate blankslate--framed" role="status">
							Loading local projects…
						</div>
					) : items.length === 0 ? (
						<div className="blankslate blankslate--framed">
							<FolderKanban size={24} aria-hidden="true" />
							<strong>No projects yet</strong>
							<span>Create one to turn your next good scan into a baseline.</span>
							<div className="projects-empty__actions">
								<button
									type="button"
									className="btn btn--primary"
									onClick={() => setCreating(true)}
								>
									Create a project
								</button>
								<Link className="btn btn--ghost" to="/demo">
									See the sample report
								</Link>
							</div>
						</div>
					) : (
						<div className="panel projects-panel">
							<table className="table table--stack projects-table">
								<caption className="sr-only">Your projects</caption>
								<thead>
									<tr>
										<th scope="col">Project</th>
										<th scope="col" className="table__num">
											Score
										</th>
										<th scope="col">vs baseline</th>
										<th scope="col" className="projects-table__trend">
											Trend
										</th>
										<th scope="col">Findings</th>
										<th scope="col">Last run</th>
										<th scope="col">
											<span className="sr-only">Actions</span>
										</th>
									</tr>
								</thead>
								<tbody>
									{items.map((item) => (
										<ProjectRow
											key={item.project.id}
											item={item}
											onExport={() => void onExport(item.project)}
											onDelete={() => setPendingDelete(item.project)}
										/>
									))}
								</tbody>
							</table>
						</div>
					)}
				</div>
			</main>
			{creating && (
				<NewProjectDialog
					onClose={() => setCreating(false)}
					onCreated={(project) =>
						void navigate(`/playground?project=${encodeURIComponent(project.id)}`)
					}
				/>
			)}
			{pendingDelete && (
				<ConfirmDialog
					title={`Delete “${pendingDelete.name}”?`}
					detail="The project, its run history, and its local baseline are removed from this browser. Completed scan reports on the server are unaffected."
					confirmLabel={deleting ? 'Deleting…' : 'Delete project'}
					destructive
					busy={deleting}
					onConfirm={() => void onDelete(pendingDelete)}
					onCancel={() => setPendingDelete(null)}
				/>
			)}
		</AppShell>
	);
}

function ProjectRow({
	item: { project, runs, baseline },
	onExport,
	onDelete
}: {
	item: ProjectListItem;
	onExport: () => void;
	onDelete: () => void;
}) {
	const projectPath = `/projects/${encodeURIComponent(project.id)}`;
	const latest = runs[0];
	// Oldest first. A run that failed or is still going has no score.
	const history = runs
		.flatMap((run) => {
			const score = run.report ? shownSiteScore(run.report) : run.score;
			return score == null ? [] : [{ id: run.jobId, score, at: run.completedAt ?? run.createdAt }];
		})
		.reverse();
	const latestScore = history.at(-1)?.score;
	const band = scoreBandFor(latestScore);
	const severities = latest?.report ? severityCounts(latest.report.summary.bySeverity) : [];
	const [url, ...otherUrls] = project.configuration.urls;

	return (
		<tr>
			<th scope="row" className="projects-table__name">
				<Link to={projectPath}>{project.name}</Link>
				<span className="projects-table__url">
					{url ?? 'No URL configured'}
					{otherUrls.length > 0 && ` +${otherUrls.length} more`}
				</span>
			</th>
			<td className="table__num" data-label="Score">
				{latestScore === undefined ? (
					<span className="muted">—</span>
				) : (
					<span className="projects-table__score" data-tone={band?.tone}>
						<b>{latestScore}</b> {band?.label}
					</span>
				)}
			</td>
			<td data-label="vs baseline">
				{latestScore !== undefined && baseline?.score !== undefined ? (
					<span className="projects-table__change">
						<Delta value={latestScore - baseline.score} /> from {baseline.score}
					</span>
				) : (
					<span className="muted">No baseline</span>
				)}
			</td>
			<td className="projects-table__trend">
				<ScoreHistory
					points={history}
					baselineId={baseline?.jobId}
					baselineScore={baseline?.score}
				/>
			</td>
			<td data-label="Findings">
				{severities.length > 0 ? (
					<span className="projects-table__sevs">
						{severities.slice(0, 2).map(({ severity, count }) => (
							<span key={severity}>
								<span className={getSeverityDotClass(severity)} aria-hidden="true" /> {count}{' '}
								{severity}
							</span>
						))}
					</span>
				) : (
					<span className="muted">{latest?.report ? 'None' : '—'}</span>
				)}
			</td>
			<td data-label="Last run">
				{latest ? (
					<Link
						className="projects-table__run"
						to={
							latest.status === 'complete'
								? `/scan/${encodeURIComponent(latest.jobId)}/report?project=${encodeURIComponent(project.id)}`
								: `/scan/${encodeURIComponent(latest.jobId)}?project=${encodeURIComponent(project.id)}`
						}
					>
						{latest.status === 'complete' ? 'Report' : 'View run'},{' '}
						{new Date(latest.completedAt ?? latest.createdAt).toLocaleDateString()}
					</Link>
				) : (
					<span className="muted">No runs yet</span>
				)}
			</td>
			<td className="table__actions">
				<ActionMenu
					label={`Actions for ${project.name}`}
					trigger={<MoreHorizontal size={16} aria-hidden="true" />}
				>
					<button className="amenu__item" type="button" onClick={onExport}>
						<Download size={15} aria-hidden="true" /> Export
					</button>
					<hr className="amenu__sep" />
					<button className="amenu__item amenu__item--danger" type="button" onClick={onDelete}>
						<Trash2 size={15} aria-hidden="true" /> Delete
					</button>
				</ActionMenu>
			</td>
		</tr>
	);
}
