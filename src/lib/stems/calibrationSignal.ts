/**
 * The test sounds Measure plays: short exponential sine sweeps (200 Hz–8 kHz) with soft edges.
 * Sweeps correlate to one sharp peak and come through small phone speakers well, unlike clicks.
 *
 * The gaps between them are deliberately uneven. Evenly spaced sweeps make the delay ambiguous:
 * a delay of d and of d + one gap line the sweeps up equally well, so the match can't tell them
 * apart. With uneven gaps only the true delay lines up every sweep at once.
 */

/** Seconds from the start of one sweep to the next: all different, all longer than any delay sought. */
const GAPS = [0.83, 0.61, 0.97, 0.7, 0.88, 0.64, 1.02, 0.75, 0.92, 0.67, 0.8];
const SWEEP_SECONDS = 0.25;
const LEAD_SECONDS = 0.3;
const TAIL_SECONDS = 0.3;

export function calibrationSignal(rate: number): Float32Array {
  const starts = [LEAD_SECONDS];
  for (const gap of GAPS) starts.push(starts[starts.length - 1] + gap);
  const out = new Float32Array(Math.round(rate * (starts[starts.length - 1] + SWEEP_SECONDS + TAIL_SECONDS)));
  const length = Math.round(rate * SWEEP_SECONDS);
  const f0 = 200;
  const f1 = 8000;
  const k = Math.log(f1 / f0);
  const fade = Math.round(rate * 0.01);
  starts.forEach((start, n) => {
    const at = Math.round(start * rate);
    const down = n % 2 === 1; // alternate rising and falling sweeps
    for (let i = 0; i < length; i++) {
      const t = (down ? length - 1 - i : i) / rate;
      const phase = ((2 * Math.PI * f0 * SWEEP_SECONDS) / k) * (Math.exp((t / SWEEP_SECONDS) * k) - 1);
      const edge = Math.min(1, i / fade, (length - i) / fade);
      out[at + i] = 0.7 * edge * Math.sin(phase);
    }
  });
  return out;
}
