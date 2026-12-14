import type { IssueRemediation } from '@stageflow/contracts-report';
import type { FlattenedSchemaEntity, SchemaCheckNode } from './types';

const LOCAL_BUSINESS_TYPES = new Set([
	'LocalBusiness',
	'AnimalShelter',
	'ArchiveOrganization',
	'AutomotiveBusiness',
	'AutoBodyShop',
	'AutoDealer',
	'AutoPartsStore',
	'AutoRental',
	'AutoRepair',
	'AutoWash',
	'GasStation',
	'MotorcycleDealer',
	'MotorcycleRepair',
	'ChildCare',
	'Dentist',
	'DryCleaningOrLaundry',
	'EmergencyService',
	'FireStation',
	'Hospital',
	'PoliceStation',
	'EmploymentAgency',
	'EntertainmentBusiness',
	'AdultEntertainment',
	'AmusementPark',
	'ArtGallery',
	'Casino',
	'ComedyClub',
	'MovieTheater',
	'NightClub',
	'FinancialService',
	'AccountingService',
	'AutomatedTeller',
	'BankOrCreditUnion',
	'InsuranceAgency',
	'FoodEstablishment',
	'Bakery',
	'BarOrPub',
	'Brewery',
	'CafeOrCoffeeShop',
	'Distillery',
	'FastFoodRestaurant',
	'IceCreamShop',
	'Restaurant',
	'Winery',
	'GovernmentOffice',
	'PostOffice',
	'HealthAndBeautyBusiness',
	'BeautySalon',
	'DaySpa',
	'HairSalon',
	'HealthClub',
	'NailSalon',
	'TattooParlor',
	'HomeAndConstructionBusiness',
	'Electrician',
	'GeneralContractor',
	'HVACBusiness',
	'HousePainter',
	'Locksmith',
	'MovingCompany',
	'Plumber',
	'RoofingContractor',
	'InternetCafe',
	'LegalService',
	'Attorney',
	'Notary',
	'Library',
	'LodgingBusiness',
	'BedAndBreakfast',
	'Campground',
	'Hostel',
	'Hotel',
	'Motel',
	'Resort',
	'VacationRental',
	'MedicalBusiness',
	'MedicalClinic',
	'Optician',
	'Pharmacy',
	'Physician',
	'Physiotherapy',
	'ProfessionalService',
	'RadioStation',
	'RealEstateAgent',
	'RecyclingCenter',
	'SecurityService',
	'SelfStorage',
	'ShoppingCenter',
	'SportsActivityLocation',
	'BowlingAlley',
	'ExerciseGym',
	'GolfCourse',
	'PublicSwimmingPool',
	'SkiResort',
	'SportsClub',
	'StadiumOrArena',
	'TennisComplex',
	'Store',
	'BikeStore',
	'BookStore',
	'ClothingStore',
	'ComputerStore',
	'ConvenienceStore',
	'DepartmentStore',
	'ElectronicsStore',
	'Florist',
	'FurnitureStore',
	'GardenStore',
	'GroceryStore',
	'HardwareStore',
	'HobbyShop',
	'HomeGoodsStore',
	'JewelryStore',
	'LiquorStore',
	'MensClothingStore',
	'MobilePhoneStore',
	'MovieRentalStore',
	'MusicStore',
	'OfficeEquipmentStore',
	'OutletStore',
	'PawnShop',
	'PetStore',
	'ShoeStore',
	'SportingGoodsStore',
	'TireShop',
	'ToyStore',
	'WholesaleStore',
	'TelevisionStation',
	'TouristInformationCenter',
	'TravelAgency'
]);

const ORGANIZATION_TYPES = new Set([
	'Organization',
	'Airline',
	'Consortium',
	'Corporation',
	'EducationalOrganization',
	'CollegeOrUniversity',
	'ElementarySchool',
	'HighSchool',
	'MiddleSchool',
	'Preschool',
	'School',
	'FundingScheme',
	'GovernmentOrganization',
	'LibrarySystem',
	'MedicalOrganization',
	'NGO',
	'NewsMediaOrganization',
	'OnlineBusiness',
	'OnlineStore',
	'PerformingGroup',
	'PoliticalParty',
	'Project',
	'ResearchOrganization',
	'SearchRescueOrganization',
	'SportsOrganization',
	'WorkersUnion'
]);

const SERVICE_TYPES = new Set([
	'Service',
	'BroadcastService',
	'CableOrSatelliteService',
	'FinancialProduct',
	'FoodService',
	'GovernmentService',
	'TaxiService',
	'WebAPI'
]);

const ARTICLE_TYPES = new Set([
	'Article',
	'BlogPosting',
	'NewsArticle',
	'TechArticle',
	'ScholarlyArticle',
	'Report',
	'SocialMediaPosting'
]);

export function normalizeSchemaTypeName(raw: string): string {
	return raw
		.trim()
		.replace(/^https?:\/\/(?:www\.)?schema\.org\//i, '')
		.replace(/^schema:/i, '');
}

export function extractNormalizedTypes(entity: Record<string, unknown>): string[] {
	const raw = entity['@type'];
	if (typeof raw === 'string' && raw.trim()) {
		return [normalizeSchemaTypeName(raw)];
	}
	if (Array.isArray(raw)) {
		return raw
			.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
			.map(normalizeSchemaTypeName);
	}
	return [];
}

export function isLocalBusinessType(typeName: string): boolean {
	if (LOCAL_BUSINESS_TYPES.has(typeName)) {
		return true;
	}
	return /(?:Business|Store|Salon|Clinic|Restaurant|Contractor)$/.test(typeName);
}

export function isOrganizationOrLocalBusinessType(typeName: string): boolean {
	return isLocalBusinessType(typeName) || ORGANIZATION_TYPES.has(typeName);
}

export function isPhoneBearingType(typeName: string): boolean {
	return isOrganizationOrLocalBusinessType(typeName) || typeName === 'ContactPoint';
}

export function isServiceType(typeName: string): boolean {
	return SERVICE_TYPES.has(typeName);
}

export function isArticleType(typeName: string): boolean {
	return ARTICLE_TYPES.has(typeName);
}

export function hasNonEmptyValue(value: unknown): boolean {
	if (value === null || value === undefined) {
		return false;
	}
	if (typeof value === 'string') {
		return value.trim().length > 0;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value);
	}
	if (Array.isArray(value)) {
		return value.length > 0 && value.some(hasNonEmptyValue);
	}
	if (typeof value === 'object') {
		return Object.keys(value).length > 0;
	}
	return true;
}

export function asNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function parseFiniteNumber(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!trimmed) {
			return null;
		}
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export function extractFailingEntityIds(entities: readonly FlattenedSchemaEntity[]): string[] {
	if (entities.length === 0) {
		return [];
	}
	const ids: string[] = [];
	for (const item of entities) {
		const effectiveId = item.id ?? item.ownerId;
		if (!effectiveId) {
			return [];
		}
		if (!ids.includes(effectiveId)) {
			ids.push(effectiveId);
		}
	}
	return ids.sort();
}

export function isInternationalPhoneFormat(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed.startsWith('+')) {
		return false;
	}
	const withoutExt = trimmed.split(/(?:;ext=|(?:\s+(?:ext\.?|x)\s*))/i)[0]?.trim() ?? '';
	if (!/^\+[1-9][\d\s().-]{6,22}$/.test(withoutExt)) {
		return false;
	}
	const digitsOnly = withoutExt.replace(/\D/g, '');
	return digitsOnly.length >= 8 && digitsOnly.length <= 15;
}

export function formatSuggestedE164Phone(raw: string): string {
	const trimmed = raw.trim();
	const withoutExt = trimmed.split(/(?:;ext=|(?:\s+(?:ext\.?|x)\s*))/i)[0] ?? trimmed;
	const digits = withoutExt.replace(/\D/g, '');
	if (digits.length === 10) {
		return `+1-${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
	}
	if (digits.length === 11 && digits.startsWith('1')) {
		return `+1-${digits.slice(1, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
	}
	if (digits.length >= 8) {
		return `+${digits}`;
	}
	return '+1-555-234-5678';
}

export function normalizeCompareUrl(rawUrl: string, baseUrl?: string): string | null {
	try {
		const parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		parsed.hash = '';
		if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
			parsed.pathname = parsed.pathname.replace(/\/+$/, '');
		}
		return parsed.toString();
	} catch {
		return null;
	}
}

export function cleanPageUrl(pageUrl: string): string {
	try {
		const parsed = new URL(pageUrl);
		parsed.hash = '';
		return parsed.toString();
	} catch {
		return pageUrl;
	}
}

export function isValidIsoDateString(raw: string): boolean {
	const trimmed = raw.trim();
	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
			trimmed
		);
	if (!match) {
		return false;
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = match[4] !== undefined ? Number(match[4]) : 0;
	const minute = match[5] !== undefined ? Number(match[5]) : 0;
	const second = match[6] !== undefined ? Number(match[6]) : 0;
	if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
		return false;
	}
	const maxDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return day <= maxDays;
}

export function jsonLdRemediation(params: {
	summary: string;
	beforeCode?: string;
	afterCode: string;
	language?: string;
}): IssueRemediation {
	return {
		summary: params.summary,
		language: params.language ?? 'json',
		...(params.beforeCode !== undefined ? { beforeCode: params.beforeCode } : {}),
		afterCode: params.afterCode
	};
}

export function buildSchemaNodes(
	items: { selector?: string; html?: string }[],
	failureSummary?: string
): SchemaCheckNode[] {
	const seen = new Set<string>();
	const nodes: SchemaCheckNode[] = [];
	for (const item of items) {
		if (!item.selector || seen.has(item.selector)) {
			continue;
		}
		seen.add(item.selector);
		nodes.push({
			selector: item.selector,
			target: [item.selector],
			...(nodes.length < 5 && item.html !== undefined ? { html: item.html } : {}),
			...(failureSummary !== undefined ? { failureSummary } : {})
		});
	}
	return nodes;
}
