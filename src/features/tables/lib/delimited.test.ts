import { describe, expect, it } from "vitest"

import { UnsupportedDocumentError } from "@/lib/unsupported-document"

import {
  parseDelimited,
  writeDelimited,
  type DelimitedTable,
} from "./delimited"

const utf8 = (text: string, bom = false) =>
  Uint8Array.from([
    ...(bom ? [0xef, 0xbb, 0xbf] : []),
    ...new TextEncoder().encode(text),
  ])

function utf16(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(2 + 2 * text.length)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0xfeff, littleEndian)
  for (let index = 0; index < text.length; index++) {
    view.setUint16(2 + 2 * index, text.charCodeAt(index), littleEndian)
  }
  return bytes
}

function read(bytes: Uint8Array, delimiter: "," | "\t"): DelimitedTable {
  const result = parseDelimited(bytes, delimiter)
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostic))
  return result.table
}

// TextEncoder and jsdom can provide typed arrays from different realms.
const expectBytes = (actual: Uint8Array, expected: Uint8Array) =>
  expect(Array.from(actual)).toEqual(Array.from(expected))

const values = (table: DelimitedTable) =>
  table.rows.map((row) => row.map((cell) => cell.value))

const csvHead = "id,description,note,tail\r\n"
const csvFirst = '0012,"one,two","said ""hi""",\n'
const csvRest = '0042,"first\r\nsecond","väl",\r0007,plain,"also quoted",'
const mixedCsv = utf8(csvHead + csvFirst + csvRest, true)
const tsvHead = "id\tname\tmemo\ttail\n"
const tsvFirst = '0005\t"left\tright"\t"line1\nline2"\t\n'
const tsvLast = '0006\tRae\t"quoted ""yes"""\t\n'
const quotedTsv = utf8(tsvHead + tsvFirst + tsvLast)

describe("AC-025: delimited file codec", () => {
  it("preserves mixed CSV endings, the UTF-8 BOM, and original fields", () => {
    const table = read(mixedCsv, ",")
    expect(values(table)).toEqual([
      ["id", "description", "note", "tail"],
      ["0012", "one,two", 'said "hi"', ""],
      ["0042", "first\r\nsecond", "väl", ""],
      ["0007", "plain", "also quoted", ""],
    ])
    expectBytes(writeDelimited(table), mixedCsv)
  })

  it("preserves quoted TSV tabs, line breaks, and the trailing cell", () => {
    const table = read(quotedTsv, "\t")
    expect(values(table)).toEqual([
      ["id", "name", "memo", "tail"],
      ["0005", "left\tright", "line1\nline2", ""],
      ["0006", "Rae", 'quoted "yes"', ""],
    ])
    expectBytes(writeDelimited(table), quotedTsv)
  })

  it.each([true, false])(
    "preserves UTF-16 byte order (little endian: %s)",
    (le) => {
      const bytes = utf16('code,memo\r0001,"中文, encore"', le)
      const table = read(bytes, ",")
      expect(values(table)).toEqual([
        ["code", "memo"],
        ["0001", "中文, encore"],
      ])
      expectBytes(writeDelimited(table), bytes)
      expectBytes(
        writeDelimited(table, [{ row: 2, column: 2, value: "été" }]),
        utf16("code,memo\r0001,été", le)
      )
    }
  )

  it("quotes an edit and preserves the other CSV bytes", () => {
    const table = read(mixedCsv, ",")
    const saved = writeDelimited(table, [
      { row: 2, column: 4, value: "has, separator" },
    ])
    expectBytes(
      saved,
      utf8(
        csvHead + '0012,"one,two","said ""hi""","has, separator"\n' + csvRest,
        true
      )
    )
    expect(values(read(saved, ","))[1]?.[3]).toBe("has, separator")
  })

  it("orders edits and escapes embedded quotes", () => {
    const table = read(quotedTsv, "\t")
    expectBytes(
      writeDelimited(table, [
        { row: 3, column: 2, value: "Ada" },
        { row: 2, column: 3, value: 'other "quotes"\r\nand 😀' },
      ]),
      utf8(
        tsvHead +
          '0005\t"left\tright"\t"other ""quotes""\r\nand 😀"\t\n' +
          tsvLast.replace("Rae", "Ada")
      )
    )
  })

  it("keeps original spelling when an edit restores the value", () => {
    const table = read(mixedCsv, ",")
    expectBytes(
      writeDelimited(table, [
        { row: 4, column: 3, value: "different" },
        { row: 4, column: 3, value: "also quoted" },
      ]),
      mixedCsv
    )
  })

  it("distinguishes empty files, BOM-only files, and empty final fields", () => {
    for (const bytes of [utf8(""), utf8("", true)]) {
      const table = read(bytes, ",")
      expect(values(table)).toEqual([])
      expectBytes(writeDelimited(table), bytes)
    }
    const table = read(utf8("one\nlast"), ",")
    const saved = writeDelimited(table, [{ row: 2, column: 1, value: "" }])
    expectBytes(saved, utf8('one\n""'))
    expect(values(read(saved, ","))).toEqual([["one"], [""]])
    expect(values(read(utf8("one\n"), ","))).toEqual([["one"]])
  })

  it("preserves an emptied record between CR and LF", () => {
    const table = read(utf8("one\rmiddle\nlast"), ",")
    const saved = writeDelimited(table, [{ row: 2, column: 1, value: "" }])
    expectBytes(saved, utf8('one\r""\nlast'))
    expect(values(read(saved, ","))).toEqual([["one"], [""], ["last"]])
  })

  it("preserves an edited leading U+FEFF without adding a BOM", () => {
    const table = read(utf8("start,end"), ",")
    const saved = writeDelimited(table, [
      { row: 1, column: 1, value: "\ufeffstart" },
    ])
    expectBytes(saved, utf8('"\ufeffstart",end'))
    expect(values(read(saved, ","))).toEqual([["\ufeffstart", "end"]])
  })

  it("quotes a leading null after a UTF-16LE BOM", () => {
    const table = read(utf16("start,end", true), ",")
    const saved = writeDelimited(table, [
      { row: 1, column: 1, value: "\u0000start" },
    ])
    expectBytes(saved, utf16('"\u0000start",end', true))
    expect(values(read(saved, ","))).toEqual([["\u0000start", "end"]])
  })

  it("refuses out-of-range edits and text with an isolated surrogate", () => {
    const table = read(utf8("one,two"), ",")
    expect(() =>
      writeDelimited(table, [{ row: 1, column: 3, value: "bad" }])
    ).toThrow(RangeError)
    expect(() =>
      writeDelimited(table, [{ row: 1, column: 1, value: "\ud800" }])
    ).toThrow(RangeError)
  })

  const malformed = [
    ['id,note\n001,"line\nstill open', ",", "unclosed-quote", 2, 2, 2, 5],
    ['id,note\r\n001,no"way\r\n', ",", "stray-quote", 2, 2, 2, 7],
    ['id,note\n001,"ok"x\n', ",", "unexpected-after-quote", 2, 2, 2, 9],
    [
      'id,note,tail\r\n001,"two\r\nlines",\r\n002,short\r\n',
      ",",
      "ragged-short-row",
      3,
      3,
      4,
      10,
    ],
    ["id\tnote\n001\tok\tunexpected\n", "\t", "ragged-long-row", 2, 3, 2, 8],
  ] as const

  it.each(malformed)(
    "reports the location of malformed input %s without rewriting its source",
    (source, delimiter, kind, row, column, sourceLine, sourceColumn) => {
      const bytes = utf8(source)
      expect(parseDelimited(bytes, delimiter)).toEqual({
        ok: false,
        source,
        diagnostic: { kind, row, column, sourceLine, sourceColumn },
      })
      expectBytes(bytes, utf8(source))
    }
  )

  it("refuses invalid input encoding through the shared codec", () => {
    expect(() =>
      parseDelimited(Uint8Array.from([0x69, 0x64, 0x2c, 0xe9]), ",")
    ).toThrow(UnsupportedDocumentError)
  })
})
