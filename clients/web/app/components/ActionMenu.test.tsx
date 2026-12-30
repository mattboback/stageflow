import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionMenu } from './ActionMenu';

/* jsdom lays nothing out, and focusableWithin skips elements without a box. */
beforeEach(() => {
	vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(10);
});
afterEach(() => {
	vi.restoreAllMocks();
});

function setup(onPrint = vi.fn()) {
	render(
		<>
			<ActionMenu label="More actions" trigger="⋯">
				<button type="button" onClick={onPrint}>
					Print
				</button>
				<button type="button" data-keep-open>
					Copy
				</button>
			</ActionMenu>
			<button type="button">Outside</button>
		</>
	);
	return { onPrint, trigger: screen.getByRole('button', { name: 'More actions' }) };
}

describe('ActionMenu', () => {
	it('opens onto its first item and closes on Escape, returning focus', () => {
		const { trigger } = setup();
		expect(trigger.getAttribute('aria-expanded')).toBe('false');
		fireEvent.click(trigger);
		expect(trigger.getAttribute('aria-expanded')).toBe('true');
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Print' }));

		fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		expect(screen.queryByRole('button', { name: 'Print' })).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it('moves between items with the arrow keys and wraps', () => {
		const { trigger } = setup();
		fireEvent.click(trigger);
		fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy' }));
		fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Print' }));
		fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy' }));
	});

	it('runs an item, closes, and leaves focus on the trigger', () => {
		const { trigger, onPrint } = setup();
		fireEvent.click(trigger);
		fireEvent.click(screen.getByRole('button', { name: 'Print' }));
		expect(onPrint).toHaveBeenCalledOnce();
		expect(screen.queryByRole('button', { name: 'Print' })).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it('stays open for an item that reports its result in place', () => {
		const { trigger } = setup();
		fireEvent.click(trigger);
		fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
		expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
	});

	it('closes when focus or a press lands outside', () => {
		const { trigger } = setup();
		const outside = screen.getByRole('button', { name: 'Outside' });
		fireEvent.click(trigger);
		act(() => outside.focus());
		expect(screen.queryByRole('button', { name: 'Print' })).toBeNull();
		fireEvent.click(trigger);
		fireEvent.pointerDown(outside);
		expect(screen.queryByRole('button', { name: 'Print' })).toBeNull();
	});
});
