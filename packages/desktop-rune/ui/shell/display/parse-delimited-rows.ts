export const DELIMITED_PREVIEW_MAX_COLUMNS = 100;
export const DELIMITED_PREVIEW_MAX_ROWS = 1_000;
export const DELIMITED_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

export type DelimitedParseResult = {
  rows: string[][];
  hitLimit: boolean;
  columnsTruncated?: boolean;
};

export const parseDelimitedRows = (
  text: string,
  delimiter: "," | "\t",
  maxRows: number = DELIMITED_PREVIEW_MAX_ROWS,
): DelimitedParseResult => {
  const rows: string[][] = [];
  if (maxRows <= 0) {
    return { rows, hitLimit: false };
  }

  const len = text.length;
  const delimCode = delimiter.charCodeAt(0);
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let columnsTruncated = false;

  const commitRow = (): boolean => {
    rows.push(row);
    row = [];
    cell = "";
    return rows.length >= maxRows;
  };

  let index = 0;
  while (index < len) {
    if (quoted) {
      const nextQuote = text.indexOf('"', index);
      if (nextQuote === -1) {
        if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) {
          cell += text.slice(index);
        } else {
          columnsTruncated = true;
        }
        index = len;
        break;
      }
      if (nextQuote > index) {
        if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) {
          cell += text.slice(index, nextQuote);
        } else {
          columnsTruncated = true;
        }
      }
      if (text.charCodeAt(nextQuote + 1) === 34) {
        if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) {
          cell += '"';
        } else {
          columnsTruncated = true;
        }
        index = nextQuote + 2;
      } else {
        quoted = false;
        index = nextQuote + 1;
      }
      continue;
    }

    const code = text.charCodeAt(index);
    if (code === 34) {
      quoted = true;
      index += 1;
      continue;
    }
    if (code === delimCode) {
      if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) row.push(cell);
      else columnsTruncated = true;
      cell = "";
      index += 1;
      continue;
    }
    if (code === 10) {
      if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) row.push(cell);
      else columnsTruncated = true;
      cell = "";
      if (commitRow()) {
        return { rows, hitLimit: true, columnsTruncated };
      }
      index += 1;
      continue;
    }
    if (code === 13) {
      index += 1;
      continue;
    }

    // Fast path: scan maximal unquoted run without delimiter, CR, LF, or quote
    const start = index;
    index += 1;
    while (index < len) {
      const c = text.charCodeAt(index);
      if (c === delimCode || c === 10 || c === 13 || c === 34) break;
      index += 1;
    }
    if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) {
      if (cell.length === 0 && index < len) {
        const stop = text.charCodeAt(index);
        if (stop === delimCode) {
          row.push(text.slice(start, index));
          index += 1;
          continue;
        }
        if (stop === 10) {
          row.push(text.slice(start, index));
          if (commitRow()) {
            return { rows, hitLimit: true, columnsTruncated };
          }
          index += 1;
          continue;
        }
      }
      cell += text.slice(start, index);
    } else {
      columnsTruncated = true;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    if (row.length < DELIMITED_PREVIEW_MAX_COLUMNS) row.push(cell);
    else columnsTruncated = true;
    cell = "";
    if (commitRow()) {
      return { rows, hitLimit: true, columnsTruncated };
    }
  }

  return { rows, hitLimit: false, columnsTruncated };
};

export const rowsForDelimitedPreview = (
  parsed: DelimitedParseResult,
  truncated: boolean,
): string[][] => {
  if (truncated && !parsed.hitLimit && parsed.rows.length > 0) {
    return parsed.rows.slice(0, -1);
  }
  return parsed.rows;
};
