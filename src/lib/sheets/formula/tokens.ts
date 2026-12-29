/**
 * Splits a formula into tokens.
 *
 * A formula exists in two spellings. People read and type the first, with
 * positions: `=SUM(A1:B2)+Costs!$C$3`. The document keeps the second, where
 * each reference names the row and the column by their lasting ids:
 * `=SUM([c,r]:[c,r])+[sheet!$c,$r]`. A stored formula therefore keeps pointing
 * at the same cells when rows and columns are inserted, removed or moved, by
 * this device or by another one at the same moment, and no formula has to be
 * rewritten when that happens.
 *
 * A reference that could not be tied to ids (an unknown sheet, a cell beyond
 * the edge) stays in the stored formula as typed and counts as unresolved.
 */
import { ERROR_CODES, type ErrorCode } from '../values';

export type RefMode = 'a1' | 'id';

export interface RefEnd {
  /** Column letters in a typed formula, a column id in a stored one. Null in a whole-row reference. */
  col: string | null;
  /** Row number in a typed formula, a row id in a stored one. Null in a whole-column reference. */
  row: string | null;
  absCol: boolean;
  absRow: boolean;
}

export interface RefSpec {
  /** Sheet name in a typed formula, sheet id in a stored one. Null for the formula's own sheet. */
  sheet: string | null;
  a: RefEnd;
  b: RefEnd | null;
  /** False for a typed reference found inside a stored formula. */
  resolved: boolean;
}

export type TokenType =
  | 'num' | 'str' | 'bool' | 'err' | 'op' | 'open' | 'close' | 'sep' | 'func' | 'name' | 'ref' | 'ws' | 'bad';

export interface Token {
  type: TokenType;
  text: string;
  start: number;
  end: number;
  ref?: RefSpec;
}

const CELL = /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_.(])/y;
const CELL_RANGE = /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7}):(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_.(])/y;
const COL_RANGE = /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![A-Za-z0-9_.(])/y;
const ROW_RANGE = /(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![A-Za-z0-9_.])/y;
const SHEET_PREFIX = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!/y;
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_.]*/y;
const SPACE = /\s+/y;
const STRING = /"(?:[^"]|"")*"/y;
const OPEN_PAREN = /\s*\(/y;
const ID_END = String.raw`(\$?)([0-9a-z]*),(\$?)([0-9a-z]*)`;
const ID_REF = new RegExp(String.raw`\[(?:([0-9a-z]+)!)?${ID_END}\](?::\[${ID_END}\])?`, 'y');

function end(col: string | null, row: string | null, absCol: string, absRow: string): RefEnd {
  return { col: col ? col.toUpperCase() : null, row, absCol: absCol === '$', absRow: absRow === '$' };
}

function execAt(regex: RegExp, text: string, at: number): RegExpExecArray | null {
  regex.lastIndex = at;
  return regex.exec(text);
}

/** Reads a typed reference without its sheet prefix at `at` in `text`. */
function matchPlainRefAt(text: string, at: number): { length: number; a: RefEnd; b: RefEnd | null } | null {
  let m = execAt(CELL_RANGE, text, at);
  if (m) return { length: m[0].length, a: end(m[2], m[4], m[1], m[3]), b: end(m[6], m[8], m[5], m[7]) };
  m = execAt(CELL, text, at);
  if (m) return { length: m[0].length, a: end(m[2], m[4], m[1], m[3]), b: null };
  m = execAt(COL_RANGE, text, at);
  if (m) return { length: m[0].length, a: end(m[2], null, m[1], ''), b: end(m[4], null, m[3], '') };
  m = execAt(ROW_RANGE, text, at);
  if (m) return { length: m[0].length, a: end(null, m[2], '', m[1]), b: end(null, m[4], '', m[3]) };
  return null;
}

export function tokenize(formula: string, mode: RefMode): Token[] {
  const tokens: Token[] = [];
  const len = formula.length;
  let at = 0;
  const push = (type: TokenType, length: number, ref?: RefSpec) => {
    tokens.push({ type, text: formula.slice(at, at + length), start: at, end: at + length, ...(ref ? { ref } : {}) });
    at += length;
  };

  while (at < len) {
    const code = formula.charCodeAt(at);

    // Fast path for ASCII whitespace: space, tab, LF, CR, FF, VT
    if (code <= 32 || code === 160) {
      const space = execAt(SPACE, formula, at);
      if (space) {
        push('ws', space[0].length);
        continue;
      }
    }
    if (code === 34) { // '"'
      const text = execAt(STRING, formula, at);
      if (text) push('str', text[0].length);
      else push('bad', len - at);
      continue;
    }
    if (code === 40) { // '('
      push('open', 1);
      continue;
    }
    if (code === 41) { // ')'
      push('close', 1);
      continue;
    }
    if (code === 44 || code === 59) { // ',' or ';'
      push('sep', 1);
      continue;
    }
    if (code === 35) { // '#'
      const upper = formula.slice(at, at + 8).toUpperCase();
      const matched = ERROR_CODES.find(candidate => upper.startsWith(candidate));
      if (matched) push('err', matched.length);
      else push('bad', 1);
      continue;
    }
    if (code === 91 && mode === 'id') { // '['
      const m = execAt(ID_REF, formula, at);
      if (m) {
        const a: RefEnd = { col: m[3] || null, row: m[5] || null, absCol: m[2] === '$', absRow: m[4] === '$' };
        const b: RefEnd | null = m[6] === undefined
          ? null
          : { col: m[7] || null, row: m[9] || null, absCol: m[6] === '$', absRow: m[8] === '$' };
        push('ref', m[0].length, { sheet: m[1] ?? null, a, b, resolved: true });
      } else {
        push('bad', 1);
      }
      continue;
    }

    // Operators: +, -, *, /, ^, &, =, %, <, > (and <>, <=, >=)
    if (code === 43 || code === 45 || code === 42 || code === 47 || code === 94 || code === 38 || code === 61 || code === 37) {
      push('op', 1);
      continue;
    }
    if (code === 60) { // '<'
      const next = formula.charCodeAt(at + 1);
      push('op', next === 62 || next === 61 ? 2 : 1);
      continue;
    }
    if (code === 62) { // '>'
      push('op', formula.charCodeAt(at + 1) === 61 ? 2 : 1);
      continue;
    }

    // A sheet name followed by "!" starts a reference to another sheet.
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (code === 39 || isLetter || code === 95) { // "'", A-Z, a-z, '_'
      const prefix = execAt(SHEET_PREFIX, formula, at);
      if (prefix) {
        const plain = matchPlainRefAt(formula, at + prefix[0].length);
        if (plain) {
          const sheet = prefix[1] !== undefined ? prefix[1].replace(/''/g, "'") : prefix[2];
          push('ref', prefix[0].length + plain.length, { sheet, a: plain.a, b: plain.b, resolved: mode === 'a1' });
        } else {
          push('bad', prefix[0].length);
        }
        continue;
      }
    }

    // Plain ref can start with '$', letter, or digit
    const isDigit = code >= 48 && code <= 57;
    if (code === 36 || isLetter || isDigit) {
      const plain = matchPlainRefAt(formula, at);
      if (plain) {
        push('ref', plain.length, { sheet: null, a: plain.a, b: plain.b, resolved: mode === 'a1' });
        continue;
      }
    }

    if (isDigit || code === 46) { // digit or '.'
      const number = execAt(NUMBER, formula, at);
      if (number) {
        push('num', number[0].length);
        continue;
      }
    }

    if (isLetter || code === 95) {
      const word = execAt(IDENTIFIER, formula, at);
      if (word) {
        const afterAt = at + word[0].length;
        const upper = word[0].toUpperCase();
        if (execAt(OPEN_PAREN, formula, afterAt)) push('func', word[0].length);
        else if (upper === 'TRUE' || upper === 'FALSE') push('bool', word[0].length);
        else push('name', word[0].length);
        continue;
      }
    }

    // Fallback for any other Unicode whitespace or unknown characters
    const space = execAt(SPACE, formula, at);
    if (space) push('ws', space[0].length);
    else push('bad', 1);
  }
  return tokens;
}

export function errorCodeOf(text: string): ErrorCode {
  return text.toUpperCase() as ErrorCode;
}

function idEnd(e: RefEnd): string {
  return `${e.absCol ? '$' : ''}${e.col ?? ''},${e.absRow ? '$' : ''}${e.row ?? ''}`;
}

/** Writes a reference the way the document stores it. */
export function writeIdRef(ref: RefSpec): string {
  const first = `[${ref.sheet ? `${ref.sheet}!` : ''}${idEnd(ref.a)}]`;
  return ref.b ? `${first}:[${idEnd(ref.b)}]` : first;
}

/**
 * Rebuilds a formula with every reference replaced by what `replace` returns.
 * Everything else, spacing included, stays as written.
 */
export function rewriteRefs(formula: string, mode: RefMode, replace: (ref: RefSpec, token: Token) => string): string {
  let out = '';
  for (const token of tokenize(formula, mode)) {
    out += token.type === 'ref' && token.ref ? replace(token.ref, token) : token.text;
  }
  return out;
}
