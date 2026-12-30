import { useId } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';

import { useTheme } from '../lib/hooks/useTheme';
import { THEME_LABELS, THEMES, type Theme } from '../lib/theme';

const ICONS: Record<Theme, typeof Sun> = {
	light: Sun,
	dark: Moon,
	system: Monitor
};

/*
 * A native radio group: light, dark and system is three states, which
 * aria-checked on a switch cannot say. Radios give the accessible name from
 * <legend>, arrow-key focus and group semantics with no ARIA at all.
 */
export function ThemeToggle({ compact = false }: { compact?: boolean }) {
	const { theme, setTheme } = useTheme();
	// Unique per instance: radios sharing a name are one group document-wide, and
	// the sidebar's control stays mounted while the phone menu shows a second.
	const name = useId();

	return (
		<fieldset className={compact ? 'themepick themepick--compact' : 'themepick'}>
			<legend className="sr-only">Color theme</legend>
			{THEMES.map((option) => {
				const Icon = ICONS[option];
				return (
					<label
						className="themepick__opt"
						key={option}
						title={compact ? THEME_LABELS[option] : undefined}
					>
						<input
							className="themepick__input"
							type="radio"
							name={name}
							value={option}
							checked={theme === option}
							onChange={() => {
								setTheme(option);
							}}
						/>
						<Icon aria-hidden="true" size={15} />
						<span className="themepick__label">{THEME_LABELS[option]}</span>
					</label>
				);
			})}
		</fieldset>
	);
}
