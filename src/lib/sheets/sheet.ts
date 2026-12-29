/** A single sheet inside a Yjs spreadsheet document (see model.ts for the format). */
import * as Y from 'yjs';
import type { Rect } from './address';
import { Axis } from './axis';
import {
  EMPTY_STYLE,
  STYLE_PROPS,
  TEXT_PROPS,
  sanitizeCellStyle,
  sanitizeStylePatch,
  type BorderSide,
  type CellStyle,
  type StylePatch,
} from './styles';

/** Transaction origin of this person's own edits; undo steps through these only. */
export const LOCAL_ORIGIN = 'sheet-edit';

export const DEFAULT_ROWS = 1000;
export const DEFAULT_COLS = 26;
const DEFAULT_COL_WIDTH = 100;
export const DEFAULT_ROW_HEIGHT = 24;
export const MIN_COL_WIDTH = 24;
export const MIN_ROW_HEIGHT = 16;
/** Sheets stop growing here; beyond it a browser tab struggles. */
export const MAX_ROWS = 100_000;
export const MAX_COLS = 2_000;

export type CellRaw = number | string | boolean;
export type SheetPart = 'rows' | 'cols' | 'cells' | 'styles' | 'props' | 'objects' | 'rules' | 'notes';
export const SHEET_PARTS: SheetPart[] = ['rows', 'cols', 'cells', 'styles', 'props', 'objects', 'rules', 'notes'];

export function isMapEmpty<T>(map: Y.Map<T>): boolean {
  for (const _ of map.keys()) return false;
  return true;
}

export function newId(): string {
  const bytes = new Uint8Array(7);
  crypto.getRandomValues(bytes);
  let id = '';
  for (const byte of bytes) id += (byte % 36).toString(36);
  return id;
}

export function cellKey(rowId: string, colId: string): string {
  return `${rowId}:${colId}`;
}

/** Text as the cells map stores it. */
export function encodeText(text: string): string {
  return text.startsWith('=') || text.startsWith("'") ? `'${text}` : text;
}

export function isFormula(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 1 && raw.startsWith('=');
}

/** The value a stored entry stands for, when it is not a formula. */
export function decodeRaw(raw: CellRaw | undefined): number | string | boolean | null {
  if (raw === undefined) return null;
  if (typeof raw === 'string' && raw.startsWith("'")) return raw.slice(1);
  return raw;
}

export class Sheet {
  readonly id: string;
  readonly rowOrder: Y.Array<string>;
  readonly colOrder: Y.Array<string>;
  readonly cells: Y.Map<CellRaw>;
  readonly styles: Y.Map<CellStyle>;
  readonly props: Y.Map<unknown>;
  readonly objects: Y.Map<unknown>;
  readonly rules: Y.Map<unknown>;
  readonly notes: Y.Map<unknown>;
  readonly rows = new Axis();
  readonly cols = new Axis();
  /** Monotonic counters for downstream caches (layout, rules, comments). */
  axisVersion = 0;
  cellVersion = 0;
  styleVersion = 0;
  propVersion = 0;
  ruleVersion = 0;
  noteVersion = 0;
  multilineVersion = 0;
  private readonly doc: Y.Doc;
  private styleCache = new Map<number, CellStyle>();
  private rowStyleCache = new Map<string, CellStyle | null>();
  private colStyleCache = new Map<string, CellStyle | null>();
  private used: Rect | null | undefined;
  private mergeList: Array<Rect & { key: string }> | null = null;
  private mergeIndex: Map<number, Rect[]> | null = null;
  private bordered: boolean | null = null;
  private styled: boolean | null = null;
  private autoHeightStyled: boolean | null = null;
  private cachedCellCount: number | null = null;
  private multilineCells: Set<string> | null = null;
  private cachedPropSizes: { widths: Map<string, number>; heights: Map<string, number> } | null = null;

  constructor(doc: Y.Doc, id: string) {
    this.doc = doc;
    this.id = id;
    this.rowOrder = doc.getArray(`${id}:rows`);
    this.colOrder = doc.getArray(`${id}:cols`);
    this.cells = doc.getMap(`${id}:cells`);
    this.styles = doc.getMap(`${id}:styles`);
    this.props = doc.getMap(`${id}:props`);
    this.objects = doc.getMap(`${id}:objects`);
    this.rules = doc.getMap(`${id}:rules`);
    this.notes = doc.getMap(`${id}:notes`);
    this.rebuildAxes();
  }

  get types(): Y.AbstractType<unknown>[] {
    return [this.rowOrder, this.colOrder, this.cells, this.styles, this.props, this.objects, this.rules, this.notes] as Y.AbstractType<unknown>[];
  }

  rebuildAxes(): void {
    if (isMapEmpty(this.props)) {
      this.rows.rebuild(this.rowOrder.toArray(), () => false);
      this.cols.rebuild(this.colOrder.toArray(), () => false);
    } else {
      let goneRows: Set<string> | null = null;
      let goneCols: Set<string> | null = null;
      let hasMovedRows = false;
      let hasMovedCols = false;
      for (const [key, value] of this.props.entries()) {
        if (value === true) {
          if (key.startsWith('xr:')) (goneRows ??= new Set()).add(key.slice(3));
          else if (key.startsWith('xc:')) (goneCols ??= new Set()).add(key.slice(3));
        } else if (key.startsWith('mr:')) {
          hasMovedRows = true;
        } else if (key.startsWith('mc:')) {
          hasMovedCols = true;
        }
      }
      this.rows.rebuild(
        this.rowOrder.toArray(),
        goneRows ? id => goneRows!.has(id) : () => false,
        hasMovedRows ? this.notedPlace(this.rowOrder, 'mr:') : undefined,
      );
      this.cols.rebuild(
        this.colOrder.toArray(),
        goneCols ? id => goneCols!.has(id) : () => false,
        hasMovedCols ? this.notedPlace(this.colOrder, 'mc:') : undefined,
      );
    }
    this.axisVersion += 1;
    this.used = undefined;
    if (this.styleCache.size > 0) this.styleCache.clear();
    this.forgetMerges();
  }

  /** Where the note left by the last move of a row or column says it is listed. */
  private notedPlace(order: Y.Array<string>, prefix: string): (id: string) => number | undefined {
    return (id) => {
      const note = this.props.get(`${prefix}${id}`);
      if (!Array.isArray(note) || note.length !== 2) return undefined;
      const place = Y.createAbsolutePositionFromRelativePosition(
        Y.createRelativePositionFromJSON({ item: { client: note[0], clock: note[1] } }),
        this.doc,
      );
      return place && place.type === order ? place.index : undefined;
    };
  }

  private clearStyleCaches(): void {
    if (this.styleCache.size > 0) this.styleCache.clear();
    if (this.rowStyleCache.size > 0) this.rowStyleCache.clear();
    if (this.colStyleCache.size > 0) this.colStyleCache.clear();
    this.bordered = null;
    this.styled = null;
    this.autoHeightStyled = null;
  }

  forgetCaches(part: SheetPart, keys?: ReadonlySet<string | null>): void {
    if (part === 'styles') {
      this.styleVersion += 1;
      this.clearStyleCaches();
    } else if (part === 'cells') {
      this.cellVersion += 1;
      this.cachedCellCount = null;
      if (keys && keys.size > 0) this.onCellsChanged(keys);
      else {
        this.used = undefined;
        this.multilineCells = null;
        this.multilineVersion += 1;
      }
    } else if (part === 'props') {
      this.propVersion += 1;
      this.cachedPropSizes = null;
      this.forgetMerges();
    } else if (part === 'rules') {
      this.ruleVersion += 1;
    } else if (part === 'notes') {
      this.noteVersion += 1;
    }
  }

  /** Number of stored cells, cached per cellVersion (avoids O(N) Y.Map.size scans). */
  cellCount(): number {
    if (this.cachedCellCount === null) {
      let count = 0;
      this.cells.forEach(() => { count += 1; });
      this.cachedCellCount = count;
    }
    return this.cachedCellCount;
  }

  /** Whether any cell, row or column has a style stored (O(1) cached). */
  hasStyles(): boolean {
    if (this.styled === null) this.styled = !isMapEmpty(this.styles);
    return this.styled;
  }

  private onCellsChanged(keys: ReadonlySet<string | null>): void {
    for (const key of keys) {
      if (key === null) continue;
      const raw = this.cells.get(key);
      if (this.multilineCells !== null) {
        const isMulti = typeof raw === 'string' && raw.includes('\n');
        if (isMulti) {
          if (!this.multilineCells.has(key)) {
            this.multilineCells.add(key);
            this.multilineVersion += 1;
          }
        } else if (this.multilineCells.delete(key)) {
          this.multilineVersion += 1;
        }
      }
      if (this.used !== undefined) {
        const at = key.indexOf(':');
        const row = this.rows.indexOf(key.slice(0, at));
        const col = this.cols.indexOf(key.slice(at + 1));
        if (row < 0 || col < 0) continue;
        if (raw !== undefined) {
          if (this.used === null) {
            this.used = { r1: 0, c1: 0, r2: row, c2: col };
          } else if (row > this.used.r2 || col > this.used.c2) {
            this.used = { r1: 0, c1: 0, r2: Math.max(this.used.r2, row), c2: Math.max(this.used.c2, col) };
          }
        } else if (this.used !== null && (row === this.used.r2 || col === this.used.c2)) {
          this.used = undefined;
        }
      }
    }
  }

  /** Keys ("rowId:colId") of stored cells whose raw text contains a newline. */
  getMultilineCells(): ReadonlySet<string> {
    if (this.multilineCells === null) {
      const set = new Set<string>();
      for (const [key, raw] of this.cells.entries()) {
        if (typeof raw === 'string' && raw.includes('\n')) set.add(key);
      }
      this.multilineCells = set;
    }
    return this.multilineCells;
  }

  /** Cached custom column widths (by colId) and row heights (by rowId) from props. */
  propSizes(): { widths: ReadonlyMap<string, number>; heights: ReadonlyMap<string, number> } {
    if (!this.cachedPropSizes) {
      const widths = new Map<string, number>();
      const heights = new Map<string, number>();
      for (const [key, value] of this.props.entries()) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        if (key.startsWith('w:')) widths.set(key.slice(2), Math.min(10_000, Math.max(MIN_COL_WIDTH, Math.round(value))));
        else if (key.startsWith('h:')) heights.set(key.slice(2), Math.min(10_000, Math.max(MIN_ROW_HEIGHT, Math.round(value))));
      }
      this.cachedPropSizes = { widths, heights };
    }
    return this.cachedPropSizes;
  }

  private forgetMerges(): void {
    this.mergeList = null;
    this.mergeIndex = null;
  }

  private transact(run: () => void): void {
    this.doc.transact(run, LOCAL_ORIGIN);
  }

  // --- Cells ---

  rawAt(row: number, col: number): CellRaw | undefined {
    const rowId = this.rows.ids[row];
    const colId = this.cols.ids[col];
    return rowId === undefined || colId === undefined ? undefined : this.cells.get(cellKey(rowId, colId));
  }

  isEmpty(row: number, col: number): boolean {
    return this.rawAt(row, col) === undefined;
  }

  setRaw(row: number, col: number, raw: CellRaw | null): void {
    const rowId = this.rows.ids[row];
    const colId = this.cols.ids[col];
    if (rowId === undefined || colId === undefined) return;
    const key = cellKey(rowId, colId);
    const clearing = raw === null || raw === '';
    this.transact(() => {
      if (clearing) {
        if (this.cells.has(key)) this.cells.delete(key);
      } else if (this.cells.get(key) !== raw) {
        this.cells.set(key, raw);
      }
    });
    if (this.used !== undefined) {
      if (clearing) {
        if (this.used !== null && (row === this.used.r2 || col === this.used.c2)) this.used = undefined;
      } else if (this.used === null) {
        this.used = { r1: 0, c1: 0, r2: row, c2: col };
      } else if (row > this.used.r2 || col > this.used.c2) {
        this.used = { r1: 0, c1: 0, r2: Math.max(this.used.r2, row), c2: Math.max(this.used.c2, col) };
      }
    }
  }

  /** The smallest rectangle holding every cell with content, or null for an empty sheet. */
  usedRect(): Rect | null {
    if (this.used !== undefined) return this.used;
    let r2 = -1;
    let c2 = -1;
    for (const key of this.cells.keys()) {
      const at = key.indexOf(':');
      const row = this.rows.indexOf(key.slice(0, at));
      const col = this.cols.indexOf(key.slice(at + 1));
      if (row < 0 || col < 0) continue;
      if (row > r2) r2 = row;
      if (col > c2) c2 = col;
    }
    this.used = r2 < 0 ? null : { r1: 0, c1: 0, r2, c2 };
    return this.used;
  }

  // --- Looks ---

  private rawRowStyle(rowId: string): CellStyle | null {
    let found = this.rowStyleCache.get(rowId);
    if (found === undefined) {
      found = this.styles.get(`${rowId}:`) ?? null;
      this.rowStyleCache.set(rowId, found);
    }
    return found;
  }

  private rawColStyle(colId: string): CellStyle | null {
    let found = this.colStyleCache.get(colId);
    if (found === undefined) {
      found = this.styles.get(`:${colId}`) ?? null;
      this.colStyleCache.set(colId, found);
    }
    return found;
  }

  /** How the cell looks: its own style over its row's over its column's. */
  styleAt(row: number, col: number): CellStyle {
    if (!this.hasStyles()) return EMPTY_STYLE;
    const rowId = this.rows.ids[row];
    const colId = this.cols.ids[col];
    if (rowId === undefined || colId === undefined) return EMPTY_STYLE;
    const numKey = row * 4096 + col;
    let style = this.styleCache.get(numKey);
    if (style) return style;
    const own = this.styles.get(cellKey(rowId, colId));
    const ofRow = this.rawRowStyle(rowId);
    const ofCol = this.rawColStyle(colId);
    if (!own && !ofRow && !ofCol) {
      style = EMPTY_STYLE;
    } else if (!own && !ofRow && ofCol) {
      let cached = this.colStyleCache.get(`=${colId}`);
      if (!cached) {
        cached = sanitizeCellStyle(ofCol);
        this.colStyleCache.set(`=${colId}`, cached);
      }
      style = cached;
    } else if (!own && !ofCol && ofRow) {
      let cached = this.rowStyleCache.get(`=${rowId}`);
      if (!cached) {
        cached = sanitizeCellStyle(ofRow);
        this.rowStyleCache.set(`=${rowId}`, cached);
      }
      style = cached;
    } else {
      // What is left after a property switched off above a layer that had it on.
      const merged: Record<string, unknown> = {};
      for (const layer of [ofCol, ofRow, own]) {
        if (!layer || typeof layer !== 'object') continue;
        for (const prop of STYLE_PROPS) {
          if (Object.hasOwn(layer, prop) && layer[prop] !== undefined) merged[prop] = layer[prop];
        }
      }
      for (const prop of Object.keys(merged)) if (merged[prop] === 0 || merged[prop] === '') delete merged[prop];
      style = sanitizeCellStyle(merged);
    }
    if (this.styleCache.size > 50_000) this.styleCache.clear();
    this.styleCache.set(numKey, style);
    return style;
  }

  private writeStyle(key: string, style: CellStyle, invalidate = true): void {
    if (invalidate) this.clearStyleCaches();
    if (Object.keys(style).length === 0) {
      if (this.styles.has(key)) this.styles.delete(key);
    } else {
      this.styles.set(key, style);
    }
  }

  /**
   * Replaces a single cell's effective look with `style` (or plain when undefined),
   * overriding any inherited row/column look in one write without nested transactions.
   */
  setCellLook(row: number, col: number, rawStyle: CellStyle | undefined): void {
    const rowId = this.rows.ids[row];
    const colId = this.cols.ids[col];
    if (rowId === undefined || colId === undefined) return;
    const key = cellKey(rowId, colId);
    const ofRow = this.styles.get(`${rowId}:`);
    const ofCol = this.styles.get(`:${colId}`);
    if (!ofRow && !ofCol) {
      const clean = rawStyle ? sanitizeCellStyle(rawStyle) : EMPTY_STYLE;
      this.writeStyle(key, clean, false);
      return;
    }
    const clean = rawStyle ? sanitizeCellStyle(rawStyle) : EMPTY_STYLE;
    const below = ofRow && ofCol ? { ...ofCol, ...ofRow } : ofRow ?? ofCol;
    const next: Record<string, unknown> = {};
    for (const prop of STYLE_PROPS) {
      const wanted = clean[prop];
      const under = below?.[prop];
      const underOn = under !== undefined && under !== null && under !== 0 && under !== '';
      if (wanted === undefined) {
        if (underOn) next[prop] = TEXT_PROPS.has(prop) ? '' : 0;
      } else if (!underOn || under !== wanted) {
        next[prop] = wanted;
      }
    }
    this.writeStyle(key, next as CellStyle, false);
  }

  /**
   * Changes how cells look. `scope` says whether the rectangle stands for
   * whole rows, whole columns or the whole sheet, which are then styled as
   * such rather than cell by cell.
   */
  patchStyle(rect: Rect, rawPatch: StylePatch, scope: 'cells' | 'rows' | 'cols' | 'all' = 'cells'): void {
    const patch = sanitizeStylePatch(rawPatch);
    const props = Object.keys(patch) as Array<keyof CellStyle>;
    if (props.length === 0) return;
    const off = (prop: keyof CellStyle): 0 | '' => (TEXT_PROPS.has(prop) ? '' : 0);
    const isOn = (value: unknown) => value !== undefined && value !== null && value !== 0 && value !== '';
    /** Applies the patch to one stored style, given what shows through from underneath. */
    const apply = (current: CellStyle | undefined, below: CellStyle | undefined): CellStyle => {
      const next: Record<string, unknown> = { ...current };
      for (const prop of props) {
        const value = patch[prop];
        if (value === null || value === undefined || !isOn(value)) {
          if (below && isOn(below[prop])) next[prop] = off(prop);
          else delete next[prop];
        } else if (below && below[prop] === value) {
          delete next[prop];
        } else {
          next[prop] = value;
        }
      }
      return next as CellStyle;
    };
    const drop = (current: CellStyle): CellStyle => {
      const next: Record<string, unknown> = { ...current };
      for (const prop of props) delete next[prop];
      return next as CellStyle;
    };

    this.transact(() => {
      if (scope === 'cells') {
        for (let row = rect.r1; row <= rect.r2; row += 1) {
          const rowId = this.rows.ids[row];
          const ofRow = this.styles.get(`${rowId}:`);
          for (let col = rect.c1; col <= rect.c2; col += 1) {
            const colId = this.cols.ids[col];
            const ofCol = this.styles.get(`:${colId}`);
            const below = ofRow && ofCol ? { ...ofCol, ...ofRow } : ofRow ?? ofCol;
            const key = cellKey(rowId, colId);
            this.writeStyle(key, apply(this.styles.get(key), below), false);
          }
        }
        this.clearStyleCaches();
        return;
      }

      const rowIds = new Set(scope === 'rows' ? this.rows.ids.slice(rect.r1, rect.r2 + 1) : []);
      const colIds = new Set(scope === 'cols' ? this.cols.ids.slice(rect.c1, rect.c2 + 1) : scope === 'all' ? this.cols.ids : []);
      const styledRows: string[] = [];
      // Cells and rows that had their own say on these properties give it up.
      for (const [key, style] of [...this.styles.entries()]) {
        const at = key.indexOf(':');
        const rowId = key.slice(0, at);
        const colId = key.slice(at + 1);
        if (rowId && colId) {
          if (scope === 'all' || rowIds.has(rowId) || colIds.has(colId)) this.writeStyle(key, drop(style), false);
        } else if (rowId && !colId) {
          if (scope === 'all') this.writeStyle(key, drop(style), false);
          else if (scope === 'cols' && props.some(prop => style[prop] !== undefined)) styledRows.push(rowId);
        }
      }
      if (scope === 'rows') {
        const anyColumnHas = (prop: keyof CellStyle) => this.cols.ids.some(colId => isOn(this.styles.get(`:${colId}`)?.[prop]));
        const below: CellStyle = {};
        for (const prop of props) if (anyColumnHas(prop)) (below as Record<string, unknown>)[prop] = 1;
        for (const rowId of rowIds) {
          const next: Record<string, unknown> = { ...this.styles.get(`${rowId}:`) };
          for (const prop of props) {
            const value = patch[prop];
            if (isOn(value)) next[prop] = value;
            else if (isOn(below[prop])) next[prop] = off(prop);
            else delete next[prop];
          }
          this.writeStyle(`${rowId}:`, next as CellStyle, false);
        }
        this.clearStyleCaches();
        return;
      }
      for (const colId of colIds) {
        this.writeStyle(`:${colId}`, apply(this.styles.get(`:${colId}`), undefined), false);
        // A styled row would hide the column's new look where they cross.
        for (const rowId of styledRows) {
          const key = cellKey(rowId, colId);
          const ofRow = this.styles.get(`${rowId}:`);
          const next: Record<string, unknown> = { ...this.styles.get(key) };
          for (const prop of props) {
            if (ofRow?.[prop] === undefined) continue;
            const wanted = isOn(patch[prop]) ? patch[prop] : off(prop);
            const rowSaysSame = isOn(ofRow[prop]) ? ofRow[prop] === wanted : !isOn(wanted);
            if (rowSaysSame) delete next[prop];
            else next[prop] = wanted;
          }
          this.writeStyle(key, next as CellStyle, false);
        }
      }
      this.clearStyleCaches();
    });
  }

  /** Removes every look from the cells, rows or columns the rectangle stands for. */
  clearStyle(rect: Rect, scope: 'cells' | 'rows' | 'cols' | 'all' = 'cells'): void {
    const patch: StylePatch = {};
    for (const prop of STYLE_PROPS) (patch as Record<string, null>)[prop] = null;
    this.patchStyle(rect, patch, scope);
  }

  /** Whether any cell, row or column has a border, so drawing can skip looking. */
  hasBorders(): boolean {
    if (this.bordered === null) {
      this.bordered = false;
      for (const style of this.styles.values()) {
        if (style.bt || style.bb || style.bl || style.br) {
          this.bordered = true;
          break;
        }
      }
    }
    return this.bordered;
  }

  /** Whether any style wraps text or changes font size, so layout can skip scanning plain sheets. */
  hasAutoHeightStyles(): boolean {
    if (this.autoHeightStyled === null) {
      this.autoHeightStyled = false;
      for (const style of this.styles.values()) {
        if (style.w || style.fs) {
          this.autoHeightStyled = true;
          break;
        }
      }
    }
    return this.autoHeightStyled;
  }

  /** The line along one side of a cell: its own, or the one its neighbour has on the side they share. */
  borderAt(row: number, col: number, side: BorderSide): string | undefined {
    const own = this.styleAt(row, col)[side];
    if (own) return own;
    switch (side) {
      case 'bt': return row > 0 ? this.styleAt(row - 1, col).bb : undefined;
      case 'bb': return this.styleAt(row + 1, col).bt;
      case 'bl': return col > 0 ? this.styleAt(row, col - 1).br : undefined;
      default: return this.styleAt(row, col + 1).bl;
    }
  }

  // --- Merged cells ---

  /** The merged blocks, in order from the top left; overlapping ones give way to the earlier. */
  merges(): Array<Rect & { key: string }> {
    if (this.mergeList) return this.mergeList;
    const found: Array<Rect & { key: string }> = [];
    for (const [key, value] of this.props.entries()) {
      if (!key.startsWith('m:') || typeof value !== 'string') continue;
      const [rowId, colId] = key.slice(2).split(':');
      const [endRow, endCol] = value.split(':');
      const rows = this.rows.span(rowId, endRow);
      const cols = this.cols.span(colId, endCol);
      if (!rows || !cols || (rows[0] === rows[1] && cols[0] === cols[1])) continue;
      found.push({ r1: rows[0], r2: rows[1], c1: cols[0], c2: cols[1], key });
    }
    found.sort((a, b) => a.r1 - b.r1 || a.c1 - b.c1 || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const kept: Array<Rect & { key: string }> = [];
    for (const merge of found) {
      if (!kept.some(other => other.r1 <= merge.r2 && merge.r1 <= other.r2 && other.c1 <= merge.c2 && merge.c1 <= other.c2)) kept.push(merge);
    }
    this.mergeList = kept;
    return kept;
  }

  /** The merged block a cell belongs to, or null. */
  mergeAt(row: number, col: number): Rect | null {
    if (!this.mergeIndex) {
      const index = new Map<number, Rect[]>();
      for (const merge of this.merges()) {
        for (let r = merge.r1; r <= merge.r2; r += 1) {
          const list = index.get(r);
          if (list) list.push(merge);
          else index.set(r, [merge]);
        }
      }
      this.mergeIndex = index;
    }
    const list = this.mergeIndex.get(row);
    if (!list) return null;
    for (const merge of list) if (col >= merge.c1 && col <= merge.c2) return merge;
    return null;
  }

  /** The rectangle grown until it cuts no merged block in two. */
  withMerges(rect: Rect): Rect {
    const merges = this.merges();
    if (merges.length === 0) return rect;
    const out = { ...rect };
    for (let grown = true; grown;) {
      grown = false;
      for (const merge of merges) {
        if (merge.r1 > out.r2 || merge.r2 < out.r1 || merge.c1 > out.c2 || merge.c2 < out.c1) continue;
        if (merge.r1 < out.r1 || merge.r2 > out.r2 || merge.c1 < out.c1 || merge.c2 > out.c2) {
          out.r1 = Math.min(out.r1, merge.r1);
          out.r2 = Math.max(out.r2, merge.r2);
          out.c1 = Math.min(out.c1, merge.c1);
          out.c2 = Math.max(out.c2, merge.c2);
          grown = true;
        }
      }
    }
    return out;
  }

  /** Removes the merges that overlap a rectangle. */
  unmerge(rect: Rect): void {
    const doomed = this.merges().filter(m => m.r1 <= rect.r2 && rect.r1 <= m.r2 && m.c1 <= rect.c2 && rect.c1 <= m.c2);
    if (doomed.length === 0) return;
    this.transact(() => {
      for (const merge of doomed) this.props.delete(merge.key);
    });
    this.forgetMerges();
  }

  /**
   * Merges a rectangle into one cell, or each of its rows (`across`) or
   * columns (`down`) into one. Only the first cell of each keeps its content.
   * Returns whether content was dropped.
   */
  merge(rect: Rect, how: 'all' | 'across' | 'down' = 'all'): boolean {
    const blocks: Rect[] = how === 'across'
      ? Array.from({ length: rect.r2 - rect.r1 + 1 }, (_unused, k) => ({ ...rect, r1: rect.r1 + k, r2: rect.r1 + k }))
      : how === 'down'
        ? Array.from({ length: rect.c2 - rect.c1 + 1 }, (_unused, k) => ({ ...rect, c1: rect.c1 + k, c2: rect.c1 + k }))
        : [rect];
    let dropped = false;
    this.transact(() => {
      this.unmerge(rect);
      for (const block of blocks) {
        if (block.r1 === block.r2 && block.c1 === block.c2) continue;
        for (let row = block.r1; row <= block.r2; row += 1) {
          for (let col = block.c1; col <= block.c2; col += 1) {
            if ((row !== block.r1 || col !== block.c1) && !this.isEmpty(row, col)) {
              dropped = true;
              this.setRaw(row, col, null);
            }
          }
        }
        const key = `m:${this.rows.ids[block.r1]}:${this.cols.ids[block.c1]}`;
        this.props.set(key, `${this.rows.ids[block.r2]}:${this.cols.ids[block.c2]}`);
      }
    });
    this.forgetMerges();
    return dropped;
  }

  // --- Sizes ---

  colWidth(col: number): number {
    const raw = this.props.get(`w:${this.cols.ids[col]}`);
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(10_000, Math.max(MIN_COL_WIDTH, Math.round(raw))) : DEFAULT_COL_WIDTH;
  }

  /** The height someone gave the row, or undefined when it follows its content. */
  rowHeight(row: number): number | undefined {
    const raw = this.props.get(`h:${this.rows.ids[row]}`);
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(10_000, Math.max(MIN_ROW_HEIGHT, Math.round(raw))) : undefined;
  }

  setColWidth(from: number, to: number, width: number | null): void {
    this.transact(() => {
      for (let col = from; col <= to; col += 1) {
        const key = `w:${this.cols.ids[col]}`;
        if (width === null) this.props.delete(key);
        else this.props.set(key, Math.max(MIN_COL_WIDTH, Math.round(width)));
      }
    });
  }

  setRowHeight(from: number, to: number, height: number | null): void {
    this.transact(() => {
      for (let row = from; row <= to; row += 1) {
        const key = `h:${this.rows.ids[row]}`;
        if (height === null) this.props.delete(key);
        else this.props.set(key, Math.max(MIN_ROW_HEIGHT, Math.round(height)));
      }
    });
  }

  /** Positions of the rows, or of the columns, that someone has hidden. */
  hidden(axis: 'row' | 'col'): Set<number> {
    const out = new Set<number>();
    const prefix = axis === 'row' ? 'hr:' : 'hc:';
    const live = axis === 'row' ? this.rows : this.cols;
    for (const [key, value] of this.props.entries()) {
      if (value !== true || !key.startsWith(prefix)) continue;
      const index = live.indexOf(key.slice(3));
      if (index >= 0) out.add(index);
    }
    return out;
  }

  /** Hides or shows rows or columns. At least one always stays in view. */
  setHidden(axis: 'row' | 'col', from: number, to: number, hide: boolean): void {
    const live = axis === 'row' ? this.rows : this.cols;
    const prefix = axis === 'row' ? 'hr:' : 'hc:';
    const already = this.hidden(axis);
    this.transact(() => {
      for (let index = from; index <= to; index += 1) {
        const key = `${prefix}${live.ids[index]}`;
        if (!hide) this.props.delete(key);
        else if (already.size + 1 < live.length && !already.has(index)) {
          this.props.set(key, true);
          already.add(index);
        }
      }
    });
  }

  get freezeRows(): number {
    const raw = this.props.get('freezeRows');
    const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    return Math.min(n, Math.max(0, this.rows.length - 1));
  }

  get freezeCols(): number {
    const raw = this.props.get('freezeCols');
    const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    return Math.min(n, Math.max(0, this.cols.length - 1));
  }

  setFreeze(rows: number, cols: number): void {
    this.transact(() => {
      if (rows > 0) this.props.set('freezeRows', rows);
      else this.props.delete('freezeRows');
      if (cols > 0) this.props.set('freezeCols', cols);
      else this.props.delete('freezeCols');
    });
  }

  // --- Rows and columns ---

  private axisParts(axis: 'row' | 'col') {
    return axis === 'row'
      ? { order: this.rowOrder, live: this.rows, gone: 'xr:', limit: MAX_ROWS }
      : { order: this.colOrder, live: this.cols, gone: 'xc:', limit: MAX_COLS };
  }

  /** Adds `count` rows or columns before position `at` and returns how many were added. */
  insert(axis: 'row' | 'col', at: number, count: number): number {
    const { order, live, limit } = this.axisParts(axis);
    const room = Math.max(0, Math.min(count, limit - live.length));
    if (room === 0) return 0;
    const ids = Array.from({ length: room }, newId);
    this.transact(() => {
      const before = live.ids[at];
      const listed = order.toArray();
      const index = before === undefined ? listed.length : listed.indexOf(before);
      order.insert(index, ids);
    });
    // Positions are right at once, also for a caller in the middle of a larger step.
    this.rebuildAxes();
    return room;
  }

  /** Deletes rows or columns, emptying their cells. At least one always stays. */
  remove(axis: 'row' | 'col', from: number, count: number): void {
    const { live, gone } = this.axisParts(axis);
    const ids = live.ids.slice(from, from + Math.min(count, live.length - 1));
    if (ids.length === 0) return;
    const doomed = new Set(ids);
    this.transact(() => {
      for (const map of [this.cells, this.styles] as Array<Y.Map<unknown>>) {
        for (const key of [...map.keys()]) {
          const at = key.indexOf(':');
          if (doomed.has(axis === 'row' ? key.slice(0, at) : key.slice(at + 1))) map.delete(key);
        }
      }
      for (const id of ids) {
        this.props.set(`${gone}${id}`, true);
        this.props.delete(`${axis === 'row' ? 'h' : 'w'}:${id}`);
        this.props.delete(`${axis === 'row' ? 'hr' : 'hc'}:${id}`);
      }
    });
    this.clearStyleCaches();
    this.rebuildAxes();
  }

  /** Moves `count` rows or columns starting at `from` so they sit before the one now at `to`. */
  move(axis: 'row' | 'col', from: number, count: number, to: number): void {
    const { order, live } = this.axisParts(axis);
    if (to >= from && to <= from + count) return;
    const ids = live.ids.slice(from, from + count);
    const moving = new Set(ids);
    const target = live.ids[to];
    const note = axis === 'row' ? 'mr:' : 'mc:';
    this.transact(() => {
      const listed = order.toArray();
      for (let index = listed.length - 1; index >= 0; index -= 1) {
        if (moving.has(listed[index])) order.delete(index, 1);
      }
      const remaining = order.toArray();
      const at = target === undefined ? remaining.length : remaining.indexOf(target);
      order.insert(at, ids);
      // Which place counts, should another device move the same rows at once.
      ids.forEach((id, offset) => {
        const item = Y.createRelativePositionFromTypeIndex(order, at + offset).item;
        if (item) this.props.set(`${note}${id}`, [item.client, item.clock]);
      });
    });
    this.rebuildAxes();
  }
}
