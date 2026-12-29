// @vitest-environment happy-dom
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { Deck, richTextIsEmpty, richTextToPlain } from '../src/lib/slides/model';
import { SlidesEditorState } from '../src/lib/slides/editorState.svelte';
import { newTable } from '../src/lib/slides/table';
import { frameBox, frameCorners, unionBox } from '../src/lib/slides/geometry';
import { cancelFit, clearFit, fitText, flushFits, scheduleFit } from '../src/lib/slides/fitText';
import { deckToPptx } from '../src/lib/slides/pptx';
import { importPptx } from '../src/lib/slides/pptxImport';
import { themeById } from '../src/lib/slides/themes';

const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#7647fe"/></svg>');

function zipCompressionMethods(zipBytes: Uint8Array): Map<string, number> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const methods = new Map<string, number>();
  for (let i = 0; i < zipBytes.length - 30; i += 1) {
    if (view.getUint32(i, true) !== 0x04034b50) continue;
    const method = view.getUint16(i + 8, true);
    const nameLen = view.getUint16(i + 26, true);
    const name = new TextDecoder().decode(zipBytes.subarray(i + 30, i + 30 + nameLen));
    methods.set(name, method);
  }
  return methods;
}

describe('slides performance regressions', () => {
  test('typing in text boxes or notes avoids re-reading slides or bumping structural revision', () => {
    const ydoc = new Y.Doc();
    const deck = new Deck(ydoc);
    deck.start('light');
    for (let i = 0; i < 30; i += 1) {
      deck.addSlide('content', [
        { type: 'text', role: 'title', x: 80, y: 40, w: 900, h: 100, rot: 0, text: `Slide ${i + 1}` },
        { type: 'text', role: 'body', x: 80, y: 180, w: 600, h: 400, rot: 0, text: 'Initial copy' },
        { type: 'table', x: 700, y: 180, w: 480, h: 300, rot: 0, table: newTable(4, 4) },
      ]);
    }
    const state = new SlidesEditorState(ydoc, {
      addAttachment: async () => 'img.png',
      canEdit: () => true,
      deviceId: 'perf-test',
    });

    const readSlideSpy = vi.spyOn(state.deck, 'readSlide');
    const readSlidesSpy = vi.spyOn(state.deck, 'readSlides');
    const slidesBefore = state.slides;
    const revBefore = state.revision;
    const notesBefore = state.notesRevision;
    const contentBefore = state.contentRevision;

    // 40 sequential keystrokes inside a text box.
    const body = state.slides[0]!.elements[1]!.content!;
    const para = body.get(0) as Y.XmlElement;
    const text = para.get(0) as Y.XmlText;
    for (let k = 0; k < 40; k += 1) {
      ydoc.transact(() => text.insert(text.length, 'a'), 'typing');
    }

    expect(readSlideSpy).not.toHaveBeenCalled();
    expect(readSlidesSpy).not.toHaveBeenCalled();
    expect(state.slides).toBe(slidesBefore);
    expect(state.revision).toBe(revBefore);
    expect(state.notesRevision).toBe(notesBefore);
    expect(state.contentRevision).toBe(contentBefore + 40);

    // 20 sequential edits to speaker notes.
    let notes = '';
    for (let k = 0; k < 20; k += 1) {
      notes += 'n';
      state.setNotes(notes);
    }

    expect(readSlideSpy).not.toHaveBeenCalled();
    expect(readSlidesSpy).not.toHaveBeenCalled();
    expect(state.slides).toBe(slidesBefore);
    expect(state.revision).toBe(revBefore);
    expect(state.notesRevision).toBe(notesBefore + 20);
    expect(state.current!.notes?.toString()).toBe(notes);

    // Undoing notes on slide 0 while viewing slide 10 still jumps back to slide 0.
    const firstId = state.slides[0]!.id;
    state.goTo(state.slides[10]!.id);
    expect(state.currentId).toBe(state.slides[10]!.id);
    state.undo();
    expect(state.currentId).toBe(firstId);

    state.destroy();
    ydoc.destroy();
  });

  test('readFirstSlide returns the first ordered slide without reading all slides, and slideKeysAfter orders bulk inserts', () => {
    const ydoc = new Y.Doc();
    const deck = new Deck(ydoc);
    deck.start('light');
    const second = deck.addSlide('blank', [{ type: 'text', x: 0, y: 0, w: 100, h: 40, rot: 0, text: 'Second' }]);
    const keys = deck.slideKeysAfter(second, 5);
    expect(keys).toHaveLength(5);
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i - 1]! < keys[i]!).toBe(true);
    }
    const inserted = keys.map((pos, idx) => deck.addSlide('blank', [{ type: 'text', x: 0, y: 0, w: 100, h: 40, rot: 0, text: `Bulk ${idx}` }], second, undefined, null, pos));
    expect(deck.slideIds()).toEqual([second, ...inserted]);

    const first = deck.readFirstSlide();
    expect(first?.id).toBe(second);
    expect(richTextToPlain(first?.elements[0]?.content)).toBe('Second');
    ydoc.destroy();
  });

  test('richTextIsEmpty matches richTextToPlain().trim() === "" across empty and non-empty fragments', () => {
    const ydoc = new Y.Doc();
    const deck = new Deck(ydoc);
    const slide = deck.addSlide('blank', []);
    const id = deck.addElement(slide, { type: 'text', x: 0, y: 0, w: 200, h: 100, rot: 0 })!;
    const frag = deck.readSlide(slide)!.elements.find(el => el.id === id)!.content!;
    expect(richTextIsEmpty(frag)).toBe(true);

    ydoc.transact(() => {
      const p = new Y.XmlElement('paragraph');
      const t = new Y.XmlText();
      t.insert(0, '   \t\n  ');
      p.insert(0, [t, new Y.XmlElement('hardBreak')]);
      frag.insert(0, [p]);
    });
    expect(richTextIsEmpty(frag)).toBe(true);
    expect(richTextToPlain(frag).trim()).toBe('');

    ydoc.transact(() => {
      const list = new Y.XmlElement('bulletList');
      const item = new Y.XmlElement('listItem');
      const p = new Y.XmlElement('paragraph');
      const t = new Y.XmlText();
      t.insert(0, 'hello');
      p.insert(0, [t]);
      item.insert(0, [p]);
      list.insert(0, [item]);
      frag.insert(frag.length, [list]);
    });
    expect(richTextIsEmpty(frag)).toBe(false);
    expect(richTextToPlain(frag).trim()).toBe('hello');
    ydoc.destroy();
  });

  test('frameBox and unionBox match frameCorners for unrotated, rotated, and negative-vector frames', () => {
    const samples = [
      { x: 10, y: 20, w: 300, h: 120, rot: 0 },
      { x: 400, y: 300, w: -180, h: -90, rot: 0 },
      { x: 100, y: 150, w: 240, h: 80, rot: 37 },
      { x: 50, y: 60, w: 200, h: 100, rot: 90 },
      { x: 250, y: 200, w: 150, h: 150, rot: -135 },
    ];
    for (const frame of samples) {
      const corners = frameCorners(frame);
      const expected = {
        left: Math.min(...corners.map(c => c.x)),
        top: Math.min(...corners.map(c => c.y)),
        right: Math.max(...corners.map(c => c.x)),
        bottom: Math.max(...corners.map(c => c.y)),
      };
      const actual = frameBox(frame);
      expect(actual.left).toBeCloseTo(expected.left, 8);
      expect(actual.top).toBeCloseTo(expected.top, 8);
      expect(actual.right).toBeCloseTo(expected.right, 8);
      expect(actual.bottom).toBeCloseTo(expected.bottom, 8);
    }
    const union = unionBox(samples.map(frameBox))!;
    expect(union.left).toBeLessThanOrEqual(10);
    expect(union.right).toBeGreaterThanOrEqual(400);
  });

  test('scheduleFit batches reads and writes in lockstep, skips clean non-overflowing writes, and early-outs past floor', () => {
    const ops: string[] = [];
    function makeBox(baseHeight: number): { box: HTMLElement; inner: HTMLElement; reads: () => number } {
      const box = document.createElement('div');
      const inner = document.createElement('div');
      inner.append(document.createTextNode('text'));
      box.append(inner);
      document.body.append(box);
      let readCount = 0;
      const origSet = box.style.setProperty.bind(box.style);
      box.style.setProperty = (prop: string, value: string | null) => {
        if (prop === '--fit') ops.push('W');
        return origSet(prop, value);
      };
      Object.defineProperty(inner, 'offsetHeight', {
        get() {
          readCount += 1;
          ops.push('R');
          const fit = Number(box.style.getPropertyValue('--fit') || '1');
          return Math.round(baseHeight * fit);
        },
      });
      return { box, inner, reads: () => readCount };
    }

    const fits = makeBox(80);
    const moderateA = makeBox(150);
    const moderateB = makeBox(170);
    const extreme = makeBox(400);
    const cancelled = makeBox(160);

    // Duplicate schedule calls for the same box deduplicate into one job.
    scheduleFit(fits.box, fits.inner, 100, 0.5);
    scheduleFit(fits.box, fits.inner, 100, 0.5);
    scheduleFit(moderateA.box, moderateA.inner, 100, 0.5);
    scheduleFit(moderateB.box, moderateB.inner, 100, 0.5);
    scheduleFit(extreme.box, extreme.inner, 100, 0.5);
    scheduleFit(cancelled.box, cancelled.inner, 100, 0.5);
    cancelFit(cancelled.box);
    flushFits();

    // Non-overflowing box leaves --fit unset and reads once.
    expect(fits.box.style.getPropertyValue('--fit')).toBe('');
    expect(fits.reads()).toBe(1);
    // Extreme overflow hits floor early-out in 2 reads instead of 7.
    expect(extreme.box.style.getPropertyValue('--fit')).toBe('0.5');
    expect(extreme.reads()).toBe(2);
    // Cancelled box was never touched.
    expect(cancelled.reads()).toBe(0);
    // Moderate boxes converge to expected fit values.
    expect(Number(moderateA.box.style.getPropertyValue('--fit'))).toBeCloseTo(100 / 150, 1);
    expect(Number(moderateB.box.style.getPropertyValue('--fit'))).toBeCloseTo(100 / 170, 1);
    // Lockstep batching keeps write->read transitions bounded (1 initial read + 1 floor check + 6 binary search rounds <= 9).
    let transitions = 0;
    for (let i = 1; i < ops.length; i += 1) {
      if (ops[i] === 'R' && ops[i - 1] === 'W') transitions += 1;
    }
    expect(transitions).toBeLessThanOrEqual(8);

    // Direct fitText also early-outs past floor in 2 reads.
    const direct = makeBox(500);
    const chosen = fitText(direct.box, direct.inner, 100, 0.5);
    expect(chosen).toBe(0.5);
    expect(direct.reads()).toBe(2);
    clearFit(direct.box);
    expect(direct.box.style.getPropertyValue('--fit')).toBe('');

    for (const item of [fits, moderateA, moderateB, extreme, cancelled, direct]) item.box.remove();
  });

  test('PPTX export stores precompressed raster images without re-deflating while deflating XML and SVG, and round-trips multi-slide decks', async () => {
    const deck = new Deck(new Y.Doc());
    deck.start('light');
    for (let i = 0; i < 20; i += 1) {
      const id = deck.addSlide('content', [
        { type: 'text', role: 'title', x: 80, y: 40, w: 900, h: 100, rot: 0, text: `Slide ${i + 1}` },
        { type: 'image', src: i % 2 === 0 ? 'photo.png' : 'vector.svg', x: 80, y: 180, w: 300, h: 200, rot: 0 },
      ]);
      deck.setNotes(id, `Notes ${i + 1}`);
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const bytes = await deckToPptx({
      slides: deck.readSlides(),
      theme: themeById('light'),
      title: 'Media Deck',
      loadImage: async (src) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight -= 1;
        return src.endsWith('.svg')
          ? { bytes: SVG, ext: 'svg', width: 10, height: 10 }
          : { bytes: PNG, ext: 'png', width: 1, height: 1 };
      },
    });

    // Unique images loaded concurrently.
    expect(maxInFlight).toBe(2);

    const methods = zipCompressionMethods(bytes);
    expect(methods.get('ppt/media/image1.png')).toBe(0); // STORE
    expect(methods.get('ppt/media/image2.svg')).toBe(8); // DEFLATE
    expect(methods.get('ppt/slides/slide1.xml')).toBe(8); // DEFLATE

    // Re-importing preserves all 20 slides and their notes.
    const intoDoc = new Y.Doc();
    const imported = await importPptx(bytes, {
      ydoc: intoDoc,
      addAttachment: async file => `att-${file.name}`,
    }, { replace: true });
    expect(imported.slides).toBe(20);
    const slides = new Deck(intoDoc).readSlides();
    expect(slides).toHaveLength(20);
    expect(slides[19]!.notes?.toString()).toBe('Notes 20');

    intoDoc.destroy();
    deck.ydoc.destroy();
  });
});
