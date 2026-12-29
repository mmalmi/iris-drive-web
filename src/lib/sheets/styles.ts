/** Cell style types, validation and sanitization shared by the sheet model. */

/**
 * How a cell looks. As stored, 0 and "" switch a property off where the row
 * or column has it on; `Sheet.styleAt` gives the outcome without them.
 */
export interface CellStyle {
  /** Bold, italic, strikethrough, underline. */
  b?: 0 | 1;
  i?: 0 | 1;
  s?: 0 | 1;
  u?: 0 | 1;
  /** Text colour and fill colour, as #rrggbb. */
  c?: string;
  bg?: string;
  /** Alignment: left, centre, right. */
  a?: 'l' | 'c' | 'r' | '';
  /** Wrap long text onto more lines. */
  w?: 0 | 1;
  /** Number format pattern (see format.ts). */
  nf?: string;
  /** Font size in points; 10 when not set. */
  fs?: number;
  /** Vertical alignment: top, middle; bottom when not set. */
  va?: 't' | 'm' | 'b' | '';
  /**
   * Borders on the top, bottom, left and right side: a line kind and a
   * colour, as "s#000000" (see borders.ts). The line between two cells shows
   * when either of them has it.
   */
  bt?: string;
  bb?: string;
  bl?: string;
  br?: string;
}

/** A change to a style: a value sets a property, null clears it. */
export type StylePatch = { [K in keyof CellStyle]?: CellStyle[K] | null };

/** Every style property, for clearing them all. */
export const STYLE_PROPS: Array<keyof CellStyle> = ['b', 'i', 's', 'u', 'c', 'bg', 'a', 'w', 'nf', 'fs', 'va', 'bt', 'bb', 'bl', 'br'];
export const TEXT_PROPS = new Set<keyof CellStyle>(['c', 'bg', 'a', 'nf', 'va', 'bt', 'bb', 'bl', 'br']);
export type BorderSide = 'bt' | 'bb' | 'bl' | 'br';

export const EMPTY_STYLE: CellStyle = Object.freeze({});
const SAFE_HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SAFE_BORDER = /^[smkdo](?:#(?:[0-9a-f]{3}|[0-9a-f]{6}))?$/i;

export function isSafeHexColor(value: unknown): value is string {
  return typeof value === 'string' && SAFE_HEX_COLOR.test(value);
}

export function isSafeBorder(value: unknown): value is string {
  return typeof value === 'string' && SAFE_BORDER.test(value);
}

/** Keeps only known CellStyle properties with validated values. */
export function sanitizeCellStyle(raw: unknown): CellStyle {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: CellStyle = {};
  if (src.b === 1) out.b = 1;
  if (src.i === 1) out.i = 1;
  if (src.s === 1) out.s = 1;
  if (src.u === 1) out.u = 1;
  if (src.w === 1) out.w = 1;
  if (isSafeHexColor(src.c)) out.c = src.c;
  if (isSafeHexColor(src.bg)) out.bg = src.bg;
  if (src.a === 'l' || src.a === 'c' || src.a === 'r') out.a = src.a;
  if (src.va === 't' || src.va === 'm' || src.va === 'b') out.va = src.va;
  if (typeof src.fs === 'number' && Number.isFinite(src.fs) && src.fs >= 4 && src.fs <= 200) out.fs = src.fs;
  if (isSafeBorder(src.bt)) out.bt = src.bt;
  if (isSafeBorder(src.bb)) out.bb = src.bb;
  if (isSafeBorder(src.bl)) out.bl = src.bl;
  if (isSafeBorder(src.br)) out.br = src.br;
  if (typeof src.nf === 'string' && src.nf.length > 0 && src.nf.length <= 256) out.nf = src.nf;
  return out;
}

export function sanitizeStylePatch(patch: StylePatch): StylePatch {
  const out: StylePatch = {};
  for (const prop of STYLE_PROPS) {
    if (!Object.hasOwn(patch, prop)) continue;
    const value = patch[prop];
    if (value === null || value === 0 || value === '') {
      (out as Record<string, unknown>)[prop] = value;
      continue;
    }
    const checked = sanitizeCellStyle({ [prop]: value })[prop];
    if (checked !== undefined) (out as Record<string, unknown>)[prop] = checked;
  }
  return out;
}
