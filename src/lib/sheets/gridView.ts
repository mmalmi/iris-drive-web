/** What the grid component needs worked out before it can draw: sizes and colours. */
import type { Engine } from './engine';
import type { Rect } from './address';
import { AxisLayout, HEADER_HEIGHT, headerWidthFor, rectOnScreen, type Viewport } from './layout';
import { DEFAULT_ROW_HEIGHT, type CellStyle, type Sheet } from './model';
import { CELL_PAD_X, fontOf, heightForText, lineHeightOf, textWidth } from './cellText';
import type { GridTheme } from './render';

export interface GridLayout {
  rows: AxisLayout;
  cols: AxisLayout;
  headerWidth: number;
}

export interface SizeOverride {
  axis: 'row' | 'col';
  index: number;
  size: number;
}

interface TallCell {
  row: number;
  col: number;
  mergeC2: number;
  wraps: boolean;
  style: CellStyle;
}

interface LayoutCache {
  axisVersion: number;
  propVersion: number;
  styleVersion: number;
  cellVersion: number;
  multilineVersion: number;
  engineComputed: number;
  localeTag: string;
  hasAutoHeight: boolean;
  hiddenRows: ReadonlySet<number>;
  hiddenCols: ReadonlySet<number>;
  hiddenRowCount: number;
  hiddenColCount: number;
  /** Widths after hidden cols are zeroed, without drag override. */
  baseWidths: Float64Array;
  /** Heights from default + row font sizes + manual heights (no cell wrapping), before hidden rows are zeroed. */
  plainHeights: Float64Array;
  /** Final base heights with cell wrapping and hidden rows applied, without drag override. */
  baseHeights: Float64Array;
  colsAxis: AxisLayout;
  rowsAxis: AxisLayout;
  headerWidth: number;
  tallCells: TallCell[];
  wrappedCols: Set<number>;
}

const layoutCache = new WeakMap<Sheet, LayoutCache>();

function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

/**
 * Row and column positions for a sheet. A row without a set height grows to
 * show wrapped text. `override` is a size being dragged, not stored yet.
 */
export function buildLayout(
  sheet: Sheet,
  engine: Engine,
  override: SizeOverride | null,
  hidden: { rows: ReadonlySet<number>; cols: ReadonlySet<number> },
): GridLayout {
  const colCount = sheet.cols.length;
  const rowCount = sheet.rows.length;
  const hasAutoHeight = sheet.hasAutoHeightStyles();
  const multiline = hasAutoHeight ? null : sheet.getMultilineCells();
  const hasCellAutoHeight = hasAutoHeight || (multiline !== null && multiline.size > 0);
  const localeTag = engine.locale.tag;

  let cached = layoutCache.get(sheet);
  if (
    cached === undefined
    || cached.axisVersion !== sheet.axisVersion
    || cached.propVersion !== sheet.propVersion
    || cached.styleVersion !== sheet.styleVersion
    || cached.multilineVersion !== sheet.multilineVersion
    || cached.hasAutoHeight !== hasAutoHeight
    || (hasCellAutoHeight && (cached.cellVersion !== sheet.cellVersion || cached.engineComputed !== engine.computed || cached.localeTag !== localeTag))
    || cached.hiddenRowCount !== hidden.rows.size
    || cached.hiddenColCount !== hidden.cols.size
    || !sameSet(cached.hiddenRows, hidden.rows)
    || !sameSet(cached.hiddenCols, hidden.cols)
  ) {
    const sizes = sheet.propSizes();
    const baseWidths = new Float64Array(colCount);
    const colIds = sheet.cols.ids;
    for (let col = 0; col < colCount; col += 1) {
      baseWidths[col] = sizes.widths.get(colIds[col]) ?? 100;
    }

    const plainHeights = new Float64Array(rowCount).fill(DEFAULT_ROW_HEIGHT);
    const tallCells: TallCell[] = [];
    const wrappedCols = new Set<number>();

    if (hasAutoHeight) {
      // A larger font on a whole row makes the row taller, also where it is empty.
      for (const [key, style] of sheet.styles.entries()) {
        if (!style.fs || !key.endsWith(':')) continue;
        const row = sheet.rows.indexOf(key.slice(0, -1));
        const needed = heightForText('X', style, 100);
        if (row >= 0 && needed > plainHeights[row]) plainHeights[row] = needed;
      }
    }

    const baseHeights = new Float64Array(plainHeights);
    const measureCell = (key: string, raw: unknown) => {
      const at = key.indexOf(':');
      const row = sheet.rows.indexOf(key.slice(0, at));
      const col = sheet.cols.indexOf(key.slice(at + 1));
      if (row < 0 || col < 0 || hidden.rows.has(row) || hidden.cols.has(col)) return;
      const style = sheet.styleAt(row, col);
      if (!style.w && !style.fs && !(typeof raw === 'string' && raw.includes('\n'))) return;
      // A block merged over several rows has their room already; one merged across columns has their width.
      const merge = sheet.mergeAt(row, col);
      if (merge && merge.r2 > merge.r1) return;
      const mergeC2 = merge ? merge.c2 : col;
      let width = baseWidths[col];
      if (merge) for (let other = merge.c1 + 1; other <= merge.c2; other += 1) width += baseWidths[other];
      const wraps = Boolean(style.w);
      tallCells.push({ row, col, mergeC2, wraps, style });
      if (wraps) {
        for (let c = col; c <= mergeC2; c += 1) wrappedCols.add(c);
      }
      const needed = heightForText(engine.textAt(sheet, row, col), style, width);
      if (needed > baseHeights[row]) baseHeights[row] = needed;
    };

    if (hasAutoHeight) {
      for (const [key, raw] of sheet.cells.entries()) measureCell(key, raw);
    } else if (multiline && multiline.size > 0) {
      for (const key of multiline) {
        const raw = sheet.cells.get(key);
        if (raw !== undefined) measureCell(key, raw);
      }
    }

    for (const [rowId, height] of sizes.heights) {
      const row = sheet.rows.indexOf(rowId);
      if (row >= 0) {
        plainHeights[row] = height;
        baseHeights[row] = height;
      }
    }

    // Hidden rows and columns take no room at all.
    for (const row of hidden.rows) if (row < rowCount) baseHeights[row] = 0;
    for (const col of hidden.cols) if (col < colCount) baseWidths[col] = 0;

    cached = {
      axisVersion: sheet.axisVersion,
      propVersion: sheet.propVersion,
      styleVersion: sheet.styleVersion,
      cellVersion: sheet.cellVersion,
      multilineVersion: sheet.multilineVersion,
      engineComputed: engine.computed,
      localeTag,
      hasAutoHeight,
      hiddenRows: hidden.rows,
      hiddenCols: hidden.cols,
      hiddenRowCount: hidden.rows.size,
      hiddenColCount: hidden.cols.size,
      baseWidths,
      plainHeights,
      baseHeights,
      colsAxis: new AxisLayout(baseWidths),
      rowsAxis: new AxisLayout(baseHeights),
      headerWidth: headerWidthFor(rowCount),
      tallCells,
      wrappedCols,
    };
    layoutCache.set(sheet, cached);
  }

  if (!override) {
    return { rows: cached.rowsAxis, cols: cached.colsAxis, headerWidth: cached.headerWidth };
  }

  if (override.axis === 'row') {
    if (override.index >= rowCount) {
      return { rows: cached.rowsAxis, cols: cached.colsAxis, headerWidth: cached.headerWidth };
    }
    const heights = new Float64Array(cached.baseHeights);
    if (!hidden.rows.has(override.index)) heights[override.index] = override.size;
    return { rows: new AxisLayout(heights), cols: cached.colsAxis, headerWidth: cached.headerWidth };
  }

  // Column resize override
  if (override.index >= colCount) {
    return { rows: cached.rowsAxis, cols: cached.colsAxis, headerWidth: cached.headerWidth };
  }
  const widths = new Float64Array(cached.baseWidths);
  if (!hidden.cols.has(override.index)) widths[override.index] = override.size;
  const colsAxis = new AxisLayout(widths);
  if (!cached.wrappedCols.has(override.index)) {
    return { rows: cached.rowsAxis, cols: colsAxis, headerWidth: cached.headerWidth };
  }
  // Only re-measure rows that contain a wrapped cell spanning the resized column.
  const affectedRows = new Set<number>();
  for (const cell of cached.tallCells) {
    if (cell.wraps && override.index >= cell.col && override.index <= cell.mergeC2) affectedRows.add(cell.row);
  }
  const heights = new Float64Array(cached.baseHeights);
  const sizes = sheet.propSizes();
  for (const row of affectedRows) {
    const manual = sizes.heights.get(sheet.rows.ids[row]);
    if (manual !== undefined) continue;
    heights[row] = cached.plainHeights[row];
  }
  for (const cell of cached.tallCells) {
    if (!affectedRows.has(cell.row)) continue;
    if (sizes.heights.has(sheet.rows.ids[cell.row])) continue;
    let width = widths[cell.col];
    for (let c = cell.col + 1; c <= cell.mergeC2; c += 1) width += widths[c];
    const needed = heightForText(engine.textAt(sheet, cell.row, cell.col), cell.style, width);
    if (needed > heights[cell.row]) heights[cell.row] = needed;
  }
  for (const row of hidden.rows) if (row < rowCount) heights[row] = 0;
  return { rows: new AxisLayout(heights), cols: colsAxis, headerWidth: cached.headerWidth };
}

/** The grid's colours, taken from the app's theme where `element` sits. */
export function readTheme(element: Element): GridTheme {
  const styles = getComputedStyle(element);
  const token = (name: string, alpha = 1) => {
    const value = styles.getPropertyValue(name).trim() || '128 128 128';
    return alpha === 1 ? `rgb(${value})` : `rgb(${value} / ${alpha})`;
  };
  const dark = typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches;
  return {
    sheet: dark ? token('--surface-0') : '#ffffff',
    text: token('--text-1'),
    mutedText: token('--text-2'),
    gridLine: dark ? token('--surface-2') : '#e4e4e4',
    header: token('--surface-1'),
    headerLine: dark ? token('--surface-3', 0.7) : token('--surface-3', 0.55),
    headerActive: 'rgb(145 109 254 / 0.22)',
    accent: '#916dfe',
    accentSoft: 'rgb(145 109 254 / 0.13)',
    frozenLine: token('--surface-3'),
    error: dark ? '#ff7b72' : '#c5221f',
    link: dark ? '#8ab4f8' : '#1155cc',
  };
}

export interface EditorBox {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  style: CellStyle;
}

/**
 * Where the box for typing sits. With `text` it is shown over its cell (or
 * merged block) and grows with what is typed; without, it waits unseen at the
 * cell, which is where an input method shows its suggestions. `room` is the
 * height not covered by an on-screen keyboard.
 */
export function placeEditor(view: Viewport, cell: Rect, style: CellStyle, text: string | null, room = view.height): EditorBox | null {
  if (cell.r1 >= view.rows.count || cell.c1 >= view.cols.count) return null;
  const box = rectOnScreen(view, cell);
  const height = Math.min(view.height, room);
  if (text === null) {
    return {
      x: Math.max(0, Math.min(box.x, view.width - 4)),
      y: Math.max(0, Math.min(box.y, height - 4)),
      width: 1,
      height: 1,
      visible: false,
      style,
    };
  }
  const font = fontOf(style);
  const lineHeight = lineHeightOf(style);
  const lines = text.split('\n');
  const widest = Math.max(...lines.map(line => textWidth(line, font)));
  const left = Math.max(view.headerWidth, Math.min(box.x, view.width - 60));
  // Kept in view, without leaving a cell that is in view.
  const top = Math.max(HEADER_HEIGHT, Math.min(box.y, height - Math.max(24, box.height + 1)));
  const space = Math.max(60, view.width - left - 4);
  const wanted = Math.max(box.width + 1, widest + CELL_PAD_X * 2 + 12);
  // Text wider than the room left wraps, and the box grows downwards.
  const wrapped = wanted > space
    ? lines.reduce((count, line) => count + Math.max(1, Math.ceil((textWidth(line, font) + 4) / (space - CELL_PAD_X * 2))), 0)
    : lines.length;
  return {
    x: left - 1,
    y: top - 1,
    width: Math.min(wanted, space),
    height: Math.min(Math.max(box.height + 1, wrapped * lineHeight + 7), Math.max(40, height - top)),
    visible: true,
    style,
  };
}

/** The CSS of the box for typing: where it is, and its text drawn as the cell draws it. */
export function editorCss(box: EditorBox | null): string {
  const style: CellStyle = box?.style ?? {};
  const align = style.a === 'r' ? 'right' : style.a === 'c' ? 'center' : 'left';
  return `left: ${box?.x ?? 0}px; top: ${box?.y ?? 0}px; width: ${box?.visible ? box.width : 1}px; height: ${box?.visible ? box.height : 1}px; `
    + `font: ${fontOf(style)}; color: ${style.c || 'inherit'}; text-align: ${align}; line-height: ${lineHeightOf(style)}px`;
}
