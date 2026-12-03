import { useState } from 'react';
import { ArrowLeftRight, Check, Copy } from 'lucide-react';

import {
	WCAG_THRESHOLDS,
	type ContrastLevel,
	contrastRatioFromStrings,
	formatRatio,
	parseColor,
	requiredLevel,
	suggestAccessibleColors
} from '../../../lib/utils/contrast';

export function ContrastSuggestionSwatches({
	fg,
	bg,
	targetRatio,
	onApplyFg
}: {
	fg: string;
	bg: string;
	targetRatio: number;
	onApplyFg?: ((hex: string) => void) | undefined;
}) {
	const [copiedHex, setCopiedHex] = useState<string | null>(null);
	const suggestions = suggestAccessibleColors(fg, bg, targetRatio);
	if (!suggestions) return null;

	const currentRatio = contrastRatioFromStrings(fg, bg);
	const aaLabel = targetRatio <= 3.0 ? 'AA Large (3:1)' : 'AA (4.5:1)';
	const aaaLabel = targetRatio <= 3.0 ? 'AAA Large (4.5:1)' : 'AAA (7:1)';

	const items: { key: string; levelLabel: string; hex: string; ratio: number }[] = [];
	if (suggestions.aa && (currentRatio === null || currentRatio < (targetRatio <= 3 ? 3 : 4.5))) {
		items.push({
			key: 'aa',
			levelLabel: aaLabel,
			hex: suggestions.aa.hex,
			ratio: suggestions.aa.ratio
		});
	}
	if (
		suggestions.aaa &&
		(currentRatio === null || currentRatio < (targetRatio <= 3 ? 4.5 : 7.0)) &&
		suggestions.aaa.hex.toLowerCase() !== suggestions.aa?.hex.toLowerCase()
	) {
		items.push({
			key: 'aaa',
			levelLabel: aaaLabel,
			hex: suggestions.aaa.hex,
			ratio: suggestions.aaa.ratio
		});
	}

	if (items.length === 0) return null;

	const copyHex = (hex: string) => {
		void navigator.clipboard
			?.writeText(hex)
			.then(() => {
				setCopiedHex(hex);
				window.setTimeout(() => setCopiedHex((prev) => (prev === hex ? null : prev)), 1600);
			})
			.catch(() => {
				setCopiedHex(null);
			});
	};

	return (
		<div className="cswatch" aria-label="Suggested accessible foreground colors">
			<p className="cswatch__label">Nearest passing text colors on {bg}</p>
			<div className="cswatch__list">
				{items.map((item) => (
					<div key={item.key} className="cswatch__card">
						<span
							className="cswatch__sample"
							style={{ color: item.hex, backgroundColor: bg }}
							aria-hidden="true"
						>
							Aa
						</span>
						<div className="cswatch__meta">
							<span className="cswatch__hex mono">{item.hex}</span>
							<span className="cswatch__ratio num">
								{formatRatio(item.ratio)}:1 · {item.levelLabel}
							</span>
						</div>
						<div className="cswatch__actions">
							{onApplyFg && (
								<button
									type="button"
									className="btn btn--ghost btn--sm"
									onClick={() => onApplyFg(item.hex)}
									aria-label={`Apply ${item.hex} as text color`}
								>
									Try
								</button>
							)}
							<button
								type="button"
								className="btn btn--ghost btn--sm"
								onClick={() => copyHex(item.hex)}
								aria-label={`Copy ${item.hex}`}
							>
								{copiedHex === item.hex ? (
									<>
										<Check size={13} aria-hidden="true" /> Copied
									</>
								) : (
									<>
										<Copy size={13} aria-hidden="true" /> Copy
									</>
								)}
							</button>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

interface Props {
	fg: string;
	bg: string;
	ruleId: string;
	largeText: boolean;
	onFgChange: (value: string) => void;
	onBgChange: (value: string) => void;
	onSwap: () => void;
	onLargeTextChange: (value: boolean) => void;
}

const LEVELS: ContrastLevel[] = ['AA', 'AAA'];

export function ContrastResult({
	fg,
	bg,
	ruleId,
	largeText,
	onFgChange,
	onBgChange,
	onSwap,
	onLargeTextChange
}: Props) {
	const ratio = contrastRatioFromStrings(fg, bg);
	const required = requiredLevel(ruleId);
	const requiredThreshold = WCAG_THRESHOLDS[required][largeText ? 'large' : 'normal'];
	const requiredPasses = ratio !== null && ratio >= requiredThreshold;

	return (
		<div className="vfy__result">
			<div className="vfy__colors">
				<div className="vfy__color">
					<label className="vfy__color-lab" htmlFor="contrast-fg">
						Text color
					</label>
					<div className="vfy__color-row">
						<span
							className="vfy__swatch"
							style={parseColor(fg) ? { background: fg } : undefined}
							aria-hidden="true"
						/>
						<input
							id="contrast-fg"
							className="vfy__hex mono"
							value={fg}
							onChange={(e) => onFgChange(e.currentTarget.value)}
							placeholder="Not sampled"
							autoComplete="off"
							spellCheck={false}
						/>
					</div>
				</div>
				<button
					type="button"
					className="vfy__swap"
					onClick={onSwap}
					aria-label="Swap text and background colors"
					title="Swap colors"
				>
					<ArrowLeftRight size={15} aria-hidden="true" />
				</button>
				<div className="vfy__color">
					<label className="vfy__color-lab" htmlFor="contrast-bg">
						Background color
					</label>
					<div className="vfy__color-row">
						<span
							className="vfy__swatch"
							style={parseColor(bg) ? { background: bg } : undefined}
							aria-hidden="true"
						/>
						<input
							id="contrast-bg"
							className="vfy__hex mono"
							value={bg}
							onChange={(e) => onBgChange(e.currentTarget.value)}
							placeholder="Not sampled"
							autoComplete="off"
							spellCheck={false}
						/>
					</div>
				</div>
			</div>

			{/* Ratio is the headline result; the levels table qualifies it. */}
			<div className="vfy__hero">
				<span className="vfy__ratio" aria-live="polite">
					{ratio !== null ? (
						<>
							{formatRatio(ratio)}
							<small> : 1</small>
						</>
					) : (
						'—'
					)}
				</span>
				{ratio !== null && (
					<span className={`vfy__level-pill vfy__level-pill--${requiredPasses ? 'pass' : 'fail'}`}>
						{requiredPasses ? `Passes ${required}` : `Fails ${required}`}
					</span>
				)}
			</div>

			<table className="vfy__levels-table">
				<thead className="sr-only">
					<tr>
						<th scope="col">Level</th>
						<th scope="col">Required ratio</th>
						<th scope="col">Result</th>
					</tr>
				</thead>
				<tbody>
					{LEVELS.map((level) => {
						const threshold = WCAG_THRESHOLDS[level][largeText ? 'large' : 'normal'];
						const passes = ratio !== null && ratio >= threshold;
						const isRequired = level === required;
						return (
							<tr key={level} className={isRequired ? 'vfy__level-row--req' : undefined}>
								<td className="vfy__level-name">
									{level}
									{isRequired && <span className="vfy__level-req"> required</span>}
								</td>
								<td className="vfy__level-need num">≥ {threshold.toFixed(1)}:1</td>
								<td>
									{ratio !== null ? (
										<span
											className={`vfy__level-pill vfy__level-pill--${passes ? 'pass' : 'fail'}`}
										>
											{passes ? 'Pass' : 'Fail'}
										</span>
									) : (
										<span className="vfy__level-pill">No colors</span>
									)}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>

			<label className="vfy__large">
				<input
					type="checkbox"
					checked={largeText}
					onChange={(e) => onLargeTextChange(e.currentTarget.checked)}
				/>
				Large text (≥24px, or bold ≥18.7px)
			</label>

			<ContrastSuggestionSwatches
				fg={fg}
				bg={bg}
				targetRatio={requiredThreshold}
				onApplyFg={onFgChange}
			/>
		</div>
	);
}
