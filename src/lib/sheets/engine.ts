/**
 * Keeps every formula's value up to date.
 *
 * Each formula knows the cells and ranges it reads. When cells change, only
 * the formulas that read them, and the ones reading those, are marked as
 * waiting and calculated again. A waiting formula that another one reads is
 * calculated first, there and then; when such a chain gets too deep for
 * that, it is walked without recursion instead. A formula that depends on
 * itself gets #CYCLE! instead of running for ever.
 *
 * Values that formulas and the screen read are kept by position, so adding
 * up a long column does not look every cell up by name each time.
 *
 * A formula whose result is several cells, such as =UNIQUE(A2:A9), fills
 * the empty cells to the right and below its own. Those values are worked
 * out here and never stored: each device calculates them from the formula.
 */
import { rectContains, type Rect } from './address';
import { EngineQueryCache, RangeWatchIndex, type QueryCacheHost } from './engineIndexes';
import {
  FormulaSyntaxError,
  VOLATILE_FUNCTIONS,
  callsAny,
  collectNames,
  collectRefs,
  evaluateFormula,
  evaluateFormulaArray,
  parseFormula,
  type EvalHost,
  type Node,
  type RefSpec,
} from './formula';
import { NUMBER_FORMATS, formatKind, formatValue, type NumberLocale } from './format';
import { linkTarget } from './links';
import { cellKey, decodeRaw, isFormula, type Book, type BookChange, type Sheet } from './model';
import { nameRef, resolveName } from './names';
import { resolveRef } from './refs';
import { MOST_SPILLED, Spills, materialize, pastEdge, spillProblem, type Spill } from './spill';
import { SheetError, err, isError, isMatrix, type Scalar } from './values';

const CLEAN = 0;
const DIRTY = 1;
const VISITING = 2;
/** How many formulas may wait on each other before the walk without recursion takes over. */
const MAX_NESTING = 120;
/** How often results of several cells are laid out again in one recalculation before giving up. */
const MAX_SPILL_ROUNDS = 20;

/** Thrown to unwind a chain of formulas that is too deep to calculate by recursion. */
class TooDeep extends Error {}

function cycleError(): SheetError {
  return err('#CYCLE!', 'This formula depends on its own result');
}

interface FormulaCell {
  sheet: Sheet;
  key: string;
  rowId: string;
  colId: string;
  stored: string;
  node: Node | null;
  syntaxError: SheetError | null;
  refs: RefSpec[];
  /** Named ranges the formula uses, as written. */
  names: string[];
  volatile: boolean;
  value: Scalar;
  /** A number format the formula implies, such as a date for =TODAY(). */
  format: string | undefined;
  state: number;
  inCycle: boolean;
  /** Where the walk through this formula's precedents has got to. */
  pending: FormulaCell[] | null;
  /** The whole result when it is several cells, row by row. */
  array: Scalar[][] | null;
  /** The number format each column of `array` implies. */
  arrayFormats: Array<string | undefined> | null;
  /** Where `array` was last laid out, when it was. */
  spill: Spill | null;
}

const DATE_RESULT = new Set(['DATE', 'TODAY', 'EDATE', 'EOMONTH', 'DATEVALUE', 'WORKDAY']);

/** Functions whose answer looks like one of their arguments: which argument. */
const SAME_AS_ARGUMENT: Record<string, number> = {
  SUM: 0, AVERAGE: 0, AVG: 0, MIN: 0, MAX: 0, MEDIAN: 0, MODE: 0, LARGE: 0, SMALL: 0,
  ROUND: 0, ROUNDUP: 0, ROUNDDOWN: 0, TRUNC: 0, INT: 0, ABS: 0, MROUND: 0, CEILING: 0, FLOOR: 0,
  IFERROR: 0, IFNA: 0, IF: 1, INDEX: 0, XLOOKUP: 2, LOOKUP: 2,
  UNIQUE: 0, FILTER: 0, SORT: 0, ARRAYFORMULA: 0,
  SUMIFS: 0, AVERAGEIFS: 0, MAXIFS: 0, MINIFS: 0, SUMIF: 2, AVERAGEIF: 2,
  PMT: 2, FV: 2, PV: 2,
};

export class Engine {
  private readonly book: Book;
  private readonly formulas = new Map<string, Map<string, FormulaCell>>();
  private readonly cellWatchers = new Map<string, Set<FormulaCell>>();
  private readonly rangeWatches = new RangeWatchIndex<FormulaCell>();
  private readonly volatile = new Set<FormulaCell>();
  /** Formulas that use named ranges, read again when names change. */
  private readonly named = new Set<FormulaCell>();
  /** Top-level HYPERLINK formulas, so linkAt skips looking up formulas when there are none. */
  private readonly hyperlinks = new Set<FormulaCell>();
  private dirty: FormulaCell[] = [];
  /** Goes up whenever rows, columns or sheets move, so cached positions are worked out again. */
  private epoch = 0;
  /** Goes up on each dirty-marking wave to avoid re-scanning triggered RangeGroups. */
  private dirtyWave = 0;
  /** Values by sheet, row and column position; a missing entry has not been read yet. */
  private readonly grids = new Map<string, Array<Array<Scalar | undefined> | undefined>>();
  /** Formatted display strings by sheet, row and column position. */
  private readonly texts = new Map<string, Array<Array<string | undefined> | undefined>>();
  private cachedLocale: NumberLocale | null = null;
  /** Cached resolved rectangles per RefSpec for the current epoch. */
  private readonly refCache = new Map<RefSpec, { sheetId: string; rect: Rect } | SheetError>();
  /** Lazy lookup and conditional aggregate hash indexes, cleared whenever cell values change. */
  private readonly queryCache = new EngineQueryCache();
  private readonly queryHost: QueryCacheHost;
  /** Formulas whose result is several cells, laid out or not. */
  private readonly arrays = new Set<FormulaCell>();
  /** Where results of several cells are laid out. */
  private readonly spills = new Spills<FormulaCell>();
  /** The formulas being calculated right now, each one read by the next. */
  private nesting: FormulaCell[] = [];
  /** True while a deep chain is walked without recursion. */
  private walking = false;
  private readonly host: EvalHost;
  private readonly unsubscribe: () => void;
  /** How many formulas have been calculated so far. */
  computed = 0;
  /** For tests: the clock and the dice. */
  now: () => Date = () => new Date();
  random: () => number = Math.random;

  constructor(book: Book) {
    this.book = book;
    this.queryHost = {
      book,
      usedRect: sheet => this.usedRect(sheet),
      valueAt: (sheet, row, col) => this.valueAt(sheet, row, col),
      overlapsVisiting: (sheetId, r1, c1, r2, c2) => this.overlapsVisiting(sheetId, r1, c1, r2, c2),
      hasCycle: () => this.nesting.some(formula => formula.inCycle),
    };
    this.host = {
      resolve: (ref, homeSheetId) => this.resolveCached(ref, this.book.sheet(homeSheetId)),
      cell: (sheetId, row, col) => {
        const cached = this.grids.get(sheetId)?.[row]?.[col];
        return cached !== undefined ? cached : this.valueAt(this.book.sheet(sheetId), row, col);
      },
      named: (name) => {
        const found = resolveName(this.book, name);
        return found === null || found instanceof SheetError ? found : { sheetId: found.sheet.id, rect: found.rect };
      },
      locale: () => this.book.numberLocale,
      usedBounds: sheetId => this.usedRect(this.book.sheet(sheetId)),
      findExact: (sheetId, top, left, length, vertical, key, backwards) =>
        this.queryCache.findExact(this.queryHost, sheetId, top, left, length, vertical, key, backwards),
      conditionalStats: (criteria, values, key) => this.queryCache.conditionalStats(this.queryHost, criteria, values, key),
      now: () => this.now(),
      random: () => this.random(),
    };
    for (const info of book.sheets) this.loadSheet(book.sheet(info.id));
    this.recalculate();
    this.unsubscribe = book.onChange(change => this.applyChange(change));
  }

  destroy(): void {
    this.unsubscribe();
  }

  private resolveCached(ref: RefSpec, home: Sheet): { sheetId: string; rect: Rect } | SheetError {
    let found = this.refCache.get(ref);
    if (found === undefined) {
      const resolved = resolveRef(ref, this.book, home);
      found = resolved instanceof SheetError ? resolved : { sheetId: resolved.sheet.id, rect: resolved.rect };
      this.refCache.set(ref, found);
    }
    return found;
  }

  private overlapsVisiting(sheetId: string, r1: number, c1: number, r2: number, c2: number): boolean {
    for (let i = 0; i < this.nesting.length; i += 1) {
      const formula = this.nesting[i];
      if (formula.sheet.id !== sheetId) continue;
      const r = formula.sheet.rows.indexOf(formula.rowId);
      const c = formula.sheet.cols.indexOf(formula.colId);
      if (r >= r1 && r <= r2 && c >= c1 && c <= c2) return true;
    }
    return false;
  }

  // --- Reading ---

  valueAt(sheet: Sheet, row: number, col: number): Scalar {
    let grid = this.grids.get(sheet.id);
    const cached = grid?.[row]?.[col];
    if (cached !== undefined) return cached;
    const rowId = sheet.rows.ids[row];
    const colId = sheet.cols.ids[col];
    if (rowId === undefined || colId === undefined) return null;
    const key = cellKey(rowId, colId);
    const formula = this.formulas.get(sheet.id)?.get(key);
    let value: Scalar;
    if (!formula) {
      const raw = sheet.cells.get(key);
      if (raw !== undefined) {
        value = decodeRaw(raw);
      } else {
        const source = this.spills.sourceAt(sheet, row, col);
        const spill = source?.spill;
        if (!source || !spill) {
          if (grid?.[row]) grid[row][col] = null;
          return null;
        }
        if (source.state === VISITING) {
          // The formula reads a cell its own result fills.
          this.markCycle(source);
          return cycleError();
        }
        value = spill.values[row - spill.row]?.[col - spill.col] ?? null;
      }
    } else {
      if (formula.state === VISITING) {
        this.markCycle(formula);
        return cycleError();
      }
      if (formula.state === DIRTY) this.ensure(formula);
      value = formula.value;
    }
    if (!grid) this.grids.set(sheet.id, grid = []);
    (grid[row] ??= [])[col] = value;
    return value;
  }

  /** Being calculated further up: everything from there to here goes round in a circle. */
  private markCycle(formula: FormulaCell): void {
    for (let index = this.nesting.lastIndexOf(formula); index >= 0 && index < this.nesting.length; index += 1) {
      this.nesting[index].inCycle = true;
    }
  }

  /** Forgets the value kept for one cell. */
  private forget(sheet: Sheet, rowId: string, colId: string): void {
    this.forgetAt(sheet, sheet.rows.indexOf(rowId), sheet.cols.indexOf(colId));
  }

  private forgetAt(sheet: Sheet, row: number, col: number): void {
    const cells = this.grids.get(sheet.id)?.[row];
    if (cells) cells[col] = undefined;
    const texts = this.texts.get(sheet.id)?.[row];
    if (texts) texts[col] = undefined;
  }

  /** The number format in effect: the cell's own, or the one its formula implies. */
  formatAt(sheet: Sheet, row: number, col: number): string | undefined {
    const own = sheet.styleAt(row, col).nf;
    if (own) return own;
    const rowId = sheet.rows.ids[row];
    const colId = sheet.cols.ids[col];
    if (rowId === undefined || colId === undefined) return undefined;
    const formula = this.formulas.get(sheet.id)?.get(cellKey(rowId, colId));
    if (formula) return formula.format;
    const spill = this.spills.sourceAt(sheet, row, col)?.spill;
    return spill?.formats[col - spill.col];
  }

  // --- Results of several cells ---

  /** For a cell that shows part of another formula's result: where that formula is. */
  spillSourceAt(sheet: Sheet, row: number, col: number): { row: number; col: number } | null {
    const spill = this.spills.sourceAt(sheet, row, col)?.spill;
    return spill && sheet.isEmpty(row, col) ? { row: spill.row, col: spill.col } : null;
  }

  /** Whether the cell shows part of another formula's result. */
  isSpilled(sheet: Sheet, row: number, col: number): boolean {
    return this.spillSourceAt(sheet, row, col) !== null;
  }

  /**
   * Whether a cell holds data, as Ctrl+arrow and filling to the end of a
   * column see it: content of its own, or a value another formula's result
   * puts there. Empty places in such a result count as empty.
   */
  hasData(sheet: Sheet, row: number, col: number): boolean {
    if (!sheet.isEmpty(row, col)) return true;
    if (!this.isSpilled(sheet, row, col)) return false;
    const value = this.valueAt(sheet, row, col);
    return value !== null && value !== '';
  }

  /** The cells a result of several cells fills, when the cell is its formula's or one of them. */
  spillAround(sheet: Sheet, row: number, col: number): Rect | null {
    const source = this.spillSourceAt(sheet, row, col) ?? { row, col };
    return this.spillRectAt(sheet, source.row, source.col);
  }

  /** The cells a formula's result fills, its own included, when that is more than one. */
  spillRectAt(sheet: Sheet, row: number, col: number): Rect | null {
    const rowId = sheet.rows.ids[row];
    const colId = sheet.cols.ids[col];
    if (rowId === undefined || colId === undefined) return null;
    const spill = this.formulas.get(sheet.id)?.get(cellKey(rowId, colId))?.spill;
    if (!spill || spill.row !== row || spill.col !== col) return null;
    return { r1: row, c1: col, r2: row + spill.values.length - 1, c2: col + spill.values[0].length - 1 };
  }

  /** Every result of several cells laid out on a sheet: the cells it fills, its formula's first. */
  spillRects(sheet: Sheet): Rect[] {
    const rects: Rect[] = [];
    for (const formula of this.arrays) {
      const spill = formula.spill;
      if (formula.sheet !== sheet || !spill) continue;
      rects.push({ r1: spill.row, c1: spill.col, r2: spill.row + spill.values.length - 1, c2: spill.col + spill.values[0].length - 1 });
    }
    return rects;
  }

  /** The smallest rectangle from A1 holding every cell with content or with part of a formula's result. */
  usedRect(sheet: Sheet): Rect | null {
    let used = sheet.usedRect();
    for (const { r2, c2 } of this.spillRects(sheet)) {
      used = { r1: 0, c1: 0, r2: Math.max(used?.r2 ?? 0, r2), c2: Math.max(used?.c2 ?? 0, c2) };
    }
    return used;
  }

  /** The text the cell shows. */
  textAt(sheet: Sheet, row: number, col: number): string {
    const value = this.valueAt(sheet, row, col);
    if (value === null) return '';
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (isError(value)) return value.code;
    const locale = this.book.numberLocale;
    if (locale !== this.cachedLocale) {
      this.texts.clear();
      this.cachedLocale = locale;
    }
    let grid = this.texts.get(sheet.id);
    const cached = grid?.[row]?.[col];
    if (cached !== undefined) return cached;
    const format = this.formatAt(sheet, row, col);
    if (typeof value === 'string' && !format) return value;
    const formatted = formatValue(value, format, locale);
    if (!grid) this.texts.set(sheet.id, grid = []);
    (grid[row] ??= [])[col] = formatted;
    return formatted;
  }

  /** Where the cell links to: the web address it holds, or the one its HYPERLINK formula names. */
  linkAt(sheet: Sheet, row: number, col: number): string | null {
    const value = this.valueAt(sheet, row, col);
    if (typeof value !== 'string' || value === '') return null;
    if (this.hyperlinks.size > 0) {
      const rowId = sheet.rows.ids[row];
      const colId = sheet.cols.ids[col];
      const node = rowId === undefined || colId === undefined ? null : this.formulas.get(sheet.id)?.get(cellKey(rowId, colId))?.node;
      if (node?.t === 'call' && node.name === 'HYPERLINK' && node.args[0]) {
        try {
          const target = evaluateFormula(node.args[0], this.host, { sheetId: sheet.id, row, col });
          return typeof target === 'string' ? linkTarget(target, true) : null;
        } catch {
          return null;
        }
      }
    }
    return linkTarget(value);
  }

  /** How numbers and dates are written in this spreadsheet. */
  get locale(): NumberLocale {
    return this.book.numberLocale;
  }

  // --- Following changes ---

  private applyChange(change: BookChange): void {
    this.dirtyWave += 1;
    let everything = change.sheets;
    let freshlyLoaded: Set<string> | null = null;
    for (const info of this.book.sheets) {
      if (!this.formulas.has(info.id)) {
        this.loadSheet(this.book.sheet(info.id));
        (freshlyLoaded ??= new Set()).add(info.id);
        everything = true;
      }
    }
    // Names may have changed: formulas that use them watch the cells they stand for now.
    if (change.sheets) for (const formula of [...this.named]) this.register(formula.sheet, formula.key, true, true);
    for (const [sheetId, sheetChange] of change.bySheet) {
      if (sheetChange.axes) everything = true;
      if (sheetChange.styles) this.texts.delete(sheetId);
    }
    const changed: Array<{ sheet: Sheet; key: string }> = [];
    for (const [sheetId, sheetChange] of change.bySheet) {
      if (freshlyLoaded?.has(sheetId)) continue;
      const sheet = this.book.sheet(sheetId);
      if (!this.formulas.has(sheetId)) {
        this.loadSheet(sheet);
        everything = true;
        continue;
      }
      for (const key of sheetChange.cells) {
        if (!everything) {
          const at = key.indexOf(':');
          this.forget(sheet, key.slice(0, at), key.slice(at + 1));
          this.register(sheet, key);
          changed.push({ sheet, key });
        } else {
          this.register(sheet, key, false);
        }
      }
    }
    if (!everything && changed.length === 0) return;
    this.queryCache.clear();
    if (everything) {
      this.epoch += 1;
      this.refCache.clear();
      this.rangeWatches.invalidate();
      this.markAllDirty();
    } else {
      for (const { sheet, key } of changed) this.markDependentsDirty(sheet, key);
    }
    this.recalculate();
  }

  private loadSheet(sheet: Sheet): void {
    this.formulas.set(sheet.id, new Map());
    for (const [key, raw] of sheet.cells.entries()) {
      // Everything is calculated after loading, so nothing needs telling.
      if (isFormula(raw)) this.register(sheet, key, false);
    }
  }

  private watchKey(sheetId: string, key: string): string {
    return `${sheetId}|${key}`;
  }

  /** Reads the cell's stored content again and updates what is known about its formula. */
  private register(sheet: Sheet, key: string, tellDependents = true, again = false): void {
    const formulas = this.formulas.get(sheet.id) as Map<string, FormulaCell>;
    const raw = sheet.cells.get(key);
    const existing = formulas.get(key);
    if (existing) {
      if (existing.stored === raw && !again) return;
      this.unwatch(existing);
      formulas.delete(key);
      this.volatile.delete(existing);
      this.named.delete(existing);
      this.hyperlinks.delete(existing);
      this.arrays.delete(existing);
    }
    if (!isFormula(raw)) return;
    const at = key.indexOf(':');
    const formula: FormulaCell = {
      sheet,
      key,
      rowId: key.slice(0, at),
      colId: key.slice(at + 1),
      stored: raw,
      node: null,
      syntaxError: null,
      refs: [],
      names: [],
      volatile: false,
      value: null,
      format: undefined,
      state: CLEAN,
      inCycle: false,
      pending: null,
      array: null,
      arrayFormats: null,
      spill: null,
    };
    try {
      formula.node = parseFormula(raw, 'id');
      formula.refs = collectRefs(formula.node).filter(ref => ref.resolved);
      formula.names = collectNames(formula.node);
      // A name is watched like the reference it stands for.
      for (const name of formula.names) {
        const ref = nameRef(this.book, name);
        if (ref) formula.refs.push(ref);
      }
      formula.volatile = callsAny(formula.node, VOLATILE_FUNCTIONS);
    } catch (error) {
      if (!(error instanceof FormulaSyntaxError)) throw error;
      formula.syntaxError = err('#ERROR!', error.message);
    }
    formulas.set(key, formula);
    if (formula.volatile) this.volatile.add(formula);
    if (formula.names.length > 0) this.named.add(formula);
    if (formula.node?.t === 'call' && formula.node.name === 'HYPERLINK') this.hyperlinks.add(formula);
    for (const ref of formula.refs) {
      const targetId = ref.sheet ?? sheet.id;
      if (ref.b === null && ref.a.row !== null && ref.a.col !== null) {
        const watchKey = this.watchKey(targetId, cellKey(ref.a.row, ref.a.col));
        let watchers = this.cellWatchers.get(watchKey);
        if (!watchers) this.cellWatchers.set(watchKey, watchers = new Set());
        watchers.add(formula);
      } else {
        this.rangeWatches.add(this.book, this.epoch, targetId, ref, sheet, formula);
      }
    }
    if (tellDependents) {
      this.markDirty(formula);
    } else {
      formula.state = DIRTY;
      this.dirty.push(formula);
    }
  }

  private unwatch(formula: FormulaCell): void {
    for (const ref of formula.refs) {
      this.refCache.delete(ref);
      const targetId = ref.sheet ?? formula.sheet.id;
      if (ref.b === null && ref.a.row !== null && ref.a.col !== null) {
        this.cellWatchers.get(this.watchKey(targetId, cellKey(ref.a.row, ref.a.col)))?.delete(formula);
      } else {
        this.rangeWatches.remove(targetId, ref, formula);
      }
    }
  }

  private markAllDirty(): void {
    this.grids.clear();
    this.texts.clear();
    this.queryCache.clear();
    for (const formulas of this.formulas.values()) {
      for (const formula of formulas.values()) {
        if (formula.state === CLEAN) {
          formula.state = DIRTY;
          this.dirty.push(formula);
        }
      }
    }
  }

  private markDirty(start: FormulaCell): void {
    const stack = [start];
    while (stack.length > 0) {
      const formula = stack.pop() as FormulaCell;
      if (formula.state !== CLEAN) continue;
      formula.state = DIRTY;
      this.dirty.push(formula);
      this.forget(formula.sheet, formula.rowId, formula.colId);
      this.collectDependents(formula.sheet, formula.key, formula.rowId, formula.colId, stack);
    }
  }

  private markDependentsDirty(sheet: Sheet, key: string): void {
    const at = key.indexOf(':');
    const stack: FormulaCell[] = [];
    this.collectDependents(sheet, key, key.slice(0, at), key.slice(at + 1), stack);
    for (const formula of stack) this.markDirty(formula);
  }

  private collectDependents(sheet: Sheet, key: string, rowId: string, colId: string, into: FormulaCell[]): void {
    const direct = this.cellWatchers.get(this.watchKey(sheet.id, key));
    if (direct) for (const formula of direct) if (formula.state === CLEAN) into.push(formula);
    const row = sheet.rows.indexOf(rowId);
    const col = sheet.cols.indexOf(colId);
    if (row < 0 || col < 0) return;
    this.rangeWatches.collect(this.book, this.epoch, this.dirtyWave, sheet, row, col, f => f.state === CLEAN, into);
  }

  // --- Calculating ---

  /** Formulas this one reads that still wait to be calculated. */
  private precedents(formula: FormulaCell): FormulaCell[] {
    const found: FormulaCell[] = [];
    for (const ref of formula.refs) {
      const resolved = this.resolveCached(ref, formula.sheet);
      if (resolved instanceof SheetError) continue;
      const formulas = this.formulas.get(resolved.sheetId);
      if (!formulas || formulas.size === 0) continue;
      const sheet = this.book.sheet(resolved.sheetId);
      const { rect } = resolved;
      const area = (rect.r2 - rect.r1 + 1) * (rect.c2 - rect.c1 + 1);
      if (area <= formulas.size * 2) {
        for (let row = rect.r1; row <= rect.r2; row += 1) {
          for (let col = rect.c1; col <= rect.c2; col += 1) {
            const other = formulas.get(cellKey(sheet.rows.ids[row], sheet.cols.ids[col]));
            if (other && other.state !== CLEAN) found.push(other);
          }
        }
      } else {
        for (const other of formulas.values()) {
          if (other.state === CLEAN) continue;
          if (rectContains(rect, sheet.rows.indexOf(other.rowId), sheet.cols.indexOf(other.colId))) found.push(other);
        }
      }
    }
    return found;
  }

  /**
   * Calculates a waiting formula. Waiting formulas it reads are calculated on
   * the way, by coming back here.
   */
  private ensure(formula: FormulaCell): void {
    if (formula.state !== DIRTY) return;
    if (!this.walking && this.nesting.length >= MAX_NESTING) throw new TooDeep();
    const outermost = this.nesting.length === 0;
    formula.state = VISITING;
    formula.inCycle = false;
    this.nesting.push(formula);
    try {
      this.compute(formula);
      this.nesting.pop();
    } catch (error) {
      if (!(error instanceof TooDeep) || !outermost) throw error;
      // Start over for this formula, one step at a time.
      for (const waiting of this.nesting) waiting.state = DIRTY;
      this.nesting = [];
      this.walking = true;
      try {
        this.settle(formula);
      } finally {
        this.walking = false;
        this.nesting = [];
      }
    }
  }

  /**
   * Calculates a formula after everything it could read, without deep
   * recursion. Whether formulas really go round in a circle is found out as
   * in `ensure`: by one of them reading a formula that is still on the way.
   */
  private settle(start: FormulaCell): void {
    const stack = this.nesting;
    stack.push(start);
    while (stack.length > 0) {
      const formula = stack[stack.length - 1];
      if (formula.state === CLEAN) {
        stack.pop();
        continue;
      }
      if (formula.state === DIRTY) {
        formula.state = VISITING;
        formula.inCycle = false;
        formula.pending = this.precedents(formula);
      }
      const next = (formula.pending as FormulaCell[]).pop();
      if (next === undefined) {
        this.compute(formula);
        stack.pop();
      } else if (next.state === DIRTY) {
        stack.push(next);
      }
    }
  }

  private compute(formula: FormulaCell): void {
    formula.pending = null;
    const row = formula.sheet.rows.indexOf(formula.rowId);
    const col = formula.sheet.cols.indexOf(formula.colId);
    let value: Scalar;
    let array: Scalar[][] | null = null;
    if (formula.inCycle) {
      value = cycleError();
    } else if (formula.syntaxError || !formula.node) {
      value = formula.syntaxError ?? err('#ERROR!');
    } else if (row < 0 || col < 0) {
      value = null;
    } else {
      try {
        const result = evaluateFormulaArray(formula.node, this.host, { sheetId: formula.sheet.id, row, col });
        if (!isMatrix(result)) {
          value = result;
        } else if (result.rows === 0 || result.cols === 0) {
          value = err('#N/A', 'The result is empty');
        } else if (result.rows * result.cols > MOST_SPILLED) {
          value = err('#NUM!', `The result is more than ${MOST_SPILLED.toLocaleString('en')} cells`);
        } else {
          // Past the edge of the sheet there is nothing to lay out; rows or columns added later calculate it again.
          const edge = pastEdge(formula.sheet, row, col, result.rows, result.cols);
          if (edge) {
            value = edge;
          } else {
            array = materialize(result);
            value = spillProblem(this.book, formula, row, col, result.rows, result.cols) ?? array[0][0];
          }
        }
      } catch (error) {
        if (error instanceof TooDeep) throw error;
        // A fault in a function must not take the rest of the spreadsheet down with it.
        console.error('[Sheets] Could not calculate a formula:', error);
        value = err('#ERROR!', 'This formula could not be calculated');
      }
      // Reading its own cells again on the way marks the formula as part of a circle.
      if (formula.inCycle) {
        value = cycleError();
        array = null;
      }
    }
    formula.value = value;
    formula.array = array;
    if (array) this.arrays.add(formula);
    else this.arrays.delete(formula);
    const node = formula.node;
    formula.arrayFormats = array && node ? array[0].map((_, column) => this.impliedFormat(node, formula.sheet, column)) : null;
    formula.format = typeof value === 'number' && node ? formula.arrayFormats?.[0] ?? this.impliedFormat(node, formula.sheet) : undefined;
    formula.state = CLEAN;
    if (row >= 0 && col >= 0) {
      let grid = this.grids.get(formula.sheet.id);
      if (!grid) this.grids.set(formula.sheet.id, grid = []);
      (grid[row] ??= [])[col] = value;
      const texts = this.texts.get(formula.sheet.id)?.[row];
      if (texts) texts[col] = undefined;
    }
    this.computed += 1;
  }

  /** Brings every waiting formula up to date. */
  recalculate(): void {
    if (this.volatile.size > 0) {
      this.dirtyWave += 1;
      for (const formula of this.volatile) this.markDirty(formula);
    }
    for (let round = 0; ; round += 1) {
      const waiting = this.dirty;
      this.dirty = [];
      for (const formula of waiting) {
        if (formula.state === DIRTY) this.ensure(formula);
      }
      // Laying out results of several cells can change what other formulas read.
      // Results that keep moving each other are left where they are after a while.
      if ((this.arrays.size === 0 && this.spills.empty) || round === MAX_SPILL_ROUNDS) break;
      this.dirtyWave += 1;
      this.spills.place(this.book, this.arrays, (sheet, row, col) => {
        this.forgetAt(sheet, row, col);
        const rowId = sheet.rows.ids[row];
        const colId = sheet.cols.ids[col];
        if (rowId !== undefined && colId !== undefined) this.markDependentsDirty(sheet, cellKey(rowId, colId));
      });
      if (this.dirty.length === 0) break;
      this.queryCache.clear();
    }
  }

  /** Whether any formula's answer depends on the time or on chance. */
  get hasVolatile(): boolean {
    return this.volatile.size > 0;
  }

  // --- Formats that follow from the formula ---

  /** The format a formula's result implies; for a result of several cells, that of one of its columns. */
  private impliedFormat(node: Node, home: Sheet, column = 0): string | undefined {
    switch (node.t) {
      case 'ref': {
        const resolved = this.resolveCached(node.ref, home);
        if (resolved instanceof SheetError) return undefined;
        const sheet = this.book.sheet(resolved.sheetId);
        const { rect } = resolved;
        const col = Math.min(rect.c1 + column, rect.c2);
        const format = this.formatAt(sheet, rect.r1, col);
        // A column of amounts under a text heading still means amounts.
        if (!format && rect.r2 > rect.r1) return this.formatAt(sheet, rect.r1 + 1, col);
        return format;
      }
      case 'un':
        return this.impliedFormat(node.x, home, column);
      case 'bin': {
        const left = this.impliedFormat(node.l, home, column);
        const right = this.impliedFormat(node.r, home, column);
        const kind = (format: string | undefined) => formatKind(format);
        const isDate = (format: string | undefined) => kind(format) === 'date' || kind(format) === 'dateTime';
        if (node.op === '+') return left ?? right;
        if (node.op === '-') return isDate(left) && isDate(right) ? undefined : left ?? (isDate(right) ? undefined : right);
        if (node.op === '*') return kind(left) === 'currency' ? left : kind(right) === 'currency' ? right : undefined;
        if (node.op === '/') return kind(left) === 'currency' && kind(right) !== 'currency' ? left : undefined;
        return undefined;
      }
      case 'call': {
        if (DATE_RESULT.has(node.name)) return NUMBER_FORMATS.date;
        if (node.name === 'NOW') return NUMBER_FORMATS.dateTime;
        if (node.name === 'TIME' || node.name === 'TIMEVALUE') return 'hh:mm:ss';
        const index = SAME_AS_ARGUMENT[node.name];
        if (index === undefined) return undefined;
        const arg = node.args[index] ?? (node.name === 'SUMIF' || node.name === 'AVERAGEIF' ? node.args[0] : undefined);
        const format = arg ? this.impliedFormat(arg, home, column) : undefined;
        if (!format && node.name === 'IF' && node.args[2]) return this.impliedFormat(node.args[2], home, column);
        return format;
      }
      default:
        return undefined;
    }
  }

  /** The sentence that explains an error in a cell, if it has one. */
  messageAt(sheet: Sheet, row: number, col: number): string {
    const value = this.valueAt(sheet, row, col);
    return isError(value) ? value.message : '';
  }
}
