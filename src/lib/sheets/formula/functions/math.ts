/** Arithmetic and statistics. */
import { roundTo } from '../../format';
import { isError, isMatrix, isRange, toNumber, type Matrix, type Scalar, type Value } from '../../values';
import { defineFunction as define, type EvalHost, type FnContext, type GroupStats } from '../evaluate';
import { criterion, err, int, matrix, num, numbers, parseExactCriterion, requireSameShape, usedWindow } from '../helpers';

const MANY = Infinity;

function unary(names: string | string[], compute: (x: number) => number): void {
  define(names, {
    min: 1,
    max: 1,
    fn: ([x], ctx) => {
      const result = compute(num(x, ctx));
      if (Number.isNaN(result) || !Number.isFinite(result)) throw err('#NUM!', 'That number is outside what this function accepts');
      return result;
    },
  });
}

function cleanSum(total: number, allInt: boolean): number {
  if (allInt && Math.abs(total) < 1e15) return total;
  return Number(total.toPrecision(15));
}

function sum(values: number[]): number {
  let total = 0;
  let allInt = true;
  for (const value of values) {
    total += value;
    if (allInt && !Number.isInteger(value)) allInt = false;
  }
  return cleanSum(total, allInt);
}

/** Visits every numeric value across args without allocating an intermediate array. */
function forEachNumber(args: Value[], host: EvalHost, visit: (value: number) => void): void {
  for (const arg of args) {
    if (isMatrix(arg)) {
      const { rows, cols } = usedWindow(arg, host);
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const value = arg.get(r, c);
          if (typeof value === 'number') visit(value);
          else if (isError(value)) throw value;
        }
      }
    } else if (arg !== null) {
      const number = toNumber(arg);
      if (isError(number)) throw number;
      visit(number);
    }
  }
}

function roundDigits(value: number, digits: number, mode: 'half' | 'up' | 'down'): number {
  const factor = 10 ** digits;
  if (mode === 'half') return digits >= 0 ? roundTo(value, digits) : Math.sign(value) * Math.round(Math.abs(value) * factor) / factor;
  const scaled = Number((Math.abs(value) * factor).toPrecision(15));
  const stepped = mode === 'up' ? Math.ceil(scaled) : Math.floor(scaled);
  return Math.sign(value) * stepped / factor;
}

function variance(values: number[], wholePopulation: boolean): number {
  const count = values.length - (wholePopulation ? 0 : 1);
  if (count <= 0) throw err('#DIV/0!', 'More numbers are needed to work this out');
  const mean = sum(values) / values.length;
  let total = 0;
  for (const value of values) total += (value - mean) ** 2;
  return total / count;
}

function sorted(values: number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) throw err('#NUM!', 'There are no numbers to look at');
  if (fraction < 0 || fraction > 1) throw err('#NUM!', 'The percentile must be between 0 and 1');
  const ordered = sorted(values);
  const position = (ordered.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return ordered[low] + (ordered[high] - ordered[low]) * (position - low);
}

/** Pairs of (range, condition) that every row must meet, as in SUMIFS. */
function matchingCells(pairs: Value[], ctx: FnContext): { rows: number; cols: number; ranges: Array<{ range: Matrix; test: (value: Scalar) => boolean }> } {
  if (pairs.length % 2 !== 0) throw err('#N/A', 'Each range needs a condition');
  const ranges: Array<{ range: Matrix; test: (value: Scalar) => boolean }> = [];
  for (let i = 0; i < pairs.length; i += 2) {
    ranges.push({ range: matrix(pairs[i]), test: criterion(ctx.scalar(pairs[i + 1])) });
  }
  for (const { range } of ranges) requireSameShape(range, ranges[0].range);
  return {
    rows: ranges[0].range.rows,
    cols: ranges[0].range.cols,
    ranges,
  };
}

function indexedConditional(values: Value | null, pairs: Value[], ctx: FnContext): GroupStats | undefined {
  if (pairs.length !== 2 || !ctx.host.conditionalStats) return undefined;
  const criteria = pairs[0];
  if (!isRange(criteria)) return undefined;
  const valRange = values === null ? null : values;
  if (valRange !== null && !isRange(valRange)) return undefined;
  const exact = parseExactCriterion(ctx.scalar(pairs[1]));
  if (exact === undefined) return undefined;
  return ctx.host.conditionalStats(criteria, valRange, exact);
}

function conditionalAggregate(values: Value, pairs: Value[], ctx: FnContext): GroupStats {
  const indexed = indexedConditional(values, pairs, ctx);
  if (indexed) {
    if (indexed.error) throw indexed.error;
    return indexed;
  }
  const source = matrix(values);
  const { rows, cols, ranges } = matchingCells(pairs, ctx);
  const bound = usedWindow(source, ctx.host);
  let maxR = Math.min(rows, bound.rows);
  let maxC = Math.min(cols, bound.cols);
  for (const { range, test } of ranges) {
    if (!test(null)) {
      const rb = usedWindow(range, ctx.host);
      maxR = Math.min(maxR, rb.rows);
      maxC = Math.min(maxC, rb.cols);
    }
  }
  let count = 0;
  let numCount = 0;
  let total = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let r = 0; r < maxR; r += 1) {
    for (let c = 0; c < maxC; c += 1) {
      let ok = true;
      for (let k = 0; k < ranges.length; k += 1) {
        if (!ranges[k].test(ranges[k].range.get(r, c))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      count += 1;
      const value = source.get(r, c);
      if (isError(value)) throw value;
      if (typeof value === 'number') {
        numCount += 1;
        total += value;
        if (value < min) min = value;
        if (value > max) max = value;
      }
    }
  }
  return { count, sum: total, numCount, min: numCount ? min : 0, max: numCount ? max : 0, error: null };
}

function average(values: number[]): number {
  if (values.length === 0) throw err('#DIV/0!', 'There are no numbers to average');
  return sum(values) / values.length;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y) [x, y] = [y, x % y];
  return x;
}

define('SUM', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let total = 0;
    let allInt = true;
    forEachNumber(args, ctx.host, (value) => {
      total += value;
      if (allInt && !Number.isInteger(value)) allInt = false;
    });
    return cleanSum(total, allInt);
  },
});
define('PRODUCT', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let product = 1;
    forEachNumber(args, ctx.host, (value) => { product *= value; });
    return product;
  },
});
define('SUMSQ', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let total = 0;
    let allInt = true;
    forEachNumber(args, ctx.host, (value) => {
      const sq = value * value;
      total += sq;
      if (allInt && !Number.isInteger(value)) allInt = false;
    });
    return cleanSum(total, allInt);
  },
});
define(['AVERAGE', 'AVG'], {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let total = 0;
    let count = 0;
    let allInt = true;
    forEachNumber(args, ctx.host, (value) => {
      total += value;
      count += 1;
      if (allInt && !Number.isInteger(value)) allInt = false;
    });
    if (count === 0) throw err('#DIV/0!', 'There are no numbers to average');
    return cleanSum(total, allInt) / count;
  },
});
define('MIN', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let best = Infinity;
    let any = false;
    forEachNumber(args, ctx.host, (value) => {
      if (!any || value < best) { best = value; any = true; }
    });
    return any ? best : 0;
  },
});
define('MAX', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let best = -Infinity;
    let any = false;
    forEachNumber(args, ctx.host, (value) => {
      if (!any || value > best) { best = value; any = true; }
    });
    return any ? best : 0;
  },
});
define('COUNT', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let count = 0;
    for (const arg of args) {
      if (isMatrix(arg)) {
        const { rows, cols } = usedWindow(arg, ctx.host);
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) if (typeof arg.get(r, c) === 'number') count += 1;
        }
      } else if (typeof arg === 'number' || (typeof arg === 'string' && arg.trim() !== '' && !Number.isNaN(Number(arg)))) {
        count += 1;
      }
    }
    return count;
  },
});
define('COUNTA', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let count = 0;
    for (const arg of args) {
      if (isMatrix(arg)) {
        const { rows, cols } = usedWindow(arg, ctx.host);
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) if (arg.get(r, c) !== null) count += 1;
        }
      } else if (arg !== null) {
        count += 1;
      }
    }
    return count;
  },
});
define('COUNTBLANK', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    let count = 0;
    for (const arg of args) {
      if (isMatrix(arg)) {
        const { rows, cols } = usedWindow(arg, ctx.host);
        count += arg.rows * arg.cols - rows * cols;
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) {
            const value = arg.get(r, c);
            if (value === null || value === '') count += 1;
          }
        }
      } else if (arg === null || arg === '') {
        count += 1;
      }
    }
    return count;
  },
});
define('COUNTUNIQUE', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    const seen = new Set<string>();
    const add = (value: Scalar) => {
      if (value !== null && !isError(value)) seen.add(`${typeof value}:${String(value)}`);
    };
    for (const arg of args) {
      if (isMatrix(arg)) {
        const { rows, cols } = usedWindow(arg, ctx.host);
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) add(arg.get(r, c));
        }
      } else {
        add(arg);
      }
    }
    return seen.size;
  },
});
define('MEDIAN', { min: 1, max: MANY, fn: (args, ctx) => percentile(numbers(args, ctx.host), 0.5) });
define('MODE', {
  min: 1,
  max: MANY,
  fn: (args, ctx) => {
    const counts = new Map<number, number>();
    let best: number | null = null;
    for (const value of numbers(args, ctx.host)) {
      const count = (counts.get(value) ?? 0) + 1;
      counts.set(value, count);
      if (count > 1 && (best === null || count > (counts.get(best) ?? 0))) best = value;
    }
    if (best === null) throw err('#N/A', 'No number appears more than once');
    return best;
  },
});
define(['STDEV', 'STDEV.S'], { min: 1, max: MANY, fn: (args, ctx) => Math.sqrt(variance(numbers(args, ctx.host), false)) });
define(['STDEVP', 'STDEV.P'], { min: 1, max: MANY, fn: (args, ctx) => Math.sqrt(variance(numbers(args, ctx.host), true)) });
define(['VAR', 'VAR.S'], { min: 1, max: MANY, fn: (args, ctx) => variance(numbers(args, ctx.host), false) });
define(['VARP', 'VAR.P'], { min: 1, max: MANY, fn: (args, ctx) => variance(numbers(args, ctx.host), true) });
define(['PERCENTILE', 'PERCENTILE.INC'], { min: 2, max: 2, fn: ([values, k], ctx) => percentile(numbers([matrix(values)], ctx.host), num(k, ctx)) });
define(['QUARTILE', 'QUARTILE.INC'], {
  min: 2,
  max: 2,
  fn: ([values, quart], ctx) => {
    const q = int(quart, ctx);
    if (q < 0 || q > 4) throw err('#NUM!', 'The quartile must be 0, 1, 2, 3 or 4');
    return percentile(numbers([matrix(values)], ctx.host), q / 4);
  },
});
define('LARGE', {
  min: 2,
  max: 2,
  fn: ([values, k], ctx) => {
    const ordered = sorted(numbers([matrix(values)], ctx.host));
    const n = int(k, ctx);
    if (n < 1 || n > ordered.length) throw err('#NUM!', `There is no number ${n} in a list of ${ordered.length}`);
    return ordered[ordered.length - n];
  },
});
define('SMALL', {
  min: 2,
  max: 2,
  fn: ([values, k], ctx) => {
    const ordered = sorted(numbers([matrix(values)], ctx.host));
    const n = int(k, ctx);
    if (n < 1 || n > ordered.length) throw err('#NUM!', `There is no number ${n} in a list of ${ordered.length}`);
    return ordered[n - 1];
  },
});
define(['RANK', 'RANK.EQ'], {
  min: 2,
  max: 3,
  fn: ([value, values, ascending], ctx) => {
    const target = num(value, ctx);
    const all = numbers([matrix(values)], ctx.host);
    if (!all.includes(target)) throw err('#N/A', 'The number is not in the list');
    const up = ascending !== undefined && num(ascending, ctx) !== 0;
    return 1 + all.filter(other => (up ? other < target : other > target)).length;
  },
});
define('CORREL', {
  min: 2,
  max: 2,
  fn: ([first, second]) => {
    const a = matrix(first);
    const b = matrix(second);
    requireSameShape(a, b);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let r = 0; r < a.rows; r += 1) {
      for (let c = 0; c < a.cols; c += 1) {
        const x = a.get(r, c);
        const y = b.get(r, c);
        if (typeof x === 'number' && typeof y === 'number') {
          xs.push(x);
          ys.push(y);
        }
      }
    }
    const meanX = average(xs);
    const meanY = average(ys);
    let top = 0;
    let squareX = 0;
    let squareY = 0;
    xs.forEach((x, i) => {
      top += (x - meanX) * (ys[i] - meanY);
      squareX += (x - meanX) ** 2;
      squareY += (ys[i] - meanY) ** 2;
    });
    if (squareX === 0 || squareY === 0) throw err('#DIV/0!', 'The numbers do not vary');
    return top / Math.sqrt(squareX * squareY);
  },
});

define('COUNTIF', {
  min: 2,
  max: 2,
  fn: ([range, condition], ctx) => {
    const indexed = indexedConditional(null, [range, condition], ctx);
    if (indexed) return indexed.count;
    const mat = matrix(range);
    const test = criterion(ctx.scalar(condition));
    const { rows, cols } = usedWindow(mat, ctx.host);
    let count = test(null) ? mat.rows * mat.cols - rows * cols : 0;
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) if (test(mat.get(r, c))) count += 1;
    }
    return count;
  },
});
define('COUNTIFS', {
  min: 2,
  max: MANY,
  fn: (args, ctx) => {
    const indexed = indexedConditional(null, args, ctx);
    if (indexed) return indexed.count;
    const { rows, cols, ranges } = matchingCells(args, ctx);
    let maxR = rows;
    let maxC = cols;
    let allMatchNull = true;
    for (const { range, test } of ranges) {
      const rb = usedWindow(range, ctx.host);
      if (!test(null)) {
        allMatchNull = false;
        maxR = Math.min(maxR, rb.rows);
        maxC = Math.min(maxC, rb.cols);
      }
    }
    let count = 0;
    if (allMatchNull) {
      let unionR = 0;
      let unionC = 0;
      for (const { range } of ranges) {
        const rb = usedWindow(range, ctx.host);
        if (rb.rows > unionR) unionR = rb.rows;
        if (rb.cols > unionC) unionC = rb.cols;
      }
      maxR = Math.min(rows, unionR);
      maxC = Math.min(cols, unionC);
      count = rows * cols - maxR * maxC;
    }
    for (let r = 0; r < maxR; r += 1) {
      for (let c = 0; c < maxC; c += 1) {
        let ok = true;
        for (let k = 0; k < ranges.length; k += 1) {
          if (!ranges[k].test(ranges[k].range.get(r, c))) {
            ok = false;
            break;
          }
        }
        if (ok) count += 1;
      }
    }
    return count;
  },
});
define('SUMIF', {
  min: 2,
  max: 3,
  fn: ([range, condition, values], ctx) => {
    const stats = conditionalAggregate(values ?? range, [range, condition], ctx);
    return cleanSum(stats.sum, Number.isInteger(stats.sum));
  },
});
define('SUMIFS', {
  min: 3,
  max: MANY,
  fn: ([values, ...pairs], ctx) => {
    const stats = conditionalAggregate(values, pairs, ctx);
    return cleanSum(stats.sum, Number.isInteger(stats.sum));
  },
});
define('AVERAGEIF', {
  min: 2,
  max: 3,
  fn: ([range, condition, values], ctx) => {
    const stats = conditionalAggregate(values ?? range, [range, condition], ctx);
    if (stats.numCount === 0) throw err('#DIV/0!', 'There are no numbers to average');
    return cleanSum(stats.sum, Number.isInteger(stats.sum)) / stats.numCount;
  },
});
define('AVERAGEIFS', {
  min: 3,
  max: MANY,
  fn: ([values, ...pairs], ctx) => {
    const stats = conditionalAggregate(values, pairs, ctx);
    if (stats.numCount === 0) throw err('#DIV/0!', 'There are no numbers to average');
    return cleanSum(stats.sum, Number.isInteger(stats.sum)) / stats.numCount;
  },
});
define('MAXIFS', { min: 3, max: MANY, fn: ([values, ...pairs], ctx) => conditionalAggregate(values, pairs, ctx).max });
define('MINIFS', { min: 3, max: MANY, fn: ([values, ...pairs], ctx) => conditionalAggregate(values, pairs, ctx).min });

define('SUMPRODUCT', {
  min: 1,
  max: MANY,
  arrays: true,
  fn: (args, ctx) => {
    const ranges = args.map(matrix);
    for (const range of ranges) requireSameShape(range, ranges[0]);
    let maxR = 0;
    let maxC = 0;
    for (const range of ranges) {
      const bound = usedWindow(range, ctx.host);
      if (bound.rows > maxR) maxR = bound.rows;
      if (bound.cols > maxC) maxC = bound.cols;
    }
    let total = 0;
    let allInt = true;
    for (let r = 0; r < maxR; r += 1) {
      for (let c = 0; c < maxC; c += 1) {
        let product = 1;
        for (const range of ranges) {
          const value: Scalar = range.get(r, c);
          if (isError(value)) throw value;
          product *= typeof value === 'number' ? value : value === true ? 1 : 0;
        }
        total += product;
        if (allInt && !Number.isInteger(product)) allInt = false;
      }
    }
    return cleanSum(total, allInt);
  },
});

unary('ABS', Math.abs);
unary('SQRT', Math.sqrt);
unary('EXP', Math.exp);
unary('LN', x => (x > 0 ? Math.log(x) : NaN));
unary('LOG10', x => (x > 0 ? Math.log10(x) : NaN));
unary('SIGN', Math.sign);
unary('INT', Math.floor);
unary('SIN', Math.sin);
unary('COS', Math.cos);
unary('TAN', Math.tan);
unary('ASIN', Math.asin);
unary('ACOS', Math.acos);
unary('ATAN', Math.atan);
unary('DEGREES', x => (x * 180) / Math.PI);
unary('RADIANS', x => (x * Math.PI) / 180);
unary('EVEN', x => Math.sign(x) * Math.ceil(Math.abs(x) / 2) * 2);
unary('ODD', x => Math.sign(x || 1) * (Math.ceil((Math.abs(x) - 1) / 2) * 2 + 1));
unary('FACT', (x) => {
  if (x < 0 || x > 170) return NaN;
  let result = 1;
  for (let n = 2; n <= Math.floor(x); n += 1) result *= n;
  return result;
});

define('PI', { min: 0, max: 0, fn: () => Math.PI });
define('RAND', { min: 0, max: 0, fn: (_args, ctx) => ctx.host.random() });
define('RANDBETWEEN', {
  min: 2,
  max: 2,
  fn: ([low, high], ctx) => {
    const bottom = Math.ceil(num(low, ctx));
    const top = Math.floor(num(high, ctx));
    if (bottom > top) throw err('#NUM!', 'The first number must not be larger than the second');
    return bottom + Math.floor(ctx.host.random() * (top - bottom + 1));
  },
});
define('ATAN2', { min: 2, max: 2, fn: ([x, y], ctx) => Math.atan2(num(y, ctx), num(x, ctx)) });
define('LOG', {
  min: 1,
  max: 2,
  fn: ([x, base], ctx) => {
    const value = num(x, ctx);
    const b = base === undefined ? 10 : num(base, ctx);
    if (value <= 0 || b <= 0 || b === 1) throw err('#NUM!', 'Logarithms need positive numbers');
    return Math.log(value) / Math.log(b);
  },
});
define(['POWER', 'POW'], {
  min: 2,
  max: 2,
  fn: ([base, exponent], ctx) => {
    const result = num(base, ctx) ** num(exponent, ctx);
    if (!Number.isFinite(result)) throw err('#NUM!', 'The result is not a number that can be shown');
    return result;
  },
});
define('MOD', {
  min: 2,
  max: 2,
  fn: ([value, divisor], ctx) => {
    const d = num(divisor, ctx);
    if (d === 0) throw err('#DIV/0!', 'Division by zero');
    const n = num(value, ctx);
    return Number((n - d * Math.floor(n / d)).toPrecision(15));
  },
});
define('QUOTIENT', {
  min: 2,
  max: 2,
  fn: ([value, divisor], ctx) => {
    const d = num(divisor, ctx);
    if (d === 0) throw err('#DIV/0!', 'Division by zero');
    return Math.trunc(num(value, ctx) / d);
  },
});
define('ROUND', { min: 1, max: 2, fn: ([value, digits], ctx) => roundDigits(num(value, ctx), digits === undefined ? 0 : int(digits, ctx), 'half') });
define('ROUNDUP', { min: 1, max: 2, fn: ([value, digits], ctx) => roundDigits(num(value, ctx), digits === undefined ? 0 : int(digits, ctx), 'up') });
define('ROUNDDOWN', { min: 1, max: 2, fn: ([value, digits], ctx) => roundDigits(num(value, ctx), digits === undefined ? 0 : int(digits, ctx), 'down') });
define('TRUNC', { min: 1, max: 2, fn: ([value, digits], ctx) => roundDigits(num(value, ctx), digits === undefined ? 0 : int(digits, ctx), 'down') });
define('MROUND', {
  min: 2,
  max: 2,
  fn: ([value, multiple], ctx) => {
    const m = num(multiple, ctx);
    const n = num(value, ctx);
    if (m === 0) return 0;
    if (Math.sign(n) * Math.sign(m) < 0) throw err('#NUM!', 'Both numbers must have the same sign');
    return Number((Math.round(n / m) * m).toPrecision(15));
  },
});
define(['CEILING', 'CEILING.MATH'], {
  min: 1,
  max: 2,
  fn: ([value, multiple], ctx) => {
    const m = multiple === undefined ? 1 : Math.abs(num(multiple, ctx));
    if (m === 0) return 0;
    return Number((Math.ceil(Number((num(value, ctx) / m).toPrecision(15))) * m).toPrecision(15));
  },
});
define(['FLOOR', 'FLOOR.MATH'], {
  min: 1,
  max: 2,
  fn: ([value, multiple], ctx) => {
    const m = multiple === undefined ? 1 : Math.abs(num(multiple, ctx));
    if (m === 0) throw err('#DIV/0!', 'Division by zero');
    return Number((Math.floor(Number((num(value, ctx) / m).toPrecision(15))) * m).toPrecision(15));
  },
});
define('GCD', { min: 1, max: MANY, fn: args => numbers(args).reduce(gcd, 0) });
define('LCM', {
  min: 1,
  max: MANY,
  fn: args => numbers(args).reduce((a, b) => {
    const x = Math.abs(Math.trunc(a));
    const y = Math.abs(Math.trunc(b));
    return x === 0 || y === 0 ? 0 : (x * y) / gcd(x, y);
  }, 1),
});

// Loans and savings.
define('PMT', {
  min: 3,
  max: 5,
  fn: ([rate, periods, present, future, atStart], ctx) => {
    const r = num(rate, ctx);
    const n = num(periods, ctx);
    const pv = num(present, ctx);
    const fv = future === undefined ? 0 : num(future, ctx);
    const due = atStart !== undefined && num(atStart, ctx) !== 0 ? 1 : 0;
    if (n === 0) throw err('#NUM!', 'The number of payments cannot be zero');
    if (r === 0) return -(pv + fv) / n;
    const growth = (1 + r) ** n;
    return (-r * (pv * growth + fv)) / ((1 + r * due) * (growth - 1));
  },
});
define('FV', {
  min: 3,
  max: 5,
  fn: ([rate, periods, payment, present, atStart], ctx) => {
    const r = num(rate, ctx);
    const n = num(periods, ctx);
    const pmt = num(payment, ctx);
    const pv = present === undefined ? 0 : num(present, ctx);
    const due = atStart !== undefined && num(atStart, ctx) !== 0 ? 1 : 0;
    if (r === 0) return -(pv + pmt * n);
    const growth = (1 + r) ** n;
    return -(pv * growth + (pmt * (1 + r * due) * (growth - 1)) / r);
  },
});
define('PV', {
  min: 3,
  max: 5,
  fn: ([rate, periods, payment, future, atStart], ctx) => {
    const r = num(rate, ctx);
    const n = num(periods, ctx);
    const pmt = num(payment, ctx);
    const fv = future === undefined ? 0 : num(future, ctx);
    const due = atStart !== undefined && num(atStart, ctx) !== 0 ? 1 : 0;
    if (r === 0) return -(fv + pmt * n);
    const growth = (1 + r) ** n;
    return -(fv + (pmt * (1 + r * due) * (growth - 1)) / r) / growth;
  },
});
define('NPV', {
  min: 2,
  max: MANY,
  fn: ([rate, ...flows], ctx) => {
    const r = num(rate, ctx);
    return numbers(flows).reduce((total, flow, index) => total + flow / (1 + r) ** (index + 1), 0);
  },
});
