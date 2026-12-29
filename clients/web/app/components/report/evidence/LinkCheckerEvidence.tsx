import { asStringArray } from './parse';

interface LinkEvidenceEntry {
	url: string;
	status: number | null;
	error: string | null;
	chain: string[];
}

export function LinkCheckerEvidence({ data }: { data: Record<string, unknown> }) {
	const rawLinks = Array.isArray(data.links) ? data.links : [];
	const structuredLinks: LinkEvidenceEntry[] = [];
	const snippetLinks: string[] = [];

	for (const item of rawLinks) {
		if (typeof item === 'string') {
			snippetLinks.push(item);
		} else if (item && typeof item === 'object') {
			const rec = item as Record<string, unknown>;
			const url = typeof rec.url === 'string' ? rec.url : '';
			if (!url) continue;
			const status = typeof rec.status === 'number' ? rec.status : null;
			const error = typeof rec.error === 'string' ? rec.error : null;
			const chain = asStringArray(rec.chain ?? rec.redirects);
			structuredLinks.push({ url, status, error, chain });
		}
	}

	if (structuredLinks.length === 0 && snippetLinks.length === 0) return null;

	return (
		<section className="evcard" aria-label="Link check evidence">
			<h3 className="imodal__pane-h">Link &amp; redirect evidence</h3>
			{structuredLinks.length > 0 && (
				<ul className="evcard__links">
					{structuredLinks.map((entry, idx) => {
						const statusBadge =
							entry.status && entry.status >= 400
								? `HTTP ${entry.status}`
								: entry.error
									? `Error: ${entry.error}`
									: entry.status
										? `HTTP ${entry.status}`
										: entry.chain.length > 0
											? `${entry.chain.length} redirects`
											: 'Unverified';
						const hops =
							entry.chain.length > 0
								? entry.chain[0] === entry.url
									? entry.chain
									: [entry.url, ...entry.chain]
								: [];
						return (
							<li key={`${idx}-${entry.url}`} className="evcard__link-item">
								<div className="evcard__link-head">
									<span className="seopill seopill--warn mono">{statusBadge}</span>
									<code className="evcard__link-url mono">{entry.url}</code>
								</div>
								{hops.length > 1 && (
									<div className="evcard__chain" aria-label="Redirect chain">
										{hops.map((hop, hopIndex) => (
											<span key={`${hopIndex}-${hop}`} className="evcard__hop">
												{hopIndex > 0 && (
													<span className="evcard__hop-arrow" aria-hidden="true">
														→
													</span>
												)}
												<code className="mono">{hop}</code>
											</span>
										))}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
			{snippetLinks.length > 0 && (
				<ul className="evcard__list mono">
					{snippetLinks.map((snippet, idx) => (
						<li key={`${idx}-${snippet}`}>{snippet}</li>
					))}
				</ul>
			)}
		</section>
	);
}
