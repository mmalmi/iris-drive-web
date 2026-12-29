/** Keeping what did not change from one reading of the deck to the next, so only what changed is redrawn. */
import * as Y from 'yjs';
import type { Deck, Slide } from './model';
import { comparePositions } from './order';

function shallowEqual(left: object, right: object, skip?: string): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (key === skip) continue;
    if ((left as Record<string, unknown>)[key] !== (right as Record<string, unknown>)[key]) return false;
  }
  return true;
}

/** Keeps the objects of the previous reading where nothing changed, so only what changed is redrawn. */
export function reuse(previous: Slide | undefined, next: Slide): Slide {
  if (!previous) return next;
  const before = new Map(previous.elements.map(element => [element.id, element]));
  const elements = next.elements.map((element) => {
    const old = before.get(element.id);
    if (!old) return element;
    // A table is read afresh each time; it is the same when its grid is.
    if (old.table && element.table) {
      return old.table.signature === element.table.signature && shallowEqual(old, element, 'table') ? old : element;
    }
    return shallowEqual(old, element) ? old : element;
  });
  const same = elements.length === previous.elements.length
    && elements.every((element, index) => element === previous.elements[index])
    && previous.pos === next.pos && previous.layout === next.layout
    && previous.background === next.background && previous.notes === next.notes
    && previous.transition === next.transition && previous.build === next.build;
  return same ? previous : { ...next, elements };
}

export interface SlideEventsSummary {
  structural: Set<string>;
  touched: Set<string>;
  notesChanged: boolean;
  contentChanged: boolean;
}

/** Classifies deep Yjs events on a deck's slides map so text/notes edits skip structural slide re-reads. */
export function classifySlideEvents(
  slidesMap: Y.Map<Y.Map<unknown>>,
  events: Array<Y.YEvent<Y.AbstractType<unknown>>>,
): SlideEventsSummary {
  const structural = new Set<string>();
  const touched = new Set<string>();
  let notesChanged = false;
  let contentChanged = false;
  for (const event of events) {
    if (event.target === slidesMap) {
      for (const key of event.changes.keys.keys()) {
        structural.add(key);
        touched.add(key);
      }
      notesChanged = true;
      contentChanged = true;
    } else if (typeof event.path[0] === 'string') {
      const slideId = event.path[0];
      touched.add(slideId);
      if (event.target instanceof Y.Map) {
        structural.add(slideId);
        if (event.path.length === 1) notesChanged = true;
        contentChanged = true;
      } else if (event.target instanceof Y.Text && event.path[1] === 'notes') {
        notesChanged = true;
      } else {
        contentChanged = true;
      }
    }
  }
  return { structural, touched, notesChanged, contentChanged };
}

/** Reads only the slides named in `changed` (all when null) and reuses untouched slide/element references. */
export function mergeSlides(deck: Deck, current: Slide[], changed: Set<string> | null): Slide[] {
  if (changed === null) {
    const previous = current.length ? new Map(current.map(slide => [slide.id, slide])) : null;
    return deck.readSlides().map(slide => (previous ? reuse(previous.get(slide.id), slide) : slide));
  }
  if (changed.size === 1) {
    const [id] = changed;
    const idx = current.findIndex(slide => slide.id === id);
    const read = deck.readSlide(id!);
    if (idx >= 0 && read) {
      const old = current[idx]!;
      const kept = reuse(old, read);
      if (kept === old) return current;
      const next = current.slice();
      next[idx] = kept;
      if (kept.pos !== old.pos) next.sort(comparePositions);
      return next;
    }
    if (idx >= 0) return current.slice(0, idx).concat(current.slice(idx + 1));
    return read ? [...current, read].sort(comparePositions) : current;
  }
  const previous = new Map(current.map(slide => [slide.id, slide]));
  const next: Slide[] = [];
  for (const [id, slide] of previous) {
    if (!changed.has(id)) next.push(slide);
  }
  for (const id of changed) {
    const slide = deck.readSlide(id);
    if (slide) next.push(reuse(previous.get(id), slide));
  }
  return next.sort(comparePositions);
}
