/** Working with text. */
import { formatValue, parseInput } from '../../format';
import { isError, toText, type Scalar } from '../../values';
import { defineFunction as define } from '../evaluate';
import { err, flatten, hasWildcard, int, num, plain, text, wildcardSearch } from '../helpers';

const MANY = Infinity;
const MAX_TEXT_LENGTH = 100_000;

function checkLength(length: number): void {
  if (length > MAX_TEXT_LENGTH) throw err('#VALUE!', 'The result would be too long');
}

function joined(values: Scalar[]): string {
  let out = '';
  for (const value of values) {
    if (isError(value)) throw value;
    const part = toText(value);
    checkLength(out.length + part.length);
    out += part;
  }
  return out;
}

function count(value: number, what: string): number {
  if (value < 0) throw err('#VALUE!', `${what} cannot be negative`);
  return value;
}

define(['CONCATENATE', 'CONCAT'], { min: 1, max: MANY, fn: args => joined(flatten(args)) });
define(['TEXTJOIN'], {
  min: 3,
  max: MANY,
  fn: ([separator, skipEmpty, ...values], ctx) => {
    const between = text(separator, ctx);
    const skip = plain(skipEmpty, ctx);
    const parts = flatten(values).filter(value => !(skip && (value === null || value === '')));
    let out = '';
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (isError(part)) throw part;
      const chunk = toText(part);
      checkLength(out.length + (i > 0 ? between.length : 0) + chunk.length);
      out += (i > 0 ? between : '') + chunk;
    }
    return out;
  },
});
define('JOIN', {
  min: 2,
  max: MANY,
  fn: ([separator, ...values], ctx) => {
    const between = text(separator, ctx);
    const parts = flatten(values);
    let out = '';
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (isError(part)) throw part;
      const chunk = toText(part);
      checkLength(out.length + (i > 0 ? between.length : 0) + chunk.length);
      out += (i > 0 ? between : '') + chunk;
    }
    return out;
  },
});
define('LEN', { min: 1, max: 1, fn: ([value], ctx) => text(value, ctx).length });
define('LOWER', { min: 1, max: 1, fn: ([value], ctx) => text(value, ctx).toLowerCase() });
define('UPPER', { min: 1, max: 1, fn: ([value], ctx) => text(value, ctx).toUpperCase() });
define('PROPER', {
  min: 1,
  max: 1,
  fn: ([value], ctx) => text(value, ctx).toLowerCase().replace(/(^|[^\p{L}\p{N}'’])(\p{L})/gu, (_all, before: string, letter: string) => before + letter.toUpperCase()),
});
define('TRIM', { min: 1, max: 1, fn: ([value], ctx) => text(value, ctx).trim().replace(/ {2,}/g, ' ') });
define('CLEAN', { min: 1, max: 1, fn: ([value], ctx) => text(value, ctx).replace(/\p{Cc}/gu, '') });
define('LEFT', { min: 1, max: 2, fn: ([value, length], ctx) => text(value, ctx).slice(0, count(length === undefined ? 1 : int(length, ctx), 'The length')) });
define('RIGHT', {
  min: 1,
  max: 2,
  fn: ([value, length], ctx) => {
    const size = count(length === undefined ? 1 : int(length, ctx), 'The length');
    const source = text(value, ctx);
    return size === 0 ? '' : source.slice(-size);
  },
});
define('MID', {
  min: 3,
  max: 3,
  fn: ([value, start, length], ctx) => {
    const from = int(start, ctx);
    if (from < 1) throw err('#VALUE!', 'The start must be 1 or more');
    return text(value, ctx).substr(from - 1, count(int(length, ctx), 'The length'));
  },
});
define('REPT', {
  min: 2,
  max: 2,
  fn: ([value, times], ctx) => {
    const source = text(value, ctx);
    const n = count(int(times, ctx), 'The number of repeats');
    if (source.length * n > 32_767) throw err('#VALUE!', 'The result would be too long');
    return source.repeat(n);
  },
});
define('SUBSTITUTE', {
  min: 3,
  max: 4,
  fn: ([value, search, replacement, occurrence], ctx) => {
    const source = text(value, ctx);
    const find = text(search, ctx);
    const put = text(replacement, ctx);
    if (find === '') return source;
    if (occurrence === undefined) {
      const parts = source.split(find);
      const resultLen = source.length + (parts.length - 1) * (put.length - find.length);
      checkLength(resultLen);
      return parts.join(put);
    }
    const wanted = int(occurrence, ctx);
    if (wanted < 1) throw err('#VALUE!', 'The occurrence must be 1 or more');
    let at = -1;
    for (let seen = 0; seen < wanted; seen += 1) {
      at = source.indexOf(find, at + 1);
      if (at < 0) return source;
    }
    checkLength(source.length - find.length + put.length);
    return source.slice(0, at) + put + source.slice(at + find.length);
  },
});
define('REPLACE', {
  min: 4,
  max: 4,
  fn: ([value, start, length, replacement], ctx) => {
    const source = text(value, ctx);
    const from = int(start, ctx);
    if (from < 1) throw err('#VALUE!', 'The start must be 1 or more');
    return source.slice(0, from - 1) + text(replacement, ctx) + source.slice(from - 1 + count(int(length, ctx), 'The length'));
  },
});
define('FIND', {
  min: 2,
  max: 3,
  fn: ([search, value, start], ctx) => {
    const from = start === undefined ? 1 : int(start, ctx);
    if (from < 1) throw err('#VALUE!', 'The start must be 1 or more');
    const at = text(value, ctx).indexOf(text(search, ctx), from - 1);
    if (at < 0) throw err('#VALUE!', `"${text(search, ctx)}" was not found`);
    return at + 1;
  },
});
define('SEARCH', {
  min: 2,
  max: 3,
  fn: ([search, value, start], ctx) => {
    const from = start === undefined ? 1 : int(start, ctx);
    if (from < 1) throw err('#VALUE!', 'The start must be 1 or more');
    const needle = text(search, ctx);
    const haystack = text(value, ctx).slice(from - 1);
    const at = hasWildcard(needle) ? wildcardSearch(needle, haystack) : haystack.toLowerCase().indexOf(needle.toLowerCase());
    if (at < 0) throw err('#VALUE!', `"${needle}" was not found`);
    return at + from;
  },
});
define('EXACT', { min: 2, max: 2, fn: ([a, b], ctx) => text(a, ctx) === text(b, ctx) });
define('CHAR', {
  min: 1,
  max: 1,
  fn: ([code], ctx) => {
    const n = int(code, ctx);
    if (n < 1 || n > 0x10ffff) throw err('#NUM!', 'There is no character with that number');
    return String.fromCodePoint(n);
  },
});
define(['CODE', 'UNICODE'], {
  min: 1,
  max: 1,
  fn: ([value], ctx) => {
    const code = text(value, ctx).codePointAt(0);
    if (code === undefined) throw err('#VALUE!', 'The text is empty');
    return code;
  },
});
// The cell shows the label, or the address; where it links to is read from the formula (see Engine.linkAt).
define('HYPERLINK', { min: 1, max: 2, fn: ([address, label], ctx) => (label === undefined ? text(address, ctx) : plain(label, ctx)) });
define('T', { min: 1, max: 1, fn: ([value], ctx) => { const v = plain(value, ctx); return typeof v === 'string' ? v : ''; } });
define('N', { min: 1, max: 1, fn: ([value], ctx) => { const v = plain(value, ctx); return typeof v === 'number' ? v : v === true ? 1 : 0; } });
define('VALUE', {
  min: 1,
  max: 1,
  fn: ([value], ctx) => {
    const v = plain(value, ctx);
    if (typeof v === 'number') return v;
    const parsed = parseInput(toText(v).trim());
    if (typeof parsed.value !== 'number') throw err('#VALUE!', `"${toText(v)}" cannot be read as a number`);
    return parsed.value;
  },
});
define('TEXT', {
  min: 2,
  max: 2,
  // Written the way the spreadsheet writes numbers and dates: month names in its language too.
  fn: ([value, pattern], ctx) => formatValue(plain(value, ctx), text(pattern, ctx), ctx.host.locale?.()),
});
define('FIXED', {
  min: 1,
  max: 3,
  fn: ([value, decimals, noCommas], ctx) => {
    const places = decimals === undefined ? 2 : Math.min(100, Math.max(0, int(decimals, ctx)));
    const grouped = noCommas === undefined || !plain(noCommas, ctx);
    return formatValue(num(value, ctx), `${grouped ? '#,##0' : '0'}${places ? `.${'0'.repeat(places)}` : ''}`, ctx.host.locale?.());
  },
});
