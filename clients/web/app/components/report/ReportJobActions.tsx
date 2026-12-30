import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { FolderPlus, Link2, MoreHorizontal, Printer, Trash2, X } from 'lucide-react';

import { ActionMenu } from '../ActionMenu';
import { ConfirmDialog } from '../ConfirmDialog';
import { deleteScanJob } from '../../lib/api/client';
import type { UnifiedReport } from '../../lib/types/unified-report';

interface ReportJobActionsProps {
	jobId: string;
	report: UnifiedReport;
	canDelete: boolean;
	showSave: boolean;
	onSaveProject: (name: string) => Promise<void>;
	/** The offline-audit download. Reports how it went through the callback. */
	exportAction?: (onMessage: (message: string | null) => void) => ReactNode;
}

export function ReportJobActions({
	jobId,
	report,
	canDelete,
	showSave,
	onSaveProject,
	exportAction
}: ReportJobActionsProps) {
	const navigate = useNavigate();
	const [copied, setCopied] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [projectName, setProjectName] = useState(() => defaultProjectName(report));
	const [deleting, setDeleting] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleteError, setDeleteError] = useState<string | null>(null);
	const [exportMessage, setExportMessage] = useState<string | null>(null);

	async function copyShareLink() {
		const url = window.location.href;
		try {
			await navigator.clipboard.writeText(url);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 2000);
		} catch {
			setCopied(false);
		}
	}

	async function onSave(event: SyntheticEvent) {
		event.preventDefault();
		setSaving(true);
		setSaveError(null);
		try {
			await onSaveProject(projectName.trim() || defaultProjectName(report));
		} catch (error) {
			setSaveError(error instanceof Error ? error.message : 'Could not save this report.');
		} finally {
			setSaving(false);
		}
	}

	async function onDelete() {
		setDeleting(true);
		setDeleteError(null);
		try {
			await deleteScanJob(jobId);
			void navigate('/', { replace: true });
		} catch (error) {
			setDeleteError(error instanceof Error ? error.message : 'Could not delete this scan.');
			setDeleting(false);
			setConfirmDelete(false);
		}
	}

	return (
		<div id="report-actions" className="ractions" role="group" aria-label="Report actions">
			{showSave && (
				<ActionMenu
					triggerClassName="btn btn--ghost btn--sm"
					trigger={
						<>
							<FolderPlus size={15} aria-hidden="true" />
							<span className="btn__label">Save to project</span>
						</>
					}
				>
					<form className="ractions__save" onSubmit={(event) => void onSave(event)}>
						<label className="field">
							<span className="label">Project name</span>
							<input
								className="input"
								value={projectName}
								onChange={(event) => setProjectName(event.target.value)}
								maxLength={80}
								autoComplete="off"
							/>
						</label>
						<p>Keeps this run in this browser as the baseline for later scans.</p>
						{saveError && (
							<p className="ractions__error" role="alert">
								{saveError}
							</p>
						)}
						<button
							className="btn btn--primary btn--sm"
							type="submit"
							disabled={saving}
							data-keep-open
						>
							{saving ? 'Saving…' : 'Save in this browser'}
						</button>
					</form>
				</ActionMenu>
			)}
			{exportAction?.(setExportMessage)}
			<ActionMenu
				label="More actions"
				triggerClassName="btn btn--ghost btn--sm ractions__more"
				trigger={<MoreHorizontal size={16} aria-hidden="true" />}
			>
				<button
					className="amenu__item"
					type="button"
					data-keep-open
					onClick={() => void copyShareLink()}
				>
					<Link2 size={15} aria-hidden="true" /> {copied ? 'Link copied' : 'Copy share link'}
				</button>
				<button className="amenu__item" type="button" onClick={() => window.print()}>
					<Printer size={15} aria-hidden="true" /> Print / PDF
				</button>
				{canDelete && (
					<>
						<hr className="amenu__sep" />
						<button
							className="amenu__item amenu__item--danger"
							type="button"
							onClick={() => setConfirmDelete(true)}
						>
							<Trash2 size={15} aria-hidden="true" /> Delete this scan
						</button>
					</>
				)}
			</ActionMenu>

			{(deleteError ?? exportMessage) && (
				<div className="ractions__notice">
					<p role={deleteError ? 'alert' : 'status'}>{deleteError ?? exportMessage}</p>
					<button
						type="button"
						className="btn btn--icon"
						aria-label="Dismiss"
						onClick={() => {
							setDeleteError(null);
							setExportMessage(null);
						}}
					>
						<X size={15} aria-hidden="true" />
					</button>
				</div>
			)}
			{/* Out of the top bar, whose backdrop filter would otherwise be what a
			    fixed overlay is positioned against. */}
			{confirmDelete &&
				createPortal(
					<ConfirmDialog
						title="Delete this scan?"
						detail="Removes this scan's job record and hosted files at once. It does not reach backups already taken. A copy kept in a local project stays in this browser."
						confirmLabel={deleting ? 'Deleting…' : 'Delete scan'}
						destructive
						busy={deleting}
						onConfirm={() => void onDelete()}
						onCancel={() => setConfirmDelete(false)}
					/>,
					document.body
				)}
		</div>
	);
}

function defaultProjectName(report: UnifiedReport): string {
	const base = report.meta.baseUrl ?? report.pages[0]?.url;
	if (!base) return 'Saved scan';
	try {
		return new URL(base).host;
	} catch {
		return 'Saved scan';
	}
}
