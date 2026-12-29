/**
 * Tables as text: tab-separated for the clipboard, comma-separated for files.
 * Both quote a cell that holds the separator, a line break or a quote, the
 * way other spreadsheets write and expect them.
 */

function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let at = 0;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = source.length;
  const delimCode = delimiter.charCodeAt(0);
  const endRow = () => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = '';
  };
  while (at < len) {
    const code = source.charCodeAt(at);
    if (code === 34 && cell === '') {
      // A quoted cell runs to the closing quote; two quotes inside it stand for one.
      at += 1;
      for (;;) {
        const close = source.indexOf('"', at);
        if (close < 0) {
          cell += source.slice(at);
          at = len;
          break;
        }
        cell += source.slice(at, close);
        if (source.charCodeAt(close + 1) === 34) {
          cell += '"';
          at = close + 2;
        } else {
          at = close + 1;
          break;
        }
      }
      // Anything between the closing quote and the separator belongs to the cell.
      const tailStart = at;
      while (at < len) {
        const c = source.charCodeAt(at);
        if (c === delimCode || c === 10 || c === 13) break;
        at += 1;
      }
      if (at > tailStart) cell += source.slice(tailStart, at);
    } else if (code === delimCode) {
      row.push(cell);
      cell = '';
      at += 1;
    } else if (code === 10 || code === 13) {
      endRow();
      at += code === 13 && source.charCodeAt(at + 1) === 10 ? 2 : 1;
    } else {
      const start = at;
      at += 1;
      while (at < len) {
        const c = source.charCodeAt(at);
        if (c === delimCode || c === 10 || c === 13) break;
        at += 1;
      }
      const chunk = source.slice(start, at);
      cell = cell === '' ? chunk : cell + chunk;
    }
  }
  // A final line break ends the last row; it does not start an empty one.
  if (cell !== '' || row.length > 0) endRow();
  return rows;
}

function writeDelimited(rows: string[][], delimiter: string, lineEnd: string): string {
  const needsQuotes = new RegExp(`["\\n\\r${delimiter === '\t' ? '\\t' : delimiter}]`);
  return rows
    .map(row => row.map(cell => (needsQuotes.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(delimiter))
    .join(lineEnd);
}

/** Reads cells copied from a spreadsheet: tabs between cells, a line per row. */
export function parseClipboardTable(text: string): string[][] {
  return parseDelimited(text, '\t');
}

export function writeClipboardTable(rows: string[][]): string {
  return writeDelimited(rows, '\t', '\n');
}

/** The separator a CSV file uses, judged by its first lines. */
function guessDelimiter(text: string): string {
  const sample = text.slice(0, 10_000);
  let best = ',';
  let bestCount = 0;
  for (const candidate of [',', ';', '\t']) {
    let count = 0;
    let quoted = false;
    for (const char of sample) {
      if (char === '"') quoted = !quoted;
      else if (!quoted && char === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/** A CSV file's rows, and the separator it used: ";" usually means numbers are written with a decimal comma. */
export function readCsv(text: string): { rows: string[][]; delimiter: string } {
  const delimiter = guessDelimiter(text);
  return { rows: parseDelimited(text, delimiter), delimiter };
}

export function parseCsv(text: string): string[][] {
  return readCsv(text).rows;
}

/** Comma-separated, or semicolon-separated where numbers have a decimal comma, as spreadsheets there expect. */
export function writeCsv(rows: string[][], delimiter = ','): string {
  return `${writeDelimited(rows, delimiter, '\r\n')}\r\n`;
}
