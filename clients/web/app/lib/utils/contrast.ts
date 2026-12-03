export interface Rgba {
	r: number;
	g: number;
	b: number;
	a: number;
}

export type ContrastLevel = 'AA' | 'AAA';

export const WCAG_THRESHOLDS: Record<ContrastLevel, { normal: number; large: number }> = {
	AA: { normal: 4.5, large: 3.0 },
	AAA: { normal: 7.0, large: 4.5 }
};

const HEX_PATTERN = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_PATTERN =
	/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/i;
const OKLCH_PATTERN =
	/^oklch\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+%?)\s*)?\)$/i;

function clampChannel(value: number): number {
	return Math.min(255, Math.max(0, Math.round(value)));
}

/**
 * An sRGB color converted from OKLCH, carrying the pre-clip linear channels.
 *
 * The linear values matter: OKLCH can express colors sRGB cannot show, and a
 * browser clips them silently. A contrast ratio measured on a clipped value is
 * a ratio for a color that never renders, so callers checking a palette must
 * reject any channel outside [0, 1] rather than trust the number.
 */
export interface OklchRgb extends Rgba {
	linear: { r: number; g: number; b: number };
	inGamut: boolean;
}

function parsePortion(value: string, scale: number): number {
	return value.endsWith('%') ? (Number(value.slice(0, -1)) / 100) * scale : Number(value);
}

/**
 * OKLCH -> sRGB, via OKLab and linear sRGB (Ottosson's matrices).
 * Returns null if the input is not an oklch() string.
 */
export function oklchToRgb(input: string | null | undefined): OklchRgb | null {
	if (!input) {
		return null;
	}
	const match = OKLCH_PATTERN.exec(input.trim());
	if (!match) {
		return null;
	}
	const [, rawL, rawC, rawH, rawAlpha] = match;
	if (rawL === undefined || rawC === undefined || rawH === undefined) {
		return null;
	}

	const lightness = parsePortion(rawL, 1);
	const chroma = parsePortion(rawC, 0.4);
	const hue = (Number(rawH) * Math.PI) / 180;
	const alpha = rawAlpha === undefined ? 1 : parsePortion(rawAlpha, 1);
	if ([lightness, chroma, hue, alpha].some((n) => Number.isNaN(n))) {
		return null;
	}

	const labA = chroma * Math.cos(hue);
	const labB = chroma * Math.sin(hue);

	const lRoot = lightness + 0.3963377774 * labA + 0.2158037573 * labB;
	const mRoot = lightness - 0.1055613458 * labA - 0.0638541728 * labB;
	const sRoot = lightness - 0.0894841775 * labA - 1.291485548 * labB;
	const l = lRoot ** 3;
	const m = mRoot ** 3;
	const s = sRoot ** 3;

	const linear = {
		r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
	};

	const epsilon = 1e-4;
	const inGamut = ([linear.r, linear.g, linear.b] as const).every(
		(c) => c >= -epsilon && c <= 1 + epsilon
	);

	const encode = (channel: number): number => {
		const clamped = Math.min(1, Math.max(0, channel));
		const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
		return gamma * 255;
	};

	return {
		r: encode(linear.r),
		g: encode(linear.g),
		b: encode(linear.b),
		a: Math.min(1, Math.max(0, alpha)),
		linear,
		inGamut
	};
}

export function parseColor(input: string | null | undefined): Rgba | null {
	if (!input) {
		return null;
	}
	const value = input.trim();

	const hexMatch = HEX_PATTERN.exec(value);
	if (hexMatch) {
		let hex = hexMatch[1];
		if (hex === undefined) {
			return null;
		}
		if (hex.length === 3 || hex.length === 4) {
			hex = hex
				.split('')
				.map((c) => c + c)
				.join('');
		}
		const r = parseInt(hex.slice(0, 2), 16);
		const g = parseInt(hex.slice(2, 4), 16);
		const b = parseInt(hex.slice(4, 6), 16);
		const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
		return { r, g, b, a };
	}

	const rgbMatch = RGB_PATTERN.exec(value);
	if (rgbMatch) {
		const r = clampChannel(Number(rgbMatch[1]));
		const g = clampChannel(Number(rgbMatch[2]));
		const b = clampChannel(Number(rgbMatch[3]));
		const alpha: string | undefined = rgbMatch[4];
		let a = 1;
		if (alpha !== undefined) {
			a = alpha.endsWith('%') ? Number(alpha.slice(0, -1)) / 100 : Number(alpha);
		}
		if ([r, g, b, a].some((n) => Number.isNaN(n))) {
			return null;
		}
		return { r, g, b, a: Math.min(1, Math.max(0, a)) };
	}

	return oklchToRgb(value);
}

export function rgbToHex({ r, g, b }: Pick<Rgba, 'r' | 'g' | 'b'>): string {
	const toHex = (n: number) => clampChannel(n).toString(16).padStart(2, '0');
	return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
	if (fg.a >= 1) {
		return fg;
	}
	const blend = (f: number, b: number) => f * fg.a + b * (1 - fg.a);
	return { r: blend(fg.r, bg.r), g: blend(fg.g, bg.g), b: blend(fg.b, bg.b), a: 1 };
}

export function relativeLuminance({ r, g, b }: Pick<Rgba, 'r' | 'g' | 'b'>): number {
	const linear = (channel: number) => {
		const c = channel / 255;
		return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function contrastRatio(c1: Rgba, c2: Rgba): number {
	const composited = c1.a < 1 ? compositeOver(c1, { ...c2, a: 1 }) : c1;
	const l1 = relativeLuminance(composited);
	const l2 = relativeLuminance(c2);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

export function contrastRatioFromStrings(
	fg: string | null | undefined,
	bg: string | null | undefined
): number | null {
	const fgColor = parseColor(fg);
	const bgColor = parseColor(bg);
	if (!fgColor || !bgColor) {
		return null;
	}
	return contrastRatio(fgColor, bgColor);
}

export function formatRatio(ratio: number): string {
	return (Math.round(ratio * 100) / 100).toFixed(2);
}

export function isLargeText(fontSizePx: number, bold: boolean): boolean {
	const pt = fontSizePx * 0.75;
	const epsilon = 0.01;
	return pt >= 18 - epsilon || (bold && pt >= 14 - epsilon);
}

export function isBoldWeight(fontWeight: string | number | null | undefined): boolean {
	if (fontWeight === null || fontWeight === undefined) {
		return false;
	}
	if (typeof fontWeight === 'number') {
		return fontWeight >= 700;
	}
	const normalized = fontWeight.trim().toLowerCase();
	if (normalized === 'bold' || normalized === 'bolder') {
		return true;
	}
	const numeric = Number(normalized);
	return !Number.isNaN(numeric) && numeric >= 700;
}

export function parseAxeFontSize(fontSize: string | number | null | undefined): number | null {
	if (typeof fontSize === 'number') {
		return Number.isFinite(fontSize) ? fontSize : null;
	}
	if (!fontSize) {
		return null;
	}

	const pxMatch = /([\d.]+)\s*px/i.exec(fontSize);
	if (pxMatch) {
		const px = Number(pxMatch[1]);
		return Number.isNaN(px) ? null : px;
	}
	const ptMatch = /([\d.]+)\s*pt/i.exec(fontSize);
	if (ptMatch) {
		const pt = Number(ptMatch[1]);
		return Number.isNaN(pt) ? null : pt / 0.75;
	}
	const bare = Number(fontSize);
	return Number.isNaN(bare) ? null : bare;
}

export function requiredLevel(ruleId: string | null | undefined): ContrastLevel {
	return ruleId?.includes('color-contrast-enhanced') ? 'AAA' : 'AA';
}

const MESSAGE_KEY_DESCRIPTIONS: Record<string, string> = {
	bgImage:
		'The text sits on a background image, so the effective background color could not be determined automatically.',
	bgGradient:
		'The text sits on a gradient background, so a single background color could not be determined automatically.',
	imgNode:
		'The element contains an image, so the background behind the text could not be determined automatically.',
	bgOverlap:
		'Another element overlaps this text, so the background color could not be determined automatically.',
	fgAlpha:
		'The text color is semi-transparent, so the effective contrast could not be determined automatically.',
	elmPartiallyObscured:
		'The element is partially obscured by other content, so contrast could not be determined automatically.',
	elmPartiallyObscuring:
		'The element partially overlaps other content, so contrast could not be determined automatically.',
	pseudoContent:
		'A pseudo-element may be affecting the background, so contrast could not be determined automatically.',
	complexTextShadows:
		'Text shadows affect the rendered contrast, so it could not be determined automatically.',
	outsideViewport:
		'The element was outside the viewport, so its rendered colors could not be determined automatically.',
	equalRatio:
		'The text and background colors are identical, which usually means the real background comes from elsewhere.',
	shortTextContent:
		'The element contains only punctuation or very short text, which may not be meaningful content.'
};

export function describeMessageKey(messageKey: string | null | undefined): string {
	if (messageKey && MESSAGE_KEY_DESCRIPTIONS[messageKey]) {
		return MESSAGE_KEY_DESCRIPTIONS[messageKey];
	}
	return 'axe-core could not automatically determine the contrast for this element.';
}

export interface ColorSuggestion {
	hex: string;
	ratio: number;
}

export interface AccessibleColorSuggestions {
	target: ColorSuggestion | null;
	aa: ColorSuggestion | null;
	aaa: ColorSuggestion | null;
}

function rgbToOklch({ r, g, b }: Pick<Rgba, 'r' | 'g' | 'b'>): { l: number; c: number; h: number } {
	const toLinear = (channel: number): number => {
		const normalized = channel / 255;
		return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
	};
	const lr = toLinear(r);
	const lg = toLinear(g);
	const lb = toLinear(b);
	const lCube = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
	const mCube = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
	const sCube = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

	const l = Math.min(
		1,
		Math.max(0, 0.2104542553 * lCube + 0.793617785 * mCube - 0.0040720468 * sCube)
	);
	const labA = 1.9779984951 * lCube - 2.428592205 * mCube + 0.4505937099 * sCube;
	const labB = 0.0259040371 * lCube + 0.7827717662 * mCube - 0.808675766 * sCube;
	const c = Math.hypot(labA, labB);
	const h = c < 1e-6 ? 0 : ((Math.atan2(labB, labA) * 180) / Math.PI + 360) % 360;
	return { l, c, h };
}

function oklchComponentsToHex(lightness: number, chroma: number, hue: number): string {
	const clampedL = Math.min(1, Math.max(0, lightness));
	let lowC = 0;
	let highC = Math.max(0, chroma);
	let best = oklchToRgb(`oklch(${clampedL.toFixed(6)} 0 ${hue.toFixed(4)})`);
	const full = oklchToRgb(`oklch(${clampedL.toFixed(6)} ${highC.toFixed(6)} ${hue.toFixed(4)})`);
	if (full?.inGamut) {
		return rgbToHex(full);
	}
	for (let step = 0; step < 18; step += 1) {
		const midC = (lowC + highC) / 2;
		const candidate = oklchToRgb(
			`oklch(${clampedL.toFixed(6)} ${midC.toFixed(6)} ${hue.toFixed(4)})`
		);
		if (candidate?.inGamut) {
			best = candidate;
			lowC = midC;
		} else {
			highC = midC;
		}
	}
	return best ? rgbToHex(best) : '#000000';
}

function findNearestPassingForThreshold(
	fg: Rgba,
	bg: Rgba,
	threshold: number
): ColorSuggestion | null {
	const currentHex = rgbToHex(fg);
	const quantizedFg = parseColor(currentHex) ?? fg;
	const currentRatio = contrastRatio(quantizedFg, bg);
	if (currentRatio >= threshold) {
		return { hex: currentHex, ratio: currentRatio };
	}

	const { l: baseL, c: baseC, h: baseH } = rgbToOklch(fg);
	const candidates: { hex: string; ratio: number; deltaL: number }[] = [];

	// Search darker foregrounds (L in [0, baseL])
	const blackRatio = contrastRatio({ r: 0, g: 0, b: 0, a: 1 }, bg);
	if (blackRatio >= threshold) {
		let lo = 0;
		let hi = baseL;
		let bestHex = '#000000';
		let bestRatio = blackRatio;
		let bestL = 0;
		for (let i = 0; i < 26; i += 1) {
			const mid = (lo + hi) / 2;
			const hex = oklchComponentsToHex(mid, baseC, baseH);
			const parsed = parseColor(hex);
			const ratio = parsed ? contrastRatio(parsed, bg) : 1;
			if (ratio >= threshold) {
				bestHex = hex;
				bestRatio = ratio;
				bestL = mid;
				lo = mid;
			} else {
				hi = mid;
			}
		}
		candidates.push({ hex: bestHex, ratio: bestRatio, deltaL: Math.abs(baseL - bestL) });
	}

	// Search lighter foregrounds (L in [baseL, 1])
	const whiteRatio = contrastRatio({ r: 255, g: 255, b: 255, a: 1 }, bg);
	if (whiteRatio >= threshold) {
		let lo = baseL;
		let hi = 1;
		let bestHex = '#ffffff';
		let bestRatio = whiteRatio;
		let bestL = 1;
		for (let i = 0; i < 26; i += 1) {
			const mid = (lo + hi) / 2;
			const hex = oklchComponentsToHex(mid, baseC, baseH);
			const parsed = parseColor(hex);
			const ratio = parsed ? contrastRatio(parsed, bg) : 1;
			if (ratio >= threshold) {
				bestHex = hex;
				bestRatio = ratio;
				bestL = mid;
				hi = mid;
			} else {
				lo = mid;
			}
		}
		candidates.push({ hex: bestHex, ratio: bestRatio, deltaL: Math.abs(bestL - baseL) });
	}

	if (candidates.length === 0) return null;
	candidates.sort((a, b) => a.deltaL - b.deltaL || a.ratio - b.ratio);
	const winner = candidates[0];
	return winner ? { hex: winner.hex, ratio: winner.ratio } : null;
}

/**
 * Suggests the nearest passing foreground hex colors (preserving hue & chroma
 * in OKLCH space) for the requested target ratio, WCAG AA, and WCAG AAA.
 */
export function suggestAccessibleColors(
	fgInput: string | null | undefined,
	bgInput: string | null | undefined,
	targetRatio = 4.5
): AccessibleColorSuggestions | null {
	const rawFg = parseColor(fgInput);
	const rawBg = parseColor(bgInput);
	if (!rawFg || !rawBg) return null;
	const bg: Rgba = { ...rawBg, a: 1 };
	const fg = rawFg.a < 1 ? compositeOver(rawFg, bg) : rawFg;

	const aaThreshold = targetRatio <= 3.0 ? 3.0 : 4.5;
	const aaaThreshold = targetRatio <= 3.0 ? 4.5 : 7.0;

	return {
		target: findNearestPassingForThreshold(fg, bg, targetRatio),
		aa: findNearestPassingForThreshold(fg, bg, aaThreshold),
		aaa: findNearestPassingForThreshold(fg, bg, aaaThreshold)
	};
}
