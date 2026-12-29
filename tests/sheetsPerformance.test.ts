import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { Engine } from '../src/lib/sheets/engine';
import { buildLayout } from '../src/lib/sheets/gridView';
import { Book, cellKey } from '../src/lib/sheets/model';
import { toStored } from '../src/lib/sheets/refs';
import { isError } from '../src/lib/sheets/values';
import { readXlsx } from '../src/lib/sheets/xlsx';

function makeBook(rows = 2500, cols = 26) {
  const doc = new Y.Doc();
  const book = new Book(doc);
  book.initialize();
  const sheet = book.sheet(book.sheets[0].id);
  if (rows > sheet.rows.length) sheet.insert('row', sheet.rows.length, rows - sheet.rows.length);
  if (cols > sheet.cols.length) sheet.insert('col', sheet.cols.length, cols - sheet.cols.length);
  return { doc, book, sheet };
}

function setFormula(book: Book, sheet: ReturnType<Book['sheet']>, row: number, col: number, a1: string): void {
  const rowId = sheet.rows.ids[row];
  const colId = sheet.cols.ids[col];
  sheet.cells.set(cellKey(rowId, colId), toStored(a1, book, sheet));
}

function val(engine: Engine, sheet: ReturnType<Book['sheet']>, row: number, col: number) {
  const v = engine.valueAt(sheet, row, col);
  return isError(v) ? v.code : v;
}

describe('sheets query indexes and selective recalculation', () => {
  it('indexes exact-match lookups accurately across types, duplicates, wildcards, edits and cycles', () => {
    const { book, sheet } = makeBook(100, 10);
    book.transact(() => {
      for (let r = 0; r < 30; r += 1) {
        const rId = sheet.rows.ids[r];
        sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), r === 5 ? 'Alpha' : r === 12 ? 'ALPHA' : r === 18 ? 'a*b' : r === 20 ? 1 : r === 21 ? '1' : r === 22 ? true : `k${r}`);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), r * 10);
      }
      // First query warms hit count, subsequent queries build & read index.
      setFormula(book, sheet, 0, 3, '=VLOOKUP("alpha", $A$1:$B$30, 2, FALSE)');
      setFormula(book, sheet, 1, 3, '=VLOOKUP("ALPHA", $A$1:$B$30, 2, FALSE)');
      setFormula(book, sheet, 2, 3, '=XMATCH("alpha", $A$1:$A$30, 0, 1)');
      setFormula(book, sheet, 3, 3, '=XMATCH("alpha", $A$1:$A$30, 0, -1)');
      setFormula(book, sheet, 4, 3, '=VLOOKUP("a*b", $A$1:$B$30, 2, FALSE)');
      setFormula(book, sheet, 5, 3, '=XLOOKUP("a*b", $A$1:$A$30, $B$1:$B$30, "miss", 0)');
      setFormula(book, sheet, 6, 3, '=MATCH(1, $A$1:$A$30, 0)');
      setFormula(book, sheet, 7, 3, '=MATCH("1", $A$1:$A$30, 0)');
      setFormula(book, sheet, 8, 3, '=MATCH(TRUE, $A$1:$A$30, 0)');
      setFormula(book, sheet, 9, 3, '=XLOOKUP("missing", $A$1:$A$30, $B$1:$B$30, "none", 0)');
      // Self-referencing lookup inside the search range must still detect cycle.
      setFormula(book, sheet, 25, 0, '=VLOOKUP("k29", $A$1:$B$30, 2, FALSE)');
    });
    const engine = new Engine(book);
    expect(val(engine, sheet, 0, 3)).toBe(50);
    expect(val(engine, sheet, 1, 3)).toBe(50);
    expect(val(engine, sheet, 2, 3)).toBe(6);
    expect(val(engine, sheet, 3, 3)).toBe(13);
    // VLOOKUP uses wildcards: "a*b" matches "a*b" at row 18 (180), not "Alpha" (doesn't end in b).
    expect(val(engine, sheet, 4, 3)).toBe(180);
    expect(val(engine, sheet, 5, 3)).toBe(180);
    expect(val(engine, sheet, 6, 3)).toBe(21);
    expect(val(engine, sheet, 7, 3)).toBe(22);
    expect(val(engine, sheet, 8, 3)).toBe(23);
    expect(val(engine, sheet, 9, 3)).toBe('none');
    expect(val(engine, sheet, 25, 0)).toBe('#CYCLE!');

    // Mutate lookup table and verify cache invalidation.
    sheet.setRaw(5, 0, 'Other');
    expect(val(engine, sheet, 0, 3)).toBe(120);
    expect(val(engine, sheet, 2, 3)).toBe(13);
    expect(val(engine, sheet, 3, 3)).toBe(13);
    engine.destroy();
  });

  it('indexes conditional aggregates accurately across numeric strings, blanks, booleans and errors', () => {
    const { book, sheet } = makeBook(100, 10);
    book.transact(() => {
      for (let r = 0; r < 24; r += 1) {
        const rId = sheet.rows.ids[r];
        if (r < 4) {
          sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), 5);
          sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), 10);
        } else if (r < 6) {
          sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), '05');
          sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), 20);
        } else if (r === 6) {
          sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), true);
          sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), 7);
        } else if (r === 7) {
          sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), 'TRUE');
          sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), 99);
        } else if (r === 8) {
          sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), 'errGroup');
          setFormula(book, sheet, r, 1, '=1/0');
        } else if (r < 12) {
          // Blank criteria cell with numeric value.
          sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), 3);
        } else {
          sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), 'other');
          sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), 1);
        }
      }
      // Repeat queries to trigger index construction & verify all aggregate variants.
      setFormula(book, sheet, 0, 3, '=SUMIF($A$1:$A$24, 5, $B$1:$B$24)');
      setFormula(book, sheet, 1, 3, '=SUMIF($A$1:$A$24, "05", $B$1:$B$24)');
      setFormula(book, sheet, 2, 3, '=AVERAGEIF($A$1:$A$24, "=5", $B$1:$B$24)');
      setFormula(book, sheet, 3, 3, '=MAXIFS($B$1:$B$24, $A$1:$A$24, 5)');
      setFormula(book, sheet, 4, 3, '=MINIFS($B$1:$B$24, $A$1:$A$24, 5)');
      setFormula(book, sheet, 5, 3, '=SUMIF($A$1:$A$24, "=TRUE", $B$1:$B$24)');
      setFormula(book, sheet, 6, 3, '=SUMIF($A$1:$A$24, "", $B$1:$B$24)');
      setFormula(book, sheet, 7, 3, '=SUMIF($A$1:$A$24, "errGroup", $B$1:$B$24)');
      // Whole-column COUNTIF for blanks (must include out-of-bounds empty rows).
      setFormula(book, sheet, 8, 3, '=COUNTIF(A:A, "other")');
      setFormula(book, sheet, 9, 3, '=COUNTIF(A:A, "")');
      setFormula(book, sheet, 10, 3, '=COUNTIF(A:A, "05")');
    });
    const engine = new Engine(book);
    expect(val(engine, sheet, 0, 3)).toBe(80);
    expect(val(engine, sheet, 1, 3)).toBe(80);
    expect(val(engine, sheet, 2, 3)).toBeCloseTo(80 / 6, 10);
    expect(val(engine, sheet, 3, 3)).toBe(20);
    expect(val(engine, sheet, 4, 3)).toBe(10);
    expect(val(engine, sheet, 5, 3)).toBe(7);
    expect(val(engine, sheet, 6, 3)).toBe(9);
    expect(val(engine, sheet, 7, 3)).toBe('#DIV/0!');
    expect(val(engine, sheet, 8, 3)).toBe(12);
    expect(val(engine, sheet, 9, 3)).toBe(sheet.rows.length - 21);
    expect(val(engine, sheet, 10, 3)).toBe(6);

    // Mutate and verify invalidation.
    sheet.setRaw(0, 1, 100);
    expect(val(engine, sheet, 0, 3)).toBe(170);
    expect(val(engine, sheet, 1, 3)).toBe(170);
    expect(val(engine, sheet, 3, 3)).toBe(100);
    engine.destroy();
  });

  it('recalculates only affected row formulas when editing outside wide ranges', () => {
    const { book, sheet } = makeBook(600, 10);
    book.transact(() => {
      for (let r = 0; r < 500; r += 1) {
        const rId = sheet.rows.ids[r];
        sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), `g${r % 10}`);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), r);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[2]), r * 2);
        setFormula(book, sheet, r, 3, `=SUM(C${r + 1}:C${r + 1})`);
        setFormula(book, sheet, r, 4, `=SUMIF($A$1:$A$500, A${r + 1}, $B$1:$B$500)`);
      }
    });
    const engine = new Engine(book);
    const before = engine.computed;
    sheet.setRaw(42, 2, 999);
    expect(val(engine, sheet, 42, 3)).toBe(999);
    // Only row 42's col-D SUM should recompute, not any of the 500 SUMIFs on cols A/B.
    expect(engine.computed - before).toBe(1);
    engine.destroy();
  });
});

describe('incremental usedRect, layout caching and style look overrides', () => {
  it('maintains usedRect across writes, interior clears, boundary clears and axis removals', () => {
    const { book, sheet } = makeBook(50, 10);
    expect(sheet.usedRect()).toBeNull();
    sheet.setRaw(2, 3, 'a');
    expect(sheet.usedRect()).toEqual({ r1: 0, c1: 0, r2: 2, c2: 3 });
    sheet.setRaw(10, 5, 'b');
    expect(sheet.usedRect()).toEqual({ r1: 0, c1: 0, r2: 10, c2: 5 });
    // Clearing interior cell keeps outer bounds.
    sheet.setRaw(2, 3, null);
    expect(sheet.usedRect()).toEqual({ r1: 0, c1: 0, r2: 10, c2: 5 });
    // Clearing boundary shrinks bounds.
    sheet.setRaw(10, 5, null);
    expect(sheet.usedRect()).toBeNull();
    sheet.setRaw(4, 2, 'x');
    sheet.setRaw(7, 4, 'y');
    sheet.remove('row', 7, 1);
    expect(sheet.usedRect()).toEqual({ r1: 0, c1: 0, r2: 4, c2: 2 });
  });

  it('reuses AxisLayout on plain sheets and only re-measures wrapped rows on column resize', () => {
    const { book, sheet } = makeBook(200, 12);
    sheet.setRaw(0, 0, 'hello');
    const engine = new Engine(book);
    const hidden = { rows: new Set<number>(), cols: new Set<number>() };

    const first = buildLayout(sheet, engine, null, hidden);
    const second = buildLayout(sheet, engine, null, hidden);
    expect(second.rows).toBe(first.rows);
    expect(second.cols).toBe(first.cols);

    // Resizing a plain column reuses rowsAxis directly.
    const resizedCol = buildLayout(sheet, engine, { axis: 'col', index: 1, size: 160 }, hidden);
    expect(resizedCol.rows).toBe(first.rows);
    expect(resizedCol.cols.size(1)).toBe(160);

    // Resizing a row reuses colsAxis directly.
    const resizedRow = buildLayout(sheet, engine, { axis: 'row', index: 3, size: 48 }, hidden);
    expect(resizedRow.cols).toBe(first.cols);
    expect(resizedRow.rows.size(3)).toBe(48);

    // Multiline cell invalidates layout and grows its row height.
    sheet.setRaw(5, 0, 'line1\nline2\nline3');
    const withMulti = buildLayout(sheet, engine, null, hidden);
    expect(withMulti.rows).not.toBe(first.rows);
    expect(withMulti.rows.size(5)).toBeGreaterThan(first.rows.size(5));

    // Wrapped column resize grows narrow rows while preserving manual row height.
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return {
          font: '',
          measureText: (text: string) => ({ width: text.length * 7 }),
        };
      }
    });
    try {
      sheet.patchStyle({ r1: 10, c1: 2, r2: 11, c2: 2 }, { w: 1 });
      sheet.setRaw(10, 2, 'A fairly long sentence that wraps onto several lines when narrow');
      sheet.setRaw(11, 2, 'Another fairly long sentence that wraps when column shrinks');
      sheet.setRowHeight(11, 11, 42);
      const baseWrap = buildLayout(sheet, engine, null, hidden);
      const narrowWrap = buildLayout(sheet, engine, { axis: 'col', index: 2, size: 40 }, hidden);
      expect(narrowWrap.rows.size(10)).toBeGreaterThan(baseWrap.rows.size(10));
      expect(narrowWrap.rows.size(11)).toBe(42);
    } finally {
      vi.unstubAllGlobals();
    }
    engine.destroy();
  });

  it('setCellLook overrides inherited row and column styles in one write', () => {
    const { book, sheet } = makeBook(10, 10);
    sheet.patchStyle({ r1: 0, c1: 1, r2: 9, c2: 1 }, { b: 1, bg: '#eeeeee' }, 'cols');
    sheet.patchStyle({ r1: 2, c1: 0, r2: 2, c2: 9 }, { i: 1 }, 'rows');
    book.transact(() => {
      sheet.setCellLook(2, 1, { c: '#ff0000' });
      sheet.setCellLook(3, 1, undefined);
    });
    expect(sheet.styleAt(2, 1)).toEqual({ c: '#ff0000' });
    expect(sheet.styleAt(3, 1)).toEqual({});
    expect(sheet.styleAt(4, 1)).toEqual({ b: 1, bg: '#eeeeee' });
  });
});

describe('streaming xlsx worksheet reader edge cases', () => {
  it('handles > inside attributes, self-closing tags, ruby <rPh>, shared formulas and dynamic spills', () => {
    const xlsx = zipSync({
      'xl/workbook.xml': strToU8(
        '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      'xl/_rels/workbook.xml.rels': strToU8(
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      'xl/styles.xml': strToU8(
        '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<fonts count="2"><font><sz val="10"/></font><font><b/><sz val="10"/></font></fonts>'
        + '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>'
        + '<borders count="1"><border/></borders>'
        + '<cellXfs count="2"><xf fontId="0" fillId="0" borderId="0"/><xf fontId="1" fillId="0" borderId="0"/></cellXfs></styleSheet>',
      ),
      'xl/worksheets/sheet1.xml': strToU8(
        '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" custom="a>b">'
        + '<sheetData>'
        + '<row r="1">'
        + '<c r="A1" t="inlineStr"><is><r><t>Hello </t></r><rPh sb="0" eb="1"><t>RUBY</t></rPh><r><t>World &amp; Co</t></r></is></c>'
        + '<c r="B1" s="1"/>'
        + '<c r="C1"><f t="shared" si="0" ref="C1:C2">10+5</f><v>15</v></c>'
        + '<c r="D1" cm="1"><f t="array" ref="D1:D2">SEQUENCE(2)</f><v>1</v></c>'
        + '</row>'
        + '<row r="2">'
        + '<c r="C2"><f t="shared" si="0"/><v>15</v></c>'
        + '<c r="D2" s="1"><v>2</v></c>'
        + '</row>'
        + '</sheetData></worksheet>',
      ),
    });
    const [sheet] = readXlsx(xlsx);
    expect(sheet.cells.get('0:0')?.value).toBe('Hello World & Co');
    expect(sheet.cells.get('0:1')?.style).toEqual({ b: 1 });
    expect(sheet.cells.get('0:2')?.formula).toBe('10+5');
    expect(sheet.cells.get('1:2')?.formula).toBe('10+5');
    expect(sheet.cells.get('0:3')?.formula).toBe('SEQUENCE(2)');
    // Dynamic array spill cell value cleared, while its own style is preserved.
    expect(sheet.cells.get('1:3')).toEqual({ style: { b: 1 } });
  });
});

describe('sheets performance regression guards', () => {
  it('recalculates 1,500 VLOOKUPs and 1,500 SUMIFs in milliseconds via hash indexes', () => {
    const { book, sheet } = makeBook(2100, 10);
    book.transact(() => {
      for (let r = 0; r < 2000; r += 1) {
        const rId = sheet.rows.ids[r];
        sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), `item-${r}`);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), r * 3);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[2]), `grp-${r % 25}`);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[3]), (r % 17) + 1);
      }
      for (let r = 0; r < 1500; r += 1) {
        setFormula(book, sheet, r, 4, `=VLOOKUP("item-${(r * 13) % 2000}", $A$1:$B$2000, 2, FALSE)`);
        setFormula(book, sheet, r, 5, `=SUMIF($C$1:$C$2000, "grp-${r % 25}", $D$1:$D$2000)`);
      }
    });
    const engine = new Engine(book);
    const t0 = performance.now();
    sheet.setRaw(0, 1, 100);
    const vlookupMs = performance.now() - t0;

    const t1 = performance.now();
    sheet.setRaw(0, 3, 50);
    const sumifMs = performance.now() - t1;

    expect(val(engine, sheet, 0, 4)).toBe(100);
    expect(val(engine, sheet, 0, 5)).toBeGreaterThan(0);
    expect(vlookupMs).toBeLessThan(250);
    expect(sumifMs).toBeLessThan(250);
    engine.destroy();
  });

  it('clamps whole-column formulas and caches column resize layout on large sheets', () => {
    const { book, sheet } = makeBook(50_000, 10);
    book.transact(() => {
      for (let r = 0; r < 500; r += 1) {
        const rId = sheet.rows.ids[r];
        sheet.cells.set(cellKey(rId, sheet.cols.ids[0]), r + 1);
        sheet.cells.set(cellKey(rId, sheet.cols.ids[1]), `cat-${r % 10}`);
      }
      for (let r = 0; r < 100; r += 1) {
        setFormula(book, sheet, r, 2, '=SUM(A:A)');
        setFormula(book, sheet, r, 3, `=COUNTIF(B:B, "cat-${r % 10}")`);
      }
    });
    const engine = new Engine(book);
    const t0 = performance.now();
    sheet.setRaw(10, 0, 999);
    const wholeColMs = performance.now() - t0;
    expect(val(engine, sheet, 0, 2)).toBe((500 * 501) / 2 - 11 + 999);
    expect(wholeColMs).toBeLessThan(200);

    const hidden = { rows: new Set<number>(), cols: new Set<number>() };
    buildLayout(sheet, engine, null, hidden);
    const t1 = performance.now();
    for (let i = 0; i < 30; i += 1) {
      buildLayout(sheet, engine, { axis: 'col', index: 2, size: 100 + i * 3 }, hidden);
    }
    const resizeMs = performance.now() - t1;
    expect(resizeMs).toBeLessThan(100);
    engine.destroy();
  });
});
