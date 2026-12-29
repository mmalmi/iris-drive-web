/** XML parsing and streaming worksheet reader for .xlsx files. */
import { MAX_COLS, MAX_ROWS, type CellStyle } from './model';
import type { ImportedSheet } from './xlsx';

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const XML_TAG_RE = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<![A-Z][^>]*>/g;
const XML_ATTR_RE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[code.toLowerCase()] ?? whole;
  });
}

function localName(raw: string): string {
  const colon = raw.indexOf(':');
  return colon < 0 ? raw : raw.slice(colon + 1);
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!raw) return attrs;
  XML_ATTR_RE.lastIndex = 0;
  for (let attr = XML_ATTR_RE.exec(raw); attr; attr = XML_ATTR_RE.exec(raw)) {
    const rawVal = attr[2] ?? attr[3] ?? '';
    const value = rawVal.includes('&') ? decodeEntities(rawVal) : rawVal;
    const key = attr[1];
    attrs[key] = value;
    const colon = key.indexOf(':');
    if (colon >= 0) {
      const local = key.slice(colon + 1);
      if (!(local in attrs)) attrs[local] = value;
    }
  }
  return attrs;
}

/** A small reader for the XML in Office files: elements, attributes and text. Prefixes are dropped from names. */
export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tag = new RegExp(XML_TAG_RE.source, 'g');
  let last = 0;
  for (let match = tag.exec(source); match; match = tag.exec(source)) {
    const top = stack[stack.length - 1];
    if (match.index > last) {
      const chunk = source.slice(last, match.index);
      top.text += chunk.includes('&') ? decodeEntities(chunk) : chunk;
    }
    last = tag.lastIndex;
    if (match[5] !== undefined) {
      top.text += match[5];
      continue;
    }
    if (!match[2]) continue;
    const name = localName(match[2]);
    if (match[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node: XmlNode = { name, attrs: parseAttrs(match[3]), children: [], text: '' };
    top.children.push(node);
    if (!match[4]) stack.push(node);
  }
  return root;
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find(entry => entry.name === name);
}

export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter(entry => entry.name === name) : [];
}

/** All the text inside a node, as in a rich text run. */
export function textOf(node: XmlNode | undefined): string {
  if (!node) return '';
  if (node.name === 't') return node.text;
  return node.children.filter(entry => entry.name !== 'rPh').map(textOf).join('');
}

export function readRef(ref: string): { row: number; col: number } | null {
  const len = ref.length;
  let i = 0;
  if (i < len && ref.charCodeAt(i) === 36) i += 1;
  let col = 0;
  let letters = 0;
  while (i < len) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) col = col * 26 + (c - 64);
    else if (c >= 97 && c <= 122) col = col * 26 + (c - 96);
    else break;
    letters += 1;
    i += 1;
  }
  if (letters === 0 || letters > 3) return null;
  if (i < len && ref.charCodeAt(i) === 36) i += 1;
  if (i >= len) return null;
  let row = 0;
  while (i < len) {
    const c = ref.charCodeAt(i);
    if (c < 48 || c > 57) return null;
    row = row * 10 + (c - 48);
    i += 1;
  }
  return { row: row - 1, col: col - 1 };
}

function findTagEnd(source: string, from: number): number {
  let quote = 0;
  for (let i = from; i < source.length; i += 1) {
    const c = source.charCodeAt(i);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 62) {
      return i;
    } else if (c === 34 || c === 39) {
      quote = c;
    }
  }
  return -1;
}

/** Streams a worksheet XML directly into an ImportedSheet without building a full XML node tree. */
export function readWorksheetXml(
  source: string,
  name: string,
  styles: CellStyle[],
  shared: string[],
  shiftFormula: (formula: string, rows: number, cols: number) => string,
): ImportedSheet | null {
  let hasWorksheet = false;
  const sheet: ImportedSheet = {
    name,
    rows: 0,
    cols: 0,
    cells: new Map(),
    widths: new Map(),
    heights: new Map(),
    hiddenRows: [],
    hiddenCols: [],
    merges: [],
    freezeRows: 0,
    freezeCols: 0,
  };
  const shares = new Map<string, { formula: string; row: number; col: number }>();
  const arrayResults: Array<{ row: number; col: number; r2: number; c2: number }> = [];
  const styleNonEmpty = styles.map(s => Object.keys(s).length > 0);

  let inCols = false;
  let inSheetData = false;
  let inMergeCells = false;
  let inSheetView = false;
  let inRow = false;
  let rowIndex = 0;
  let nextRow = 0;
  let nextCol = 0;
  let inCell = false;
  let cellRef: string | undefined;
  let cellStyleIdx = 0;
  let cellType = 'n';
  let cellHasCm = false;
  let cellHasFormula = false;
  let formulaType: string | undefined;
  let formulaSi: string | undefined;
  let formulaRef: string | undefined;
  let formulaText = '';
  let valText: string | undefined;
  let inlineText = '';
  let inFormula = false;
  let inVal = false;
  let inInline = false;
  let inInlineT = false;
  let rPhDepth = 0;

  const flushCell = () => {
    inCell = false;
    const place = cellRef ? readRef(cellRef) : { row: rowIndex, col: nextCol };
    if (!place || place.row < 0 || place.row >= MAX_ROWS || place.col < 0 || place.col >= MAX_COLS) return;
    nextCol = place.col + 1;
    const out: { value?: number | string | boolean; formula?: string; style?: CellStyle } = {};
    if (styleNonEmpty[cellStyleIdx]) out.style = styles[cellStyleIdx];
    if (cellHasFormula) {
      let formula = formulaText.trim();
      if (formulaType === 'shared' && formulaSi !== undefined) {
        const master = shares.get(formulaSi);
        if (formula) shares.set(formulaSi, { formula, row: place.row, col: place.col });
        else if (master) formula = shiftFormula(master.formula, place.row - master.row, place.col - master.col);
      }
      if (formula) out.formula = formula.includes('_xl') ? formula.replace(/_xlfn\.|_xlws\./g, '') : formula;
      if (formula && formulaType === 'array') {
        if (!cellHasCm) out.formula = `ARRAYFORMULA(${out.formula})`;
        if (formulaRef) {
          const colon = formulaRef.indexOf(':');
          const end = colon >= 0 ? readRef(formulaRef.slice(colon + 1)) : null;
          if (end) arrayResults.push({ row: place.row, col: place.col, r2: end.row, c2: end.col });
        }
      }
    }
    if (!out.formula) {
      if (cellType === 's') out.value = shared[Number(valText)] ?? '';
      else if (cellType === 'inlineStr') out.value = inlineText;
      else if (cellType === 'b') out.value = valText === '1';
      else if (cellType === 'str' || cellType === 'e') out.value = valText ?? '';
      else if (cellType === 'd' && valText) out.value = valText;
      else if (valText !== undefined && valText !== '') out.value = Number(valText);
    }
    if (out.value === undefined && !out.formula && !out.style) return;
    sheet.cells.set(`${place.row}:${place.col}`, out);
    if (place.col + 1 > sheet.cols) sheet.cols = place.col + 1;
    if (place.row + 1 > sheet.rows) sheet.rows = place.row + 1;
  };

  const len = source.length;
  let pos = 0;
  while (pos < len) {
    const lt = source.indexOf('<', pos);
    if (lt < 0) break;
    if (lt > pos && (inFormula || inVal || (inInlineT && rPhDepth === 0))) {
      const chunk = source.slice(pos, lt);
      const decoded = chunk.includes('&') ? decodeEntities(chunk) : chunk;
      if (inFormula) formulaText += decoded;
      else if (inVal) valText = (valText ?? '') + decoded;
      else inlineText += decoded;
    }
    const nextCode = source.charCodeAt(lt + 1);
    if (nextCode === 33) {
      if (source.startsWith('<!--', lt)) {
        const end = source.indexOf('-->', lt + 4);
        pos = end < 0 ? len : end + 3;
      } else if (source.startsWith('<![CDATA[', lt)) {
        const end = source.indexOf(']]>', lt + 9);
        const body = source.slice(lt + 9, end < 0 ? len : end);
        if (inFormula) formulaText += body;
        else if (inVal) valText = (valText ?? '') + body;
        else if (inInlineT && rPhDepth === 0) inlineText += body;
        pos = end < 0 ? len : end + 3;
      } else {
        const end = source.indexOf('>', lt + 2);
        pos = end < 0 ? len : end + 1;
      }
      continue;
    }
    if (nextCode === 63) {
      const end = source.indexOf('?>', lt + 2);
      pos = end < 0 ? len : end + 2;
      continue;
    }
    const gt = findTagEnd(source, lt + 1);
    if (gt < 0) break;
    pos = gt + 1;
    const closing = nextCode === 47;
    const selfClosing = !closing && source.charCodeAt(gt - 1) === 47;
    const nameStart = closing ? lt + 2 : lt + 1;
    let nameEnd = nameStart;
    const limit = selfClosing ? gt - 1 : gt;
    while (nameEnd < limit && source.charCodeAt(nameEnd) > 32) nameEnd += 1;
    const tagName = localName(source.slice(nameStart, nameEnd));

    if (closing) {
      if (tagName === 'c' && inCell) flushCell();
      else if (tagName === 'f') inFormula = false;
      else if (tagName === 'v') inVal = false;
      else if (tagName === 't' && inInline) inInlineT = false;
      else if (tagName === 'rPh' && rPhDepth > 0) rPhDepth -= 1;
      else if (tagName === 'is') { inInline = false; inInlineT = false; rPhDepth = 0; }
      else if (tagName === 'row') inRow = false;
      else if (tagName === 'sheetData') inSheetData = false;
      else if (tagName === 'cols') inCols = false;
      else if (tagName === 'mergeCells') inMergeCells = false;
      else if (tagName === 'sheetView') inSheetView = false;
      continue;
    }

    if (tagName === 'v' && inCell) {
      valText = '';
      if (!selfClosing) inVal = true;
    } else if (tagName === 't' && inInline) {
      if (!selfClosing) inInlineT = true;
    } else if (tagName === 'c' && inRow) {
      const attrs = nameEnd < limit ? parseAttrs(source.slice(nameEnd, limit)) : {};
      cellRef = attrs.r;
      cellStyleIdx = attrs.s ? Number(attrs.s) : 0;
      cellType = attrs.t ?? 'n';
      cellHasCm = attrs.cm !== undefined;
      cellHasFormula = false;
      formulaType = undefined;
      formulaSi = undefined;
      formulaRef = undefined;
      formulaText = '';
      valText = undefined;
      inlineText = '';
      inFormula = false;
      inVal = false;
      inInline = false;
      inInlineT = false;
      rPhDepth = 0;
      if (selfClosing) flushCell();
      else inCell = true;
    } else if (tagName === 'f' && inCell) {
      const attrs = nameEnd < limit ? parseAttrs(source.slice(nameEnd, limit)) : {};
      cellHasFormula = true;
      formulaType = attrs.t;
      formulaSi = attrs.si;
      formulaRef = attrs.ref;
      formulaText = '';
      if (!selfClosing) inFormula = true;
    } else if (tagName === 'is' && inCell) {
      if (!selfClosing) {
        inInline = true;
        rPhDepth = 0;
      }
    } else if (tagName === 'rPh' && inInline) {
      if (!selfClosing) rPhDepth += 1;
    } else if (tagName === 'row' && inSheetData) {
      const attrs = nameEnd < limit ? parseAttrs(source.slice(nameEnd, limit)) : {};
      const idx = attrs.r ? Number(attrs.r) - 1 : nextRow;
      if (Number.isInteger(idx) && idx >= 0 && idx < MAX_ROWS) {
        rowIndex = idx;
        nextRow = idx + 1;
        nextCol = 0;
        if (idx + 1 > sheet.rows) sheet.rows = idx + 1;
        if (attrs.ht && (attrs.customHeight === '1' || attrs.customHeight === 'true')) {
          const height = Math.round(Number(attrs.ht) / 0.75);
          if (Number.isFinite(height) && height > 0) sheet.heights.set(idx, height);
        }
        if (attrs.hidden === '1' || attrs.hidden === 'true') sheet.hiddenRows.push(idx);
        if (!selfClosing) inRow = true;
      }
    } else if (tagName === 'sheetData') {
      if (!selfClosing) inSheetData = true;
    } else if (tagName === 'col' && inCols) {
      const attrs = nameEnd < limit ? parseAttrs(source.slice(nameEnd, limit)) : {};
      const from = Number(attrs.min) - 1;
      if (Number.isInteger(from) && from >= 0 && from < MAX_COLS) {
        const to = Math.min(Number(attrs.max) - 1, from + 500, MAX_COLS - 1);
        const width = attrs.width && attrs.customWidth !== '0' ? Math.round(Number(attrs.width) * 7 + 5) : NaN;
        const hidden = attrs.hidden === '1' || attrs.hidden === 'true';
        for (let index = from; index <= to; index += 1) {
          if (Number.isFinite(width) && width > 0) sheet.widths.set(index, width);
          if (hidden) sheet.hiddenCols.push(index);
        }
      }
    } else if (tagName === 'cols') {
      if (!selfClosing) inCols = true;
    } else if (tagName === 'mergeCell' && inMergeCells) {
      const attrs = nameEnd < limit ? parseAttrs(source.slice(nameEnd, limit)) : {};
      const ref = attrs.ref ?? '';
      const colon = ref.indexOf(':');
      if (colon > 0) {
        const a = readRef(ref.slice(0, colon));
        const b = readRef(ref.slice(colon + 1));
        if (a && b) sheet.merges.push({ r1: a.row, c1: a.col, r2: b.row, c2: b.col });
      }
    } else if (tagName === 'mergeCells') {
      if (!selfClosing) inMergeCells = true;
    } else if (tagName === 'pane' && inSheetView) {
      const attrs = nameEnd < limit ? parseAttrs(source.slice(nameEnd, limit)) : {};
      if (attrs.state === 'frozen' || attrs.state === 'frozenSplit') {
        sheet.freezeRows = Math.max(0, Math.floor(Number(attrs.ySplit ?? 0)));
        sheet.freezeCols = Math.max(0, Math.floor(Number(attrs.xSplit ?? 0)));
      }
    } else if (tagName === 'sheetView') {
      if (!selfClosing) inSheetView = true;
    } else if (tagName === 'worksheet') {
      hasWorksheet = true;
    }
  }
  if (!hasWorksheet) return null;

  for (const area of arrayResults) {
    const span = (area.r2 - area.row + 1) * (area.c2 - area.col + 1);
    if (span <= sheet.cells.size * 2) {
      for (let row = area.row; row <= area.r2; row += 1) {
        for (let col = area.col; col <= area.c2; col += 1) {
          if (row === area.row && col === area.col) continue;
          const key = `${row}:${col}`;
          const cell = sheet.cells.get(key);
          if (!cell || cell.formula) continue;
          delete cell.value;
          if (!cell.style) sheet.cells.delete(key);
        }
      }
    } else {
      for (const [key, cell] of sheet.cells) {
        const colon = key.indexOf(':');
        const row = Number(key.slice(0, colon));
        const col = Number(key.slice(colon + 1));
        if ((row === area.row && col === area.col) || row < area.row || col < area.col || row > area.r2 || col > area.c2 || cell.formula) continue;
        delete cell.value;
        if (!cell.style) sheet.cells.delete(key);
      }
    }
  }
  return sheet;
}
