import {
	asNonEmptyString,
	buildSchemaNodes,
	cleanPageUrl,
	extractFailingEntityIds,
	extractNormalizedTypes,
	formatSuggestedE164Phone,
	hasNonEmptyValue,
	isInternationalPhoneFormat,
	isLocalBusinessType,
	isOrganizationOrLocalBusinessType,
	isPhoneBearingType,
	isServiceType,
	jsonLdRemediation,
	parseFiniteNumber
} from './helpers';
import type { FlattenedSchemaEntity, PageSchemaData, SchemaCheck } from './types';

function checkLocalBusinessAddressFields(addressValue: unknown): string[] {
	if (!hasNonEmptyValue(addressValue)) {
		return ['address', 'streetAddress', 'postalCode'];
	}
	const candidates = Array.isArray(addressValue) ? addressValue : [addressValue];
	const objectAddresses = candidates.filter(
		(item): item is Record<string, unknown> =>
			Boolean(item) && typeof item === 'object' && !Array.isArray(item)
	);
	if (objectAddresses.length === 0) {
		return ['streetAddress', 'postalCode'];
	}

	const anyComplete = objectAddresses.some(
		(addr) =>
			asNonEmptyString(addr.streetAddress) !== undefined &&
			asNonEmptyString(addr.postalCode) !== undefined
	);
	if (anyComplete) {
		return [];
	}

	const first = objectAddresses[0] ?? {};
	const missing: string[] = [];
	if (!asNonEmptyString(first.streetAddress)) {
		missing.push('streetAddress');
	}
	if (!asNonEmptyString(first.postalCode)) {
		missing.push('postalCode');
	}
	return missing;
}

function extractPhoneStrings(rawTelephone: unknown): string[] {
	if (typeof rawTelephone === 'string' && rawTelephone.trim()) {
		return [rawTelephone.trim()];
	}
	if (Array.isArray(rawTelephone)) {
		return rawTelephone
			.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
			.map((item) => item.trim());
	}
	return [];
}

function hasValidSameAsUrls(rawSameAs: unknown): boolean {
	if (typeof rawSameAs === 'string') {
		return /^https?:\/\/\S+/i.test(rawSameAs.trim());
	}
	if (Array.isArray(rawSameAs)) {
		return rawSameAs.some(
			(item) => typeof item === 'string' && /^https?:\/\/\S+/i.test(item.trim())
		);
	}
	return false;
}

function summarizeEntitySnippet(item: FlattenedSchemaEntity, extraKeys: string[]): string {
	const subset: Record<string, unknown> = {
		'@type': item.types.length === 1 ? item.types[0] : item.types
	};
	if (item.id) {
		subset['@id'] = item.id;
	}
	if (item.name) {
		subset.name = item.name;
	}
	for (const key of extraKeys) {
		if (item.entity[key] !== undefined) {
			subset[key] = item.entity[key];
		}
	}
	return JSON.stringify(subset, null, 2);
}

function collectSearchActionEntities(entities: FlattenedSchemaEntity[]): FlattenedSchemaEntity[] {
	const searchActions: FlattenedSchemaEntity[] = [];
	const seenActionObjs = new WeakSet();

	for (const ent of entities) {
		if (ent.types.includes('SearchAction') && !seenActionObjs.has(ent.entity)) {
			seenActionObjs.add(ent.entity);
			searchActions.push(ent);
		}
		if (!ent.types.includes('WebSite') || !hasNonEmptyValue(ent.entity.potentialAction)) {
			continue;
		}
		const actions: unknown[] = Array.isArray(ent.entity.potentialAction)
			? ent.entity.potentialAction
			: [ent.entity.potentialAction];
		for (const rawAct of actions) {
			if (!rawAct || typeof rawAct !== 'object' || Array.isArray(rawAct)) {
				continue;
			}
			const actObj = rawAct as Record<string, unknown>;
			const actTypes = extractNormalizedTypes(actObj);
			if (actTypes.includes('SearchAction') && !seenActionObjs.has(actObj)) {
				seenActionObjs.add(actObj);
				const inheritedId = ent.id ?? ent.ownerId;
				searchActions.push({
					types: actTypes,
					...(inheritedId ? { ownerId: inheritedId } : {}),
					entity: actObj,
					isTopLevel: false,
					selector: ent.selector,
					html: ent.html
				});
			}
		}
	}

	return searchActions;
}

function validateGeoAndContactEntities(params: {
	geoCoords: FlattenedSchemaEntity[];
	geoCircles: FlattenedSchemaEntity[];
	contactPoints: FlattenedSchemaEntity[];
	problems: string[];
	failingEntities: FlattenedSchemaEntity[];
}): void {
	const { geoCoords, geoCircles, contactPoints, problems, failingEntities } = params;

	for (const geo of geoCoords) {
		const lat = parseFiniteNumber(geo.entity.latitude);
		const lng = parseFiniteNumber(geo.entity.longitude);
		const beforeLen = problems.length;
		if (lat === null || lng === null) {
			problems.push('GeoCoordinates is missing valid numeric "latitude" and/or "longitude"');
		} else {
			if (lat < -90 || lat > 90) {
				problems.push(`GeoCoordinates "latitude" (${lat}) is outside [-90, 90]`);
			}
			if (lng < -180 || lng > 180) {
				problems.push(`GeoCoordinates "longitude" (${lng}) is outside [-180, 180]`);
			}
		}
		if (problems.length > beforeLen) {
			failingEntities.push(geo);
		}
	}

	for (const circle of geoCircles) {
		const beforeLen = problems.length;
		if (!hasNonEmptyValue(circle.entity.geoMidpoint)) {
			problems.push('GeoCircle is missing required "geoMidpoint"');
		}
		const radiusNum = parseFiniteNumber(circle.entity.geoRadius);
		if (!hasNonEmptyValue(circle.entity.geoRadius) || (radiusNum !== null && radiusNum <= 0)) {
			problems.push('GeoCircle is missing required "geoRadius"');
		}
		if (problems.length > beforeLen) {
			failingEntities.push(circle);
		}
	}

	for (const cp of contactPoints) {
		const beforeLen = problems.length;
		if (!asNonEmptyString(cp.entity.contactType)) {
			problems.push('ContactPoint is missing required "contactType"');
		}
		const hasMethod =
			hasNonEmptyValue(cp.entity.telephone) ||
			hasNonEmptyValue(cp.entity.email) ||
			hasNonEmptyValue(cp.entity.url);
		if (!hasMethod) {
			problems.push(
				'ContactPoint is missing all contact methods ("telephone", "email", and "url")'
			);
		}
		if (problems.length > beforeLen) {
			failingEntities.push(cp);
		}
	}
}

function validateSearchActionEntity(sa: FlattenedSchemaEntity): string[] {
	const problems: string[] = [];
	const rawTarget: unknown = Array.isArray(sa.entity.target)
		? sa.entity.target[0]
		: sa.entity.target;
	let targetTemplate: string | undefined;
	if (typeof rawTarget === 'string') {
		targetTemplate = asNonEmptyString(rawTarget);
	} else if (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)) {
		const tObj = rawTarget as Record<string, unknown>;
		targetTemplate = asNonEmptyString(tObj.urlTemplate) ?? asNonEmptyString(tObj.url);
	}
	targetTemplate ??= asNonEmptyString(sa.entity.urlTemplate);

	const placeholders: string[] = [];
	if (targetTemplate) {
		const placeholderRegex = /\{([A-Za-z0-9_.-]+)\}/g;
		let m: RegExpExecArray | null;
		while ((m = placeholderRegex.exec(targetTemplate)) !== null) {
			if (m[1]) {
				placeholders.push(m[1]);
			}
		}
	}

	if (!targetTemplate) {
		problems.push('SearchAction is missing "target" URL template (or "urlTemplate")');
	} else if (placeholders.length === 0) {
		problems.push(
			`SearchAction target "${targetTemplate}" lacks a "{search_term_string}" placeholder variable`
		);
	}

	const rawQi = sa.entity['query-input'] ?? sa.entity.queryInput;
	let queryInputVar: string | undefined;
	if (typeof rawQi === 'string') {
		const nameMatch = /\bname\s*=\s*["']?([A-Za-z0-9_.-]+)["']?/i.exec(rawQi);
		if (nameMatch?.[1]) {
			queryInputVar = nameMatch[1];
		} else if (/^[A-Za-z0-9_.-]+$/.test(rawQi.trim())) {
			queryInputVar = rawQi.trim();
		}
	} else if (rawQi && typeof rawQi === 'object' && !Array.isArray(rawQi)) {
		queryInputVar = asNonEmptyString((rawQi as Record<string, unknown>).valueName);
	}

	if (!queryInputVar) {
		problems.push('SearchAction is missing "query-input" variable declaration');
	} else if (placeholders.length > 0 && !placeholders.includes(queryInputVar)) {
		problems.push(
			`SearchAction query-input "${queryInputVar}" does not match target placeholder "{${placeholders[0]}}"`
		);
	}

	return problems;
}

export const BUSINESS_SCHEMA_CHECKS: SchemaCheck[] = [
	{
		id: 'jsonld-syntax',
		title: 'Invalid JSON-LD Structured Data Syntax',
		severity: 'serious',
		category: 'structured-data',
		helpUrl:
			'https://developers.google.com/search/docs/appearance/structured-data/intro-structured-data',
		howToFix:
			'Ensure every <script type="application/ld+json"> tag contains valid RFC 8259 JSON without trailing commas, comments, or unescaped quotes.',
		check: (data: PageSchemaData) => {
			if (data.blocks.length === 0) {
				return null;
			}
			const invalidBlocks = data.blocks.filter((b) => Boolean(b.parseError));
			const first = invalidBlocks[0];
			if (!first) {
				return { passed: true, message: '' };
			}
			const nodes = buildSchemaNodes(
				invalidBlocks,
				'Fix invalid JSON syntax inside <script type="application/ld+json">.'
			);
			return {
				passed: false,
				message: `Found ${invalidBlocks.length} <script type="application/ld+json"> block(s) with invalid JSON syntax (${first.parseError ?? 'parse error'}). Google ignores unparseable JSON-LD blocks.`,
				details: {
					invalidBlockCount: invalidBlocks.length,
					errors: invalidBlocks.slice(0, 10).map((b) => ({
						selector: b.selector,
						parseError: b.parseError,
						snippet: b.raw.slice(0, 200)
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary: 'Replace malformed JSON-LD with valid double-quoted JSON syntax.',
					language: 'html',
					beforeCode: first.html,
					afterCode: `<script type="application/ld+json">\n${JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': 'WebPage',
							name: data.title ?? 'Page Title',
							url: cleanPageUrl(data.url)
						},
						null,
						2
					)}\n</script>`
				})
			};
		}
	},
	{
		id: 'localbusiness-address',
		title: 'LocalBusiness Schema Missing Complete PostalAddress',
		severity: 'moderate',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/local-business',
		howToFix:
			'For storefronts, add streetAddress and postalCode inside PostalAddress. Pure service-area businesses without a public storefront should either include their registered business address or model the public entity as Organization paired with areaServed.',
		check: (data: PageSchemaData) => {
			const localBusinesses = data.entities.filter((e) => e.types.some(isLocalBusinessType));
			if (localBusinesses.length === 0) {
				return null;
			}

			const failing: {
				entity: FlattenedSchemaEntity;
				missingFields: string[];
			}[] = [];
			for (const lb of localBusinesses) {
				const missingFields = checkLocalBusinessAddressFields(lb.entity.address);
				if (missingFields.length > 0) {
					failing.push({ entity: lb, missingFields });
				}
			}

			const first = failing[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const primaryType = first.entity.types[0] ?? 'LocalBusiness';
			const businessName = first.entity.name ?? data.title ?? 'Business Name';
			const businessUrl = first.entity.url ?? cleanPageUrl(data.url);
			const existingAddr =
				first.entity.entity.address &&
				typeof first.entity.entity.address === 'object' &&
				!Array.isArray(first.entity.entity.address)
					? (first.entity.entity.address as Record<string, unknown>)
					: {};
			const nodes = buildSchemaNodes(
				failing.map((f) => f.entity),
				'Include streetAddress and postalCode on LocalBusiness.address, or use Organization + areaServed for non-storefront service-area businesses.'
			);
			const entityIds = extractFailingEntityIds(failing.map((f) => f.entity));

			return {
				passed: false,
				message: `${primaryType} "${businessName}" has address missing ${first.missingFields.join(' and ')}. Google LocalBusiness Rich Results requires a full PostalAddress with streetAddress and postalCode for storefronts; pure service-area businesses without a public storefront should either include their registered streetAddress/postalCode or use Organization with areaServed.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					entities: failing.map((f) => ({
						name: f.entity.name ?? null,
						types: f.entity.types,
						missingFields: f.missingFields
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Storefronts: provide streetAddress and postalCode in PostalAddress. Service-area businesses without a storefront: include registered address or pair Organization with areaServed.',
					beforeCode: summarizeEntitySnippet(first.entity, ['address', 'areaServed']),
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': primaryType,
							...(first.entity.id ? { '@id': first.entity.id } : {}),
							name: businessName,
							url: businessUrl,
							address: {
								'@type': 'PostalAddress',
								streetAddress:
									asNonEmptyString(existingAddr.streetAddress) ?? '100 King St W, Suite 5600',
								addressLocality: asNonEmptyString(existingAddr.addressLocality) ?? 'Toronto',
								addressRegion: asNonEmptyString(existingAddr.addressRegion) ?? 'ON',
								postalCode: asNonEmptyString(existingAddr.postalCode) ?? 'M5X 1C9',
								addressCountry: asNonEmptyString(existingAddr.addressCountry) ?? 'CA'
							},
							areaServed: first.entity.entity.areaServed ?? [
								{
									'@type': 'City',
									name: asNonEmptyString(existingAddr.addressLocality) ?? 'Toronto'
								}
							]
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'localbusiness-recommended',
		title: 'LocalBusiness Schema Missing Recommended Rich Result Properties',
		severity: 'minor',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/local-business',
		howToFix:
			'Add recommended Google Rich Result fields (image, telephone, priceRange, and openingHoursSpecification) to LocalBusiness structured data.',
		check: (data: PageSchemaData) => {
			const localBusinesses = data.entities.filter((e) => e.types.some(isLocalBusinessType));
			if (localBusinesses.length === 0) {
				return null;
			}

			const recommendedFields = [
				'priceRange',
				'image',
				'telephone',
				'openingHoursSpecification'
			] as const;

			const failing: { entity: FlattenedSchemaEntity; missingProperties: string[] }[] = [];
			for (const lb of localBusinesses) {
				const missingProperties = recommendedFields.filter(
					(prop) => !hasNonEmptyValue(lb.entity[prop])
				);
				if (missingProperties.length > 0) {
					failing.push({ entity: lb, missingProperties });
				}
			}

			const first = failing[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const primaryType = first.entity.types[0] ?? 'LocalBusiness';
			const businessName = first.entity.name ?? data.title ?? 'Business Name';
			const businessUrl = first.entity.url ?? cleanPageUrl(data.url);
			const nodes = buildSchemaNodes(
				failing.map((f) => f.entity),
				`Add missing LocalBusiness recommended properties: ${first.missingProperties.join(', ')}.`
			);
			const entityIds = extractFailingEntityIds(failing.map((f) => f.entity));

			return {
				passed: false,
				message: `${primaryType} "${businessName}" omits Google-recommended Rich Result properties: ${first.missingProperties.join(', ')}.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					entities: failing.map((f) => ({
						name: f.entity.name ?? null,
						types: f.entity.types,
						missingProperties: f.missingProperties
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Include priceRange, image, telephone, and openingHoursSpecification on LocalBusiness.',
					beforeCode: summarizeEntitySnippet(first.entity, [
						'priceRange',
						'image',
						'telephone',
						'openingHoursSpecification'
					]),
					afterCode: JSON.stringify(
						{
							'@type': primaryType,
							...(first.entity.id ? { '@id': first.entity.id } : {}),
							name: businessName,
							url: businessUrl,
							image: first.entity.entity.image ?? `${businessUrl.replace(/\/$/, '')}/og-image.jpg`,
							telephone:
								asNonEmptyString(first.entity.entity.telephone) !== undefined
									? formatSuggestedE164Phone(String(first.entity.entity.telephone))
									: '+1-555-234-5678',
							priceRange: asNonEmptyString(first.entity.entity.priceRange) ?? '$$',
							openingHoursSpecification: first.entity.entity.openingHoursSpecification ?? [
								{
									'@type': 'OpeningHoursSpecification',
									dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
									opens: '08:00',
									closes: '18:00'
								}
							]
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'phone-format',
		title: 'Schema Telephone Not in International E.164 Format',
		severity: 'minor',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/local-business',
		howToFix:
			'Format telephone values in JSON-LD with a leading "+" country code in international E.164 notation (for example, "+1-647-995-4215").',
		check: (data: PageSchemaData) => {
			const phoneEntities = data.entities.filter(
				(e) =>
					e.types.some(isPhoneBearingType) && extractPhoneStrings(e.entity.telephone).length > 0
			);
			if (phoneEntities.length === 0) {
				return null;
			}

			const invalidPhones: {
				entity: FlattenedSchemaEntity;
				rawPhone: string;
				suggestedE164: string;
			}[] = [];

			for (const item of phoneEntities) {
				for (const phone of extractPhoneStrings(item.entity.telephone)) {
					if (!isInternationalPhoneFormat(phone)) {
						invalidPhones.push({
							entity: item,
							rawPhone: phone,
							suggestedE164: formatSuggestedE164Phone(phone)
						});
					}
				}
			}

			const first = invalidPhones[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const primaryType = first.entity.types[0] ?? 'LocalBusiness';
			const nodes = buildSchemaNodes(
				invalidPhones.map((p) => p.entity),
				`Change telephone "${first.rawPhone}" to international E.164 format "${first.suggestedE164}".`
			);
			const entityIds = extractFailingEntityIds(invalidPhones.map((p) => p.entity));

			return {
				passed: false,
				message: `${primaryType} telephone "${first.rawPhone}" is missing an international country prefix. Google recommends E.164 / "+country" format such as "${first.suggestedE164}".`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					invalidPhones: invalidPhones.map((p) => ({
						entityName: p.entity.name ?? null,
						entityType: p.entity.types[0] ?? 'Thing',
						rawPhone: p.rawPhone,
						suggestedE164: p.suggestedE164
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary: `Replace "${first.rawPhone}" with international format "${first.suggestedE164}".`,
					beforeCode: JSON.stringify(
						{
							'@type': primaryType,
							...(first.entity.name ? { name: first.entity.name } : {}),
							telephone: first.rawPhone
						},
						null,
						2
					),
					afterCode: JSON.stringify(
						{
							'@type': primaryType,
							...(first.entity.name ? { name: first.entity.name } : {}),
							telephone: first.suggestedE164
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'missing-sameas',
		title: 'Organization / LocalBusiness Missing sameAs Profile Links',
		severity: 'minor',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/organization',
		howToFix:
			'Add a non-empty sameAs array linking official external profiles (Google Business Profile, LinkedIn, GitHub, BBB, or industry licensing directories) to strengthen Knowledge Graph entity reconciliation.',
		check: (data: PageSchemaData) => {
			const candidates = data.entities.filter(
				(e) =>
					e.types.some(isLocalBusinessType) ||
					(e.isTopLevel && e.types.some(isOrganizationOrLocalBusinessType))
			);
			if (candidates.length === 0) {
				return null;
			}

			const missing = candidates.filter((e) => !hasValidSameAsUrls(e.entity.sameAs));
			const first = missing[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const primaryType = first.types[0] ?? 'Organization';
			const entityName = first.name ?? data.title ?? 'Business Name';
			const entityUrl = first.url ?? cleanPageUrl(data.url);
			const slug =
				entityName
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '-')
					.replace(/^-|-$/g, '') || 'company';
			const nodes = buildSchemaNodes(
				missing,
				'Add a sameAs array of official profile URLs for Knowledge Graph entity reconciliation.'
			);
			const entityIds = extractFailingEntityIds(missing);

			return {
				passed: false,
				message: `${primaryType} "${entityName}" omits a valid sameAs profile list. Linking official profiles (Google Business Profile, LinkedIn, BBB/industry directories) helps Google reconcile your Knowledge Graph entity.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					entitiesMissingSameAs: missing.map((m) => ({
						name: m.name ?? null,
						types: m.types,
						id: m.id ?? null
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary: 'Add official profile URLs in sameAs on Organization / LocalBusiness.',
					beforeCode: summarizeEntitySnippet(first, ['url', 'sameAs']),
					afterCode: JSON.stringify(
						{
							'@type': primaryType,
							...(first.id ? { '@id': first.id } : {}),
							name: entityName,
							url: entityUrl,
							sameAs: [
								`https://www.linkedin.com/company/${slug}`,
								'https://www.google.com/maps?cid=YOUR_GOOGLE_BUSINESS_CID'
							]
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'unresolved-id-reference',
		title: 'Unresolved JSON-LD @id Reference on Page',
		severity: 'moderate',
		category: 'structured-data',
		helpUrl:
			'https://developers.google.com/search/docs/appearance/structured-data/intro-structured-data',
		howToFix:
			'Define the referenced @id entity within the current page @graph (or include inline @type, name, and url fallback properties) so Google indexing this URL standalone resolves the entity.',
		check: (data: PageSchemaData) => {
			const hasValidJsonLd = data.blocks.some((b) => !b.parseError && b.parsed !== undefined);
			if (!hasValidJsonLd) {
				return null;
			}

			const unresolved = data.idReferences.filter((ref) => !data.declaredIds.has(ref.id));
			const first = unresolved[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const uniqueIds = [...new Set(unresolved.map((u) => u.id))];
			let fallbackOrigin = cleanPageUrl(data.url);
			try {
				fallbackOrigin = `${new URL(first.id).origin}/`;
			} catch {
				// keep page url
			}
			const nodes = buildSchemaNodes(
				unresolved,
				`Define "${first.id}" in this page's @graph or add inline @type and name fallback.`
			);

			return {
				passed: false,
				message: `JSON-LD references ${uniqueIds.length} @id URI(s) (${uniqueIds.slice(0, 3).join(', ')}) via "${first.property}" that are not defined in this page's JSON-LD graph and lack inline @type/name fallbacks. When Google crawls or tests this URL standalone, "${first.id}" remains an unresolved stub.`,
				details: {
					unresolvedIds: unresolved.map((u) => ({
						id: u.id,
						property: u.property,
						parentType: u.parentType ?? null,
						status: 'unresolved-on-page',
						definedOnOtherPages: false,
						definedOnPages: []
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Include a minimal entity stub for the referenced @id in this page @graph (or inline @type + name + url).',
					beforeCode: JSON.stringify(
						{
							...(first.parentType ? { '@type': first.parentType } : {}),
							[first.property]: { '@id': first.id }
						},
						null,
						2
					),
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@graph': [
								{
									'@type': 'LocalBusiness',
									'@id': first.id,
									name: data.title ?? 'Business Name',
									url: fallbackOrigin
								},
								{
									'@type': first.parentType ?? 'Service',
									[first.property]: { '@id': first.id }
								}
							]
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'service-completeness',
		title: 'Service Schema Missing Core Properties',
		severity: 'minor',
		category: 'structured-data',
		helpUrl: 'https://schema.org/Service',
		howToFix: 'Ensure every Service entity specifies name, description, provider, and areaServed.',
		check: (data: PageSchemaData) => {
			const services = data.entities.filter((e) => e.types.some(isServiceType));
			if (services.length === 0) {
				return null;
			}

			const requiredFields = ['name', 'description', 'provider', 'areaServed'] as const;
			const failing: { entity: FlattenedSchemaEntity; missingFields: string[] }[] = [];
			for (const svc of services) {
				const missingFields = requiredFields.filter(
					(field) => !hasNonEmptyValue(svc.entity[field])
				);
				if (missingFields.length > 0) {
					failing.push({ entity: svc, missingFields });
				}
			}

			const first = failing[0];
			if (!first) {
				return { passed: true, message: '' };
			}

			const serviceName = first.entity.name ?? data.title ?? 'Commercial Service';
			const nodes = buildSchemaNodes(
				failing.map((f) => f.entity),
				`Add missing Service properties: ${first.missingFields.join(', ')}.`
			);
			const entityIds = extractFailingEntityIds(failing.map((f) => f.entity));

			return {
				passed: false,
				message: `Service "${serviceName}" is missing recommended completeness properties: ${first.missingFields.join(', ')}.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					incompleteServices: failing.map((f) => ({
						name: f.entity.name ?? null,
						types: f.entity.types,
						missingFields: f.missingFields
					}))
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary: 'Provide name, description, provider, and areaServed on every Service entity.',
					beforeCode: summarizeEntitySnippet(first.entity, [
						'description',
						'provider',
						'areaServed'
					]),
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': first.entity.types[0] ?? 'Service',
							name: serviceName,
							description:
								asNonEmptyString(first.entity.entity.description) ??
								`Professional ${serviceName} installation, maintenance, and support.`,
							provider: first.entity.entity.provider ?? {
								'@type': 'LocalBusiness',
								name: 'Your Business Name',
								url: cleanPageUrl(data.url)
							},
							areaServed: first.entity.entity.areaServed ?? {
								'@type': 'AdministrativeArea',
								name: 'Greater Toronto Area'
							}
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'geo-and-contactpoint',
		title: 'Invalid GeoCoordinates, GeoCircle, ContactPoint, or SearchAction Schema',
		severity: 'minor',
		category: 'structured-data',
		helpUrl: 'https://schema.org/ContactPoint',
		howToFix:
			'Provide valid numeric latitude [-90, 90] and longitude [-180, 180] on GeoCoordinates, geoMidpoint and geoRadius on GeoCircle, contactType plus telephone/email/url on ContactPoint, and a matching {placeholder} URL template + query-input on WebSite SearchAction.',
		check: (data: PageSchemaData) => {
			const geoCoords = data.entities.filter((e) => e.types.includes('GeoCoordinates'));
			const geoCircles = data.entities.filter((e) => e.types.includes('GeoCircle'));
			const contactPoints = data.entities.filter((e) => e.types.includes('ContactPoint'));
			const searchActions = collectSearchActionEntities(data.entities);

			if (
				geoCoords.length === 0 &&
				geoCircles.length === 0 &&
				contactPoints.length === 0 &&
				searchActions.length === 0
			) {
				return null;
			}

			const problems: string[] = [];
			const failingEntities: FlattenedSchemaEntity[] = [];

			validateGeoAndContactEntities({
				geoCoords,
				geoCircles,
				contactPoints,
				problems,
				failingEntities
			});

			for (const sa of searchActions) {
				const saProblems = validateSearchActionEntity(sa);
				if (saProblems.length > 0) {
					problems.push(...saProblems);
					failingEntities.push(sa);
				}
			}

			if (problems.length === 0) {
				return { passed: true, message: '' };
			}

			const uniqueProblems = [...new Set(problems)];
			const nodes = buildSchemaNodes(
				failingEntities,
				'Fix GeoCoordinates, GeoCircle, ContactPoint, or SearchAction properties.'
			);
			const entityIds = extractFailingEntityIds(failingEntities);
			const baseOrigin = (() => {
				try {
					return new URL(data.url).origin;
				} catch {
					return 'https://www.example.com';
				}
			})();

			return {
				passed: false,
				message: `Structured data construct validation failed: ${uniqueProblems.slice(0, 4).join('; ')}.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					problems: uniqueProblems
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Ensure GeoCoordinates, GeoCircle, ContactPoint, and SearchAction declare complete, valid Schema.org properties.',
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': 'WebSite',
							url: `${baseOrigin}/`,
							potentialAction: {
								'@type': 'SearchAction',
								target: `${baseOrigin}/search?q={search_term_string}`,
								'query-input': 'required name=search_term_string'
							}
						},
						null,
						2
					)
				})
			};
		}
	}
];
