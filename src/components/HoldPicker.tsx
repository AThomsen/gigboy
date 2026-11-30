import { useEffect, useRef, useState } from 'react';
import { ChevronsUpDown } from 'lucide-react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

export interface PickerOption {
  value: number;
  label: string;
}

interface Props {
  /** Options in increasing order (the list shows the smallest on top). */
  options: PickerOption[];
  value: number;
  onChange: (value: number) => void;
  /** Value shown as "unchanged" (e.g. 100 % speed): the button isn't highlighted at it. */
  neutral: number;
  label: string;
  disabled?: boolean;
}

/** Height (px) of one row in the list, and the finger travel that moves the choice one step. */
const ROW = 36;
/** Rows shown above and below the current one. */
const VISIBLE = 3;
/** Holding this long (ms) opens the list for dragging. */
const HOLD_MS = 250;
/** Moving this far (px) before the hold time is up also counts as a drag. */
const DRAG_PX = 8;

interface Gesture {
  pointerId: number;
  startY: number;
  startIndex: number;
  dragging: boolean;
  /** Pressed on the open list (rather than on the button). */
  onList: boolean;
}

/**
 * A value button for touch screens: press and hold, drag up or down through a list of values,
 * and let go to pick one. A tap opens the list to tap a value instead. Arrow keys step through
 * the values, so it works without a pointer too.
 */
export default function HoldPicker({ options, value, onChange, neutral, label, disabled }: Props) {
  const current = Math.max(0, options.findIndex((o) => o.value === value));
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(current);
  const gesture = useRef<Gesture | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) setDraft(current);
  }, [current, open]);

  // A tap outside closes a list opened by tapping.
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  const clearHold = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = null;
  };
  useEffect(() => clearHold, []);

  const clampIndex = (i: number) => Math.max(0, Math.min(options.length - 1, i));

  const commit = (index: number) => {
    setOpen(false);
    const picked = options[clampIndex(index)];
    if (picked && picked.value !== value) onChange(picked.value);
  };

  const begin = (event: ReactPointerEvent<HTMLElement>, onList: boolean) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startIndex = onList ? draft : current;
    gesture.current = { pointerId: event.pointerId, startY: event.clientY, startIndex, dragging: false, onList };
    clearHold();
    if (!onList) {
      holdTimer.current = setTimeout(() => {
        if (gesture.current) gesture.current.dragging = true;
        setDraft(startIndex);
        setOpen(true);
      }, HOLD_MS);
    }
  };

  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const dy = event.clientY - g.startY;
    if (!g.dragging && Math.abs(dy) >= DRAG_PX) {
      g.dragging = true;
      clearHold();
      setOpen(true);
    }
    // The rows follow the finger, so dragging up brings larger values to the middle: up is "more".
    if (g.dragging) setDraft(clampIndex(g.startIndex - Math.round(dy / ROW)));
  };

  const end = (event: ReactPointerEvent<HTMLElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    gesture.current = null;
    clearHold();
    if (g.dragging) {
      commit(clampIndex(g.startIndex - Math.round((event.clientY - g.startY) / ROW)));
    } else if (g.onList) {
      // A tap on a row of the open list picks that row.
      const list = rootRef.current?.querySelector('.hold-picker-list')?.getBoundingClientRect();
      if (list) commit(draft + Math.floor((event.clientY - list.top) / ROW) - VISIBLE);
    } else {
      setDraft(current);
      setOpen((wasOpen) => !wasOpen);
    }
  };

  const cancel = () => {
    gesture.current = null;
    clearHold();
    setOpen(false);
  };

  const handleKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
    if (step === 0) {
      if (event.key === 'Escape') setOpen(false);
      return;
    }
    event.preventDefault();
    const next = options[clampIndex(current + step)];
    if (next) onChange(next.value);
  };

  return (
    <div className="hold-picker" ref={rootRef}>
      <button
        type="button"
        className={`stems-btn stems-stepper-value hold-picker-button${value !== neutral ? ' stems-btn--active' : ''}`}
        disabled={disabled}
        aria-label={`${label}: ${options[current]?.label}. Hold and drag up or down to change`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onPointerDown={(e) => begin(e, false)}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={cancel}
        onKeyDown={handleKey}
        onContextMenu={(e) => e.preventDefault()}
      >
        {options[current]?.label}
        <ChevronsUpDown size={12} aria-hidden="true" className="hold-picker-hint" />
      </button>
      {open && (
        <div
          className="hold-picker-list"
          role="listbox"
          aria-label={label}
          style={{ height: ROW * (VISIBLE * 2 + 1) }}
          onPointerDown={(e) => begin(e, true)}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={cancel}
        >
          <div className="hold-picker-rows" style={{ transform: `translateY(${(VISIBLE - draft) * ROW}px)` }}>
            {options.map((option, i) => (
              <div
                key={option.value}
                role="option"
                aria-selected={i === draft}
                className={`hold-picker-row${i === draft ? ' hold-picker-row--active' : ''}${option.value === neutral ? ' hold-picker-row--neutral' : ''}`}
                style={{ height: ROW }}
              >
                {option.label}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
