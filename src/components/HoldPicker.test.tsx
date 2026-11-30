import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import HoldPicker from './HoldPicker';

// jsdom has no PointerEvent: without one, fireEvent drops clientY, button and pointerId.
beforeAll(() => {
  if (typeof window.PointerEvent === 'undefined') {
    class FakePointerEvent extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    vi.stubGlobal('PointerEvent', FakePointerEvent);
  }
});

const options = [80, 90, 100, 110, 120].map((value) => ({ value, label: `${value}%` }));

function setup(value = 100) {
  const onChange = vi.fn();
  render(<HoldPicker label="Speed" options={options} value={value} neutral={100} onChange={onChange} />);
  return { onChange, button: screen.getByRole('button', { name: /^Speed: / }) };
}

const pointer = (y: number) => ({ pointerId: 1, button: 0, clientY: y });

describe('HoldPicker', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('picks a value by holding and dragging up (more) and releasing', () => {
    vi.useFakeTimers();
    const { onChange, button } = setup();
    fireEvent.pointerDown(button, pointer(300));
    act(() => { vi.advanceTimersByTime(300); }); // held: the list opens
    expect(screen.getByRole('listbox', { name: 'Speed' })).toBeTruthy();
    fireEvent.pointerMove(button, pointer(300 - 72)); // two rows up
    expect(screen.getByRole('option', { selected: true }).textContent).toBe('120%');
    fireEvent.pointerUp(button, pointer(300 - 72));
    expect(onChange).toHaveBeenCalledWith(120);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('starts a drag right away when the finger moves, and stops at the ends', () => {
    const { onChange, button } = setup();
    fireEvent.pointerDown(button, pointer(300));
    fireEvent.pointerMove(button, pointer(300 + 500)); // far down: the smallest value
    fireEvent.pointerUp(button, pointer(300 + 500));
    expect(onChange).toHaveBeenCalledWith(80);
  });

  it('opens the list on a tap, to tap a value', () => {
    const { onChange, button } = setup();
    fireEvent.pointerDown(button, pointer(300));
    fireEvent.pointerUp(button, pointer(300));
    const list = screen.getByRole('listbox');
    list.getBoundingClientRect = () => ({ top: 0, bottom: 252, left: 0, right: 100, width: 100, height: 252, x: 0, y: 0, toJSON: () => ({}) });
    // Rows are 36 px; the middle row (index 3 of 7) is the current value, so row 2 is one below it.
    fireEvent.pointerDown(list, pointer(2 * 36 + 10));
    fireEvent.pointerUp(list, pointer(2 * 36 + 10));
    expect(onChange).toHaveBeenCalledWith(90);
  });

  it('steps with the arrow keys', () => {
    const { onChange, button } = setup();
    fireEvent.keyDown(button, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenCalledWith(110);
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenLastCalledWith(90);
  });
});
