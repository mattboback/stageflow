import {
	asNonEmptyString,
	buildSchemaNodes,
	cleanPageUrl,
	extractFailingEntityIds,
	extractNormalizedTypes,
	hasNonEmptyValue,
	isArticleType,
	isOrganizationOrLocalBusinessType,
	isValidIsoDateString,
	jsonLdRemediation,
	normalizeCompareUrl,
	parseFiniteNumber
} from './helpers';
import type { FlattenedSchemaEntity, PageSchemaData, SchemaCheck } from './types';

function stripHtmlTags(raw: string): string {
	return raw
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function hasDisallowedFaqHtml(raw: string): boolean {
	if (/<(?:script|style|iframe|object|embed|form|input|button|svg)\b/i.test(raw)) {
		return true;
	}
	return /\bon[a-z]+\s*=/i.test(raw);
}

function isGovOrHealthDomain(pageUrl: string): boolean {
	try {
		const host = new URL(pageUrl).hostname.toLowerCase();
		return (
			host.endsWith('.gov') ||
			host.includes('.gov.') ||
			host.endsWith('.mil') ||
			host.includes('health') ||
			host.includes('hospital') ||
			host.includes('clinic')
		);
	} catch {
		return false;
	}
}

function validateFaqEntity(faq: FlattenedSchemaEntity): string[] {
	const problems: string[] = [];
	const rawMain = faq.entity.mainEntity;
	const items = Array.isArray(rawMain) ? rawMain : rawMain ? [rawMain] : [];
	if (items.length === 0) {
		problems.push('FAQPage is missing a non-empty "mainEntity" Question list');
		return problems;
	}

	const seenQuestions = new Set<string>();
	for (const [idx, rawItem] of items.entries()) {
		if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
			problems.push(`Question #${idx + 1} is not a valid JSON object`);
			continue;
		}
		const q = rawItem as Record<string, unknown>;
		const qTypes = extractNormalizedTypes(q);
		if (!qTypes.includes('Question')) {
			problems.push(`mainEntity[${idx}] must have "@type": "Question"`);
		}
		const qName = asNonEmptyString(q.name);
		if (!qName) {
			problems.push(`Question #${idx + 1} is missing non-empty "name"`);
		} else {
			const normQ = qName.replace(/\s+/g, ' ').toLowerCase();
			if (seenQuestions.has(normQ)) {
				problems.push(`Duplicate FAQ Question "${qName.slice(0, 60)}"`);
			}
			seenQuestions.add(normQ);
		}

		const ans = q.acceptedAnswer;
		if (!ans || typeof ans !== 'object' || Array.isArray(ans)) {
			problems.push(`Question #${idx + 1} is missing "acceptedAnswer"`);
			continue;
		}
		const ansObj = ans as Record<string, unknown>;
		const ansTypes = extractNormalizedTypes(ansObj);
		if (!ansTypes.includes('Answer')) {
			problems.push(`Question #${idx + 1} acceptedAnswer must have "@type": "Answer"`);
		}
		const rawText = asNonEmptyString(ansObj.text);
		if (!rawText) {
			problems.push(`Question #${idx + 1} acceptedAnswer is missing "text"`);
		} else {
			if (stripHtmlTags(rawText).length < 20) {
				problems.push(`Question #${idx + 1} acceptedAnswer.text is shorter than 20 characters`);
			}
			if (hasDisallowedFaqHtml(rawText)) {
				problems.push(
					`Question #${idx + 1} acceptedAnswer.text contains disallowed HTML/script tags`
				);
			}
		}
	}

	return problems;
}

function extractBreadcrumbItemUrl(listItem: Record<string, unknown>): string | undefined {
	const rawItem = listItem.item;
	if (typeof rawItem === 'string' && rawItem.trim()) {
		return rawItem.trim();
	}
	if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
		const itemObj = rawItem as Record<string, unknown>;
		return asNonEmptyString(itemObj['@id']) ?? asNonEmptyString(itemObj.url);
	}
	return undefined;
}

function extractBreadcrumbItemName(listItem: Record<string, unknown>): string | undefined {
	const direct = asNonEmptyString(listItem.name);
	if (direct) {
		return direct;
	}
	const rawItem = listItem.item;
	if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
		return asNonEmptyString((rawItem as Record<string, unknown>).name);
	}
	return undefined;
}

function validateBreadcrumbEntity(bc: FlattenedSchemaEntity): string[] {
	const problems: string[] = [];
	const rawList = bc.entity.itemListElement;
	if (!Array.isArray(rawList) || rawList.length === 0) {
		problems.push('BreadcrumbList "itemListElement" must be a non-empty array of ListItem objects');
		return problems;
	}

	for (const [idx, rawEntry] of rawList.entries()) {
		const expectedPos = idx + 1;
		if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
			problems.push(`itemListElement[${idx}] is not a valid ListItem object`);
			continue;
		}
		const entry = rawEntry as Record<string, unknown>;
		const rawPos = entry.position;
		const numericPos =
			typeof rawPos === 'number'
				? rawPos
				: typeof rawPos === 'string' && /^\d+$/.test(rawPos.trim())
					? Number(rawPos.trim())
					: Number.NaN;

		if (!Number.isInteger(numericPos) || numericPos !== expectedPos) {
			const posLabel =
				typeof rawPos === 'number' || typeof rawPos === 'string' ? String(rawPos) : 'missing';
			problems.push(
				`itemListElement[${idx}] has position ${posLabel} (expected sequential position ${expectedPos})`
			);
		}

		if (!extractBreadcrumbItemName(entry)) {
			problems.push(`Breadcrumb item at position ${expectedPos} is missing non-empty "name"`);
		}

		const itemUrl = extractBreadcrumbItemUrl(entry);
		const isLast = idx === rawList.length - 1;
		if (!itemUrl) {
			if (!isLast) {
				problems.push(
					`Breadcrumb item at position ${expectedPos} is missing required absolute "item" URL`
				);
			}
		} else if (!/^https?:\/\/\S+/i.test(itemUrl)) {
			problems.push(
				`Breadcrumb item at position ${expectedPos} has non-absolute "item" URL "${itemUrl}" (must start with http:// or https://)`
			);
		}
	}

	return problems;
}

function isValidUrlCandidate(raw: string, baseUrl: string, requireHttpAbsolute: boolean): boolean {
	if (requireHttpAbsolute && !/^https?:\/\//i.test(raw)) {
		return false;
	}
	try {
		const parsed = new URL(raw, baseUrl);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

function validateArticleEntity(article: FlattenedSchemaEntity): string[] {
	const typeName = article.types[0] ?? 'Article';
	const problems: string[] = [];
	const headline = asNonEmptyString(article.entity.headline);
	if (!headline) {
		problems.push(`${typeName} is missing required "headline"`);
	} else if (headline.length > 110) {
		problems.push(
			`${typeName} "headline" is ${headline.length} characters (Google recommends <= 110 characters)`
		);
	}

	if (!hasNonEmptyValue(article.entity.image)) {
		problems.push(`${typeName} is missing recommended "image"`);
	}

	const datePublished = asNonEmptyString(article.entity.datePublished);
	if (!datePublished) {
		problems.push(`${typeName} is missing "datePublished"`);
	} else if (!isValidIsoDateString(datePublished)) {
		problems.push(`${typeName} has invalid ISO-8601 "datePublished" ("${datePublished}")`);
	}

	if (!hasNonEmptyValue(article.entity.author)) {
		problems.push(`${typeName} is missing "author"`);
	}

	return problems;
}

function validateProductEntity(product: FlattenedSchemaEntity): string[] {
	const problems: string[] = [];
	if (!asNonEmptyString(product.entity.name)) {
		problems.push('Product is missing required "name"');
	}
	if (!hasNonEmptyValue(product.entity.image)) {
		problems.push('Product is missing required "image"');
	}

	const rawOffers = product.entity.offers;
	const offersList = Array.isArray(rawOffers) ? rawOffers : rawOffers ? [rawOffers] : [];
	if (offersList.length === 0) {
		problems.push('Product is missing "offers" (with price, priceCurrency, and availability)');
		return problems;
	}

	for (const [idx, rawOffer] of offersList.entries()) {
		if (!rawOffer || typeof rawOffer !== 'object' || Array.isArray(rawOffer)) {
			problems.push(`Product offers[${idx}] must be an Offer object`);
			continue;
		}
		const offer = rawOffer as Record<string, unknown>;
		const priceVal = offer.price ?? offer.lowPrice;
		const validPrice =
			(typeof priceVal === 'number' && Number.isFinite(priceVal) && priceVal >= 0) ||
			(typeof priceVal === 'string' && /^\d+(?:\.\d+)?$/.test(priceVal.trim()));
		if (!validPrice) {
			problems.push(`Product offer is missing valid numeric "price"`);
		}

		const currency = asNonEmptyString(offer.priceCurrency);
		if (!currency || !/^[A-Z]{3}$/i.test(currency)) {
			problems.push(
				'Product offer is missing 3-letter ISO-4217 "priceCurrency" (e.g. "USD" or "CAD")'
			);
		}

		if (!asNonEmptyString(offer.availability)) {
			problems.push('Product offer is missing "availability" (e.g. "https://schema.org/InStock")');
		}
	}

	return problems;
}

export const RICH_RESULT_SCHEMA_CHECKS: SchemaCheck[] = [
	{
		id: 'faq-rich-result',
		title: 'Invalid FAQPage Rich Result Structured Data',
		severity: 'moderate',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/faqpage',
		howToFix:
			'Populate FAQPage.mainEntity with unique Question objects, each containing a non-empty name and an acceptedAnswer Answer with >= 20 characters of clean text (without script/style/form tags).',
		check: (data: PageSchemaData) => {
			const faqPages = data.entities.filter((e) => e.types.includes('FAQPage'));
			if (faqPages.length === 0) {
				return null;
			}

			const allProblems: string[] = [];
			const failingEntities: FlattenedSchemaEntity[] = [];
			for (const faq of faqPages) {
				const problems = validateFaqEntity(faq);
				if (problems.length > 0) {
					allProblems.push(...problems);
					failingEntities.push(faq);
				}
			}

			if (allProblems.length === 0) {
				return { passed: true, message: '' };
			}

			const commercialNote = !isGovOrHealthDomain(data.url)
				? 'Note: Google restricts expandable FAQ rich results in SERPs primarily to authoritative government and health sites, though valid FAQPage schema remains valuable for AI search and entity extraction.'
				: undefined;
			const nodes = buildSchemaNodes(
				failingEntities,
				'Fix FAQPage Question and acceptedAnswer structure.'
			);
			const entityIds = extractFailingEntityIds(failingEntities);

			return {
				passed: false,
				message: `FAQPage schema has ${allProblems.length} structural issue(s): ${allProblems.slice(0, 3).join('; ')}.${commercialNote ? ` ${commercialNote}` : ''}`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					problems: allProblems,
					...(commercialNote ? { eligibilityNote: commercialNote } : {})
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Ensure every FAQPage Question has a unique name and an acceptedAnswer with >= 20 characters of valid text.',
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': 'FAQPage',
							mainEntity: [
								{
									'@type': 'Question',
									name: 'How quickly can an installation be scheduled?',
									acceptedAnswer: {
										'@type': 'Answer',
										text: 'On-site consultations and installations are typically scheduled within 2 to 5 business days.'
									}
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
		id: 'breadcrumb-rich-result',
		title: 'Invalid BreadcrumbList Rich Result Structured Data',
		severity: 'moderate',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/breadcrumb',
		howToFix:
			'Use sequential 1..N integer positions on ListItem entries, include a non-empty name on every item, and provide absolute https:// item URLs on items 1..N-1.',
		check: (data: PageSchemaData) => {
			const breadcrumbs = data.entities.filter((e) => e.types.includes('BreadcrumbList'));
			if (breadcrumbs.length === 0) {
				return null;
			}

			const allProblems: string[] = [];
			const failingEntities: FlattenedSchemaEntity[] = [];
			for (const bc of breadcrumbs) {
				const problems = validateBreadcrumbEntity(bc);
				if (problems.length > 0) {
					allProblems.push(...problems);
					failingEntities.push(bc);
				}
			}

			if (allProblems.length === 0) {
				return { passed: true, message: '' };
			}

			let origin = 'https://example.com';
			try {
				origin = new URL(data.url).origin;
			} catch {
				// fallback origin
			}
			const nodes = buildSchemaNodes(
				failingEntities,
				'Fix BreadcrumbList sequential positions, names, and absolute item URLs.'
			);
			const entityIds = extractFailingEntityIds(failingEntities);

			return {
				passed: false,
				message: `BreadcrumbList schema failed Google Rich Results validation: ${allProblems.slice(0, 3).join('; ')}.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					problems: allProblems
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Ensure BreadcrumbList uses sequential 1..N positions, non-empty names, and absolute http(s):// item URLs.',
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': 'BreadcrumbList',
							itemListElement: [
								{
									'@type': 'ListItem',
									position: 1,
									name: 'Home',
									item: `${origin}/`
								},
								{
									'@type': 'ListItem',
									position: 2,
									name: data.title ?? 'Current Page',
									item: cleanPageUrl(data.url)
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
		id: 'image-license-metadata',
		title: 'Invalid ImageObject URL or Broken License Anchor Target',
		severity: 'minor',
		category: 'structured-data',
		helpUrl:
			'https://developers.google.com/search/docs/appearance/structured-data/image-license-metadata',
		howToFix:
			'Provide a valid contentUrl (or url) on every ImageObject, and ensure license / acquireLicensePage URLs resolve to valid pages and existing #fragment element IDs.',
		check: (data: PageSchemaData) => {
			const images = data.entities.filter((e) => e.types.includes('ImageObject'));
			if (images.length === 0) {
				return null;
			}

			const problems: string[] = [];
			const failingEntities: FlattenedSchemaEntity[] = [];
			const selfNorm = normalizeCompareUrl(data.url);

			for (const img of images) {
				let entityFailed = false;
				const contentUrl =
					asNonEmptyString(img.entity.contentUrl) ?? asNonEmptyString(img.entity.url);
				if (!contentUrl || !isValidUrlCandidate(contentUrl, data.url, false)) {
					problems.push('ImageObject is missing a valid "contentUrl" or "url"');
					entityFailed = true;
				}

				for (const field of ['license', 'acquireLicensePage'] as const) {
					const rawVal = img.entity[field];
					if (rawVal === undefined || rawVal === null) {
						continue;
					}
					const strVal = asNonEmptyString(rawVal);
					if (!strVal || !isValidUrlCandidate(strVal, data.url, true)) {
						problems.push(`ImageObject "${field}" must be a valid absolute http(s):// URL`);
						entityFailed = true;
					}
				}

				if (entityFailed) {
					failingEntities.push(img);
				}
			}

			// Verify same-page #fragment references immediately; cross-page fragments are verified in post-page pass
			for (const frag of data.imageLicenseFragments) {
				if (
					selfNorm &&
					frag.targetUrlWithoutHash === selfNorm &&
					!data.anchorIds.has(frag.fragmentId)
				) {
					problems.push(
						`ImageObject ${frag.field} "${frag.rawUrl}" points to missing anchor "#${frag.fragmentId}" on ${data.url}`
					);
					failingEntities.push({
						types: ['ImageObject'],
						entity: {},
						isTopLevel: false,
						selector: frag.selector,
						html: frag.html
					});
				}
			}

			if (problems.length === 0) {
				return { passed: true, message: '' };
			}

			const uniqueProblems = [...new Set(problems)];
			const nodes = buildSchemaNodes(
				failingEntities,
				'Fix ImageObject contentUrl and license / acquireLicensePage anchor URLs.'
			);

			return {
				passed: false,
				message: `ImageObject structured data has metadata issue(s): ${uniqueProblems.slice(0, 3).join('; ')}.`,
				details: {
					problems: uniqueProblems
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Specify contentUrl and ensure license / acquireLicensePage point to valid URLs and existing #id anchors.',
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': 'ImageObject',
							contentUrl: `${cleanPageUrl(data.url).replace(/\/$/, '')}/photo.jpg`,
							license: `${cleanPageUrl(data.url).replace(/\/$/, '')}#photo-use`,
							acquireLicensePage: `${cleanPageUrl(data.url).replace(/\/$/, '')}#photo-use`
						},
						null,
						2
					)
				})
			};
		}
	},
	{
		id: 'article-product-rich-result',
		title: 'Incomplete Article or Product Rich Result Properties',
		severity: 'moderate',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/search-gallery',
		howToFix:
			'For Articles, include headline (<= 110 chars), image, ISO-8601 datePublished, and author. For Products, include name, image, and offers with price, 3-letter priceCurrency, and availability.',
		check: (data: PageSchemaData) => {
			const articles = data.entities.filter((e) => e.types.some(isArticleType));
			const products = data.entities.filter((e) => e.types.includes('Product'));
			if (articles.length === 0 && products.length === 0) {
				return null;
			}

			const problems: string[] = [];
			const failingEntities: FlattenedSchemaEntity[] = [];

			for (const art of articles) {
				const artProblems = validateArticleEntity(art);
				if (artProblems.length > 0) {
					problems.push(...artProblems);
					failingEntities.push(art);
				}
			}

			for (const prod of products) {
				const prodProblems = validateProductEntity(prod);
				if (prodProblems.length > 0) {
					problems.push(...prodProblems);
					failingEntities.push(prod);
				}
			}

			if (problems.length === 0) {
				return { passed: true, message: '' };
			}

			const uniqueProblems = [...new Set(problems)];
			const firstFailing = failingEntities[0];
			const isProductFailure = firstFailing?.types.includes('Product') ?? false;
			const nodes = buildSchemaNodes(
				failingEntities,
				'Complete required Google Rich Result properties for Article / Product.'
			);
			const entityIds = extractFailingEntityIds(failingEntities);

			const afterObj = isProductFailure
				? {
						'@context': 'https://schema.org',
						'@type': 'Product',
						name: firstFailing?.name ?? data.title ?? 'Product Name',
						image: [`${cleanPageUrl(data.url).replace(/\/$/, '')}/product.jpg`],
						offers: {
							'@type': 'Offer',
							price: '199.00',
							priceCurrency: 'CAD',
							availability: 'https://schema.org/InStock',
							url: cleanPageUrl(data.url)
						}
					}
				: {
						'@context': 'https://schema.org',
						'@type': firstFailing?.types[0] ?? 'Article',
						headline: (firstFailing?.name ?? data.title ?? 'Article Headline').slice(0, 110),
						image: [`${cleanPageUrl(data.url).replace(/\/$/, '')}/article.jpg`],
						datePublished: '2026-01-15T09:00:00Z',
						author: {
							'@type': 'Organization',
							name: 'Publisher Name',
							url: cleanPageUrl(data.url)
						}
					};

			return {
				passed: false,
				message: `Rich Result schema validation failed: ${uniqueProblems.slice(0, 4).join('; ')}.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					problems: uniqueProblems
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary: isProductFailure
						? 'Provide name, image, and offers (price, priceCurrency, availability) on Product.'
						: 'Provide headline (<= 110 chars), image, ISO-8601 datePublished, and author on Article.',
					afterCode: JSON.stringify(afterObj, null, 2)
				})
			};
		}
	},
	{
		id: 'review-snippet-policy',
		title: 'Self-Serving or Malformed Review / AggregateRating Structured Data',
		severity: 'serious',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/review-snippet',
		howToFix:
			'Do not attach self-serving AggregateRating or Review markup directly to LocalBusiness or Organization entities; attach ratings only to eligible item types (such as Product, SoftwareApplication, Course, or Book) with numeric ratingValue inside [worstRating, bestRating], positive reviewCount or ratingCount, and a non-empty Review author name.',
		check: (data: PageSchemaData) => {
			const problems: string[] = [];
			const failingEntities: FlattenedSchemaEntity[] = [];
			const seenAggObjects = new WeakSet();
			const seenReviewObjects = new WeakSet();
			let inspectedCount = 0;

			const isSelfServingTargetObject = (candidate: unknown): string | null => {
				if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
					return null;
				}
				const obj = candidate as Record<string, unknown>;
				const directTypes = extractNormalizedTypes(obj);
				const matchDirect = directTypes.find(isOrganizationOrLocalBusinessType);
				if (matchDirect) {
					return matchDirect;
				}
				const refId = asNonEmptyString(obj['@id']);
				if (refId) {
					const declared = data.declaredIds.get(refId);
					const matchDeclared = declared?.types.find(isOrganizationOrLocalBusinessType);
					if (matchDeclared) {
						return matchDeclared;
					}
				}
				return null;
			};

			const hasValidReviewAuthor = (authorVal: unknown): boolean => {
				if (typeof authorVal === 'string') {
					return authorVal.trim().length > 0;
				}
				if (Array.isArray(authorVal)) {
					return authorVal.some(hasValidReviewAuthor);
				}
				if (authorVal && typeof authorVal === 'object') {
					const aObj = authorVal as Record<string, unknown>;
					if (asNonEmptyString(aObj.name)) {
						return true;
					}
					const refId = asNonEmptyString(aObj['@id']);
					if (refId && asNonEmptyString(data.declaredIds.get(refId)?.name)) {
						return true;
					}
				}
				return false;
			};

			const validateRatingRange = (
				ratingContainer: Record<string, unknown>,
				label: string
			): string | null => {
				const rv = parseFiniteNumber(ratingContainer.ratingValue);
				if (rv === null) {
					return `${label} is missing a valid numeric "ratingValue"`;
				}
				const worst = parseFiniteNumber(ratingContainer.worstRating) ?? 1;
				const best = parseFiniteNumber(ratingContainer.bestRating) ?? 5;
				if (worst > best || rv < worst || rv > best) {
					return `${label} "ratingValue" (${rv}) is outside [${worst}, ${best}]`;
				}
				return null;
			};

			const inspectAggregateObject = (
				aggObj: Record<string, unknown>,
				sourceEntity: FlattenedSchemaEntity
			): void => {
				if (seenAggObjects.has(aggObj)) {
					return;
				}
				seenAggObjects.add(aggObj);
				inspectedCount += 1;
				const beforeLen = problems.length;

				const selfServingItemType = isSelfServingTargetObject(aggObj.itemReviewed);
				if (selfServingItemType) {
					problems.push(
						`Self-serving AggregateRating targets ${selfServingItemType} (Google Rich Results policy prohibits self-serving review stars on LocalBusiness and Organization)`
					);
				}

				const rangeProblem = validateRatingRange(aggObj, 'AggregateRating');
				if (rangeProblem) {
					problems.push(rangeProblem);
				}

				const reviewCount = parseFiniteNumber(aggObj.reviewCount);
				const ratingCount = parseFiniteNumber(aggObj.ratingCount);
				const hasPositiveCount =
					(reviewCount !== null && reviewCount > 0) || (ratingCount !== null && ratingCount > 0);
				if (!hasPositiveCount) {
					problems.push(
						'AggregateRating must specify a positive "reviewCount" or "ratingCount" (> 0)'
					);
				}

				if (problems.length > beforeLen) {
					failingEntities.push(sourceEntity);
				}
			};

			const inspectReviewObject = (
				revObj: Record<string, unknown>,
				sourceEntity: FlattenedSchemaEntity
			): void => {
				if (seenReviewObjects.has(revObj)) {
					return;
				}
				seenReviewObjects.add(revObj);
				inspectedCount += 1;
				const beforeLen = problems.length;

				const selfServingItemType = isSelfServingTargetObject(revObj.itemReviewed);
				if (selfServingItemType) {
					problems.push(
						`Self-serving Review targets ${selfServingItemType} (Google Rich Results policy prohibits self-serving review stars on LocalBusiness and Organization)`
					);
				}

				if (!hasValidReviewAuthor(revObj.author)) {
					problems.push('Review is missing "author" (with a non-empty author.name)');
				}

				const rawReviewRating = revObj.reviewRating;
				if (
					rawReviewRating &&
					typeof rawReviewRating === 'object' &&
					!Array.isArray(rawReviewRating)
				) {
					const ratingProblem = validateRatingRange(
						rawReviewRating as Record<string, unknown>,
						'Review.reviewRating'
					);
					if (ratingProblem) {
						problems.push(ratingProblem);
					}
				} else if (revObj.ratingValue !== undefined) {
					const directProblem = validateRatingRange(revObj, 'Review');
					if (directProblem) {
						problems.push(directProblem);
					}
				}

				if (problems.length > beforeLen) {
					failingEntities.push(sourceEntity);
				}
			};

			for (const ent of data.entities) {
				const isSelfServingParent = ent.types.some(isOrganizationOrLocalBusinessType);
				const rawAgg = ent.entity.aggregateRating;
				const rawRev = ent.entity.review ?? ent.entity.reviews;

				if (isSelfServingParent && (hasNonEmptyValue(rawAgg) || hasNonEmptyValue(rawRev))) {
					inspectedCount += 1;
					const parentLabel = ent.types[0] ?? 'LocalBusiness';
					problems.push(
						`Self-serving review markup attached directly to ${parentLabel}${ent.name ? ` "${ent.name}"` : ''} (Google Rich Results policy prohibits self-serving review stars on LocalBusiness and Organization types)`
					);
					failingEntities.push(ent);
				}

				if (rawAgg) {
					const aggList = Array.isArray(rawAgg) ? rawAgg : [rawAgg];
					for (const item of aggList) {
						if (item && typeof item === 'object' && !Array.isArray(item)) {
							inspectAggregateObject(item as Record<string, unknown>, ent);
						}
					}
				}

				if (rawRev) {
					const revList = Array.isArray(rawRev) ? rawRev : [rawRev];
					for (const item of revList) {
						if (item && typeof item === 'object' && !Array.isArray(item)) {
							inspectReviewObject(item as Record<string, unknown>, ent);
						}
					}
				}

				if (
					ent.types.includes('AggregateRating') ||
					ent.types.includes('EmployerAggregateRating')
				) {
					inspectAggregateObject(ent.entity, ent);
				}

				if (ent.types.includes('Review')) {
					inspectReviewObject(ent.entity, ent);
				}
			}

			if (inspectedCount === 0) {
				return null;
			}

			if (problems.length === 0) {
				return { passed: true, message: '' };
			}

			const uniqueProblems = [...new Set(problems)];
			const nodes = buildSchemaNodes(
				failingEntities,
				'Remove self-serving LocalBusiness/Organization review markup or fix AggregateRating/Review required properties.'
			);
			const entityIds = extractFailingEntityIds(failingEntities);

			return {
				passed: false,
				message: `Review snippet policy or schema violation(s): ${uniqueProblems.slice(0, 4).join('; ')}.`,
				details: {
					...(entityIds.length > 0 ? { entityIds } : {}),
					problems: uniqueProblems
				},
				...(nodes.length > 0 ? { nodes, scope: 'element' } : { scope: 'page' }),
				remediation: jsonLdRemediation({
					summary:
						'Attach AggregateRating / Review only to eligible non-self-serving entities (such as Product) with valid ratingValue, reviewCount, and author.name.',
					afterCode: JSON.stringify(
						{
							'@context': 'https://schema.org',
							'@type': 'Product',
							name: data.title ?? 'Product Name',
							aggregateRating: {
								'@type': 'AggregateRating',
								ratingValue: 4.8,
								reviewCount: 24,
								bestRating: 5,
								worstRating: 1
							},
							review: [
								{
									'@type': 'Review',
									author: {
										'@type': 'Person',
										name: 'Alex Morgan'
									},
									reviewRating: {
										'@type': 'Rating',
										ratingValue: 5,
										bestRating: 5,
										worstRating: 1
									}
								}
							]
						},
						null,
						2
					)
				})
			};
		}
	}
];
