import { EvidenceField } from '../EvidenceCode';
import { asNumber, asRecord, asString, asStringArray } from './parse';

interface SitemapLocEntry {
	tag: 'loc' | 'image:loc';
	url: string;
	badge: string;
	detail: string | null;
}

export function SitemapSeoEvidence({ data }: { data: Record<string, unknown> }) {
	const sitemapUrl = asString(data.sitemapUrl ?? data.sitemap ?? data.sourceSitemap);
	const uniformLastmod = asString(
		data.uniformLastmod ?? data.lastmod ?? data.lastmodValue ?? data.sharedLastmod
	);
	const lastmodCount = asNumber(
		data.uniformLastmodCount ?? data.lastmodCount ?? data.affectedUrls ?? data.urlCount
	);
	const priorityCount = asNumber(data.priorityCount ?? data.deprecatedPriorityCount);
	const changefreqCount = asNumber(
		data.changefreqCount ?? data.changeFreqCount ?? data.deprecatedChangefreqCount
	);
	const invalidLastmods = asStringArray(data.invalidLastmods ?? data.invalidLastmodValues);

	const locEntries: SitemapLocEntry[] = [];

	const singleImageLoc = asString(data.imageLoc ?? data['image:loc'] ?? data.imageUrl);
	const singleLoc = asString(data.loc ?? data.pageLoc ?? (singleImageLoc ? null : data.url));
	const singleStatus = asNumber(data.status ?? data.statusCode ?? data.httpStatus);
	const singleContentType = asString(data.contentType ?? data.mimeType);
	const singleError = asString(data.error ?? data.reason ?? data.statusError);
	const singleCanonical = asString(data.canonicalUrl ?? data.canonical);

	const singleTargetUrl = singleImageLoc ?? singleLoc;
	if (singleTargetUrl) {
		const isImage = Boolean(singleImageLoc);
		const badgeParts = [
			singleStatus !== null ? `HTTP ${singleStatus}` : null,
			singleContentType ? singleContentType : null,
			singleError ? singleError : null
		].filter(Boolean);
		const detailParts = [
			isImage && singleLoc ? `in <loc> ${singleLoc}` : null,
			singleCanonical ? `canonical → ${singleCanonical}` : null
		].filter(Boolean);
		locEntries.push({
			tag: isImage ? 'image:loc' : 'loc',
			url: singleTargetUrl,
			badge: badgeParts.length > 0 ? badgeParts.join(' · ') : 'Flagged',
			detail: detailParts.length > 0 ? detailParts.join(' · ') : null
		});
	}

	const rawCollections: { items: unknown; defaultTag: 'loc' | 'image:loc' }[] = [
		{ items: data.entries ?? data.urls ?? data.brokenUrls ?? data.locErrors, defaultTag: 'loc' },
		{
			items: data.images ?? data.brokenImages ?? data.imageLocErrors,
			defaultTag: 'image:loc'
		},
		{ items: data.canonicalMismatches, defaultTag: 'loc' }
	];

	for (const { items, defaultTag } of rawCollections) {
		if (!Array.isArray(items)) continue;
		for (const item of items) {
			if (typeof item === 'string' && item.trim()) {
				locEntries.push({
					tag: defaultTag,
					url: item.trim(),
					badge: defaultTag === 'image:loc' ? '<image:loc>' : '<loc>',
					detail: null
				});
				continue;
			}
			const rec = asRecord(item);
			if (!rec) continue;
			const imgUrl = asString(rec.imageLoc ?? rec['image:loc'] ?? rec.imageUrl);
			const pageUrl = asString(rec.loc ?? rec.pageLoc ?? rec.url);
			const tag: 'loc' | 'image:loc' = imgUrl ? 'image:loc' : defaultTag;
			const url = imgUrl ?? pageUrl;
			if (!url) continue;
			const st = asNumber(rec.status ?? rec.statusCode ?? rec.httpStatus);
			const ct = asString(rec.contentType ?? rec.mimeType);
			const err = asString(rec.error ?? rec.reason ?? rec.statusError);
			const canon = asString(rec.canonical ?? rec.canonicalUrl);
			const badgeParts = [st !== null ? `HTTP ${st}` : null, ct, err].filter(Boolean);
			const detailParts = [
				imgUrl && pageUrl ? `in <loc> ${pageUrl}` : null,
				canon ? `canonical → ${canon}` : null
			].filter(Boolean);
			locEntries.push({
				tag,
				url,
				badge:
					badgeParts.length > 0 ? badgeParts.join(' · ') : canon ? 'Canonical mismatch' : 'Flagged',
				detail: detailParts.length > 0 ? detailParts.join(' · ') : null
			});
		}
	}

	const missingPages = asStringArray(data.missingPages ?? data.unlistedPages);

	const hasAny =
		sitemapUrl !== null ||
		locEntries.length > 0 ||
		missingPages.length > 0 ||
		priorityCount !== null ||
		changefreqCount !== null ||
		uniformLastmod !== null ||
		invalidLastmods.length > 0;

	if (!hasAny) return null;

	return (
		<section className="evcard" aria-label="Sitemap & image SEO evidence">
			<h3 className="imodal__pane-h">Sitemap &amp; image-sitemap evidence</h3>

			{sitemapUrl && <EvidenceField label="Sitemap URL" value={sitemapUrl} />}

			{(priorityCount !== null || changefreqCount !== null || uniformLastmod !== null) && (
				<div className="evcard__group">
					<span className="evcard__label">Sitemap tag hygiene</span>
					<div className="seocard__pills">
						{priorityCount !== null && (
							<span className="seopill seopill--warn mono num">
								&lt;priority&gt; tags: {priorityCount.toLocaleString()}
							</span>
						)}
						{changefreqCount !== null && (
							<span className="seopill seopill--warn mono num">
								&lt;changefreq&gt; tags: {changefreqCount.toLocaleString()}
							</span>
						)}
						{uniformLastmod !== null && (
							<span className="seopill seopill--warn mono">
								Uniform &lt;lastmod&gt;: {uniformLastmod}
								{lastmodCount !== null ? ` (${lastmodCount.toLocaleString()} URLs)` : ''}
							</span>
						)}
					</div>
				</div>
			)}

			{invalidLastmods.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Invalid &lt;lastmod&gt; values ({invalidLastmods.length})
					</span>
					<ul className="evcard__list mono">
						{invalidLastmods.slice(0, 12).map((val) => (
							<li key={val}>{val}</li>
						))}
					</ul>
				</div>
			)}

			{locEntries.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						&lt;loc&gt; &amp; &lt;image:loc&gt; checks ({locEntries.length})
					</span>
					<ul className="evcard__links">
						{locEntries.slice(0, 15).map((entry, idx) => (
							<li key={`${idx}-${entry.tag}-${entry.url}`} className="evcard__link-item">
								<div className="evcard__link-head">
									<span className="seopill mono">&lt;{entry.tag}&gt;</span>
									<span className="seopill seopill--warn mono">{entry.badge}</span>
									<code className="evcard__link-url mono">{entry.url}</code>
								</div>
								{entry.detail && <p className="evcard__link-detail mono muted">{entry.detail}</p>}
							</li>
						))}
					</ul>
				</div>
			)}

			{missingPages.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Indexable pages missing from sitemap ({missingPages.length})
					</span>
					<ul className="evcard__list mono">
						{missingPages.slice(0, 15).map((url) => (
							<li key={url}>{url}</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
