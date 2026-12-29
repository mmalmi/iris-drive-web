/** The actions that change a spreadsheet's content, each one undo step. */
import { escapeHtml } from '../markup';
import { rectContains, rectCols, rectRows, type Rect } from './address';
import { readBorder, setBorders, type BorderPlace } from './borders';
import type { CopiedCells, SheetController } from './controller.svelte';
import { inputToStored } from './edit';
import { planFill } from './fill';
import { changeDecimals, isDateFormat, localeFor } from './format';
import { cellKey, decodeRaw, encodeText, isFormula, MAX_COLS, MAX_ROWS, sanitizeCellStyle, type CellRaw, type CellStyle, type Sheet, type StylePatch } from './model';
import { addObject, listObjects, removeObject } from './objects';
import { transplant } from './refs';
import { CELL_PAD_X, DEFAULT_POINTS, fontOf, textWidth } from './cellText';
import { followMovedCells, moveKeepingRanges, requalify, widenRangesAtEdge } from './structure';
import { parseClipboardTable, readCsv, writeClipboardTable, writeCsv } from './table';
import { isError } from './values';

/**
 * What to copy from a cell: its content and look, or for a cell another
 * formula's result fills, that value with the number format the result
 * gives it, unless the formula is copied along and fills it again.
 */
function copiedCell(ctl: SheetController, sheet: Sheet, row: number, col: number, rect: Rect): { raw: CellRaw | undefined; style: CellStyle | undefined } {
  const raw = sheet.rawAt(row, col);
  const style = ownStyle(sheet, row, col);
  if (raw !== undefined) return { raw, style };
  const source = ctl.engine.spillSourceAt(sheet, row, col);
  if (!source || rectContains(rect, source.row, source.col)) return { raw: undefined, style };
  const value = ctl.engine.valueAt(sheet, row, col);
  if (value === null || value === '') return { raw: undefined, style };
  const format = style?.nf ? undefined : ctl.engine.formatAt(sheet, row, col);
  const looks = format ? { ...style, nf: format } : style;
  if (isError(value)) return { raw: encodeText(value.code), style: looks };
  return { raw: typeof value === 'string' ? encodeText(value) : value, style: looks };
}

function ownStyle(sheet: Sheet, row: number, col: number): CellStyle | undefined {
  const style = sheet.styleAt(row, col);
  return Object.keys(style).length > 0 ? style : undefined;
}

/** Makes the sheet at least `rows` by `cols` large, as far as it may grow. */
function ensureSize(sheet: Sheet, rows: number, cols: number): void {
  if (rows > sheet.rows.length) sheet.insert('row', sheet.rows.length, rows - sheet.rows.length);
  if (cols > sheet.cols.length) sheet.insert('col', sheet.cols.length, cols - sheet.cols.length);
}

function setCellStyle(sheet: Sheet, row: number, col: number, style: CellStyle | undefined): void {
  sheet.setCellLook(row, col, style);
}

function writeCellRaw(sheet: Sheet, row: number, col: number, raw: CellRaw | null): void {
  const rowId = sheet.rows.ids[row];
  const colId = sheet.cols.ids[col];
  if (rowId === undefined || colId === undefined) return;
  const key = cellKey(rowId, colId);
  if (raw === null || raw === '') {
    if (sheet.cells.has(key)) sheet.cells.delete(key);
  } else if (sheet.cells.get(key) !== raw) {
    sheet.cells.set(key, raw);
  }
}

function maxRowLength(rows: string[][]): number {
  let max = 1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].length > max) max = rows[i].length;
  }
  return max;
}

// --- Clearing ---

export function clearContents(ctl: SheetController): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  const rect = ctl.selection;
  const rowIds = new Set(sheet.rows.ids.slice(rect.r1, rect.r2 + 1));
  const colIds = new Set(sheet.cols.ids.slice(rect.c1, rect.c2 + 1));
  // Rows a filter keeps out of sight are left as they are.
  for (const row of ctl.visibility.filtered) rowIds.delete(sheet.rows.ids[row]);
  ctl.book.transact(() => {
    // Looking at the filled cells is quicker than at every cell of a whole column.
    for (const key of [...sheet.cells.keys()]) {
      const at = key.indexOf(':');
      if (rowIds.has(key.slice(0, at)) && colIds.has(key.slice(at + 1))) sheet.cells.delete(key);
    }
  });
}

// --- Clipboard ---

/** Takes the selection for the clipboard and returns the text to put there. */
export function copySelection(ctl: SheetController, cut = false): string {
  const sheet = ctl.sheet;
  const used = ctl.engine.usedRect(sheet);
  let rect = ctl.selection;
  // A whole column is copied as far as it is filled, not a thousand empty lines.
  if (ctl.scope !== 'cells') {
    rect = {
      r1: rect.r1,
      c1: rect.c1,
      r2: ctl.scope === 'rows' ? rect.r2 : Math.max(rect.r1, Math.min(rect.r2, used?.r2 ?? 0)),
      c2: ctl.scope === 'cols' ? rect.c2 : Math.max(rect.c1, Math.min(rect.c2, used?.c2 ?? 0)),
    };
  }
  const lines: string[][] = [];
  const cells: CopiedCells['cells'] = [];
  const rows: number[] = [];
  const filtered = ctl.visibility.filtered;
  for (let row = rect.r1; row <= rect.r2; row += 1) {
    // What a filter leaves out is not copied either.
    if (filtered.has(row)) continue;
    rows.push(row);
    const line: string[] = [];
    const cellRow: CopiedCells['cells'][number] = [];
    for (let col = rect.c1; col <= rect.c2; col += 1) {
      line.push(ctl.engine.textAt(sheet, row, col));
      cellRow.push(copiedCell(ctl, sheet, row, col, rect));
    }
    lines.push(line);
    cells.push(cellRow);
  }
  const text = writeClipboardTable(lines);
  const rowIds = rows.map(row => sheet.rows.ids[row]);
  const colIds = sheet.cols.ids.slice(rect.c1, rect.c2 + 1);
  // Pictures and charts whose corner is in the copied cells go along.
  const objects: CopiedCells['objects'] = [];
  for (const object of listObjects(sheet)) {
    const at = rows.indexOf(object.row);
    if (at < 0 || object.col < rect.c1 || object.col > rect.c2) continue;
    const { dx, dy, width, height } = object.placement;
    objects.push({ id: object.id, content: object.content, row: at, col: object.col - rect.c1, dx, dy, width, height });
  }
  // Merged blocks wholly copied, with none of their rows left out by a filter.
  const merges = sheet.merges()
    .filter(m => m.c1 >= rect.c1 && m.c2 <= rect.c2 && rows.includes(m.r1) && rows.includes(m.r2) && rows.indexOf(m.r2) - rows.indexOf(m.r1) === m.r2 - m.r1)
    .map(m => ({ r1: rows.indexOf(m.r1), c1: m.c1 - rect.c1, r2: rows.indexOf(m.r2), c2: m.c2 - rect.c1 }));
  ctl.copied = { sheetId: sheet.id, rect, rows, rowIds, colIds, cut: cut && ctl.canEdit, text, lines, cells, merges, objects };
  return text;
}

function borderCss(value: string | undefined): string {
  const line = readBorder(value);
  if (!line) return '';
  const color = line.color || '#000000';
  return `${line.kind === 'k' ? 3 : line.kind === 'm' ? 2 : 1}px ${line.kind === 'd' ? 'dashed' : line.kind === 'o' ? 'dotted' : 'solid'} ${color}`;
}

/** A cell's looks as CSS for an HTML table cell. */
export function cellCss(rawStyle: CellStyle): string {
  const style = sanitizeCellStyle(rawStyle);
  return [
    style.b ? 'font-weight:bold' : '',
    style.i ? 'font-style:italic' : '',
    style.s || style.u ? `text-decoration:${[style.s ? 'line-through' : '', style.u ? 'underline' : ''].join(' ').trim()}` : '',
    style.c ? `color:${style.c}` : '',
    style.bg ? `background-color:${style.bg}` : '',
    style.a ? `text-align:${style.a === 'l' ? 'left' : style.a === 'r' ? 'right' : 'center'}` : '',
    style.va ? `vertical-align:${style.va === 't' ? 'top' : style.va === 'm' ? 'middle' : 'bottom'}` : '',
    style.fs ? `font-size:${style.fs}pt` : '',
    style.w ? 'white-space:normal' : '',
    style.bt ? `border-top:${borderCss(style.bt)}` : '',
    style.bb ? `border-bottom:${borderCss(style.bb)}` : '',
    style.bl ? `border-left:${borderCss(style.bl)}` : '',
    style.br ? `border-right:${borderCss(style.br)}` : '',
  ].filter(Boolean).join(';');
}

/**
 * What was just copied as an HTML table, so that word processors and other
 * spreadsheets receive it with its bold, colours, alignment, borders and
 * merged cells. Another Iris spreadsheet reads the exact looks and values
 * from data attributes. `pictureHtml` gives the <img> for a copied picture
 * or chart, placed in the cell its corner is in.
 */
export function copiedHtml(ctl: SheetController, pictureHtml?: (object: CopiedCells['objects'][number]) => string): string {
  const copied = ctl.copied;
  if (!copied) return '';
  const covered = new Set<string>();
  const spans = new Map<string, { rows: number; cols: number }>();
  for (const m of copied.merges) {
    spans.set(`${m.r1}:${m.c1}`, { rows: m.r2 - m.r1 + 1, cols: m.c2 - m.c1 + 1 });
    for (let r = m.r1; r <= m.r2; r += 1) for (let c = m.c1; c <= m.c2; c += 1) if (r !== m.r1 || c !== m.c1) covered.add(`${r}:${c}`);
  }
  const rows = copied.lines.map((line, r) => {
    const cells = line.map((text, c) => {
      if (covered.has(`${r}:${c}`)) return '';
      const cell = copied.cells[r]?.[c];
      const source = ctl.book.nameOf(copied.sheetId) !== undefined ? ctl.book.sheet(copied.sheetId) : null;
      const at = copied.rows[r];
      // A number format a formula implies goes along as if it were the cell's own.
      const implied = source && at !== undefined && !cell?.style?.nf ? ctl.engine.formatAt(source, at, copied.rect.c1 + c) : undefined;
      const style: CellStyle = implied ? { ...cell?.style, nf: implied } : cell?.style ?? {};
      const css = cellCss(style);
      const span = spans.get(`${r}:${c}`);
      // The value itself, so another spreadsheet need not read it back from text written for one locale.
      const value = source && at !== undefined ? ctl.engine.valueAt(source, at, copied.rect.c1 + c) : decodeRaw(cell?.raw as CellRaw | undefined);
      const exact = typeof value === 'number' || typeof value === 'boolean' ? ` data-iris-value="${escapeHtml(JSON.stringify(value))}"` : '';
      const looks = Object.keys(style).length > 0 ? ` data-iris-style="${escapeHtml(JSON.stringify(style))}"` : '';
      const pictures = pictureHtml ? copied.objects.filter(object => object.row === r && object.col === c).map(pictureHtml).join('') : '';
      return `<td${span && span.rows > 1 ? ` rowspan="${span.rows}"` : ''}${span && span.cols > 1 ? ` colspan="${span.cols}"` : ''}${css ? ` style="${escapeHtml(css)}"` : ''}${exact}${looks}>${pictures}${escapeHtml(text).replace(/\n/g, '<br>')}</td>`;
    });
    return `<tr>${cells.join('')}</tr>`;
  });
  return `<table data-iris-sheet="1" style="border-collapse:collapse">${rows.join('')}</table>`;
}

/**
 * Pastes clipboard text at the selection. Text we copied ourselves brings
 * its formulas and looks along; anything else is read as typed values.
 */
export function pasteText(ctl: SheetController, text: string, valuesOnly = false): void {
  if (!ctl.canEdit || text === '') return;
  const sheet = ctl.sheet;
  const copied = ctl.copied && ctl.copied.text === text && ctl.book.nameOf(ctl.copied.sheetId) !== undefined ? ctl.copied : null;
  const table = copied ? null : parseClipboardTable(text);
  const sourceRows = copied ? copied.cells.length : (table as string[][]).length;
  const sourceCols = copied ? copied.cells[0].length : maxRowLength(table as string[][]);
  if (sourceRows === 0) return;

  const selection = ctl.selection;
  // A selection that is a whole number of copies wide and tall is filled with copies; what was cut goes once.
  const cut = copied?.cut === true;
  const fits = (have: number, need: number) => (!cut && have > need && have % need === 0 ? have : need);
  const rows = ctl.scope === 'cells' || ctl.scope === 'rows' ? fits(rectRows(selection), sourceRows) : sourceRows;
  const cols = ctl.scope === 'cells' || ctl.scope === 'cols' ? fits(rectCols(selection), sourceCols) : sourceCols;
  const target: Rect = { r1: selection.r1, c1: selection.c1, r2: selection.r1 + rows - 1, c2: selection.c1 + cols - 1 };
  if (target.r2 >= MAX_ROWS || target.c2 >= MAX_COLS) {
    ctl.say('That is too large to paste here.');
    return;
  }

  const source = copied ? ctl.book.sheet(copied.sheetId) : null;
  /** Cut cells by their place before and after: "rowId:colId" on the source to the same here. */
  const moved = new Map<string, string>();
  ctl.book.transact(() => {
    ensureSize(sheet, target.r2 + 1, target.c2 + 1);
    if (copied && !valuesOnly) sheet.unmerge(target);
    if (copied?.cut && source) {
      for (const rowId of copied.rowIds) {
        for (const colId of copied.colIds) {
          const row = source.rows.indexOf(rowId);
          const col = source.cols.indexOf(colId);
          if (row < 0 || col < 0) continue;
          writeCellRaw(source, row, col, null);
          setCellStyle(source, row, col, undefined);
        }
      }
      copied.rowIds.forEach((rowId, r) => copied.colIds.forEach((colId, c) => {
        const to = cellKey(sheet.rows.ids[target.r1 + r], sheet.cols.ids[target.c1 + c]);
        moved.set(cellKey(rowId, colId), to);
      }));
    }
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const row = target.r1 + r;
        const col = target.c1 + c;
        if (copied && source) {
          const from = copied.cells[r % sourceRows][c % sourceCols];
          let raw = from.raw as CellRaw | undefined;
          if (valuesOnly) {
            const value = ctl.engine.valueAt(source, copied.rows[r % sourceRows], copied.rect.c1 + (c % sourceCols));
            raw = value === null ? undefined : isError(value) ? value.code : typeof value === 'string' ? encodeText(value) : value;
          } else if (isFormula(raw) && !copied.cut) {
            // The formula reads the cells that lie the same way from its new place.
            raw = transplant(raw, ctl.book, source, sheet, row - copied.rows[r % sourceRows], col - (copied.rect.c1 + (c % sourceCols)));
          } else if (isFormula(raw)) {
            // Moved, a formula keeps reading the cells it read.
            raw = requalify(raw, source, sheet);
          }
          writeCellRaw(sheet, row, col, raw ?? null);
          if (!valuesOnly) setCellStyle(sheet, row, col, from.style);
        } else {
          const typed = (table as string[][])[r % sourceRows][c % sourceCols] ?? '';
          const style = sheet.styleAt(row, col);
          const stored = inputToStored(typed, ctl.book, sheet, style.nf);
          writeCellRaw(sheet, row, col, stored.raw);
          if (stored.format && !style.nf) sheet.patchStyle({ r1: row, c1: col, r2: row, c2: col }, { nf: stored.format });
        }
      }
    }
    // Formulas that read the cut cells now read them where they went.
    if (source && moved.size > 0) followMovedCells(ctl.book, source, sheet, moved);
    // Pictures and charts come along once, at the first copy; cut ones move.
    if (copied && source && !valuesOnly) {
      for (const object of copied.objects) {
        const row = target.r1 + object.row;
        const col = target.c1 + object.col;
        if (row >= sheet.rows.length || col >= sheet.cols.length) continue;
        if (copied.cut) removeObject(source, object.id);
        // A chart on another sheet keeps showing the cells it showed.
        const content = object.content.kind === 'chart' && source !== sheet && !object.content.sheet ? { ...object.content, sheet: source.id } : object.content;
        addObject(sheet, content, { row: sheet.rows.ids[row], col: sheet.cols.ids[col], dx: object.dx, dy: object.dy, width: object.width, height: object.height });
      }
      for (const m of copied.merges) {
        const block = { r1: target.r1 + m.r1, c1: target.c1 + m.c1, r2: target.r1 + m.r2, c2: target.c1 + m.c2 };
        if (block.r2 <= target.r2 && block.c2 <= target.c2) sheet.merge(block);
      }
    }
  });
  if (copied?.cut) ctl.copied = null;
  ctl.setSelection({ row: target.r1, col: target.c1 }, { row: target.r2, col: target.c2 });
}

// --- Filling ---

/**
 * Continues the selection into `target`, which holds the selection and
 * extends it up, down, left or right.
 */
export function fillInto(ctl: SheetController, target: Rect): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  const source = ctl.selection;
  const vertical = target.c1 === source.c1 && target.c2 === source.c2;
  const backwards = vertical ? target.r1 < source.r1 : target.c1 < source.c1;
  const count = vertical
    ? (backwards ? source.r1 - target.r1 : target.r2 - source.r2)
    : (backwards ? source.c1 - target.c1 : target.c2 - source.c2);
  if (count <= 0) return;
  const lanes = vertical ? rectCols(source) : rectRows(source);
  const length = vertical ? rectRows(source) : rectCols(source);
  ctl.book.transact(() => {
    for (let lane = 0; lane < lanes; lane += 1) {
      const place = (index: number) => (vertical
        ? { row: source.r1 + index, col: source.c1 + lane }
        : { row: source.r1 + lane, col: source.c1 + index });
      // Values a formula's result puts in cells continue as values, unless the formula is filled along.
      const cells = Array.from({ length }, (_unused, index) => {
        const { row, col } = place(index);
        return { ...copiedCell(ctl, sheet, row, col, source), isDate: isDateFormat(ctl.engine.formatAt(sheet, row, col)) };
      });
      planFill(cells, count, backwards).forEach((step, k) => {
        const from = place(step.source);
        const to = place(backwards ? -1 - k : length + k);
        let raw: CellRaw | null = step.value ?? cells[step.source].raw ?? null;
        if (step.value === undefined && isFormula(raw)) raw = transplant(raw, ctl.book, sheet, sheet, to.row - from.row, to.col - from.col);
        writeCellRaw(sheet, to.row, to.col, raw);
        setCellStyle(sheet, to.row, to.col, cells[step.source].style);
      });
    }
  });
  ctl.setSelection({ row: target.r1, col: target.c1 }, { row: target.r2, col: target.c2 }, ctl.active);
}

/** Ctrl+D and Ctrl+R: the first row (or column) of the selection is copied through the rest of it. */
export function fillWithin(ctl: SheetController, direction: 'down' | 'right'): void {
  const rect = ctl.selection;
  if (direction === 'down' ? rect.r1 === rect.r2 : rect.c1 === rect.c2) return;
  const active = ctl.active;
  ctl.setSelection(
    { row: rect.r1, col: rect.c1 },
    direction === 'down' ? { row: rect.r1, col: rect.c2 } : { row: rect.r2, col: rect.c1 },
  );
  fillInto(ctl, rect);
  ctl.setSelection({ row: rect.r1, col: rect.c1 }, { row: rect.r2, col: rect.c2 }, active);
}

/**
 * Double-click on the selection's corner: fills down as far as the column
 * beside it is filled, by its own content or by a formula's result.
 */
export function fillDownToNeighbours(ctl: SheetController): void {
  const sheet = ctl.sheet;
  const rect = ctl.selection;
  let end = rect.r2;
  for (const col of [rect.c1 - 1, rect.c2 + 1]) {
    if (col < 0 || col >= sheet.cols.length) continue;
    let row = rect.r2;
    while (row + 1 < sheet.rows.length && ctl.engine.hasData(sheet, row + 1, col)) row += 1;
    end = Math.max(end, row);
  }
  if (end > rect.r2) fillInto(ctl, { ...rect, r2: end });
}

// --- Looks ---

/**
 * How to store a look for the selection. Cells dragged over from the first
 * row to the last are whole columns in all but name, and are stored as such
 * rather than a thousand cells at a time.
 */
function styleScope(ctl: SheetController): 'cells' | 'rows' | 'cols' | 'all' {
  if (ctl.scope !== 'cells') return ctl.scope;
  const rect = ctl.selection;
  const sheet = ctl.sheet;
  const allRows = rect.r1 === 0 && rect.r2 === sheet.rows.length - 1 && sheet.rows.length > 1;
  const allCols = rect.c1 === 0 && rect.c2 === sheet.cols.length - 1 && sheet.cols.length > 1;
  return allRows && allCols ? 'all' : allRows ? 'cols' : allCols ? 'rows' : 'cells';
}

export function applyStyle(ctl: SheetController, patch: StylePatch): void {
  if (!ctl.canEdit) return;
  ctl.sheet.patchStyle(ctl.selection, patch, styleScope(ctl));
}

export function toggleStyle(ctl: SheetController, prop: 'b' | 'i' | 's' | 'u' | 'w'): void {
  applyStyle(ctl, { [prop]: ctl.activeStyle[prop] ? null : 1 });
}

export function clearFormatting(ctl: SheetController): void {
  if (!ctl.canEdit) return;
  const scope = styleScope(ctl);
  ctl.book.transact(() => {
    ctl.sheet.clearStyle(ctl.selection, scope);
    // Lines that the cells beside them draw along the cleared cells go too.
    if (scope === 'cells') setBorders(ctl.book, ctl.sheet, ctl.selection, 'outer', null);
  });
}

/** Draws lines along the selection, or removes them with 'none'. Whole rows and columns get them as far as they are filled. */
export function applyBorders(ctl: SheetController, where: BorderPlace, line: string): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  let rect = ctl.selection;
  const used = ctl.engine.usedRect(sheet);
  if (ctl.scope !== 'cells' && used) {
    rect = {
      ...rect,
      r2: ctl.scope === 'rows' ? rect.r2 : Math.max(rect.r1, Math.min(rect.r2, used.r2)),
      c2: ctl.scope === 'cols' ? rect.c2 : Math.max(rect.c1, Math.min(rect.c2, used.c2)),
    };
  }
  setBorders(ctl.book, sheet, rect, where, where === 'none' ? null : line);
}

/** Merges the selection into one cell, or each of its rows into one. */
export function mergeSelection(ctl: SheetController, how: 'all' | 'across'): void {
  if (!ctl.canEdit) return;
  const rect = ctl.selection;
  if (how === 'across' ? rect.c1 === rect.c2 : rect.r1 === rect.r2 && rect.c1 === rect.c2) {
    ctl.say('Select more than one cell to merge.');
    return;
  }
  if (rectRows(rect) * rectCols(rect) > 100_000) {
    ctl.say('That is too large to merge.');
    return;
  }
  if (ctl.sheet.merge(rect, how)) ctl.say('Only the first cell of each merged block keeps its content.');
  ctl.setSelection({ row: rect.r1, col: rect.c1 }, { row: rect.r2, col: rect.c2 });
}

export function unmergeSelection(ctl: SheetController): void {
  if (!ctl.canEdit) return;
  const rect = ctl.selection;
  ctl.sheet.unmerge(rect);
  ctl.setSelection({ row: rect.r1, col: rect.c1 }, { row: rect.r2, col: rect.c2 }, ctl.active);
}

/** Whether the selection holds merged cells. */
export function hasMerges(ctl: SheetController): boolean {
  const rect = ctl.selection;
  return ctl.sheet.merges().some(m => m.r1 <= rect.r2 && rect.r1 <= m.r2 && m.c1 <= rect.c2 && rect.c1 <= m.c2);
}

export function setFontSize(ctl: SheetController, points: number): void {
  applyStyle(ctl, { fs: points === DEFAULT_POINTS ? null : points });
}

export function adjustDecimals(ctl: SheetController, delta: number): void {
  const { row, col } = ctl.active;
  const value = ctl.engine.valueAt(ctl.sheet, row, col);
  const next = changeDecimals(ctl.activeFormat, delta, typeof value === 'number' ? value : 0);
  applyStyle(ctl, { nf: next ?? null });
}

// --- Rows and columns ---

/** The selected rows (or columns), whatever kind of selection it is. */
function span(ctl: SheetController, axis: 'row' | 'col'): { from: number; count: number } {
  const rect = ctl.selection;
  return axis === 'row' ? { from: rect.r1, count: rectRows(rect) } : { from: rect.c1, count: rectCols(rect) };
}

export function insertBeside(ctl: SheetController, axis: 'row' | 'col', after: boolean): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  const { from, count } = span(ctl, axis);
  const at = after ? from + count : from;
  let added = 0;
  ctl.book.transact(() => {
    added = sheet.insert(axis, at, count);
    if (added === 0) return;
    // New rows look like the row they were added next to, so a table keeps its look.
    const live = axis === 'row' ? sheet.rows : sheet.cols;
    const model = live.ids[after ? from + count - 1 : from + added];
    const fresh = live.ids.slice(at, at + added);
    const width = axis === 'col' ? sheet.props.get(`w:${model}`) : undefined;
    for (const [key, style] of [...sheet.styles.entries()]) {
      const split = key.indexOf(':');
      const rowId = key.slice(0, split);
      const colId = key.slice(split + 1);
      if ((axis === 'row' ? rowId : colId) !== model) continue;
      for (const id of fresh) sheet.styles.set(axis === 'row' ? `${id}:${colId}` : `${rowId}:${id}`, style);
    }
    if (width !== undefined) for (const id of fresh) sheet.props.set(`w:${id}`, width);
    // Added below the last row of a bordered table, its closing line moves down to the new
    // last row instead of showing twice. A lone line under a heading stays where it is.
    if (after && sheet.hasBorders()) {
      const far = axis === 'row' ? 'bb' : 'br';
      const sides = axis === 'row' ? (['bl', 'br', 'bt'] as const) : (['bt', 'bb', 'bl'] as const);
      const across = axis === 'row' ? sheet.cols.length : sheet.rows.length;
      const modelAt = from + count - 1;
      const cellAt = (k: number): [number, number] => (axis === 'row' ? [modelAt, k] : [k, modelAt]);
      const closes = (k: number) => !!sheet.styleAt(...cellAt(k))[far];
      // A run of closing lines is a table's edge when the table has sides or a line inside it.
      const edge = new Set<number>();
      for (let k = 0; k < across; k += 1) {
        if (!closes(k)) continue;
        let end = k;
        while (end + 1 < across && closes(end + 1)) end += 1;
        let bordered = false;
        for (let at2 = k; at2 <= end && !bordered; at2 += 1) bordered = sides.some(side => sheet.borderAt(...cellAt(at2), side));
        if (bordered) for (let at2 = k; at2 <= end; at2 += 1) edge.add(at2);
        k = end;
      }
      for (const k of edge) {
        const [row, col] = cellAt(k);
        const keep = axis === 'row' ? { r1: at + added - 1, c1: k, r2: at + added - 1, c2: k } : { r1: k, c1: at + added - 1, r2: k, c2: at + added - 1 };
        const line = sheet.styleAt(row, col)[far];
        const drop = axis === 'row' ? { r1: modelAt, c1: k, r2: at + added - 1, c2: k } : { r1: k, c1: modelAt, r2: k, c2: at + added - 1 };
        sheet.patchStyle(drop, { [far]: null });
        sheet.patchStyle(keep, { [far]: line });
      }
    }
    // Below a bordered row, a new one also gets the line that row has above it, kept by its neighbour.
    if (after && sheet.hasBorders()) {
      const side = axis === 'row' ? 'bt' : 'bl';
      const across = axis === 'row' ? sheet.cols.length : sheet.rows.length;
      const modelAt = from + count - 1;
      for (let k = 0; k < across; k += 1) {
        const [row, col] = axis === 'row' ? [modelAt, k] : [k, modelAt];
        const line = sheet.borderAt(row, col, side);
        if (!line || sheet.styleAt(row, col)[side]) continue;
        const cells = axis === 'row' ? { r1: at, c1: k, r2: at + added - 1, c2: k } : { r1: k, c1: at, r2: k, c2: at + added - 1 };
        sheet.patchStyle(cells, { [side]: line });
      }
    }
    // Added from inside a range at its end, the new ones belong to it.
    widenRangesAtEdge(ctl.book, sheet, axis, after ? live.ids[from + count - 1] : live.ids[from + added], fresh, after);
  });
  if (added === 0) {
    ctl.say(axis === 'row' ? 'The sheet cannot have more rows.' : 'The sheet cannot have more columns.');
    return;
  }
  if (axis === 'row') ctl.selectRows(at, at + added - 1);
  else ctl.selectCols(at, at + added - 1);
}

export function deleteSelected(ctl: SheetController, axis: 'row' | 'col'): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  const { from, count } = span(ctl, axis);
  const total = axis === 'row' ? sheet.rows.length : sheet.cols.length;
  if (count >= total) {
    ctl.say(axis === 'row' ? 'A sheet needs at least one row.' : 'A sheet needs at least one column.');
    return;
  }
  sheet.remove(axis, from, count);
  const at = Math.min(from, total - count - 1);
  if (axis === 'row') ctl.selectRows(at, at);
  else ctl.selectCols(at, at);
}

/** Moves the selected rows or columns one place towards the start or the end. */
export function moveSelected(ctl: SheetController, axis: 'row' | 'col', towardsEnd: boolean): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  const { from, count } = span(ctl, axis);
  const total = axis === 'row' ? sheet.rows.length : sheet.cols.length;
  if (towardsEnd ? from + count >= total : from === 0) return;
  moveKeepingRanges(ctl.book, sheet, axis, from, count, towardsEnd ? from + count + 1 : from - 1);
  const at = towardsEnd ? from + 1 : from - 1;
  if (axis === 'row') ctl.selectRows(at, at + count - 1);
  else ctl.selectCols(at, at + count - 1);
  ctl.reveal(axis === 'row' ? at : ctl.active.row, axis === 'col' ? at : ctl.active.col);
}

/** Moves the selected rows or columns so they sit before the one now at `position`. */
export function moveSelectedTo(ctl: SheetController, axis: 'row' | 'col', position: number): void {
  if (!ctl.canEdit) return;
  const { from, count } = span(ctl, axis);
  if (position >= from && position <= from + count) return;
  moveKeepingRanges(ctl.book, ctl.sheet, axis, from, count, position);
  const at = position > from ? position - count : position;
  if (axis === 'row') ctl.selectRows(at, at + count - 1);
  else ctl.selectCols(at, at + count - 1);
}

/** Gives a row or column a size; when it is one of several whole ones selected, all of them. */
export function resizeFrom(ctl: SheetController, axis: 'row' | 'col', index: number, size: number): void {
  if (!ctl.canEdit) return;
  const rect = ctl.selection;
  const many = axis === 'col'
    ? ctl.scope === 'cols' && index >= rect.c1 && index <= rect.c2
    : ctl.scope === 'rows' && index >= rect.r1 && index <= rect.r2;
  if (axis === 'col') ctl.sheet.setColWidth(many ? rect.c1 : index, many ? rect.c2 : index, size);
  else ctl.sheet.setRowHeight(many ? rect.r1 : index, many ? rect.r2 : index, size);
}

/** Adds empty rows at the bottom of the sheet. */
export function appendRows(ctl: SheetController, count: number): void {
  if (!ctl.canEdit) return;
  const sheet = ctl.sheet;
  if (sheet.insert('row', sheet.rows.length, count) === 0) ctl.say('The sheet cannot have more rows.');
}

/** The width that shows a column's widest content, or 0 for an empty column. */
function fittingWidth(ctl: SheetController, col: number): number {
  const sheet = ctl.sheet;
  const colId = sheet.cols.ids[col];
  let widest = 0;
  for (const key of sheet.cells.keys()) {
    const at = key.indexOf(':');
    if (key.slice(at + 1) !== colId) continue;
    const row = sheet.rows.indexOf(key.slice(0, at));
    if (row < 0) continue;
    const font = fontOf(sheet.styleAt(row, col));
    for (const line of ctl.engine.textAt(sheet, row, col).split('\n')) widest = Math.max(widest, textWidth(line, font));
  }
  return widest === 0 ? 0 : Math.min(600, Math.ceil(widest) + CELL_PAD_X * 2 + 3);
}

/** Sizes a column to its content; with several whole columns selected, each of them. */
export function autoFitColumn(ctl: SheetController, col: number): void {
  if (!ctl.canEdit) return;
  const rect = ctl.selection;
  const among = ctl.scope === 'cols' && col >= rect.c1 && col <= rect.c2;
  ctl.book.transact(() => {
    for (let index = among ? rect.c1 : col; index <= (among ? rect.c2 : col); index += 1) {
      const width = fittingWidth(ctl, index);
      if (width > 0) ctl.sheet.setColWidth(index, index, width);
    }
  });
}

// --- Sheets ---

export function addSheet(ctl: SheetController): void {
  if (!ctl.canEdit) return;
  ctl.commitEdit();
  const id = ctl.book.addSheet(undefined, undefined, undefined, ctl.sheetId);
  ctl.showSheet(id);
}

export function removeSheet(ctl: SheetController, id: string): void {
  if (!ctl.canEdit || ctl.sheets.length <= 1) return;
  ctl.cancelEdit();
  ctl.book.removeSheet(id);
}

/** A copy of a sheet, placed after it. */
export function duplicateSheet(ctl: SheetController, id: string): void {
  if (!ctl.canEdit) return;
  ctl.commitEdit();
  const source = ctl.book.sheet(id);
  let copyId = '';
  ctl.book.transact(() => {
    copyId = ctl.book.addSheet(ctl.book.freeName(`${ctl.book.nameOf(id) ?? 'Sheet'} copy`), source.rows.length, source.cols.length, id);
    const copy = ctl.book.sheet(copyId);
    copy.rebuildAxes();
    const rowOf = new Map(source.rows.ids.map((rowId, index) => [rowId, copy.rows.ids[index]]));
    const colOf = new Map(source.cols.ids.map((colId, index) => [colId, copy.cols.ids[index]]));
    const mapKey = (key: string) => {
      const at = key.indexOf(':');
      const row = key.slice(0, at);
      const col = key.slice(at + 1);
      const newRow = row ? rowOf.get(row) : '';
      const newCol = col ? colOf.get(col) : '';
      return newRow === undefined || newCol === undefined ? null : `${newRow}:${newCol}`;
    };
    for (const [key, raw] of source.cells.entries()) {
      const mapped = mapKey(key);
      if (mapped) copy.cells.set(mapped, isFormula(raw) ? transplant(raw, ctl.book, source, copy, 0, 0) : raw);
    }
    for (const [key, style] of source.styles.entries()) {
      const mapped = mapKey(key);
      if (mapped) copy.styles.set(mapped, style);
    }
    for (const [key, value] of source.props.entries()) {
      if (key === 'freezeRows' || key === 'freezeCols') copy.props.set(key, value);
      const size = /^([wh]):(.*)$/.exec(key);
      if (!size) continue;
      const id2 = size[1] === 'w' ? colOf.get(size[2]) : rowOf.get(size[2]);
      if (id2 !== undefined) copy.props.set(`${size[1]}:${id2}`, value);
    }
  });
  ctl.showSheet(copyId);
}

// --- Files ---

/** Puts a CSV file's content on a new sheet named after the file. */
export function importCsv(ctl: SheetController, fileName: string, text: string): void {
  if (!ctl.canEdit) return;
  const { rows: table, delimiter } = readCsv(text);
  // A file separated by semicolons comes from where a comma is the decimal sign.
  const own = ctl.book.numberLocale;
  const locale = delimiter === ';' && own.decimal === '.' ? localeFor('de-DE') : own;
  const rows = table.length;
  const cols = maxRowLength(table);
  if (rows > MAX_ROWS || cols > MAX_COLS) {
    ctl.say('That file is too large to open as a sheet.');
    return;
  }
  ctl.commitEdit();
  const title = fileName.replace(/\.[^.]+$/, '').slice(0, 60) || 'Imported';
  let id = '';
  ctl.book.transact(() => {
    id = ctl.book.addSheet(ctl.book.freeName(title), Math.max(rows + 50, 100), Math.max(cols + 5, 26), ctl.sheetId);
    const sheet = ctl.book.sheet(id);
    sheet.rebuildAxes();
    table.forEach((line, row) => {
      line.forEach((cell, col) => {
        if (cell === '') return;
        const stored = inputToStored(cell, ctl.book, sheet, undefined, locale);
        const key = cellKey(sheet.rows.ids[row], sheet.cols.ids[col]);
        if (stored.raw !== null) sheet.cells.set(key, stored.raw);
        if (stored.format) sheet.styles.set(key, { nf: stored.format });
      });
    });
  });
  ctl.showSheet(id);
}

/** The sheet in view as CSV, with values as they are shown. */
export function exportCsv(ctl: SheetController): string {
  const sheet = ctl.sheet;
  const used = ctl.engine.usedRect(sheet);
  const lines: string[][] = [];
  if (used) {
    for (let row = 0; row <= used.r2; row += 1) {
      const line: string[] = [];
      for (let col = 0; col <= used.c2; col += 1) {
        const value = ctl.engine.valueAt(sheet, row, col);
        const text = ctl.engine.textAt(sheet, row, col);
        // Prevent CSV formula injection when a text cell starts with a spreadsheet formula trigger.
        line.push(typeof value === 'string' && /^[\t\r ]*[=+\-@]/.test(text) ? `'${text}` : text);
      }
      lines.push(line);
    }
  }
  return writeCsv(lines, ctl.book.numberLocale.decimal === ',' ? ';' : ',');
}
