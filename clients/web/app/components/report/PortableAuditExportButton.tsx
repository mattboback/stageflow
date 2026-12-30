import { useReviewSnapshot } from '../../lib/hooks/useReviewVerdicts';
import { useState } from 'react';
import { Download } from 'lucide-react';
import {
	downloadAuditFile,
	preparePortableAudit,
	renderPortableAuditHTML,
	type PortableAuditInput
} from '../../lib/portable-audit';
import { loadOfflineViewerAssets } from '../../lib/load-offline-viewer';
import type { ScreenshotArtifact } from '../../lib/types/scan';
import { loadVerificationRequest } from '../../lib/verification';

export interface PortableAuditExportButtonProps extends PortableAuditInput {
	refreshScreenshots?: () => Promise<ScreenshotArtifact[]>;
	/** Says how the download went; the caller has the room to show it. */
	onMessage: (message: string | null) => void;
}

export function PortableAuditExportButton({
	refreshScreenshots,
	onMessage,
	...input
}: PortableAuditExportButtonProps) {
	const reviews = useReviewSnapshot();
	const [busy, setBusy] = useState(false);
	async function exportAudit() {
		setBusy(true);
		onMessage(null);
		try {
			let screenshots = input.screenshots;
			let refreshFailed = false;
			if (refreshScreenshots) {
				try {
					screenshots = await refreshScreenshots();
				} catch {
					refreshFailed = true;
				}
			}
			const assets = await loadOfflineViewerAssets();
			const verification = input.verification ?? loadVerificationRequest(input.jobId);
			const audit = await preparePortableAudit({
				...input,
				reviews: input.reviews ?? reviews,
				screenshots,
				...(verification ? { verification } : {})
			});
			if (refreshFailed)
				audit.missingArtifacts.push({
					pageId: '',
					artifactId: '',
					reason: 'Artifact links could not be refreshed; available evidence was exported.'
				});
			downloadAuditFile(
				`stageflow-${input.jobId}.html`,
				renderPortableAuditHTML(audit, assets),
				'text/html'
			);
			onMessage(
				audit.missingArtifacts.length > 0
					? `Audit downloaded with ${audit.missingArtifacts.length} unavailable evidence items. See the artifact list in the downloaded report.`
					: 'Interactive audit downloaded. Open the HTML file to review it offline.'
			);
		} catch (error) {
			onMessage(error instanceof Error ? error.message : 'The audit could not be downloaded.');
		} finally {
			setBusy(false);
		}
	}
	return (
		<button
			className="btn btn--ghost btn--sm"
			type="button"
			disabled={busy}
			title="Download this report as one HTML file that works offline"
			onClick={() => {
				void exportAudit();
			}}
		>
			<Download size={15} aria-hidden="true" />
			<span className="btn__label">{busy ? 'Exporting…' : 'Export audit'}</span>
		</button>
	);
}
