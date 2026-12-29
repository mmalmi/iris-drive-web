/**
 * How a spreadsheet is kept in its Yjs document (format version 1).
 *
 * Several devices and people edit one spreadsheet and their saved changes are
 * merged seconds later, so the format is built to merge:
 *
 * - Rows and columns have lasting ids. Each sheet keeps the order of its row
 *   ids and of its column ids in two arrays, and a cell is stored under
 *   "rowId:colId". Inserting, deleting or moving a row touches the order
 *   only, never the cells, and two people editing different cells never
 *   collide. Formulas name cells by these ids too (see formula/tokens.ts), so
 *   they follow their cells without being rewritten.
 * - A deleted row or column is not taken out of the order; it is marked gone
 *   and its cells are emptied. A range that ended in it can then shrink to
 *   its neighbour, and undoing the deletion brings everything back.
 * - A moved row is taken out and put back in the order, and its new place is
 *   noted under mr:/mc: in props. If two devices move the same row at once
 *   it ends up listed twice; the place the note names counts. The note and
 *   any formula the move rewrote are written in one step, so whichever
 *   device's step wins, its formulas and its place win together. Without a
 *   note the first place counts. That rule also lets two devices that both
 *   start the same empty spreadsheet end up with one grid: the first rows
 *   and columns of a sheet get the same ids ("0", "1", "2" … in base 36)
 *   everywhere.
 * - Nothing is nested. Every sheet's data lives in shared types at the top
 *   of the document, named by the sheet id, because a nested type created on
 *   two devices at once would have one of them thrown away with its content.
 *
 * Top level of the document:
 *
 *   book           Map    version: 1
 *                         name:<sheetId>  the sheet's name
 *                         gone:<sheetId>  true once the sheet is deleted
 *                         locale  how numbers and dates are written, such
 *                                 as "de-DE"; unset: each reader's own
 *   sheets         Array  sheet ids in tab order
 *   <sheetId>:rows Array  row ids in order
 *   <sheetId>:cols Array  column ids in order
 *   <sheetId>:cells Map   "rowId:colId" -> number | boolean | text.
 *                         Text starting with "=" is a formula, in which a
 *                         cell is written [colId,rowId], a range
 *                         [colId,rowId]:[colId,rowId], with "$" before a
 *                         fixed id and "sheetId!" for another sheet, as in
 *                         =SUM([b,1]:[b,9])*[2k!$a,$0]. Text starting with
 *                         "'" is the rest of it taken literally.
 *   <sheetId>:styles Map  "rowId:colId", "rowId:" (whole row) or ":colId"
 *                         (whole column) -> CellStyle. A cell's look is its
 *                         column's, overridden by its row's, overridden by
 *                         its own.
 *   <sheetId>:props Map   w:<colId> width, h:<rowId> height, in pixels
 *                         xr:<rowId>, xc:<colId>  true once deleted
 *                         hr:<rowId>, hc:<colId>  true while hidden
 *                         freezeRows, freezeCols  how many stay in view
 *                         m:<rowId>:<colId>  "rowId:colId": cells merged
 *                           from the first cell to the second. Merges that
 *                           overlap after two devices merged at once give
 *                           way to the one nearer the top left.
 *                         mr:<rowId>, mc:<colId>  [client, clock]: which of
 *                           the places a moved row is listed at counts
 *   <sheetId>:objects Map  Pictures and charts floating over the grid
 *                         (see objects.ts): o:<id> what it is, p:<id>
 *                         where it is, so moving one and changing it at
 *                         once both stay.
 *   <sheetId>:rules Map   Conditional formats and data validation, one
 *                         entry per rule (see rules.ts).
 *   <sheetId>:notes Map   Comments on cells, one entry per message
 *                         (see comments.ts).
 *
 * Older builds leave the last three alone and simply do not show them, so
 * they did not need a new format version.
 *
 * Whole values are replaced, last writer wins: one cell's content, one
 * cell's style, one width.
 */
import * as Y from 'yjs';
import { browserLocale, localeFor, type NumberLocale } from './format';
import {
  DEFAULT_COLS,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_ROWS,
  LOCAL_ORIGIN,
  MAX_COLS,
  MAX_ROWS,
  MIN_COL_WIDTH,
  MIN_ROW_HEIGHT,
  SHEET_PARTS,
  Sheet,
  cellKey,
  decodeRaw,
  encodeText,
  isFormula,
  isMapEmpty,
  newId,
  type CellRaw,
  type SheetPart,
} from './sheet';
import { isSafeBorder, isSafeHexColor, sanitizeCellStyle, type BorderSide, type CellStyle, type StylePatch } from './styles';

export {
  DEFAULT_COLS,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_ROWS,
  LOCAL_ORIGIN,
  MAX_COLS,
  MAX_ROWS,
  MIN_COL_WIDTH,
  MIN_ROW_HEIGHT,
  Sheet,
  cellKey,
  decodeRaw,
  encodeText,
  isFormula,
  isMapEmpty,
  isSafeBorder,
  isSafeHexColor,
  newId,
  sanitizeCellStyle,
  type BorderSide,
  type CellRaw,
  type CellStyle,
  type StylePatch,
};

const FORMAT_VERSION = 1;
const SETUP_ORIGIN = 'sheet-setup';

/** What one transaction changed, for whoever redraws or recalculates. */
export interface SheetChange {
  /** Cells whose content changed, as "rowId:colId". */
  cells: Set<string>;
  /** Rows or columns were added, removed or moved. */
  axes: boolean;
  styles: boolean;
  /** Widths, heights or frozen panes. */
  props: boolean;
  /** Pictures or charts. */
  objects: boolean;
  /** Conditional formats or data validation. */
  rules: boolean;
  /** Comments. */
  notes: boolean;
}

export interface BookChange {
  /** Sheets were added, removed, renamed or reordered. */
  sheets: boolean;
  bySheet: Map<string, SheetChange>;
  /** Made by this person here, rather than loaded or received. */
  local: boolean;
}

export interface SheetInfo {
  id: string;
  name: string;
}

/** A whole spreadsheet: its sheets, and one stream of changes for everything in it. */
export class Book {
  readonly doc: Y.Doc;
  readonly meta: Y.Map<unknown>;
  readonly order: Y.Array<string>;
  /** Sheets in tab order, without the deleted ones. */
  sheets: SheetInfo[] = [];
  private readonly loaded = new Map<string, Sheet>();
  private readonly owners = new Map<Y.AbstractType<unknown>, { sheet: Sheet; part: SheetPart }>();
  private readonly listeners = new Set<(change: BookChange) => void>();
  private readonly onNewSheet: Array<(sheet: Sheet) => void> = [];

  constructor(doc: Y.Doc) {
    this.doc = doc;
    this.meta = doc.getMap('book');
    this.order = doc.getArray('sheets');
    this.refreshSheets();
    doc.on('afterTransaction', this.afterTransaction);
  }

  destroy(): void {
    this.doc.off('afterTransaction', this.afterTransaction);
    this.listeners.clear();
  }

  /** The locale the spreadsheet is set to, or null when it follows each reader's browser. */
  get localeSetting(): string | null {
    const tag = this.meta.get('locale');
    return typeof tag === 'string' && tag ? tag : null;
  }

  /** How numbers and dates are written and read here. */
  get numberLocale(): NumberLocale {
    return localeFor(this.localeSetting ?? browserLocale());
  }

  setLocale(tag: string | null): void {
    this.transact(() => {
      if (tag) this.meta.set('locale', tag);
      else this.meta.delete('locale');
    });
  }

  /** True when the document was written by a newer app than this one understands. */
  get tooNew(): boolean {
    const version = this.meta.get('version');
    return typeof version === 'number' && version > FORMAT_VERSION;
  }

  get isEmpty(): boolean {
    return this.sheets.length === 0;
  }

  onChange(listener: (change: BookChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Calls back for every sheet as it is first used; for scoping undo. */
  onSheetLoaded(listener: (sheet: Sheet) => void): void {
    this.onNewSheet.push(listener);
    for (const sheet of this.loaded.values()) listener(sheet);
  }

  transact(run: () => void): void {
    this.doc.transact(run, LOCAL_ORIGIN);
  }

  sheet(id: string): Sheet {
    let sheet = this.loaded.get(id);
    if (!sheet) {
      sheet = new Sheet(this.doc, id);
      this.loaded.set(id, sheet);
      sheet.types.forEach((type, index) => this.owners.set(type, { sheet: sheet as Sheet, part: SHEET_PARTS[index] }));
      for (const listener of this.onNewSheet) listener(sheet);
    }
    return sheet;
  }

  sheetByName(name: string): SheetInfo | undefined {
    const wanted = name.toLowerCase();
    return this.sheets.find(sheet => sheet.name.toLowerCase() === wanted);
  }

  nameOf(id: string): string | undefined {
    return this.sheets.find(sheet => sheet.id === id)?.name;
  }

  /** A sheet name nobody uses yet: "Sheet2", "Costs (2)". */
  freeName(base = 'Sheet'): string {
    if (base !== 'Sheet' && !this.sheetByName(base)) return base;
    for (let n = base === 'Sheet' ? this.sheets.length + 1 : 2; ; n += 1) {
      const name = base === 'Sheet' ? `Sheet${n}` : `${base} (${n})`;
      if (!this.sheetByName(name)) return name;
    }
  }

  /** Gives an empty document its first sheet. Safe to run on two devices at once. */
  initialize(): void {
    if (!this.isEmpty || this.order.length > 0) return;
    // Not one of the person's edits: undo must not take the first sheet away.
    this.doc.transact(() => {
      this.meta.set('version', FORMAT_VERSION);
      this.createSheet('1', 'Sheet1', DEFAULT_ROWS, DEFAULT_COLS, 0);
    }, SETUP_ORIGIN);
  }

  private createSheet(id: string, name: string, rows: number, cols: number, at: number): void {
    const base = (count: number) => Array.from({ length: count }, (_unused, index) => index.toString(36));
    this.doc.getArray<string>(`${id}:rows`).insert(0, base(rows));
    this.doc.getArray<string>(`${id}:cols`).insert(0, base(cols));
    this.meta.set(`name:${id}`, name);
    this.order.insert(Math.min(at, this.order.length), [id]);
  }

  addSheet(name = this.freeName(), rows = DEFAULT_ROWS, cols = DEFAULT_COLS, after?: string): string {
    const id = newId();
    this.transact(() => {
      if (this.meta.get('version') === undefined) this.meta.set('version', FORMAT_VERSION);
      const listed = this.order.toArray();
      const index = after === undefined ? -1 : listed.indexOf(after);
      this.createSheet(id, name, Math.min(rows, MAX_ROWS), Math.min(cols, MAX_COLS), index < 0 ? listed.length : index + 1);
    });
    return id;
  }

  renameSheet(id: string, name: string): boolean {
    const clean = name.trim().replace(/[[\]*?:/\\]/g, ' ').slice(0, 100);
    if (!clean) return false;
    const existing = this.sheetByName(clean);
    if (existing && existing.id !== id) return false;
    this.transact(() => this.meta.set(`name:${id}`, clean));
    return true;
  }

  /** Deletes a sheet. The last one stays. */
  removeSheet(id: string): void {
    // Counted from the document, which may have sheets added in the same step.
    const living = new Set(this.order.toArray().filter(other => this.meta.get(`gone:${other}`) !== true));
    if (living.size <= 1) return;
    const sheet = this.sheet(id);
    this.transact(() => {
      this.meta.set(`gone:${id}`, true);
      for (const map of [sheet.cells, sheet.styles, sheet.objects, sheet.rules, sheet.notes] as Array<Y.Map<unknown>>) {
        for (const key of [...map.keys()]) map.delete(key);
      }
    });
  }

  /** Puts a sheet at position `to` among the tabs. */
  moveSheet(id: string, to: number): void {
    const others = this.sheets.filter(sheet => sheet.id !== id);
    const target = others[to]?.id;
    this.transact(() => {
      const listed = this.order.toArray();
      for (let index = listed.length - 1; index >= 0; index -= 1) {
        if (listed[index] === id) this.order.delete(index, 1);
      }
      const remaining = this.order.toArray();
      this.order.insert(target === undefined ? remaining.length : remaining.indexOf(target), [id]);
    });
  }

  /** Reads the list of sheets again, for a step that added sheets and now names them in formulas. */
  refreshSheets(): void {
    const seen = new Set<string>();
    const sheets: SheetInfo[] = [];
    for (const id of this.order.toArray()) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (this.meta.get(`gone:${id}`) === true) continue;
      sheets.push({ id, name: (this.meta.get(`name:${id}`) as string | undefined) ?? 'Sheet' });
    }
    this.sheets = sheets;
  }

  private readonly afterTransaction = (transaction: Y.Transaction): void => {
    if (transaction.changed.size === 0) return;
    const change: BookChange = { sheets: false, bySheet: new Map(), local: transaction.origin === LOCAL_ORIGIN || transaction.origin instanceof Y.UndoManager };
    const entry = (sheet: Sheet): SheetChange => {
      let found = change.bySheet.get(sheet.id);
      if (!found) {
        found = { cells: new Set(), axes: false, styles: false, props: false, objects: false, rules: false, notes: false };
        change.bySheet.set(sheet.id, found);
      }
      return found;
    };
    // A sheet nobody has looked at yet may have been changed from elsewhere.
    for (const [type] of transaction.changed) {
      if (type === (this.meta as Y.AbstractType<unknown>) || type === (this.order as Y.AbstractType<unknown>)) change.sheets = true;
    }
    if (change.sheets) this.refreshSheets();
    for (const [type, keys] of transaction.changed) {
      const owner = this.owners.get(type as Y.AbstractType<unknown>);
      if (!owner) continue;
      const { sheet, part } = owner;
      const found = entry(sheet);
      if (part === 'cells') {
        for (const key of keys) if (key !== null) found.cells.add(key);
      } else if (part === 'styles') {
        found.styles = true;
      } else if (part === 'rows' || part === 'cols') {
        found.axes = true;
      } else if (part === 'objects' || part === 'rules' || part === 'notes') {
        found[part] = true;
      } else {
        found.props = true;
        for (const key of keys) {
          if (key !== null && (key.startsWith('x') || key.startsWith('mr:') || key.startsWith('mc:'))) found.axes = true;
        }
      }
    }
    for (const [id, found] of change.bySheet) {
      const sheet = this.sheet(id);
      if (found.axes) sheet.rebuildAxes();
      if (found.styles) sheet.forgetCaches('styles');
      if (found.props) sheet.forgetCaches('props');
      if (found.rules) sheet.forgetCaches('rules');
      if (found.notes) sheet.forgetCaches('notes');
      if (found.cells.size > 0) sheet.forgetCaches('cells', found.axes ? undefined : found.cells);
    }
    if (!change.sheets && change.bySheet.size === 0) return;
    for (const listener of [...this.listeners]) listener(change);
  };
}
