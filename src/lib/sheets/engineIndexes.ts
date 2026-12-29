/**
 * Spatial range-watcher indexing and per-recalculation lookup / conditional
 * aggregate caches used by Engine.
 */
import { rectContains, type Rect } from './address';
import type { GroupStats, RefSpec } from './formula';
import type { Book, Sheet } from './model';
import { resolveRef } from './refs';
import { SheetError, isError, textToNumber, type RangeMatrix, type Scalar } from './values';

export interface RangeGroup<F> {
  key: string;
  targetId: string;
  ref: RefSpec;
  homeSheet: Sheet;
  formulas: Set<F>;
  epoch: number;
  target: { sheet: Sheet; rect: Rect } | null;
  /** Wave stamp so each group triggers at most once per dirty-marking pass. */
  wave: number;
}

interface SheetRangeIndex<F> {
  epoch: number;
  /** Ranges spanning <= 16 rows, indexed by row. */
  rowBuckets: Map<number, RangeGroup<F>[]>;
  /** Ranges spanning 17..512 rows, indexed by row >> 6. */
  chunkBuckets: Map<number, RangeGroup<F>[]>;
  /** Ranges spanning > 512 rows (whole columns, large tables). */
  wide: RangeGroup<F>[];
  stale: number;
}

export function rangeGroupKey(targetId: string, ref: RefSpec): string {
  const b = ref.b;
  return `${targetId}|${ref.sheet === null ? '' : ref.sheet}|${ref.a.col ?? ''},${ref.a.row ?? ''}:${b ? `${b.col ?? ''},${b.row ?? ''}` : ''}`;
}

/** Deduplicates identical range watches and indexes them by row buckets for O(1) dirty propagation. */
export class RangeWatchIndex<F> {
  private readonly groups = new Map<string, Map<string, RangeGroup<F>>>();
  private readonly indexes = new Map<string, SheetRangeIndex<F>>();

  add(book: Book, epoch: number, targetId: string, ref: RefSpec, homeSheet: Sheet, formula: F): void {
    let sheetGroups = this.groups.get(targetId);
    if (!sheetGroups) this.groups.set(targetId, sheetGroups = new Map());
    const key = rangeGroupKey(targetId, ref);
    let group = sheetGroups.get(key);
    if (!group) {
      group = { key, targetId, ref, homeSheet, formulas: new Set(), epoch: -1, target: null, wave: 0 };
      sheetGroups.set(key, group);
      const index = this.indexes.get(targetId);
      if (index && index.epoch === epoch) this.insertGroup(book, epoch, index, group);
    }
    group.formulas.add(formula);
  }

  remove(targetId: string, ref: RefSpec, formula: F): void {
    const sheetGroups = this.groups.get(targetId);
    if (!sheetGroups) return;
    const key = rangeGroupKey(targetId, ref);
    const group = sheetGroups.get(key);
    if (!group) return;
    group.formulas.delete(formula);
    if (group.formulas.size === 0) {
      sheetGroups.delete(key);
      const index = this.indexes.get(targetId);
      if (index) index.stale += 1;
    }
  }

  invalidate(): void {
    this.indexes.clear();
  }

  collect(
    book: Book,
    epoch: number,
    wave: number,
    sheet: Sheet,
    row: number,
    col: number,
    isClean: (formula: F) => boolean,
    into: F[],
  ): void {
    const index = this.indexFor(book, epoch, sheet.id);
    if (!index) return;
    const check = (list: RangeGroup<F>[] | undefined) => {
      if (!list) return;
      for (let i = 0; i < list.length; i += 1) {
        const group = list[i];
        if (group.wave === wave || group.formulas.size === 0) continue;
        const target = group.target;
        if (target && rectContains(target.rect, row, col)) {
          group.wave = wave;
          for (const formula of group.formulas) {
            if (isClean(formula)) into.push(formula);
          }
        }
      }
    };
    check(index.rowBuckets.get(row));
    check(index.chunkBuckets.get(row >> 6));
    check(index.wide);
  }

  private resolveGroup(book: Book, epoch: number, group: RangeGroup<F>): { sheet: Sheet; rect: Rect } | null {
    if (group.epoch !== epoch) {
      const found = resolveRef(group.ref, book, group.homeSheet);
      group.target = found instanceof SheetError ? null : found;
      group.epoch = epoch;
    }
    return group.target;
  }

  private insertGroup(book: Book, epoch: number, index: SheetRangeIndex<F>, group: RangeGroup<F>): void {
    const target = this.resolveGroup(book, epoch, group);
    if (!target) return;
    const { r1, r2 } = target.rect;
    const span = r2 - r1 + 1;
    if (span <= 16) {
      for (let r = r1; r <= r2; r += 1) {
        let bucket = index.rowBuckets.get(r);
        if (!bucket) index.rowBuckets.set(r, bucket = []);
        bucket.push(group);
      }
    } else if (span <= 512) {
      for (let ch = r1 >> 6; ch <= r2 >> 6; ch += 1) {
        let bucket = index.chunkBuckets.get(ch);
        if (!bucket) index.chunkBuckets.set(ch, bucket = []);
        bucket.push(group);
      }
    } else {
      index.wide.push(group);
    }
  }

  private indexFor(book: Book, epoch: number, sheetId: string): SheetRangeIndex<F> | null {
    const sheetGroups = this.groups.get(sheetId);
    if (!sheetGroups || sheetGroups.size === 0) return null;
    let index = this.indexes.get(sheetId);
    if (!index || index.epoch !== epoch || index.stale > 128) {
      index = { epoch, rowBuckets: new Map(), chunkBuckets: new Map(), wide: [], stale: 0 };
      for (const group of sheetGroups.values()) {
        if (group.formulas.size > 0) this.insertGroup(book, epoch, index, group);
      }
      this.indexes.set(sheetId, index);
    }
    return index;
  }
}

interface LookupIndex {
  first: Map<string | number | boolean, number>;
  last: Map<string | number | boolean, number>;
}

const EMPTY_STATS: GroupStats = Object.freeze({ count: 0, sum: 0, numCount: 0, min: 0, max: 0, error: null });

export interface QueryCacheHost {
  book: Book;
  usedRect(sheet: Sheet): Rect | null;
  valueAt(sheet: Sheet, row: number, col: number): Scalar;
  overlapsVisiting(sheetId: string, r1: number, c1: number, r2: number, c2: number): boolean;
  hasCycle(): boolean;
}

/** Lazy hash indexes for repeated exact-match lookups and single-criterion aggregates. */
export class EngineQueryCache {
  private readonly lookupHits = new Map<string, number>();
  private readonly lookupIndexes = new Map<string, LookupIndex>();
  private readonly condHits = new Map<string, number>();
  private readonly condIndexes = new Map<string, Map<string | number | boolean, GroupStats>>();

  clear(): void {
    if (this.lookupHits.size > 0) this.lookupHits.clear();
    if (this.lookupIndexes.size > 0) this.lookupIndexes.clear();
    if (this.condHits.size > 0) this.condHits.clear();
    if (this.condIndexes.size > 0) this.condIndexes.clear();
  }

  findExact(
    host: QueryCacheHost,
    sheetId: string,
    top: number,
    left: number,
    length: number,
    vertical: boolean,
    key: Scalar,
    backwards: boolean,
  ): number | undefined {
    if (key === null || isError(key)) return -1;
    if (typeof key === 'number' && Number.isNaN(key)) return -1;
    const sheet = host.book.sheet(sheetId);
    const used = host.usedRect(sheet);
    if (!used) return -1;
    const limit = vertical
      ? Math.max(0, Math.min(length, used.r2 - top + 1))
      : Math.max(0, Math.min(length, used.c2 - left + 1));
    if (limit === 0) return -1;
    const r2 = vertical ? top + limit - 1 : top;
    const c2 = vertical ? left : left + limit - 1;
    if (host.overlapsVisiting(sheetId, top, left, r2, c2)) return undefined;
    const sliceKey = `${sheetId}|${vertical ? 'v' : 'h'}|${top}|${left}|${limit}`;
    let index = this.lookupIndexes.get(sliceKey);
    if (!index) {
      const hits = this.lookupHits.get(sliceKey) ?? 0;
      if (hits === 0) {
        this.lookupHits.set(sliceKey, 1);
        return undefined;
      }
      const first = new Map<string | number | boolean, number>();
      const last = new Map<string | number | boolean, number>();
      for (let i = 0; i < limit; i += 1) {
        const value = vertical ? host.valueAt(sheet, top + i, left) : host.valueAt(sheet, top, left + i);
        if (value === null || isError(value)) continue;
        const norm = typeof value === 'string' ? value.toLowerCase() : value;
        if (!first.has(norm)) first.set(norm, i);
        last.set(norm, i);
      }
      index = { first, last };
      if (!host.hasCycle()) this.lookupIndexes.set(sliceKey, index);
    }
    const normKey = typeof key === 'string' ? key.toLowerCase() : key;
    return (backwards ? index.last : index.first).get(normKey) ?? -1;
  }

  conditionalStats(
    host: QueryCacheHost,
    criteria: RangeMatrix,
    values: RangeMatrix | null,
    key: Scalar,
  ): GroupStats | undefined {
    const critSheet = host.book.sheet(criteria.sheetId);
    const valSheet = values ? host.book.sheet(values.sheetId) : null;
    const critUsed = host.usedRect(critSheet);
    const valUsed = valSheet ? host.usedRect(valSheet) : null;
    let maxR: number;
    let maxC: number;
    if (values) {
      if (!valUsed) return EMPTY_STATS;
      maxR = Math.max(0, Math.min(criteria.rows, values.rows, valUsed.r2 - values.top + 1));
      maxC = Math.max(0, Math.min(criteria.cols, values.cols, valUsed.c2 - values.left + 1));
      if (maxR === 0 || maxC === 0) return EMPTY_STATS;
    } else {
      maxR = critUsed ? Math.max(0, Math.min(criteria.rows, critUsed.r2 - criteria.top + 1)) : 0;
      maxC = critUsed ? Math.max(0, Math.min(criteria.cols, critUsed.c2 - criteria.left + 1)) : 0;
    }
    if (maxR * maxC < 16) return undefined;
    if (host.overlapsVisiting(criteria.sheetId, criteria.top, criteria.left, criteria.top + maxR - 1, criteria.left + maxC - 1)) return undefined;
    if (values && host.overlapsVisiting(values.sheetId, values.top, values.left, values.top + maxR - 1, values.left + maxC - 1)) return undefined;

    const cacheKey = values
      ? `${criteria.sheetId}:${criteria.top},${criteria.left},${criteria.rows},${criteria.cols}|${values.sheetId}:${values.top},${values.left},${maxR},${maxC}`
      : `${criteria.sheetId}:${criteria.top},${criteria.left},${criteria.rows},${criteria.cols}|`;
    let groups = this.condIndexes.get(cacheKey);
    if (!groups) {
      const hits = this.condHits.get(cacheKey) ?? 0;
      if (hits === 0) {
        this.condHits.set(cacheKey, 1);
        return undefined;
      }
      groups = new Map<string | number | boolean, GroupStats>();
      const add = (bucket: string | number | boolean, val: Scalar) => {
        let entry = groups!.get(bucket);
        if (!entry) {
          entry = { count: 0, sum: 0, numCount: 0, min: Infinity, max: -Infinity, error: null };
          groups!.set(bucket, entry);
        }
        entry.count += 1;
        if (values) {
          if (isError(val)) {
            if (!entry.error) entry.error = val;
          } else if (typeof val === 'number') {
            entry.numCount += 1;
            entry.sum += val;
            if (val < entry.min) entry.min = val;
            if (val > entry.max) entry.max = val;
          }
        }
      };
      for (let r = 0; r < maxR; r += 1) {
        for (let c = 0; c < maxC; c += 1) {
          const critVal = host.valueAt(critSheet, criteria.top + r, criteria.left + c);
          if (isError(critVal)) continue;
          const val = valSheet && values ? host.valueAt(valSheet, values.top + r, values.left + c) : null;
          if (critVal === null || critVal === '') {
            add('', val);
          } else if (typeof critVal === 'string') {
            add(critVal.toLowerCase(), val);
            const asNum = textToNumber(critVal);
            if (asNum !== null) add(asNum, val);
          } else {
            add(critVal, val);
          }
        }
      }
      if (!values) {
        const outOfBounds = criteria.rows * criteria.cols - maxR * maxC;
        if (outOfBounds > 0) {
          const empty = groups.get('');
          if (empty) empty.count += outOfBounds;
          else groups.set('', { count: outOfBounds, sum: 0, numCount: 0, min: 0, max: 0, error: null });
        }
      }
      for (const entry of groups.values()) {
        if (entry.numCount === 0) {
          entry.min = 0;
          entry.max = 0;
        }
      }
      if (!host.hasCycle()) this.condIndexes.set(cacheKey, groups);
    }
    if (isError(key)) return EMPTY_STATS;
    const normKey: string | number | boolean = key === null || key === '' ? '' : typeof key === 'string' ? key.toLowerCase() : key;
    return groups.get(normKey) ?? EMPTY_STATS;
  }
}
