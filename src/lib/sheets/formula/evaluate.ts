/** Calculates a parsed formula. */
import type { Rect } from '../address';
import {
  ArrayMatrix,
  SheetError,
  compareValues,
  err,
  isError,
  isMatrix,
  isRange,
  toNumber,
  toText,
  type Matrix,
  type RangeMatrix,
  type Scalar,
  type Value,
} from '../values';
import type { NumberLocale } from '../format';
import type { Node } from './parser';
import type { RefSpec } from './tokens';

export interface GroupStats {
  count: number;
  sum: number;
  numCount: number;
  min: number;
  max: number;
  error: SheetError | null;
}

/** What the calculation needs from the spreadsheet around it. */
export interface EvalHost {
  /** Where a reference points now, or the error to show when it points nowhere. */
  resolve(ref: RefSpec, homeSheetId: string): { sheetId: string; rect: Rect } | SheetError;
  cell(sheetId: string, row: number, col: number): Scalar;
  /** Where a named range is, an error when its cells are gone, or null for an unknown name. */
  named?(name: string): { sheetId: string; rect: Rect } | SheetError | null;
  /** How the spreadsheet writes numbers, dates and month names. */
  locale?(): NumberLocale;
  /** The smallest rectangle from A1 holding every non-empty or spilled cell on `sheetId`. */
  usedBounds?(sheetId: string): Rect | null;
  /** Indexed exact-match lookup on a 1D slice of a sheet; undefined to fall back to scanning. */
  findExact?(sheetId: string, top: number, left: number, length: number, vertical: boolean, key: Scalar, backwards: boolean): number | undefined;
  /** Indexed exact-match conditional aggregate on a sheet range; undefined to fall back to scanning. */
  conditionalStats?(criteria: RangeMatrix, values: RangeMatrix | null, key: Scalar): GroupStats | undefined;
  now(): Date;
  random(): number;
}

/** The cell whose formula is being calculated. */
export interface EvalScope {
  sheetId: string;
  row: number;
  col: number;
}

export interface FnContext {
  host: EvalHost;
  scope: EvalScope;
  /** Calculates an argument that was handed over uncalculated. */
  evaluate(node: Node): Value;
  scalar(value: Value): Scalar;
  /** True inside ARRAYFORMULA and other functions that work cell by cell over ranges. */
  readonly arrays: boolean;
}

export interface FnSpec {
  min: number;
  max: number;
  /** Receives calculated arguments. */
  fn?: (args: Value[], ctx: FnContext) => Value;
  /** Receives the arguments uncalculated, to skip the ones it does not need. */
  lazy?: (args: Node[], ctx: FnContext) => Value;
  /** Arguments are calculated cell by cell over whole ranges, as in SUMPRODUCT(A1:A3*B1:B3). */
  arrays?: boolean;
  /**
   * The arguments that take one value: all of them, or those at these
   * positions. Inside ARRAYFORMULA a range there gives a result for each of
   * its cells, as LEN(A1:A9) gives nine lengths.
   */
  cellwise?: true | readonly number[];
}

export const FUNCTIONS = new Map<string, FnSpec>();

export function defineFunction(names: string | string[], spec: FnSpec): void {
  for (const name of Array.isArray(names) ? names : [names]) FUNCTIONS.set(name, spec);
}

/** Marks functions already defined as taking one value in some arguments; see FnSpec.cellwise. */
export function cellwise(names: string[], args: true | readonly number[] = true): void {
  for (const name of names) {
    const spec = FUNCTIONS.get(name);
    if (!spec || spec.lazy) throw new Error(`${name} is not a function that can work cell by cell`);
    spec.cellwise = args;
  }
}

class CellRange implements RangeMatrix {
  readonly sheetId: string;
  readonly top: number;
  readonly left: number;
  readonly rows: number;
  readonly cols: number;
  private readonly host: EvalHost;

  constructor(host: EvalHost, sheetId: string, rect: Rect) {
    this.host = host;
    this.sheetId = sheetId;
    this.top = rect.r1;
    this.left = rect.c1;
    this.rows = rect.r2 - rect.r1 + 1;
    this.cols = rect.c2 - rect.c1 + 1;
  }

  get(row: number, col: number): Scalar {
    if (row < 0 || col < 0 || row >= this.rows || col >= this.cols) return null;
    return this.host.cell(this.sheetId, this.top + row, this.left + col);
  }
}

/** A window onto part of another matrix, used by INDEX and the lookups. */
export function sliceMatrix(source: Matrix, top: number, left: number, rows: number, cols: number): Matrix {
  const base = { rows, cols, get: (row: number, col: number) => source.get(top + row, left + col) };
  return isRange(source) ? { ...base, sheetId: source.sheetId, top: source.top + top, left: source.left + left } as RangeMatrix : base;
}

const MAX_EVAL_CELLS = 500_000;
const MAX_CONCAT_LENGTH = 100_000;

/**
 * Combines values cell by cell. A single value, or a single row or column,
 * stands for every row or column; cells one value lacks are #N/A.
 */
export function elementwise(values: Value[], combine: (cells: Scalar[]) => Scalar): Matrix {
  let rows = 1;
  let cols = 1;
  for (const value of values) {
    if (!isMatrix(value)) continue;
    rows = Math.max(rows, value.rows);
    cols = Math.max(cols, value.cols);
  }
  if (rows * cols > MAX_EVAL_CELLS) throw err('#NUM!', 'The calculation is too large');
  const at = (value: Value, r: number, c: number): Scalar => {
    if (!isMatrix(value)) return value;
    const row = value.rows === 1 ? 0 : r;
    const col = value.cols === 1 ? 0 : c;
    return row < value.rows && col < value.cols ? value.get(row, col) : err('#N/A');
  };
  const out: Scalar[][] = [];
  for (let r = 0; r < rows; r += 1) {
    const row: Scalar[] = [];
    for (let c = 0; c < cols; c += 1) row.push(combine(values.map(value => at(value, r, c))));
    out.push(row);
  }
  return new ArrayMatrix(out);
}

function arithmetic(op: string, left: Scalar, right: Scalar): Scalar {
  if (isError(left)) return left;
  if (isError(right)) return right;
  switch (op) {
    case '&': {
      const a = toText(left);
      const b = toText(right);
      if (a.length + b.length > MAX_CONCAT_LENGTH) return err('#VALUE!', 'The result would be too long');
      return a + b;
    }
    case '=':
      return compareValues(left, right) === 0;
    case '<>':
      return compareValues(left, right) !== 0;
    case '<':
      return compareValues(left, right) < 0;
    case '>':
      return compareValues(left, right) > 0;
    case '<=':
      return compareValues(left, right) <= 0;
    case '>=':
      return compareValues(left, right) >= 0;
    default:
  }
  const a = toNumber(left);
  if (isError(a)) return a;
  const b = toNumber(right);
  if (isError(b)) return b;
  let result: number;
  switch (op) {
    case '+': result = a + b; break;
    case '-': result = a - b; break;
    case '*': result = a * b; break;
    case '/':
      if (b === 0) return err('#DIV/0!', 'Division by zero');
      result = a / b;
      break;
    case '^':
      result = a ** b;
      break;
    default:
      return err('#ERROR!', `Unknown operator ${op}`);
  }
  if (!Number.isFinite(result)) return err('#NUM!', 'The result is not a number that can be shown');
  if (op !== '+' && op !== '-') return result;
  if (Number.isInteger(a) && Number.isInteger(b) && Math.abs(result) < 1e15) return result;
  // Sums of decimal fractions pick up noise in the last binary digits:
  // 0.1+0.2 should be 0.3, and 3.3-3.3 nothing at all.
  if (Math.abs(result) < Math.max(Math.abs(a), Math.abs(b)) * 1e-15) return 0;
  return Number(result.toPrecision(15));
}

class Evaluator implements FnContext {
  readonly host: EvalHost;
  readonly scope: EvalScope;
  private arrayDepth = 0;

  constructor(host: EvalHost, scope: EvalScope) {
    this.host = host;
    this.scope = scope;
  }

  get arrays(): boolean {
    return this.arrayDepth > 0;
  }

  evaluate = (node: Node): Value => {
    switch (node.t) {
      case 'num':
      case 'str':
      case 'bool':
      case 'err':
        return node.v;
      case 'empty':
        return null;
      case 'name': {
        const found = this.host.named?.(node.name) ?? null;
        if (found === null) return err('#NAME?', `"${node.name}" is not something this spreadsheet knows`);
        if (isError(found)) return found;
        return new CellRange(this.host, found.sheetId, found.rect);
      }
      case 'ref': {
        const target = this.host.resolve(node.ref, this.scope.sheetId);
        if (isError(target)) return target;
        return new CellRange(this.host, target.sheetId, target.rect);
      }
      case 'un': {
        if (this.arrayDepth === 0) {
          const value = this.evaluateScalar(node.x);
          if (isError(value)) return value;
          const number = toNumber(value);
          if (isError(number)) return number;
          return node.op === '-' ? -number : number;
        }
        return this.map1(this.evaluate(node.x), (value) => {
          if (isError(value)) return value;
          const number = toNumber(value);
          if (isError(number)) return number;
          return node.op === '-' ? -number : number;
        });
      }
      case 'pct':
        if (this.arrayDepth === 0) {
          const value = this.evaluateScalar(node.x);
          const number = toNumber(value);
          return isError(number) ? number : number / 100;
        }
        return this.map1(this.evaluate(node.x), (value) => {
          const number = toNumber(value);
          return isError(number) ? number : number / 100;
        });
      case 'bin': {
        if (this.arrayDepth === 0) {
          return arithmetic(node.op, this.evaluateScalar(node.l), this.evaluateScalar(node.r));
        }
        const left = this.evaluate(node.l);
        const right = this.evaluate(node.r);
        if (isMatrix(left) || isMatrix(right)) {
          return elementwise([left, right], ([a, b]) => arithmetic(node.op, a, b));
        }
        return arithmetic(node.op, left, right);
      }
      case 'call':
        return this.call(node.name, node.args);
      default:
        return err('#ERROR!');
    }
  };

  /** Evaluates a node directly to a scalar, skipping CellRange allocation for cell references. */
  private evaluateScalar(node: Node): Scalar {
    if (node.t === 'ref') {
      const target = this.host.resolve(node.ref, this.scope.sheetId);
      if (isError(target)) return target;
      const { sheetId, rect } = target;
      if (rect.r1 === rect.r2 && rect.c1 === rect.c2) return this.host.cell(sheetId, rect.r1, rect.c1);
      if (sheetId === this.scope.sheetId) {
        if (rect.c1 === rect.c2 && this.scope.row >= rect.r1 && this.scope.row <= rect.r2) return this.host.cell(sheetId, this.scope.row, rect.c1);
        if (rect.r1 === rect.r2 && this.scope.col >= rect.c1 && this.scope.col <= rect.c2) return this.host.cell(sheetId, rect.r1, this.scope.col);
      }
      return this.host.cell(sheetId, rect.r1, rect.c1);
    }
    return this.scalar(this.evaluate(node));
  }

  /** One value out of a range: the cell in the formula's own row or column, as other spreadsheets pick. */
  scalar = (value: Value): Scalar => {
    if (!isMatrix(value)) return value;
    if (value.rows === 1 && value.cols === 1) return value.get(0, 0);
    if (isRange(value) && value.sheetId === this.scope.sheetId) {
      const row = this.scope.row - value.top;
      const col = this.scope.col - value.left;
      if (value.cols === 1 && row >= 0 && row < value.rows) return value.get(row, 0);
      if (value.rows === 1 && col >= 0 && col < value.cols) return value.get(0, col);
    }
    return value.get(0, 0);
  };

  private map1(value: Value, change: (value: Scalar) => Scalar): Value {
    if (this.arrayDepth > 0 && isMatrix(value) && (value.rows > 1 || value.cols > 1)) {
      if (value.rows * value.cols > MAX_EVAL_CELLS) throw err('#NUM!', 'The calculation is too large');
      const rows: Scalar[][] = [];
      for (let r = 0; r < value.rows; r += 1) {
        const row: Scalar[] = [];
        for (let c = 0; c < value.cols; c += 1) row.push(change(value.get(r, c)));
        rows.push(row);
      }
      return new ArrayMatrix(rows);
    }
    return change(this.scalar(value));
  }

  private call(name: string, args: Node[]): Value {
    const spec = FUNCTIONS.get(name);
    if (!spec) return err('#NAME?', `There is no function called ${name}`);
    if (args.length < spec.min || args.length > spec.max) {
      const wanted = spec.min === spec.max ? `${spec.min}` : spec.max === Infinity ? `at least ${spec.min}` : `${spec.min} to ${spec.max}`;
      return err('#N/A', `${name} takes ${wanted} ${spec.min === 1 && spec.max === 1 ? 'value' : 'values'}, not ${args.length}`);
    }
    // Inside ARRAYFORMULA, a function of single values given ranges works out each cell.
    const lifting = this.arrayDepth > 0 && spec.cellwise !== undefined;
    if (spec.arrays) this.arrayDepth += 1;
    try {
      if (spec.lazy) return spec.lazy(args, this);
      const values = args.map(this.evaluate);
      const fn = spec.fn as NonNullable<FnSpec['fn']>;
      const each = lifting ? values.map((value, index) => (spec.cellwise === true || spec.cellwise?.includes(index)) && isMatrix(value) && (value.rows > 1 || value.cols > 1)) : [];
      if (each.some(Boolean)) {
        return elementwise(values.filter((_value, index) => each[index]), (cells) => {
          let next = 0;
          try {
            return this.scalar(fn(values.map((value, index) => (each[index] ? cells[next++] : value)), this));
          } catch (error) {
            if (error instanceof SheetError) return error;
            throw error;
          }
        });
      }
      return fn(values, this);
    } catch (error) {
      if (error instanceof SheetError) return error;
      if (error instanceof RangeError) return err('#NUM!', 'The calculation is too large');
      throw error;
    } finally {
      if (spec.arrays) this.arrayDepth -= 1;
    }
  }
}

function finite(result: Scalar): Scalar {
  if (typeof result === 'number' && !Number.isFinite(result)) return err('#NUM!', 'The result is not a number that can be shown');
  return result;
}

/** Calculates a formula for one cell. A range as the result gives its first value. */
export function evaluateFormula(node: Node, host: EvalHost, scope: EvalScope): Scalar {
  const evaluator = new Evaluator(host, scope);
  try {
    return finite(evaluator.scalar(evaluator.evaluate(node)));
  } catch (error) {
    if (error instanceof SheetError) return error;
    if (error instanceof RangeError) return err('#NUM!', 'The calculation is too large');
    throw error;
  }
}

/**
 * Calculates a formula for one cell, keeping a result of several cells
 * whole, as UNIQUE or a range on its own gives, for it to fill the cells
 * beside and below.
 */
export function evaluateFormulaArray(node: Node, host: EvalHost, scope: EvalScope): Scalar | Matrix {
  const evaluator = new Evaluator(host, scope);
  try {
    const result = evaluator.evaluate(node);
    if (isMatrix(result) && (result.rows !== 1 || result.cols !== 1)) return result;
    return finite(evaluator.scalar(result));
  } catch (error) {
    if (error instanceof SheetError) return error;
    if (error instanceof RangeError) return err('#NUM!', 'The calculation is too large');
    throw error;
  }
}
