/**
 * Shrinking text to fit its box. A title, subtitle or body box never lets
 * text spill out of sight: when the text is taller than the box, all of it
 * is scaled down by the same share until it fits, down to a floor below
 * which it would be too small to read. The scale is worked out wherever the
 * box is drawn, from the text as laid out there, and is not stored.
 */

/**
 * The smallest share of its size text is shrunk to. A list of points can
 * get quite a bit smaller and still be read; a title or subtitle made much
 * smaller stops looking like one, so its box grows sooner instead.
 */
export const MIN_FIT = { title: 0.6, subtitle: 0.7, body: 0.5, shape: 0.3, cell: 0.4 } as const;

/** Space above and below the text of a text box, in slide units; the stylesheet uses the same. */
export const TEXT_PAD_Y = 8;

/** Space above and below the text of a table cell, in slide units; the stylesheet uses the same. */
export const CELL_PAD_Y = 6;

/**
 * The share of an ellipse's width and height left free on each side so that
 * its text stays inside the curve: the rectangle that fits in an ellipse
 * leaves (1 − 1/√2) / 2 of each side.
 */
export const ELLIPSE_INSET = (1 - Math.SQRT1_2) / 2;

/** The height inside a box's padding, in layout units. */
export function roomInside(box: HTMLElement): number {
  const style = getComputedStyle(box);
  return box.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
}

function resetFit(box: HTMLElement): void {
  if (box.style.getPropertyValue('--fit')) box.style.removeProperty('--fit');
}

/**
 * Sets `--fit` on `box` so that `inner`, the text inside it, is no taller
 * than `available`. Returns the share chosen. Heights are read in layout
 * units, so the answer is the same at any zoom.
 */
export function fitText(box: HTMLElement, inner: HTMLElement, available: number, floor: number): number {
  pendingFits.delete(box);
  resetFit(box);
  if (available <= 0 || !inner.firstChild) return 1;
  const fullHeight = inner.offsetHeight;
  if (fullHeight <= available + 0.5) return 1;
  // When text overflows past the floor, confirm at the floor directly instead of running 6 binary-search layouts.
  if (fullHeight > available / floor) {
    box.style.setProperty('--fit', String(floor));
    if (inner.offsetHeight > available + 0.5) return floor;
  }
  // Text re-wraps as it shrinks, so the height is not a simple function of the scale: search for it.
  let low = floor;
  let high = 1;
  for (let step = 0; step < 6; step += 1) {
    const middle = (low + high) / 2;
    box.style.setProperty('--fit', String(middle));
    if (inner.offsetHeight <= available + 0.5) low = middle;
    else high = middle;
  }
  const fit = Math.round(low * 1000) / 1000;
  box.style.setProperty('--fit', String(fit));
  return fit;
}

interface FitJob {
  box: HTMLElement;
  inner: HTMLElement;
  available: number;
  floor: number;
}

const pendingFits = new Map<HTMLElement, FitJob>();
let fitQueued = false;

/**
 * Queues a box for lockstep batched text fitting in the current microtask,
 * separating style writes from layout reads so mounting or updating many
 * boxes triggers a handful of layouts instead of one per box.
 */
export function scheduleFit(box: HTMLElement, inner: HTMLElement, available: number, floor: number): void {
  pendingFits.set(box, { box, inner, available, floor });
  if (!fitQueued) {
    fitQueued = true;
    queueMicrotask(flushFits);
  }
}

/** Drops any queued fit work for a box that is being cleared or unmounted. */
export function cancelFit(box: HTMLElement): void {
  pendingFits.delete(box);
}

/** Runs all queued text fits immediately in read/write batches. */
export function flushFits(): void {
  fitQueued = false;
  if (pendingFits.size === 0) return;
  const jobs = [...pendingFits.values()];
  pendingFits.clear();

  // Phase 0 (writes): reset any previously shrunk boxes before measuring at full size.
  const check: FitJob[] = [];
  for (const job of jobs) {
    if (!job.box.isConnected) continue;
    resetFit(job.box);
    if (job.available > 0 && job.inner.firstChild) check.push(job);
  }
  if (check.length === 0) return;

  // Phase 1 (single batched read): find only the boxes that actually overflow.
  const overflowing: Array<FitJob & { low: number; high: number }> = [];
  const floorCheck: Array<FitJob & { low: number; high: number }> = [];
  for (const job of check) {
    const height = job.inner.offsetHeight;
    if (height > job.available + 0.5) {
      const entry = { ...job, low: job.floor, high: 1 };
      if (height > job.available / job.floor) floorCheck.push(entry);
      else overflowing.push(entry);
    }
  }
  // Early-out for heavily overflowing boxes that already hit the minimum floor.
  if (floorCheck.length > 0) {
    for (const item of floorCheck) item.box.style.setProperty('--fit', String(item.floor));
    for (const item of floorCheck) {
      if (item.inner.offsetHeight <= item.available + 0.5) overflowing.push(item);
    }
  }
  if (overflowing.length === 0) return;

  // Phase 2 (lockstep binary search): 6 write/read passes shared across all overflowing boxes.
  for (let step = 0; step < 6; step += 1) {
    for (const item of overflowing) {
      item.box.style.setProperty('--fit', String((item.low + item.high) / 2));
    }
    for (const item of overflowing) {
      const middle = (item.low + item.high) / 2;
      if (item.inner.offsetHeight <= item.available + 0.5) item.low = middle;
      else item.high = middle;
    }
  }
  for (const item of overflowing) {
    item.box.style.setProperty('--fit', String(Math.round(item.low * 1000) / 1000));
  }
}

/** Text is drawn at its own size again. */
export function clearFit(box: HTMLElement): void {
  pendingFits.delete(box);
  resetFit(box);
}
