/**
 * What function implementations share. They signal an error by throwing a
 * SheetError; the caller turns it into the cell's value.
 */
import {
  SheetError,
  compareValues,
  err,
  isError,
  isMatrix,
  isRange,
  textToNumber,
  toBoolean,
  toNumber,
  toText,
  type Matrix,
  type Scalar,
  type Value,
} from '../values';
import type { EvalHost, FnContext } from './evaluate';

export function num(value: Value, ctx: FnContext): number {
  const result = toNumber(ctx.scalar(value));
  if (isError(result)) throw result;
  return result;
}

export function int(value: Value, ctx: FnContext): number {
  return Math.trunc(num(value, ctx));
}

export function text(value: Value, ctx: FnContext): string {
  const scalar = ctx.scalar(value);
  if (isError(scalar)) throw scalar;
  return toText(scalar);
}

export function bool(value: Value, ctx: FnContext): boolean {
  const result = toBoolean(ctx.scalar(value));
  if (isError(result)) throw result;
  return result;
}

/** The value itself, with an error thrown rather than returned. */
export function plain(value: Value, ctx: FnContext): Exclude<Scalar, SheetError> {
  const scalar = ctx.scalar(value);
  if (isError(scalar)) throw scalar;
  return scalar;
}

export function matrix(value: Value): Matrix {
  if (isMatrix(value)) return value;
  return { rows: 1, cols: 1, get: () => value };
}

/** The portion of `range` that can contain non-empty cells; everything outside is guaranteed empty. */
export function usedWindow(range: Matrix, host?: EvalHost): { rows: number; cols: number } {
  if (!host?.usedBounds || !isRange(range)) return { rows: range.rows, cols: range.cols };
  const used = host.usedBounds(range.sheetId);
  if (!used) return { rows: 0, cols: 0 };
  return {
    rows: Math.max(0, Math.min(range.rows, used.r2 - range.top + 1)),
    cols: Math.max(0, Math.min(range.cols, used.c2 - range.left + 1)),
  };
}

/**
 * The numbers among the arguments, as SUM counts them: text and TRUE/FALSE
 * inside a range are skipped, while a value typed straight into the formula
 * must be a number.
 */
export function numbers(args: Value[], host?: EvalHost): number[] {
  const out: number[] = [];
  for (const arg of args) {
    if (isMatrix(arg)) {
      const { rows, cols } = usedWindow(arg, host);
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const value = arg.get(r, c);
          if (typeof value === 'number') out.push(value);
          else if (isError(value)) throw value;
        }
      }
    } else if (arg !== null) {
      const number = toNumber(arg);
      if (isError(number)) throw number;
      out.push(number);
    }
  }
  return out;
}

/** Parses an exact equality criterion (no wildcards or inequality), or returns null. */
export function parseExactCriterion(condition: Scalar): Scalar | undefined {
  if (isError(condition)) throw condition;
  let operand: Scalar = condition;
  if (typeof condition === 'string') {
    const match = /^(<=|>=|<>|<|>|=)(.*)$/s.exec(condition);
    let rest = condition;
    if (match) {
      if (match[1] !== '=') return undefined;
      rest = match[2];
    }
    const asNumber = textToNumber(rest);
    const upper = rest.toUpperCase();
    if (asNumber !== null) operand = asNumber;
    else if (upper === 'TRUE' || upper === 'FALSE') operand = upper === 'TRUE';
    else operand = rest;
  }
  if (typeof operand === 'string' && operand !== '' && hasWildcard(operand)) return undefined;
  return operand;
}

/** Every value among the arguments, ranges unrolled row by row. */
export function flatten(args: Value[]): Scalar[] {
  const out: Scalar[] = [];
  for (const arg of args) {
    if (isMatrix(arg)) {
      for (let r = 0; r < arg.rows; r += 1) {
        for (let c = 0; c < arg.cols; c += 1) out.push(arg.get(r, c));
      }
    } else {
      out.push(arg);
    }
  }
  return out;
}

export type WildcardToken = { kind: 'star' } | { kind: 'any' } | { kind: 'lit'; char: string };

/** Compiles an Excel-style wildcard pattern (*, ?, ~ escape) into case-folded linear tokens. */
export function parseWildcardTokens(pattern: string): WildcardToken[] {
  const lower = pattern.toLowerCase();
  const tokens: WildcardToken[] = [];
  for (let i = 0; i < lower.length; i += 1) {
    const char = lower[i];
    if (char === '~' && i + 1 < lower.length) {
      i += 1;
      tokens.push({ kind: 'lit', char: lower[i] });
    } else if (char === '*') {
      if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' });
    } else if (char === '?') {
      tokens.push({ kind: 'any' });
    } else {
      tokens.push({ kind: 'lit', char });
    }
  }
  return tokens;
}

export function hasWildcard(pattern: string): boolean {
  return /[*?~]/.test(pattern);
}

/** Polynomial-time wildcard full-string matcher (avoids RegExp catastrophic backtracking). */
export function wildcardMatcher(pattern: string): (candidate: string) => boolean {
  const tokens = parseWildcardTokens(pattern);
  return (candidate: string) => {
    const text = candidate.toLowerCase();
    let ti = 0;
    let si = 0;
    let starTi = -1;
    let starSi = -1;
    while (si < text.length) {
      const tok = tokens[ti];
      if (tok && (tok.kind === 'any' || (tok.kind === 'lit' && tok.char === text[si]))) {
        ti += 1;
        si += 1;
      } else if (tok && tok.kind === 'star') {
        starTi = ti;
        starSi = si;
        ti += 1;
      } else if (starTi !== -1) {
        ti = starTi + 1;
        starSi += 1;
        si = starSi;
      } else {
        return false;
      }
    }
    while (ti < tokens.length && tokens[ti].kind === 'star') ti += 1;
    return ti === tokens.length;
  };
}

/** Polynomial-time wildcard substring search returning 0-based match index or -1. */
export function wildcardSearch(pattern: string, haystack: string): number {
  const tokens = parseWildcardTokens(pattern);
  if (tokens.length === 0) return 0;
  const hay = haystack.toLowerCase();
  const segments: Array<Array<{ kind: 'any' } | { kind: 'lit'; char: string }>> = [[]];
  for (const tok of tokens) {
    if (tok.kind === 'star') segments.push([]);
    else segments[segments.length - 1].push(tok);
  }
  const findSegment = (seg: Array<{ kind: 'any' } | { kind: 'lit'; char: string }>, from: number): number => {
    if (seg.length === 0) return from;
    const limit = hay.length - seg.length;
    outer: for (let i = from; i <= limit; i += 1) {
      for (let j = 0; j < seg.length; j += 1) {
        const tok = seg[j];
        if (tok.kind === 'lit' && hay[i + j] !== tok.char) continue outer;
      }
      return i;
    }
    return -1;
  };
  const firstStart = findSegment(segments[0], 0);
  if (firstStart < 0) return -1;
  let pos = firstStart + segments[0].length;
  for (let s = 1; s < segments.length; s += 1) {
    const found = findSegment(segments[s], pos);
    if (found < 0) return -1;
    pos = found + segments[s].length;
  }
  return firstStart;
}

/**
 * A condition as COUNTIF and SUMIF take it: a value to equal, or text such as
 * ">10", "<>done" or "app*".
 */
export function criterion(condition: Scalar): (value: Scalar) => boolean {
  if (isError(condition)) throw condition;
  let op = '=';
  let operand: Scalar = condition;
  if (typeof condition === 'string') {
    const match = /^(<=|>=|<>|<|>|=)(.*)$/s.exec(condition);
    let rest = condition;
    if (match) {
      op = match[1];
      rest = match[2];
    }
    const asNumber = textToNumber(rest);
    const upper = rest.toUpperCase();
    if (asNumber !== null) operand = asNumber;
    else if (upper === 'TRUE' || upper === 'FALSE') operand = upper === 'TRUE';
    else operand = rest;
  }

  if (op === '=' || op === '<>') {
    let equals: (value: Scalar) => boolean;
    if (typeof operand === 'string') {
      if (operand === '') {
        equals = value => value === null || value === '';
      } else if (hasWildcard(operand)) {
        const matches = wildcardMatcher(operand);
        equals = value => typeof value === 'string' && matches(value);
      } else {
        const wanted = operand.toLowerCase();
        equals = value => typeof value === 'string' && value.toLowerCase() === wanted;
      }
    } else if (typeof operand === 'number') {
      const wanted = operand;
      equals = value => (typeof value === 'number' ? value === wanted : typeof value === 'string' && textToNumber(value) === wanted);
    } else if (operand === null) {
      equals = value => value === null || value === '';
    } else {
      const wanted = operand;
      equals = value => value === wanted;
    }
    return op === '=' ? equals : value => !equals(value);
  }

  const wanted = operand;
  return (value) => {
    if (value === null || isError(value) || typeof value !== typeof wanted) return false;
    const order = compareValues(value, wanted);
    return op === '<' ? order < 0 : op === '>' ? order > 0 : op === '<=' ? order <= 0 : order >= 0;
  };
}

export function requireSameShape(a: Matrix, b: Matrix): void {
  if (a.rows !== b.rows || a.cols !== b.cols) throw err('#VALUE!', 'The ranges must be the same size');
}

export { err };
