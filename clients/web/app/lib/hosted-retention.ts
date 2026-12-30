const HOSTED_ARTIFACT_RETENTION_MS = 24 * 60 * 60 * 1000;

export function hostedExpiryAt(completedAt: string | undefined): Date | null {
	if (!completedAt) return null;
	const completed = new Date(completedAt);
	if (Number.isNaN(completed.getTime())) return null;
	return new Date(completed.getTime() + HOSTED_ARTIFACT_RETENTION_MS);
}

export function formatHostedExpiry(completedAt: string | undefined): string | null {
	const expiry = hostedExpiryAt(completedAt);
	if (!expiry) return null;
	return expiry.toLocaleString(undefined, {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit'
	});
}

export function hostedEvidenceExpired(completedAt: string | undefined, now = Date.now()): boolean {
	const expiry = hostedExpiryAt(completedAt);
	return expiry !== null && expiry.getTime() <= now;
}

/** The one line a report needs about how long its evidence lasts, if any. */
export function reportRetentionNote({
	completedAt,
	archived,
	hosted,
	now = Date.now()
}: {
	completedAt: string | undefined;
	archived: boolean;
	hosted: boolean;
	now?: number;
}): string | null {
	if (archived)
		return 'This report is stored in this browser. Live screenshots and download links have expired.';
	if (!hosted) return null;
	if (hostedEvidenceExpired(completedAt, now))
		return 'Screenshot evidence and download links have expired. Findings remain.';
	const expiry = formatHostedExpiry(completedAt);
	return expiry ? `Hosted artifacts stay available until ${expiry}.` : null;
}
