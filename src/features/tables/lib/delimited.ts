import { decodeText, encodeText, type TextFormat } from "@/lib/text-codec"

export type Delimiter = "," | "\t"

export interface DelimitedCell {
  readonly value: string
  /** Start and end offsets into the decoded source, in UTF-16 code units. */
  readonly start: number
  readonly end: number
}

export interface DelimitedTable {
  readonly delimiter: Delimiter
  /** Original decoded text, including each record and embedded line ending. */
  readonly source: string
  readonly format: Readonly<TextFormat>
  readonly rows: readonly (readonly DelimitedCell[])[]
}

export interface DelimitedCellEdit {
  /** One-based logical record and field numbers. */
  row: number
  column: number
  value: string
}

export interface DelimitedDiagnostic {
  kind:
    | "unclosed-quote"
    | "stray-quote"
    | "unexpected-after-quote"
    | "ragged-short-row"
    | "ragged-long-row"
  /** One-based logical record and field numbers. */
  row: number
  column: number
  /** One-based physical line and UTF-16 column in the decoded source. */
  sourceLine: number
  sourceColumn: number
}

export type DelimitedResult =
  | { ok: true; table: DelimitedTable }
  | { ok: false; source: string; diagnostic: DelimitedDiagnostic }

function decodeSource(bytes: Uint8Array) {
  const { text, format } = decodeText(bytes)
  // decodeText validates encoding but normalizes all breaks for text editors.
  // For mixed tables, decode the validated payload to recover the exact breaks.
  if (format.mixedLineEndings) {
    const bomSize = format.encoding === "utf-8" ? 3 : 2
    const payload = format.bom ? bytes.subarray(bomSize) : bytes
    const source = new TextDecoder(format.encoding, {
      fatal: true,
      ignoreBOM: true,
    }).decode(payload)
    return { source, format }
  }
  const source =
    format.lineEnding === "\n" ? text : text.replaceAll("\n", format.lineEnding)
  return { source, format }
}

function isBoundary(char: string | undefined, delimiter: Delimiter) {
  return (
    char === undefined || char === delimiter || char === "\r" || char === "\n"
  )
}

type FieldError = {
  kind: "unclosed-quote" | "stray-quote" | "unexpected-after-quote"
  offset: number
}

function scanField(
  source: string,
  start: number,
  delimiter: Delimiter
): DelimitedCell | FieldError {
  if (source[start] === '"') {
    let close = source.indexOf('"', start + 1)
    while (close !== -1 && source[close + 1] === '"') {
      close = source.indexOf('"', close + 2)
    }
    if (close === -1) return { kind: "unclosed-quote", offset: start }
    const end = close + 1
    if (!isBoundary(source[end], delimiter)) {
      return { kind: "unexpected-after-quote", offset: end }
    }
    return {
      start,
      end,
      value: source.slice(start + 1, close).replaceAll('""', '"'),
    }
  }

  let end = start
  while (!isBoundary(source[end], delimiter)) {
    if (source[end] === '"') return { kind: "stray-quote", offset: end }
    end++
  }
  return { start, end, value: source.slice(start, end) }
}

function malformed(
  source: string,
  kind: DelimitedDiagnostic["kind"],
  row: number,
  column: number,
  offset: number
): DelimitedResult {
  let sourceLine = 1
  let sourceColumn = 1
  for (let index = 0; index < offset; index++) {
    const char = source[index]
    if (char === "\r" || char === "\n") {
      if (char === "\r" && source[index + 1] === "\n") index++
      sourceLine++
      sourceColumn = 1
    } else {
      sourceColumn++
    }
  }
  return {
    ok: false,
    source,
    diagnostic: { kind, row, column, sourceLine, sourceColumn },
  }
}

/** Parses the table or reports the first malformed field. */
export function parseDelimited(
  bytes: Uint8Array,
  delimiter: Delimiter
): DelimitedResult {
  const { source, format } = decodeSource(bytes)
  const rows: DelimitedCell[][] = []
  let offset = 0

  while (offset < source.length) {
    const cells: DelimitedCell[] = []
    const row = rows.length + 1
    while (true) {
      const field = scanField(source, offset, delimiter)
      if ("kind" in field) {
        return malformed(
          source,
          field.kind,
          row,
          cells.length + 1,
          field.offset
        )
      }
      cells.push(field)
      offset = field.end
      if (source[offset] !== delimiter) break
      offset++
    }

    const width = rows[0]?.length ?? cells.length
    if (cells.length !== width) {
      const extra = cells[width]
      return malformed(
        source,
        extra ? "ragged-long-row" : "ragged-short-row",
        row,
        Math.min(width, cells.length) + 1,
        extra?.start ?? offset
      )
    }
    rows.push(cells)

    if (source[offset] === "\r" && source[offset + 1] === "\n") offset += 2
    else if (offset < source.length) offset++
  }

  return { ok: true, table: { delimiter, source, format, rows } }
}

/** Replaces edited fields in the original source. Last edit wins. */
export function writeDelimited(
  table: DelimitedTable,
  edits: readonly DelimitedCellEdit[] = []
): Uint8Array {
  const changes = new Map<DelimitedCell, { value: string; single: boolean }>()
  for (const { row, column, value } of edits) {
    const record = table.rows[row - 1]
    const cell = record?.[column - 1]
    if (!record || !cell) throw new RangeError("Delimited cell is out of range")
    changes.set(cell, { value, single: record.length === 1 })
  }

  const parts: string[] = []
  let offset = 0
  for (const [cell, { value, single }] of [...changes].sort(
    ([left], [right]) => left.start - right.start
  )) {
    if (value === cell.value) continue
    // In Unicode mode this range matches only isolated surrogates.
    if (/[\ud800-\udfff]/u.test(value)) {
      throw new RangeError("Delimited cell contains invalid Unicode")
    }

    const betweenCrAndLf =
      table.source[cell.start - 1] === "\r" && table.source[cell.end] === "\n"
    const emptyNeedsQuotes =
      value === "" &&
      single &&
      (cell.end === table.source.length || betweenCrAndLf)
    // A quoted first field cannot be confused with an encoding signature.
    const leadingSignature =
      cell.start === 0 &&
      ((!table.format.bom && value.startsWith("\ufeff")) ||
        (table.format.encoding === "utf-16le" && value.startsWith("\u0000")))
    const quote =
      emptyNeedsQuotes ||
      leadingSignature ||
      value.includes(table.delimiter) ||
      /["\r\n]/.test(value)
    parts.push(
      table.source.slice(offset, cell.start),
      quote ? '"' + value.replaceAll('"', '""') + '"' : value
    )
    offset = cell.end
  }
  parts.push(table.source.slice(offset))
  // The source spans already contain the correct line endings.
  return encodeText(parts.join(""), { ...table.format, lineEnding: "\n" })
}
