import { EvidenceField } from '../EvidenceCode';
import { asRecord, asString, asStringArray } from './parse';

interface UnresolvedIdTarget {
	id: string;
	detail: string | null;
}

function parseUnresolvedIdTargets(value: unknown): UnresolvedIdTarget[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (typeof entry === 'string' && entry.trim()) {
			return [{ id: entry.trim(), detail: null }];
		}
		const rec = asRecord(entry);
		if (!rec) return [];
		const id = asString(rec['@id'] ?? rec.id ?? rec.targetId ?? rec.target);
		if (!id) return [];
		const prop = asString(rec.property ?? rec.field);
		const from = asString(rec.referencedFrom ?? rec.sourceId ?? rec.pageUrl);
		const parts = [prop ? `via ${prop}` : null, from ? `from ${from}` : null].filter(Boolean);
		return [{ id, detail: parts.length > 0 ? parts.join(' ') : null }];
	});
}

export function SchemaSeoEvidence({ data }: { data: Record<string, unknown> }) {
	const schemaTypes = [
		...new Set([
			...asStringArray(data['@type']),
			...asStringArray(data.schemaType ?? data.entityType ?? data.type),
			...asStringArray(data.schemaTypes ?? data.types)
		])
	];
	const schemaId = asString(data['@id'] ?? data.schemaId ?? data.entityId ?? data.nodeId);
	const missingFields = asStringArray(
		data.missingFields ?? data.missingRequiredFields ?? data.missingRequired ?? data.requiredFields
	);
	const recommendedFields = asStringArray(
		data.recommendedFields ?? data.missingRecommendedFields ?? data.missingRecommended
	);
	const unresolvedTargets = parseUnresolvedIdTargets(
		data.unresolvedIds ??
			data.unresolvedIdTargets ??
			data.unresolvedTargets ??
			data.danglingIds ??
			data.brokenIdReferences
	);
	const telephone = asString(data.telephone ?? data.phone ?? data.rawPhone);
	const expectedFormat = asString(data.expectedFormat ?? data.suggestedE164 ?? data.expected);
	const parseError = asString(data.parseError ?? data.syntaxError ?? data.error);
	const invalidFields = Array.isArray(data.invalidFields ?? data.fieldErrors)
		? ((data.invalidFields ?? data.fieldErrors) as unknown[]).flatMap((item) => {
				if (typeof item === 'string' && item.trim()) return [item.trim()];
				const rec = asRecord(item);
				if (!rec) return [];
				const field = asString(rec.field ?? rec.property ?? rec.path);
				const reason = asString(rec.reason ?? rec.message ?? rec.expected);
				const val = asString(rec.value);
				if (field && reason) return [`${field}${val ? ` (${val})` : ''}: ${reason}`];
				return field ? [field] : reason ? [reason] : [];
			})
		: [];
	const rawJsonLd = asString(data.rawJsonLd ?? data.jsonLd ?? data.snippet);

	const hasAny =
		schemaTypes.length > 0 ||
		schemaId !== null ||
		missingFields.length > 0 ||
		recommendedFields.length > 0 ||
		unresolvedTargets.length > 0 ||
		telephone !== null ||
		parseError !== null ||
		invalidFields.length > 0 ||
		rawJsonLd !== null;

	if (!hasAny) return null;

	return (
		<section className="evcard" aria-label="Rich Results & Schema.org evidence">
			<h3 className="imodal__pane-h">Rich Results &amp; Schema.org evidence</h3>

			{(schemaTypes.length > 0 || schemaId || telephone) && (
				<dl className="evcard__kv">
					{schemaTypes.length > 0 && (
						<div className="evcard__kv-row">
							<dt>@type</dt>
							<dd>
								<div className="seocard__pills">
									{schemaTypes.map((type) => (
										<span key={type} className="seopill mono">
											{type}
										</span>
									))}
								</div>
							</dd>
						</div>
					)}
					{schemaId && (
						<div className="evcard__kv-row">
							<dt>@id</dt>
							<dd className="mono">{schemaId}</dd>
						</div>
					)}
					{telephone && (
						<div className="evcard__kv-row">
							<dt>telephone</dt>
							<dd className="mono">
								{telephone}
								{expectedFormat && <span className="muted"> (expected: {expectedFormat})</span>}
							</dd>
						</div>
					)}
				</dl>
			)}

			{parseError && <EvidenceField label="JSON-LD parse error" value={parseError} />}

			{missingFields.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Missing required fields ({missingFields.length})</span>
					<div className="seocard__pills">
						{missingFields.map((field) => (
							<span key={field} className="seopill seopill--warn mono">
								Missing {field}
							</span>
						))}
					</div>
				</div>
			)}

			{recommendedFields.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">
						Missing recommended fields ({recommendedFields.length})
					</span>
					<div className="seocard__pills">
						{recommendedFields.map((field) => (
							<span key={field} className="seopill mono">
								Recommended: {field}
							</span>
						))}
					</div>
				</div>
			)}

			{invalidFields.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Invalid field values ({invalidFields.length})</span>
					<ul className="evcard__list mono">
						{invalidFields.map((entry) => (
							<li key={entry}>{entry}</li>
						))}
					</ul>
				</div>
			)}

			{unresolvedTargets.length > 0 && (
				<div className="evcard__group">
					<span className="evcard__label">Unresolved @id targets ({unresolvedTargets.length})</span>
					<ul className="evcard__list mono">
						{unresolvedTargets.map((target, idx) => (
							<li key={`${idx}-${target.id}`}>
								<code>{target.id}</code>
								{target.detail && <span className="muted"> ({target.detail})</span>}
							</li>
						))}
					</ul>
				</div>
			)}

			{rawJsonLd && <EvidenceField label="JSON-LD block" value={rawJsonLd} multiline />}
		</section>
	);
}
