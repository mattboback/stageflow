import type { IssueDetail } from '../../../lib/types/unified-report';
import { isOriginScopedIssue } from '../../../lib/report';
import { EvidenceField } from '../EvidenceCode';
import { asStringArray } from './parse';

export function SecurityScannerEvidence({
	issue,
	data
}: {
	issue: IssueDetail;
	data: Record<string, unknown>;
}) {
	const headerName = typeof data.headerName === 'string' ? data.headerName : null;
	const headerValue =
		typeof data.headerValue === 'string'
			? data.headerValue
			: typeof data.value === 'string'
				? data.value
				: null;
	const affectedPages =
		typeof data.affectedPages === 'number'
			? data.affectedPages
			: typeof data.pageCount === 'number'
				? data.pageCount
				: null;
	const resources = asStringArray(data.resources);
	const cookies = Array.isArray(data.cookies)
		? data.cookies.flatMap((item) => {
				if (!item || typeof item !== 'object') return [];
				const rec = item as Record<string, unknown>;
				const name = typeof rec.name === 'string' ? rec.name : 'cookie';
				const issues = asStringArray(rec.issues);
				return [{ name, issues }];
			})
		: [];

	if (!headerName && !headerValue && resources.length === 0 && cookies.length === 0) {
		return null;
	}

	return (
		<section className="evcard" aria-label="Security header evidence">
			<h3 className="imodal__pane-h">HTTP security evidence</h3>
			<dl className="evidence__meta">
				{headerName && (
					<div className="evidence__field evidence__field--inline">
						<dt>Header</dt>
						<dd className="mono">{headerName}</dd>
						<dt>Scope</dt>
						<dd>{isOriginScopedIssue(issue) ? 'Origin-wide response header' : 'Page response'}</dd>
						{affectedPages !== null && (
							<>
								<dt>Affected pages</dt>
								<dd className="num">{affectedPages}</dd>
							</>
						)}
					</div>
				)}
				{headerValue ? (
					<EvidenceField label="Received header value" value={headerValue} />
				) : (
					headerName && (
						<div className="evidence__field evidence__field--inline">
							<dt>Status</dt>
							<dd>
								<span className="seopill seopill--warn">Missing from HTTP response</span>
							</dd>
						</div>
					)
				)}
			</dl>
			{cookies.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Insecure cookies ({cookies.length})</span>
					<ul className="evcard__list">
						{cookies.map((cookie, idx) => (
							<li key={`${idx}-${cookie.name}`}>
								<code className="mono">{cookie.name}</code>
								{cookie.issues.length > 0 && (
									<span className="muted"> — {cookie.issues.join(', ')}</span>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
			{resources.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Mixed-content HTTP resources (
						{typeof data.totalCount === 'number' ? data.totalCount : resources.length})
					</span>
					<ul className="evcard__list mono">
						{resources.map((res) => (
							<li key={res}>{res}</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
