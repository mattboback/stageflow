import { SEO_FIXES } from '../fix-guidance';
import {
	buildCheckNodes,
	cleanCanonicalUrl,
	escapeHtmlAttr,
	htmlRemediation,
	normalizeUrlForComparison
} from '../remediation';
import type { HreflangTagData, SEOCheck } from '../types';

// ISO 639-1 two-letter language codes plus common ISO 639-2/3 macro/regional language codes.
const VALID_LANGUAGE_CODES = new Set([
	'aa',
	'ab',
	'ae',
	'af',
	'ak',
	'am',
	'an',
	'ar',
	'as',
	'av',
	'ay',
	'az',
	'ba',
	'be',
	'bg',
	'bh',
	'bi',
	'bm',
	'bn',
	'bo',
	'br',
	'bs',
	'ca',
	'ce',
	'ch',
	'co',
	'cr',
	'cs',
	'cu',
	'cv',
	'cy',
	'da',
	'de',
	'dv',
	'dz',
	'ee',
	'el',
	'en',
	'eo',
	'es',
	'et',
	'eu',
	'fa',
	'ff',
	'fi',
	'fj',
	'fo',
	'fr',
	'fy',
	'ga',
	'gd',
	'gl',
	'gn',
	'gu',
	'gv',
	'ha',
	'he',
	'hi',
	'ho',
	'hr',
	'ht',
	'hu',
	'hy',
	'hz',
	'ia',
	'id',
	'ie',
	'ig',
	'ii',
	'ik',
	'in',
	'io',
	'is',
	'it',
	'iu',
	'iw',
	'ja',
	'ji',
	'jv',
	'jw',
	'ka',
	'kg',
	'ki',
	'kj',
	'kk',
	'kl',
	'km',
	'kn',
	'ko',
	'kr',
	'ks',
	'ku',
	'kv',
	'kw',
	'ky',
	'la',
	'lb',
	'lg',
	'li',
	'ln',
	'lo',
	'lt',
	'lu',
	'lv',
	'mg',
	'mh',
	'mi',
	'mk',
	'ml',
	'mn',
	'mo',
	'mr',
	'ms',
	'mt',
	'my',
	'na',
	'nb',
	'nd',
	'ne',
	'ng',
	'nl',
	'nn',
	'no',
	'nr',
	'nv',
	'ny',
	'oc',
	'oj',
	'om',
	'or',
	'os',
	'pa',
	'pi',
	'pl',
	'ps',
	'pt',
	'qu',
	'rm',
	'rn',
	'ro',
	'ru',
	'rw',
	'sa',
	'sc',
	'sd',
	'se',
	'sg',
	'sh',
	'si',
	'sk',
	'sl',
	'sm',
	'sn',
	'so',
	'sq',
	'sr',
	'ss',
	'st',
	'su',
	'sv',
	'sw',
	'ta',
	'te',
	'tg',
	'th',
	'ti',
	'tk',
	'tl',
	'tn',
	'to',
	'tr',
	'ts',
	'tt',
	'tw',
	'ty',
	'ug',
	'uk',
	'ur',
	'uz',
	've',
	'vi',
	'vo',
	'wa',
	'wo',
	'xh',
	'yi',
	'yo',
	'za',
	'zh',
	'zu',
	// Common 3-letter ISO 639-2/3 codes used on the web
	'ast',
	'ceb',
	'ckb',
	'cmn',
	'fil',
	'gsw',
	'hak',
	'haw',
	'hmn',
	'ilo',
	'kab',
	'kok',
	'mai',
	'nan',
	'pap',
	'sco',
	'yue',
	'zgh'
]);

// Complete ISO 3166-1 alpha-2 country/region codes (note: 'GB' is valid, 'UK' is NOT!).
const VALID_ISO_3166_ALPHA2 = new Set([
	'AD',
	'AE',
	'AF',
	'AG',
	'AI',
	'AL',
	'AM',
	'AO',
	'AQ',
	'AR',
	'AS',
	'AT',
	'AU',
	'AW',
	'AX',
	'AZ',
	'BA',
	'BB',
	'BD',
	'BE',
	'BF',
	'BG',
	'BH',
	'BI',
	'BJ',
	'BL',
	'BM',
	'BN',
	'BO',
	'BQ',
	'BR',
	'BS',
	'BT',
	'BV',
	'BW',
	'BY',
	'BZ',
	'CA',
	'CC',
	'CD',
	'CF',
	'CG',
	'CH',
	'CI',
	'CK',
	'CL',
	'CM',
	'CN',
	'CO',
	'CR',
	'CU',
	'CV',
	'CW',
	'CX',
	'CY',
	'CZ',
	'DE',
	'DJ',
	'DK',
	'DM',
	'DO',
	'DZ',
	'EC',
	'EE',
	'EG',
	'EH',
	'ER',
	'ES',
	'ET',
	'FI',
	'FJ',
	'FK',
	'FM',
	'FO',
	'FR',
	'GA',
	'GB',
	'GD',
	'GE',
	'GF',
	'GG',
	'GH',
	'GI',
	'GL',
	'GM',
	'GN',
	'GP',
	'GQ',
	'GR',
	'GS',
	'GT',
	'GU',
	'GW',
	'GY',
	'HK',
	'HM',
	'HN',
	'HR',
	'HT',
	'HU',
	'ID',
	'IE',
	'IL',
	'IM',
	'IN',
	'IO',
	'IQ',
	'IR',
	'IS',
	'IT',
	'JE',
	'JM',
	'JO',
	'JP',
	'KE',
	'KG',
	'KH',
	'KI',
	'KM',
	'KN',
	'KP',
	'KR',
	'KW',
	'KY',
	'KZ',
	'LA',
	'LB',
	'LC',
	'LI',
	'LK',
	'LR',
	'LS',
	'LT',
	'LU',
	'LV',
	'LY',
	'MA',
	'MC',
	'MD',
	'ME',
	'MF',
	'MG',
	'MH',
	'MK',
	'ML',
	'MM',
	'MN',
	'MO',
	'MP',
	'MQ',
	'MR',
	'MS',
	'MT',
	'MU',
	'MV',
	'MW',
	'MX',
	'MY',
	'MZ',
	'NA',
	'NC',
	'NE',
	'NF',
	'NG',
	'NI',
	'NL',
	'NO',
	'NP',
	'NR',
	'NU',
	'NZ',
	'OM',
	'PA',
	'PE',
	'PF',
	'PG',
	'PH',
	'PK',
	'PL',
	'PM',
	'PN',
	'PR',
	'PS',
	'PT',
	'PW',
	'PY',
	'QA',
	'RE',
	'RO',
	'RS',
	'RU',
	'RW',
	'SA',
	'SB',
	'SC',
	'SD',
	'SE',
	'SG',
	'SH',
	'SI',
	'SJ',
	'SK',
	'SL',
	'SM',
	'SN',
	'SO',
	'SR',
	'SS',
	'ST',
	'SV',
	'SX',
	'SY',
	'SZ',
	'TC',
	'TD',
	'TF',
	'TG',
	'TH',
	'TJ',
	'TK',
	'TL',
	'TM',
	'TN',
	'TO',
	'TR',
	'TT',
	'TV',
	'TW',
	'TZ',
	'UA',
	'UG',
	'UM',
	'US',
	'UY',
	'UZ',
	'VA',
	'VC',
	'VE',
	'VG',
	'VI',
	'VN',
	'VU',
	'WF',
	'WS',
	'YE',
	'YT',
	'ZA',
	'ZM',
	'ZW'
]);

const VALID_SCRIPT_CODES = new Set([
	'Arab',
	'Armn',
	'Beng',
	'Cyrl',
	'Deva',
	'Ethi',
	'Geor',
	'Grek',
	'Gujr',
	'Guru',
	'Hang',
	'Hani',
	'Hans',
	'Hant',
	'Hebr',
	'Hira',
	'Jpan',
	'Kana',
	'Khmr',
	'Knda',
	'Kore',
	'Laoo',
	'Latn',
	'Mlym',
	'Mong',
	'Mymr',
	'Orya',
	'Sinh',
	'Taml',
	'Telu',
	'Thaa',
	'Thai',
	'Tibt'
]);

const COMMON_REGION_MISTAKES: Record<string, string> = {
	UK: 'GB',
	EU: 'remove non-ISO region EU or target specific country codes'
};

const COMMON_LANG_MISTAKES: Record<string, string> = {
	jp: 'ja',
	kr: 'ko',
	cn: 'zh',
	cz: 'cs',
	dk: 'da',
	gr: 'el',
	se: 'sv',
	ua: 'uk'
};

export function validateHreflangCode(rawCode: string): string | null {
	const trimmed = rawCode.trim();
	if (!trimmed) {
		return 'empty hreflang attribute';
	}
	if (trimmed.toLowerCase() === 'x-default') {
		return null;
	}
	if (trimmed.includes('_')) {
		return `invalid underscore in "${trimmed}" (use hyphen "${trimmed.replaceAll('_', '-')}")`;
	}

	const parts = trimmed.split('-');
	const firstPart = parts[0];
	if (!firstPart || parts.length > 3 || parts.some((p) => !p)) {
		return `malformed BCP-47 tag "${trimmed}"`;
	}

	const lang = firstPart.toLowerCase();
	if (!VALID_LANGUAGE_CODES.has(lang)) {
		const hint = COMMON_LANG_MISTAKES[lang];
		return hint
			? `invalid ISO 639-1 language code "${firstPart}" in "${trimmed}" (did you mean "${hint}"?)`
			: `invalid ISO 639-1 language code "${firstPart}" in "${trimmed}"`;
	}

	let idx = 1;
	const maybeScript = parts[idx];
	if (maybeScript?.length === 4) {
		const normalizedScript =
			maybeScript.charAt(0).toUpperCase() + maybeScript.slice(1).toLowerCase();
		if (!VALID_SCRIPT_CODES.has(normalizedScript)) {
			return `invalid ISO 15924 script subtag "${maybeScript}" in "${trimmed}"`;
		}
		idx += 1;
	}

	const regionRaw = parts[idx];
	if (regionRaw !== undefined) {
		if (regionRaw.toLowerCase() === 'chs') {
			return `invalid subtag "${regionRaw}" in "${trimmed}" (did you mean "${lang}-Hans"?)`;
		}
		if (regionRaw.toLowerCase() === 'cht') {
			return `invalid subtag "${regionRaw}" in "${trimmed}" (did you mean "${lang}-Hant"?)`;
		}
		const upperRegion = regionRaw.toUpperCase();
		if (upperRegion === 'UK') {
			return `invalid region code "UK" in "${trimmed}" (ISO 3166-1 alpha-2 uses "${lang}-GB")`;
		}
		const mistake = COMMON_REGION_MISTAKES[upperRegion];
		if (mistake) {
			return `invalid region code "${regionRaw}" in "${trimmed}" (${mistake})`;
		}
		const isValidNumericRegion = /^\d{3}$/.test(regionRaw);
		if (
			!isValidNumericRegion &&
			(!/^[A-Z]{2}$/.test(upperRegion) || !VALID_ISO_3166_ALPHA2.has(upperRegion))
		) {
			return `invalid ISO 3166-1 alpha-2 region code "${regionRaw}" in "${trimmed}"`;
		}
		idx += 1;
	}

	if (idx < parts.length) {
		return `unexpected extra subtag in "${trimmed}"`;
	}

	return null;
}

export const HREFLANG_CHECKS: SEOCheck[] = [
	{
		id: 'invalid-hreflang',
		title: 'Invalid Hreflang Annotation',
		severity: 'serious',
		category: 'i18n',
		helpUrl: 'https://developers.google.com/search/docs/specialty/international/localized-versions',
		check: (data) => {
			const tags = data.hreflangTags ?? [];
			if (tags.length === 0) {
				return null;
			}

			const problems: string[] = [];
			const badTagSet = new Set<HreflangTagData>();
			const seenCodes = new Map<string, HreflangTagData>();

			for (const tag of tags) {
				const codeErr = validateHreflangCode(tag.hreflang);
				if (codeErr) {
					problems.push(codeErr);
					badTagSet.add(tag);
				}

				const normalizedCode = tag.hreflang.trim().toLowerCase();
				if (normalizedCode) {
					if (seenCodes.has(normalizedCode)) {
						problems.push(`duplicate hreflang="${tag.hreflang}" on the same page`);
						badTagSet.add(tag);
					} else {
						seenCodes.set(normalizedCode, tag);
					}
				}

				const href = tag.href.trim();
				if (!href || !/^https?:\/\//i.test(href)) {
					problems.push(
						`hreflang="${tag.hreflang}" uses non-absolute href "${href || '(empty)'}" (must be absolute http(s):// URL)`
					);
					badTagSet.add(tag);
				} else {
					try {
						new URL(href);
					} catch {
						problems.push(`hreflang="${tag.hreflang}" has malformed URL "${href}"`);
						badTagSet.add(tag);
					}
				}
			}

			if (problems.length > 0) {
				const uniqueProblems = [...new Set(problems)];
				const nodes = buildCheckNodes([...badTagSet], SEO_FIXES['invalid-hreflang']);
				const selfUrl = cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message: `Invalid hreflang tag(s): ${uniqueProblems.join('; ')}.`,
					details: { problems: uniqueProblems },
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['invalid-hreflang'] ??
							'Use valid BCP-47 language-region codes and absolute URLs.',
						...(tags[0]
							? {
									beforeCode: `<link rel="alternate" hreflang="${escapeHtmlAttr(tags[0].hreflang)}" href="${escapeHtmlAttr(tags[0].href)}">`
								}
							: {}),
						afterCode: `<link rel="alternate" hreflang="en-GB" href="${escapeHtmlAttr(selfUrl)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'hreflang-missing-self',
		title: 'Missing Self-Referencing Hreflang',
		severity: 'moderate',
		category: 'i18n',
		helpUrl: 'https://developers.google.com/search/docs/specialty/international/localized-versions',
		check: (data) => {
			const tags = data.hreflangTags ?? [];
			if (tags.length === 0) {
				return null;
			}

			const selfTargets = new Set<string>();
			const normPage = normalizeUrlForComparison(data.url);
			if (normPage) {
				selfTargets.add(normPage);
			}
			if (data.canonical) {
				const normCanonical = normalizeUrlForComparison(data.canonical, data.url);
				if (normCanonical) {
					selfTargets.add(normCanonical);
				}
			}

			const hasSelf = tags.some((tag) => {
				if (tag.hreflang.trim().toLowerCase() === 'x-default') {
					return false;
				}
				const normHref = normalizeUrlForComparison(tag.href, data.url);
				return normHref !== null && selfTargets.has(normHref);
			});

			if (!hasSelf) {
				const trimmedLang = data.language?.trim() ?? '';
				const lang = trimmedLang.length > 0 ? trimmedLang : 'en';
				const selfUrl = data.canonical
					? (normalizeUrlForComparison(data.canonical, data.url) ?? cleanCanonicalUrl(data.url))
					: cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message:
						'Page declares alternate hreflang links without including a self-referencing hreflang entry for its own URL.',
					details: {
						pageUrl: data.url,
						declaredHreflangs: tags.map((t) => ({ hreflang: t.hreflang, href: t.href }))
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['hreflang-missing-self'] ??
							'Add a self-referencing <link rel="alternate" hreflang="..."> tag.',
						afterCode: `<link rel="alternate" hreflang="${escapeHtmlAttr(lang)}" href="${escapeHtmlAttr(selfUrl)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'hreflang-missing-x-default',
		title: 'Missing x-default Hreflang Fallback',
		severity: 'info',
		category: 'i18n',
		helpUrl: 'https://developers.google.com/search/docs/specialty/international/localized-versions',
		check: (data) => {
			const tags = data.hreflangTags ?? [];
			const nonDefault = tags.filter((t) => t.hreflang.trim().toLowerCase() !== 'x-default');
			if (nonDefault.length < 2) {
				return null;
			}

			const hasXDefault = tags.some((t) => t.hreflang.trim().toLowerCase() === 'x-default');
			if (!hasXDefault) {
				const selfUrl = cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message: `Page defines ${nonDefault.length} language/region variants without an hreflang="x-default" fallback for unmatched locales.`,
					details: {
						variantCount: nonDefault.length,
						variants: nonDefault.map((t) => t.hreflang)
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['hreflang-missing-x-default'] ??
							'Add an hreflang="x-default" fallback link.',
						afterCode: `<link rel="alternate" hreflang="x-default" href="${escapeHtmlAttr(selfUrl)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
