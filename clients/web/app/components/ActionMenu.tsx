import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { focusableWithin } from '../lib/utils/focus-trap';

/*
 * A button that opens a small panel of further actions.
 *
 * A disclosure, not role="menu": the panel holds ordinary buttons, links and,
 * for "Save to project", a form, and a menu role would promise a keyboard model
 * those cannot keep. Arrow keys still move between the items as a convenience.
 *
 * Choosing an item closes the panel and hands focus back to the trigger first,
 * so a dialog the item opens has somewhere to return focus to. An item marked
 * data-keep-open stays, for actions that report their result in place.
 */
export function ActionMenu({
	label,
	trigger,
	triggerClassName = 'btn btn--icon',
	children
}: {
	/** Accessible name; omit when the trigger's own text already names it. */
	label?: string;
	trigger: ReactNode;
	triggerClassName?: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const panelId = useId();
	const rootRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!open) return;
		const items = () => focusableWithin(panelRef.current ?? document.body);

		const handleKeydown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				setOpen(false);
				triggerRef.current?.focus();
				return;
			}
			if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
			// In a text field the arrows belong to the caret.
			if (event.target instanceof HTMLInputElement) return;
			const list = items();
			if (list.length === 0) return;
			event.preventDefault();
			const at = list.indexOf(document.activeElement as HTMLElement);
			const step = event.key === 'ArrowDown' ? 1 : -1;
			list[(at + step + list.length) % list.length]?.focus();
		};
		const handlePointerDown = (event: PointerEvent) => {
			if (!rootRef.current?.contains(event.target as Node | null)) setOpen(false);
		};

		window.addEventListener('keydown', handleKeydown);
		document.addEventListener('pointerdown', handlePointerDown);
		items()[0]?.focus();
		return () => {
			window.removeEventListener('keydown', handleKeydown);
			document.removeEventListener('pointerdown', handlePointerDown);
		};
	}, [open]);

	return (
		<div
			className="amenu"
			ref={rootRef}
			onBlur={(event) => {
				// Tabbing out of the panel closes it. A null target is a click on
				// something unfocusable or the window losing focus; neither is leaving.
				const next = event.relatedTarget;
				if (open && next instanceof Node && !event.currentTarget.contains(next)) setOpen(false);
			}}
		>
			<button
				ref={triggerRef}
				type="button"
				className={triggerClassName}
				aria-label={label}
				aria-expanded={open}
				aria-controls={open ? panelId : undefined}
				onClick={() => setOpen((prev) => !prev)}
			>
				{trigger}
			</button>
			{open && (
				<div
					id={panelId}
					ref={panelRef}
					className="amenu__panel"
					onClick={(event) => {
						const item = (event.target as Element).closest('button, a');
						if (!item || item.hasAttribute('data-keep-open')) return;
						triggerRef.current?.focus();
						setOpen(false);
					}}
				>
					{children}
				</div>
			)}
		</div>
	);
}
