import JSZip from "jszip";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * XLSX (OOXML SpreadsheetML) helpers built on JSZip.
 *
 * Produces/consumes the minimal-but-valid part set:
 *   [Content_Types].xml, _rels/.rels, xl/workbook.xml,
 *   xl/_rels/workbook.xml.rels, xl/styles.xml, xl/sharedStrings.xml,
 *   xl/theme/theme1.xml, xl/worksheets/sheetN.xml
 *
 * Supported on write: multi-sheet workbooks, header styling (bold + soft
 * fill + thin borders), cell formatting (font, bold, align, fill, number
 * formats), automatic/manual column widths, freeze-pane headers, and real
 * formulas with cached <v> values computed in JS for the safe function
 * subset (SUM, AVERAGE, COUNT, COUNTA, MIN, MAX + simple cell arithmetic).
 * <calcPr fullCalcOnLoad="1"/> forces Excel to recalculate on open.
 *
 * Plain text that looks like a formula ("=SUM(...)") is ALWAYS stored as a
 * shared string — never as <f> — so there is no formula injection.
 */

const SS_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const XML_DECL = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/* ─────────────────────────── Cell model ─────────────────────────── */

export type XlsxNumFmt = "general" | "int" | "decimal" | "thousands" | "currency" | "percent" | "date";
export type XlsxAlign = "left" | "center" | "right";

export interface XlsxCellStyle {
  bold?: boolean;
  italic?: boolean;
  align?: XlsxAlign;
  /** CSS-ish hex "#RRGGBB" or "RRGGBB" fill color. */
  fill?: string;
  fontColor?: string;
  numFmt?: XlsxNumFmt;
}

export interface XlsxCellObject {
  /** Literal value (string | number | boolean | null). */
  v?: string | number | boolean | null;
  /** Formula WITHOUT the leading '=' e.g. "SUM(A1:A3)". */
  f?: string;
  /** Optional cached value for the formula (auto-computed when omitted). */
  cached?: number | string | boolean | null;
  style?: XlsxCellStyle;
}

export type XlsxCell = string | number | boolean | null | XlsxCellObject;

export interface XlsxColumn {
  width?: number; // character units; auto-estimated when omitted
}

export interface XlsxSheetSpec {
  name: string;
  rows: XlsxCell[][];
  /** Column widths; auto-fit when omitted. */
  columns?: (number | XlsxColumn)[];
  /** Apply header styling (bold + fill + borders) to row 1. Default true. */
  headerRow?: boolean;
  /** Freeze the header row. Default true when headerRow. */
  freezeHeader?: boolean;
  /** Thin borders on all populated cells. Default true. */
  borders?: boolean;
}

export interface CreateXlsxArgs {
  sheets: XlsxSheetSpec[];
  /** Sheet name used as the active sheet. Default first sheet. */
  activeSheet?: string;
}

/* ─────────────────────────── Ref & formula helpers ─────────────────────────── */

export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function colLetter(index: number): string {
  let s = "";
  let n = index + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function cellRef(row: number, col: number): string {
  return `${colLetter(col)}${row + 1}`;
}

function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref.trim());
  if (!m) return null;
  return { col: colIndex(m[1]), row: Number(m[2]) - 1 };
}

function sheetQuote(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_. ]*$/.test(name) && !name.includes(" ")
    ? name
    : `'${name.replace(/'/g, "''")}'`;
}

interface Grid {
  /** "A1" -> numeric value (non-numeric treated as 0 for math). */
  nums: Map<string, number>;
  /** "A1" -> raw display value. */
  raw: Map<string, unknown>;
}

function buildGrid(rows: XlsxCell[][], shared: SharedStrings): Grid {
  const nums = new Map<string, number>();
  const raw = new Map<string, unknown>();
  rows.forEach((row, ri) => {
    row.forEach((cell, ci) => {
      const c = normalizeCell(cell);
      const ref = cellRef(ri, ci);
      raw.set(ref, c.v);
      if (typeof c.v === "number" && Number.isFinite(c.v)) nums.set(ref, c.v);
      else if (typeof c.v === "boolean") nums.set(ref, c.v ? 1 : 0);
    });
  });
  return { nums, raw };
}

/* ─────────────────────────── Formula evaluator (safe subset) ─────────────────────────── */

const FUNC_RE = /^(SUM|AVERAGE|AVG|COUNT|COUNTA|MIN|MAX)\(([\s\S]+)\)$/i;
// Sheet prefix may be quoted ('My Sheet'!) or bare (Data!).
const SHEET_PREFIX = String.raw`(?:(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!)?`;
const REF_TOKEN_RE = new RegExp(SHEET_PREFIX + String.raw`\$?([A-Za-z]{1,3})\$?(\d{1,7})`, "g");

function splitArgs(s: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      args.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) args.push(cur);
  return args;
}

function expandRange(token: string, grids: Map<string, Grid>, currentSheet: string): { sheet: string; refs: string[] } | null {
  const m = new RegExp(String.raw`^` + SHEET_PREFIX + String.raw`\$?([A-Za-z]{1,3})\$?(\d{1,7}):\$?([A-Za-z]{1,3})\$?(\d{1,7})$`).exec(token.trim());
  if (!m) return null;
  const sheet = (m[1] ?? m[2]) ? (m[1] ?? m[2]).replace(/''/g, "'") : currentSheet;
  const c1 = colIndex(m[3]), r1 = Number(m[4]) - 1;
  const c2 = colIndex(m[5]), r2 = Number(m[6]) - 1;
  if (c2 < c1 || r2 < r1 || (c2 - c1 + 1) * (r2 - r1 + 1) > 100000) return null;
  const refs: string[] = [];
  for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) refs.push(cellRef(r, c));
  return { sheet, refs };
}

/** Numeric values of an argument, EXCLUDING empty/missing cells (Excel semantics). */
function numericArgValues(arg: string, grids: Map<string, Grid>, currentSheet: string): number[] {
  const t = arg.trim();
  const range = expandRange(t, grids, currentSheet);
  if (range) {
    const grid = grids.get(range.sheet);
    return range.refs.filter((r) => grid?.nums.has(r)).map((r) => grid!.nums.get(r)!);
  }
  const fm = FUNC_RE.exec(t);
  if (fm) {
    const v = evalFormula(t, grids, currentSheet);
    return v === null ? [] : [v];
  }
  const refMatch = new RegExp(String.raw`^` + SHEET_PREFIX + String.raw`\$?([A-Za-z]{1,3})\$?(\d{1,7})$`).exec(t);
  if (refMatch) {
    const sheet = (refMatch[1] ?? refMatch[2]) ? (refMatch[1] ?? refMatch[2]).replace(/''/g, "'") : currentSheet;
    const ref = `${colLetter(colIndex(refMatch[3]))}${refMatch[4]}`;
    const v = grids.get(sheet)?.nums.get(ref);
    return v === undefined ? [] : [v];
  }
  const num = Number(t);
  return Number.isFinite(num) ? [num] : [];
}

/** Evaluate the safe formula subset; returns number|null (null = unsupported). */
export function evalFormula(formula: string, grids: Map<string, Grid>, currentSheet: string): number | null {
  const f = formula.trim().replace(/^=/, "");
  const fm = FUNC_RE.exec(f);
  try {
    if (fm) {
      const fn = fm[1].toUpperCase();
      const argList = splitArgs(fm[2]);
      if (fn === "COUNT" || fn === "COUNTA") {
        // COUNT = numeric cells only; COUNTA = any non-empty.
        if (fn === "COUNT") {
          return argList.reduce((n, a) => n + numericArgValues(a, grids, currentSheet).length, 0);
        }
        let count = 0;
        for (const a of argList) {
          const t = a.trim();
          const range = expandRange(t, grids, currentSheet);
          if (range) {
            const grid = grids.get(range.sheet);
            for (const r of range.refs) {
              const raw = grid?.raw.get(r);
              if (raw !== null && raw !== undefined && raw !== "") count++;
            }
          } else if (numericArgValues(a, grids, currentSheet).length > 0 || /^".*"$/.test(t) || /^'.*'$/.test(t)) count++;
        }
        return count;
      }
      const vals = argList.flatMap((a) => numericArgValues(a, grids, currentSheet));
      switch (fn) {
        case "SUM": return vals.reduce((a, b) => a + b, 0);
        case "AVERAGE": case "AVG": return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
        case "MIN": return vals.length ? Math.min(...vals) : null;
        case "MAX": return vals.length ? Math.max(...vals) : null;
      }
      return null;
    }
    // Simple arithmetic over cell refs / numbers: =A1+B2*2, =(A1+A2)/2
    if (!/^[\d\s+\-*/().A-Za-z_,'!$]+$/.test(f)) return null;
    const expr = f.replace(REF_TOKEN_RE, (_all, q1, q2, col, row) => {
      const sheet = (q1 ?? q2) ? (q1 ?? q2).replace(/''/g, "'") : currentSheet;
      const ref = `${col.toUpperCase()}${row}`;
      const v = grids.get(sheet)?.nums.get(ref);
      return Number.isFinite(v) ? String(v) : "0";
    });
    if (!/^[\d\s+\-*/().]+$/.test(expr)) return null;
    // eslint-disable-next-line no-new-func
    const v = Function(`"use strict"; return (${expr});`)() as unknown;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/* ─────────────────────────── Styles ─────────────────────────── */

const NUM_FMT_XML: Record<string, string> = {
  general: "",
  int: "0",
  decimal: "0.00",
  thousands: "#,##0.00",
  currency: '"$"#,##0.00',
  percent: "0.00%",
  date: "yyyy-mm-dd",
};
// Built-in numFmtIds we rely on; custom formats start at 164.
const BUILTIN_NUMFMT_ID: Record<string, number> = {
  general: 0, int: 1, decimal: 2, thousands: 4, percent: 10,
};

/* Style store: registers fonts/fills/xfs while sheets are serialized, then
   styles.xml is emitted once at the end. */
function normHex(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const h = color.replace("#", "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(h) ? h : fallback;
}

interface StyleStore {
  fonts: { bold: boolean; italic: boolean; color?: string }[];
  fills: { rgb: string }[];
  xfs: { fontId: number; fillId: number; borderId: number; numFmtId: number; applyFont: number; applyFill: number; applyBorder: number; applyNumberFormat: number; applyAlignment: number; align?: string }[];
  numFmtCustom: { id: number; code: string }[];
}

function createStyleStore(): StyleStore {
  return {
    fonts: [{ bold: false, italic: false }],
    fills: [{ rgb: "FFFFFF" }], // 0 = none
    xfs: [{ fontId: 0, fillId: 0, borderId: 0, numFmtId: 0, applyFont: 0, applyFill: 0, applyBorder: 0, applyNumberFormat: 0, applyAlignment: 0 }],
    numFmtCustom: [],
  };
}

function styleIdFor(store: StyleStore, c: XlsxCellStyle | undefined, borders: boolean, header: boolean): number {
  const eff: XlsxCellStyle = header
    ? { fill: "DDEBF7", bold: true, align: "center", ...(c ?? {}) }
    : (c ?? {});

  // font
  let fontId = 0;
  const wantFont = { bold: !!eff.bold, italic: !!eff.italic, color: eff.fontColor ? normHex(eff.fontColor, "000000") : undefined };
  fontId = store.fonts.findIndex(
    (f) => f.bold === wantFont.bold && f.italic === wantFont.italic && f.color === wantFont.color
  );
  if (fontId === -1) {
    store.fonts.push(wantFont);
    fontId = store.fonts.length - 1;
  }

  // fill
  let fillId = 0;
  if (eff.fill) {
    const rgb = normHex(eff.fill, "DDEBF7");
    fillId = store.fills.findIndex((f) => f.rgb === rgb);
    if (fillId === -1) {
      store.fills.push({ rgb });
      fillId = store.fills.length - 1;
    }
  }

  // border: single thin all around (borderId 1 reserved)
  const borderId = borders ? 1 : 0;

  // numFmt
  let numFmtId = 0;
  if (eff.numFmt && eff.numFmt !== "general") {
    if (BUILTIN_NUMFMT_ID[eff.numFmt] !== undefined) {
      numFmtId = BUILTIN_NUMFMT_ID[eff.numFmt];
    } else {
      const code = NUM_FMT_XML[eff.numFmt];
      let existing = store.numFmtCustom.find((n) => n.code === code);
      if (!existing) {
        existing = { id: 164 + store.numFmtCustom.length, code };
        store.numFmtCustom.push(existing);
      }
      numFmtId = existing.id;
    }
  }

  const want = {
    fontId, fillId, borderId, numFmtId,
    applyFont: fontId !== 0 ? 1 : 0,
    applyFill: fillId !== 0 ? 1 : 0,
    applyBorder: borderId !== 0 ? 1 : 0,
    applyNumberFormat: numFmtId !== 0 ? 1 : 0,
    applyAlignment: eff.align ? 1 : 0,
    align: eff.align,
  };
  const found = store.xfs.findIndex(
    (x) =>
      x.fontId === want.fontId && x.fillId === want.fillId && x.borderId === want.borderId &&
      x.numFmtId === want.numFmtId && x.applyAlignment === want.applyAlignment && x.align === want.align
  );
  if (found !== -1) return found;
  store.xfs.push(want);
  return store.xfs.length - 1;
}

function stylesXml(store: StyleStore, defaultFont: string, fontSizePt: number): string {
  const fonts = store.fonts
    .map((f) => {
      const color = f.color ? `<color rgb="FF${f.color}"/>` : "";
      const b = f.bold ? "<b/>" : "";
      const i = f.italic ? "<i/>" : "";
      return `<font><sz val="${Math.round(fontSizePt * 2)}"/><color theme="1"/>${color}${b}${i}<name val="Calibri"/><family val="2"/></font>`;
    })
    .join("");
  const fills = store.fills
    .map((f) => `<fill><patternFill patternType="${f.rgb === "FFFFFF" ? "none" : "solid"}"><fgColor rgb="FF${f.rgb}"/><bgColor indexed="64"/></patternFill></fill>`)
    .join("");
  const borders =
    `<border><left style="thin"><color auto="1"/></left><right style="thin"><color auto="1"/></right>` +
    `<top style="thin"><color auto="1"/></top><bottom style="thin"><color auto="1"/></bottom>` +
    `<diagonal><color auto="1"/></diagonal></border>`;
  const xfXml = store.xfs
    .map(
      (x) =>
        `<xf numFmtId="${x.numFmtId}" fontId="${x.fontId}" fillId="${x.fillId}" borderId="${x.borderId}" ` +
        `xfId="0" applyFont="${x.applyFont}" applyFill="${x.applyFill}" applyBorder="${x.applyBorder}" ` +
        `applyNumberFormat="${x.applyNumberFormat}" applyAlignment="${x.applyAlignment}">` +
        (x.align ? `<alignment horizontal="${x.align}"/>` : "") +
        `</xf>`
    )
    .join("");
  const customNumFmts =
    store.numFmtCustom.length > 0
      ? `<numFmts count="${store.numFmtCustom.length}">` +
        store.numFmtCustom.map((n) => `<numFmt numFmtId="${n.id}" formatCode="${escapeXml(n.code)}"/>`).join("") +
        `</numFmts>`
      : "";
  void defaultFont;
  return (
    XML_DECL +
    `<styleSheet xmlns="${SS_NS}">` +
    `<fonts count="${store.fonts.length}">${fonts}</fonts>` +
    `<fills count="${store.fills.length}">${fills}</fills>` +
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>${borders}</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${store.xfs.length}">${xfXml}</cellXfs>` +
    customNumFmts +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `<dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium9" defaultPivotStyle="PivotStyleLight16"/>` +
    `</styleSheet>`
  );
}

/* ─────────────────────────── Cell normalization ─────────────────────────── */

interface NormCell {
  v: string | number | boolean | null;
  f?: string;
  cached?: number | string | boolean | null;
  style?: XlsxCellStyle;
  isDateString?: boolean;
}

function normalizeCell(cell: XlsxCell): NormCell {
  if (cell === null || cell === undefined) return { v: null };
  if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
    return { v: cell };
  }
  return {
    v: cell.v ?? null,
    f: cell.f,
    cached: cell.cached,
    style: cell.style,
  };
}

/** Convert "YYYY-MM-DD" (or ISO datetime) to an Excel serial number. */
export function dateToSerial(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Excel epoch: 1899-12-30 (accounts for the 1900 leap-year bug).
  return (ms - Date.UTC(1899, 11, 30)) / 86400000;
}

/* ─────────────────────────── Shared strings ─────────────────────────── */

class SharedStrings {
  private map = new Map<string, number>();
  private list: string[] = [];
  add(s: string): number {
    const key = s;
    const existing = this.map.get(key);
    if (existing !== undefined) return existing;
    const idx = this.list.length;
    this.map.set(key, idx);
    this.list.push(s);
    return idx;
  }
  get size() {
    return this.list.length;
  }
  xml(): string {
    const items = this.list
      .map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`)
      .join("");
    return (
      XML_DECL +
      `<sst xmlns="${SS_NS}" count="${this.list.length}" uniqueCount="${this.list.length}">${items}</sst>`
    );
  }
}

/* ─────────────────────────── Sheet XML generation ─────────────────────────── */

interface SheetComputation {
  xml: string;
  grids: Map<string, Grid>; // sheetName -> grid for formula evaluation
}

function cellXml(ref: string, c: NormCell, styleId: number, shared: SharedStrings): string {
  const sAttr = styleId > 0 ? ` s="${styleId}"` : "";
  if (c.f) {
    if (typeof c.cached === "string" && c.cached !== "") {
      // String formula result: t="str" with the text in <v>.
      return `<c r="${ref}"${sAttr} t="str"><f>${escapeXml(c.f)}</f><v>${escapeXml(c.cached)}</v></c>`;
    }
    const v =
      typeof c.cached === "number" ? `<v>${c.cached}</v>` :
      typeof c.cached === "boolean" ? `<v>${c.cached ? 1 : 0}</v>` :
      `<v>0</v>`;
    return `<c r="${ref}"${sAttr}><f>${escapeXml(c.f)}</f>${v}</c>`;
  }
  if (typeof c.v === "number" && Number.isFinite(c.v)) {
    return `<c r="${ref}"${sAttr}><v>${c.v}</v></c>`;
  }
  if (typeof c.v === "boolean") {
    return `<c r="${ref}"${sAttr} t="b"><v>${c.v ? 1 : 0}</v></c>`;
  }
  if (typeof c.v === "string" && c.v !== "") {
    // Dates supplied as ISO strings with date numFmt become serials.
    if (c.style?.numFmt === "date") {
      const serial = dateToSerial(c.v);
      if (serial !== null) return `<c r="${ref}"${sAttr}><v>${serial}</v></c>`;
    }
    const idx = shared.add(c.v);
    return `<c r="${ref}"${sAttr} t="s"><v>${idx}</v></c>`;
  }
  return `<c r="${ref}"${sAttr}/>`;
}

function sheetXml(spec: XlsxSheetSpec, shared: SharedStrings, store: StyleStore, grids: Map<string, Grid>): string {
  const header = spec.headerRow !== false;
  const borders = spec.borders !== false;
  const freeze = spec.freezeHeader !== false && header;

  // Normalize all cells first.
  const normRows = spec.rows.map((r) => r.map(normalizeCell));

  // Compute formula cached values (needs grids of ALL sheets — grids are
  // filled progressively by the caller before sheets are serialized).
  void grids;

  // Column widths: auto-fit unless explicit.
  const colCount = Math.max(1, ...normRows.map((r) => r.length));
  const widths: number[] = [];
  for (let ci = 0; ci < colCount; ci++) {
    const explicit = spec.columns?.[ci];
    const w = typeof explicit === "number" ? explicit : explicit?.width;
    if (w) {
      widths.push(w);
      continue;
    }
    let max = 8;
    for (const row of normRows) {
      const c = row[ci];
      if (!c) continue;
      const text = c.f ? c.f : String(c.v ?? "");
      max = Math.max(max, Math.min(60, text.length + 2));
    }
    widths.push(max);
  }
  const colsXml =
    `<cols>` +
    widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w.toFixed(1)}" customWidth="1"/>`).join("") +
    `</cols>`;

  const rowsXml = normRows
    .map((row, ri) => {
      const isHeader = header && ri === 0;
      const cells = row
        .map((c, ci) => {
          const ref = cellRef(ri, ci);
          const sid = styleIdFor(store, c.style, borders || isHeader, isHeader);
          return cellXml(ref, c, sid, shared);
        })
        .join("");
      const ht = isHeader ? ` ht="24" customHeight="1"` : "";
      return `<row r="${ri + 1}"${ht}>${cells}</row>`;
    })
    .join("");

  const lastRef = cellRef(Math.max(0, normRows.length - 1), Math.max(0, colCount - 1));
  const sheetViews = freeze
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A1" sqref="A1"/></sheetView></sheetViews>`
    : "";

  return (
    XML_DECL +
    `<worksheet xmlns="${SS_NS}" xmlns:r="${OFFICE_REL_NS}">` +
    `<dimension ref="A1:${lastRef}"/>` +
    sheetViews +
    colsXml +
    `<sheetData>${rowsXml}</sheetData>` +
    `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `</worksheet>`
  );
}

/* ─────────────────────────── Theme (minimal Office-ish) ─────────────────────────── */

function themeXml(): string {
  const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
  return (
    XML_DECL +
    `<a:theme xmlns:a="${A}" name="Office Theme">` +
    `<a:themeElements>` +
    `<a:clrScheme name="Office">` +
    `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>` +
    `<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="44546A"/></a:dk2>` +
    `<a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="4472C4"/></a:accent1>` +
    `<a:accent2><a:srgbClr val="ED7D31"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>` +
    `<a:accent4><a:srgbClr val="FFC000"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>` +
    `<a:accent6><a:srgbClr val="70AD47"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="0563C1"/></a:hlink>` +
    `<a:folHlink><a:srgbClr val="954F72"/></a:folHlink>` +
    `</a:clrScheme>` +
    `<a:fontScheme name="Office">` +
    `<a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
    `</a:fontScheme>` +
    `<a:fmtScheme name="Office">` +
    `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
    `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
    `</a:fmtScheme>` +
    `</a:themeElements>` +
    `</a:theme>`
  );
}

/* ─────────────────────────── create_xlsx ─────────────────────────── */

export async function createXlsx(args: CreateXlsxArgs): Promise<{ contentBase64: string; byteLength: number }> {
  if (!Array.isArray(args.sheets) || args.sheets.length === 0) {
    throw new Error("create_xlsx: sheets must be a non-empty array");
  }
  const seen = new Set<string>();
  for (const s of args.sheets) {
    if (!s.name || typeof s.name !== "string") throw new Error("create_xlsx: every sheet needs a name");
    if (seen.has(s.name)) throw new Error(`create_xlsx: duplicate sheet name "${s.name}"`);
    seen.add(s.name);
    if (!Array.isArray(s.rows)) throw new Error(`create_xlsx: sheet "${s.name}" rows must be an array`);
  }

  const shared = new SharedStrings();
  const store = createStyleStore();

  // Pass 1: grids for formula evaluation (raw numeric values only).
  const grids = new Map<string, Grid>();
  for (const spec of args.sheets) {
    grids.set(spec.name, buildGrid(spec.rows, shared));
  }

  // Pass 2: resolve formula cached values in-place.
  const resolvedSheets = args.sheets.map((spec) => ({
    ...spec,
    rows: spec.rows.map((row) =>
      row.map((cell) => {
        const c = normalizeCell(cell);
        if (!c.f) return cell;
        const cached =
          c.cached !== undefined ? c.cached : evalFormula(c.f, grids, spec.name);
        return { ...(typeof cell === "object" && cell !== null ? cell : { v: c.v }), f: c.f, cached } as XlsxCell;
      })
    ),
  }));

  const zip = new JSZip();
  zip.file("[Content_Types].xml", contentTypesXml(resolvedSheets.length));
  zip.file("_rels/.rels", rootRelsXml());
  zip.file("xl/workbook.xml", workbookXml(resolvedSheets, args.activeSheet));
  zip.file("xl/_rels/workbook.xml.rels", workbookRelsXml(resolvedSheets.length));
  zip.file("xl/theme/theme1.xml", themeXml());
  resolvedSheets.forEach((spec, i) => {
    zip.file(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(spec, shared, store, grids));
  });

  // styles.xml and sharedStrings.xml must be written AFTER all sheets have
  // registered their styles/strings.
  zip.file("xl/styles.xml", stylesXml(store, "Calibri", 11));
  zip.file("xl/sharedStrings.xml", shared.xml());

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { contentBase64: buf.toString("base64"), byteLength: buf.length };
}

function contentTypesXml(sheetCount: number): string {
  let overrides =
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`;
  for (let i = 1; i <= sheetCount; i++) {
    overrides += `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
  }
  return (
    XML_DECL +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    overrides +
    `</Types>`
  );
}

function rootRelsXml(): string {
  return (
    XML_DECL +
    `<Relationships xmlns="${REL_NS}">` +
    `<Relationship Id="rId1" Type="${OFFICE_REL_NS}/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`
  );
}

function workbookXml(sheets: XlsxSheetSpec[], activeSheet?: string): string {
  const activeIdx = Math.max(0, sheets.findIndex((s) => s.name === activeSheet));
  const sheetTags = sheets
    .map(
      (s, i) =>
        `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
    )
    .join("");
  return (
    XML_DECL +
    `<workbook xmlns="${SS_NS}" xmlns:r="${OFFICE_REL_NS}">` +
    `<workbookPr/><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="16095" windowHeight="9660" activeTab="${activeIdx}"/></bookViews>` +
    `<sheets>${sheetTags}</sheets>` +
    `<calcPr fullCalcOnLoad="1"/>` +
    `</workbook>`
  );
}

function workbookRelsXml(sheetCount: number): string {
  let rels = "";
  for (let i = 1; i <= sheetCount; i++) {
    rels += `<Relationship Id="rId${i}" Type="${OFFICE_REL_NS}/worksheet" Target="worksheets/sheet${i}.xml"/>`;
  }
  const base = sheetCount + 1;
  rels += `<Relationship Id="rId${base}" Type="${OFFICE_REL_NS}/styles" Target="styles.xml"/>`;
  rels += `<Relationship Id="rId${base + 1}" Type="${OFFICE_REL_NS}/sharedStrings" Target="sharedStrings.xml"/>`;
  rels += `<Relationship Id="rId${base + 2}" Type="${OFFICE_REL_NS}/theme" Target="theme/theme1.xml"/>`;
  return XML_DECL + `<Relationships xmlns="${REL_NS}">${rels}</Relationships>`;
}

/* ─────────────────────────── read_xlsx ─────────────────────────── */

export interface XlsxReadCell {
  v: string | number | boolean | null;
  /** Formula text without '=' when the cell contains one. */
  f?: string;
}

export interface XlsxReadSheet {
  name: string;
  rows: XlsxReadCell[][];
}

export interface ReadXlsxArgs {
  contentBase64: string;
  /** Sheet name or 1-based index. Default: first sheet. */
  sheet?: string | number;
  maxRows?: number;
  maxCols?: number;
}

interface SheetLoc {
  name: string;
  rId: string;
  target: string; // e.g. "worksheets/sheet1.xml"
}

async function loadWorkbook(zip: JSZip) {
  const wbFile = zip.file("xl/workbook.xml");
  if (!wbFile) throw new Error("not a valid .xlsx: missing xl/workbook.xml");
  const wbXml = await wbFile.async("string");
  const relsFile = zip.file("xl/_rels/workbook.xml.rels");
  const relsXml = relsFile ? await relsFile.async("string") : "";
  const relTargets = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"|<Relationship\b[^>]*\bTarget="([^"]+)"[^>]*\bId="([^"]+)"/g)) {
    const id = m[1] ?? m[4];
    const target = m[2] ?? m[3];
    if (id && target) relTargets.set(id, target.replace(/^\//, ""));
  }

  const sheets: SheetLoc[] = [];
  const sheetRe = /<sheet\b[^>]*\bname="([^"]*)"[^>]*\br:id="([^"]+)"|<sheet\b[^>]*\br:id="([^"]+)"[^>]*\bname="([^"]*)"/g;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const name = sm[1] ?? sm[4];
    const rId = sm[2] ?? sm[3];
    sheets.push({ name: unescapeXml(name), rId, target: "" });
  }
  for (const s of sheets) {
    const t = relTargets.get(s.rId);
    if (!t) throw new Error(`xlsx: no relationship target for sheet "${s.name}" (${s.rId})`);
    s.target = t.startsWith("xl/") ? t.slice(3) : t;
  }
  return { sheets, wbXml };
}

async function loadSharedStrings(zip: JSZip): Promise<string[]> {
  const f = zip.file("xl/sharedStrings.xml");
  if (!f) return [];
  const xml = await f.async("string");
  const out: string[] = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const texts: string[] = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let t: RegExpExecArray | null;
    while ((t = tRe.exec(m[1])) !== null) texts.push(unescapeXml(t[1]));
    out.push(texts.join(""));
  }
  return out;
}

const CELL_RE = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g;
const ATTR_RE = /([\w:]+)="([^"]*)"/g;

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  let m: RegExpExecArray | null;
  ATTR_RE.lastIndex = 0;
  while ((m = ATTR_RE.exec(s)) !== null) out[m[1]] = m[2];
  return out;
}

async function readSheetXml(zip: JSZip, target: string, shared: string[], maxRows: number, maxCols: number): Promise<XlsxReadCell[][]> {
  const path = target.startsWith("xl/") ? target : `xl/${target}`;
  const f = zip.file(path);
  if (!f) throw new Error(`xlsx: worksheet part missing: ${path}`);
  const xml = await f.async("string");

  // Map row number -> cells, honoring sparse rows.
  const rowMap = new Map<number, XlsxReadCell[]>();
  const rowRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowNum = Number(rm[1]);
    if (rowNum > maxRows) continue;
    const cells: XlsxReadCell[] = [];
    CELL_RE.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = CELL_RE.exec(rm[2])) !== null) {
      const attrs = parseAttrs(cm[1] ?? cm[3] ?? "");
      const ref = attrs.r ?? "";
      const colM = /^([A-Za-z]{1,3})\d+$/.exec(ref);
      const ci = colM ? colIndex(colM[1]) : cells.length;
      if (ci >= maxCols) continue;
      const inner = cm[2] ?? "";
      const type = attrs.t ?? "n";
      let v: string | number | boolean | null = null;
      let formula: string | undefined;
      const fm = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/.exec(inner);
      if (fm) formula = unescapeXml(fm[1]);
      const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
      const im = /<is>[\s\S]*?<t(?:\s[^>]*)?>([\s\S]*?)<\/t>[\s\S]*?<\/is>/.exec(inner);
      if (type === "s" && vm) {
        const idx = Number(vm[1]);
        v = shared[idx] ?? null;
      } else if (type === "inlineStr" && im) {
        v = unescapeXml(im[1]);
      } else if (type === "str" && vm) {
        v = unescapeXml(vm[1]);
      } else if (type === "b" && vm) {
        v = vm[1] === "1";
      } else if (type === "e" && vm) {
        v = unescapeXml(vm[1]);
      } else if (vm) {
        const num = Number(vm[1]);
        v = Number.isFinite(num) ? num : unescapeXml(vm[1]);
      } else if (im) {
        v = unescapeXml(im[1]);
      }
      while (cells.length < ci) cells.push({ v: null });
      cells[ci] = { v, ...(formula ? { f: formula } : {}) };
    }
    if (cells.length > 0) rowMap.set(rowNum, cells);
  }

  const maxRow = Math.min(maxRows, Math.max(0, ...rowMap.keys()));
  const rows: XlsxReadCell[][] = [];
  for (let r = 1; r <= maxRow; r++) {
    rows.push(rowMap.get(r) ?? []);
  }
  return rows;
}

export async function readXlsx(args: ReadXlsxArgs): Promise<{ sheets: string[]; sheet?: XlsxReadSheet; all?: XlsxReadSheet[] }> {
  const zip = await JSZip.loadAsync(Buffer.from(args.contentBase64, "base64"));
  const { sheets } = await loadWorkbook(zip);
  const shared = await loadSharedStrings(zip);
  const maxRows = Math.max(1, Math.min(args.maxRows ?? 1000, 100000));
  const maxCols = Math.max(1, Math.min(args.maxCols ?? 200, 1000));

  const names = sheets.map((s) => s.name);
  let selected: SheetLoc | undefined;
  if (args.sheet === undefined) selected = sheets[0];
  else if (typeof args.sheet === "number") {
    selected = sheets[args.sheet - 1];
    if (!selected) throw new Error(`xlsx: sheet index ${args.sheet} out of range (1..${sheets.length})`);
  } else {
    selected = sheets.find((s) => s.name === args.sheet);
    if (!selected) throw new Error(`xlsx: sheet "${args.sheet}" not found. Available: ${names.join(", ")}`);
  }

  const rows = await readSheetXml(zip, selected.target, shared, maxRows, maxCols);
  return {
    sheets: names,
    sheet: { name: selected.name, rows },
  };
}

/* ─────────────────────────── update_formulas ─────────────────────────── */

export interface XlsxUpdate {
  /** A1-style cell ref, e.g. "B2". */
  cell: string;
  /** Formula without '='; omit to only set a literal value. */
  formula?: string;
  /** Literal value (number/string/boolean). */
  value?: string | number | boolean | null;
}

export interface UpdateFormulasArgs {
  contentBase64?: string;
  inputPath?: string;
  /** Write result here; otherwise returns base64. */
  outputPath?: string;
  /** Sheet name or 1-based index. */
  sheet?: string | number;
  updates: XlsxUpdate[];
}

function resolveInputBytes(args: { contentBase64?: string; inputPath?: string }): Buffer {
  if (args.contentBase64) return Buffer.from(args.contentBase64, "base64");
  if (args.inputPath) {
    if (args.inputPath.includes("\0")) throw new Error("invalid inputPath");
    return readFileSync(args.inputPath);
  }
  throw new Error("update_formulas: provide contentBase64 or inputPath");
}

function safeOutputPath(p: string | undefined): string | null {
  if (!p) return null;
  if (p.includes("\0") || p.startsWith("/") || /^[a-zA-Z]:$/.test(p)) {
    // Windows absolute paths like C:\ are fine; only reject NUL/relative-traversal weirdness lightly.
    if (p.includes("\0")) throw new Error("invalid outputPath");
  }
  return p;
}

function writeOutput(buf: Buffer, outputPath: string | null): { contentBase64?: string; outputPath?: string } {
  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, buf);
    return { outputPath };
  }
  return { contentBase64: buf.toString("base64") };
}

/* ─────────────────────────── Cell upsert (update_formulas) ─────────────────────────── */

/**
 * Insert or replace a <c> element for `ref` inside sheet XML.
 * The cell's existing style index (s="…") is always preserved; `tAttr` is
 * the explicit cell type attribute ("" = numeric/default).
 */
function upsertCell(sheetXmlText: string, ref: string, inner: string, tAttr: string): string {
  const cellRe = new RegExp(`<c\\b[^>]*\\br="${ref}"[^>]*(?:/>|>[\\s\\S]*?<\\/c>)`);
  const m = sheetXmlText.match(cellRe);
  const newCell = (sAttr: string) => `<c r="${ref}"${sAttr}${tAttr}>${inner}</c>`;
  if (m) {
    const sAttr = /\bs="\d+"/.exec(m[0])?.[0] ?? "";
    return sheetXmlText.replace(m[0], newCell(sAttr));
  }
  const rowNum = (parseCellRef(ref)?.row ?? 0) + 1;
  const rowRe = new RegExp(`<row\\b[^>]*\\br="${rowNum}"[^>]*>[\\s\\S]*?<\\/row>`);
  const rm = sheetXmlText.match(rowRe);
  const cell = newCell("");
  if (rm) {
    // Append at row end; Excel accepts cells in any order within a row.
    return sheetXmlText.replace(rm[0], rm[0].replace(/<\/row>$/, `${cell}</row>`));
  }
  const newRow = `<row r="${rowNum}">${cell}</row>`;
  if (/<sheetData\s*\/>/.test(sheetXmlText)) {
    return sheetXmlText.replace(/<sheetData\s*\/>/, `<sheetData>${newRow}</sheetData>`);
  }
  if (/<\/sheetData>/.test(sheetXmlText)) {
    const rowNums = [...sheetXmlText.matchAll(/<row\b[^>]*\br="(\d+)"/g)].map((x) => Number(x[1]));
    const next = rowNums.filter((r) => r > rowNum).sort((a, b) => a - b)[0];
    if (next !== undefined) {
      const re = new RegExp(`<row\\b[^>]*\\br="${next}"[^>]*>[\\s\\S]*?<\\/row>`);
      return sheetXmlText.replace(re, (mm) => newRow + mm);
    }
    return sheetXmlText.replace(/<\/sheetData>/, `${newRow}</sheetData>`);
  }
  return sheetXmlText;
}

export async function updateFormulas(args: UpdateFormulasArgs): Promise<{
  updated: { cell: string; before: unknown; after: unknown }[];
  contentBase64?: string;
  outputPath?: string;
}> {
  const buf = resolveInputBytes(args);
  const zip = await JSZip.loadAsync(buf);
  const { sheets } = await loadWorkbook(zip);
  // Mutable shared-string table preserving existing entries (incl. duplicates).
  const sstList = await loadSharedStrings(zip);
  const sstMap = new Map<string, number>();
  sstList.forEach((s, i) => { if (!sstMap.has(s)) sstMap.set(s, i); });
  const sstIndex = (s: string): number => {
    const ex = sstMap.get(s);
    if (ex !== undefined) return ex;
    const idx = sstList.length;
    sstList.push(s);
    sstMap.set(s, idx);
    return idx;
  };

  const target =
    args.sheet === undefined ? sheets[0]
    : typeof args.sheet === "number" ? sheets[args.sheet - 1]
    : sheets.find((s) => s.name === args.sheet);
  if (!target) throw new Error("update_formulas: sheet not found");

  const path = target.target.startsWith("xl/") ? target.target : `xl/${target.target}`;
  const sheetFile = zip.file(path);
  if (!sheetFile) throw new Error(`update_formulas: worksheet part missing: ${path}`);
  let sheetXmlText = await sheetFile.async("string");

  const beforeRows = await readSheetXml(zip, target.target, sstList, 100000, 1000);
  const beforeMap = new Map<string, unknown>();
  beforeRows.forEach((row, ri) =>
    row.forEach((cell, ci) => {
      if (cell.v !== null || cell.f) beforeMap.set(cellRef(ri, ci), cell.f ? `=${cell.f}` : cell.v);
    })
  );

  const updated: { cell: string; before: unknown; after: unknown }[] = [];

  for (const u of args.updates ?? []) {
    const ref = u.cell.toUpperCase();
    if (!parseCellRef(ref)) throw new Error(`update_formulas: invalid cell ref "${u.cell}"`);
    let inner = "";
    let tAttr = "";
    if (u.formula) {
      inner = `<f>${escapeXml(u.formula)}</f>`;
    } else if (typeof u.value === "number" && Number.isFinite(u.value)) {
      inner = `<v>${u.value}</v>`;
    } else if (typeof u.value === "boolean") {
      inner = `<v>${u.value ? 1 : 0}</v>`;
      tAttr = ' t="b"';
    } else if (typeof u.value === "string" && u.value !== "") {
      const idx = sstIndex(u.value);
      inner = `<v>${idx}</v>`;
      tAttr = ' t="s"';
    }
    // NOTE: formula cells intentionally carry no cached <v> here — callers
    // that need cached values should use create_xlsx; fullCalcOnLoad=1 makes
    // Excel recompute on open regardless.
    sheetXmlText = upsertCell(sheetXmlText, ref, inner, tAttr);
    const after = u.formula ? `=${u.formula}` : (u.value ?? null);
    updated.push({ cell: ref, before: beforeMap.get(ref) ?? null, after });
  }

  // Ensure fullCalcOnLoad so Excel/LibreOffice recalc formulas on open.
  const wbFile = zip.file("xl/workbook.xml");
  if (wbFile) {
    let wb = await wbFile.async("string");
    if (!wb.includes("fullCalcOnLoad")) {
      wb = wb.includes("<calcPr")
        ? wb.replace(/<calcPr\b[^>]*\/>/, (m) => m.replace(/\/>$/, ' fullCalcOnLoad="1"/>'))
        : wb.replace(/<\/workbook>/, `<calcPr fullCalcOnLoad="1"/></workbook>`);
      zip.file("xl/workbook.xml", wb);
    }
  }

  // Persist sharedStrings (may have grown); register the part if the
  // workbook did not have one (foreign files may only use inlineStr).
  const sstItems = sstList.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join("");
  zip.file("xl/sharedStrings.xml",
    XML_DECL + `<sst xmlns="${SS_NS}" count="${sstList.length}" uniqueCount="${sstList.length}">${sstItems}</sst>`);
  await ensureWorkbookPart(zip, "sharedStrings", "xl/sharedStrings.xml",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml");
  zip.file(path, sheetXmlText);
  const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { updated, ...writeOutput(out, safeOutputPath(args.outputPath)) };
}

/* ─────────────────────────── build_summary_sheet ─────────────────────────── */

export interface BuildSummaryArgs {
  contentBase64?: string;
  inputPath?: string;
  outputPath?: string;
  /** Source sheet name or 1-based index. Default first sheet. */
  sourceSheet?: string | number;
  /** Target sheet name; replaced if it exists, appended otherwise. */
  targetSheet?: string;
}

const STATS = [
  { label: "Count (numeric)", fn: "COUNT" },
  { label: "Count (non-empty)", fn: "COUNTA" },
  { label: "Sum", fn: "SUM" },
  { label: "Average", fn: "AVERAGE" },
  { label: "Min", fn: "MIN" },
  { label: "Max", fn: "MAX" },
] as const;

function isNumericColumn(rows: XlsxReadCell[][], ci: number): boolean {
  let seen = 0;
  for (const row of rows.slice(1)) {
    const c = row[ci];
    if (c && typeof c.v === "number") seen++;
    if (seen >= 2) return true;
  }
  return false;
}

/* The summary sheet is injected surgically into the existing ZIP (other
   sheets keep their original parts, styles and formatting untouched). Its
   cells use inlineStr so sharedStrings.xml does not need to grow, and four
   dedicated cellXfs are appended to styles.xml for title/header/label/value
   formatting. */

interface SummaryStyles {
  title: number;
  header: number;
  label: number;
  value: number;
}

function bumpAttr(xml: string, tag: string, delta: number): string {
  return xml.replace(new RegExp(`(<${tag}\\b[^>]*\\bcount=")(\\d+)(")`), (_m, a, n, b) => `${a}${Number(n) + delta}${b}`);
}

function insertBefore(xml: string, closeTag: string, fragment: string): string {
  const idx = xml.lastIndexOf(closeTag);
  return idx === -1 ? xml : xml.slice(0, idx) + fragment + xml.slice(idx);
}

/** Append the four summary styles to styles.xml (or create a minimal one). */
async function ensureSummaryStyles(zip: JSZip): Promise<SummaryStyles> {
  const styleFile = zip.file("xl/styles.xml");
  const BOLD_FONT = `<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>`;
  const TITLE_FONT = `<font><b/><sz val="14"/><color rgb="FF1F4E79"/><name val="Calibri"/><family val="2"/></font>`;
  const FILL = `<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill>`;

  if (!styleFile) {
    // Foreign workbook without styles.xml — build a minimal one and register it.
    const store = createStyleStore();
    const title = styleIdFor(store, { bold: true, fontColor: "1F4E79" }, false, false);
    const header = styleIdFor(store, { bold: true, fill: "DDEBF7", align: "center" }, false, false);
    const label = styleIdFor(store, { bold: true }, false, false);
    const value = styleIdFor(store, { numFmt: "decimal" }, false, false);
    zip.file("xl/styles.xml", stylesXml(store, "Calibri", 11));
    await ensureWorkbookPart(zip, "styles", "xl/styles.xml",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml");
    return { title, header, label, value };
  }

  let xml = await styleFile.async("string");
  const countOf = (tag: string) => {
    const m = new RegExp(`<${tag}\\b[^>]*\\bcount="(\\d+)"`).exec(xml);
    return m ? Number(m[1]) : 0;
  };
  const fontCount = countOf("fonts");
  const fillCount = countOf("fills");
  const xfCount = countOf("cellXfs");

  // Append fonts (bold = fontCount, title = fontCount+1) and fill.
  xml = insertBefore(xml, "</fonts>", BOLD_FONT + TITLE_FONT);
  xml = insertBefore(xml, "</fills>", FILL);
  xml = bumpAttr(xml, "fonts", 2);
  xml = bumpAttr(xml, "fills", 1);

  const xf = (fontId: number, fillId: number, numFmtId: number, align = ""): string =>
    `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" ` +
    `applyFont="1" applyFill="${fillId ? 1 : 0}" applyNumberFormat="${numFmtId ? 1 : 0}" ` +
    `applyAlignment="${align ? 1 : 0}">${align ? `<alignment horizontal="${align}"/>` : ""}</xf>`;
  const xfs =
    xf(fontCount + 1, 0, 0) +      // title
    xf(fontCount, fillCount, 0, "center") + // header
    xf(fontCount, 0, 0) +           // label (bold)
    xf(0, 0, 2);                    // value (built-in 0.00)
  if (xml.includes("</cellXfs>")) {
    xml = insertBefore(xml, "</cellXfs>", xfs);
    xml = bumpAttr(xml, "cellXfs", 4);
  } else {
    // Self-closing <cellXfs .../> — expand it.
    xml = xml.replace(/<cellXfs\b[^>]*\/>/, `<cellXfs count="${xfCount + 4}">${xfs}</cellXfs>`);
  }
  zip.file("xl/styles.xml", xml);
  return { title: xfCount, header: xfCount + 1, label: xfCount + 2, value: xfCount + 3 };
}

/** Ensure styles.xml is registered in [Content_Types].xml + workbook rels. */
async function ensureWorkbookPart(zip: JSZip, relIdHint: string, partPath: string, contentType: string): Promise<void> {
  const ctFile = zip.file("[Content_Types].xml");
  if (ctFile) {
    let ct = await ctFile.async("string");
    const override = `<Override PartName="/${partPath}" ContentType="${contentType}"/>`;
    if (!ct.includes(`PartName="/${partPath}"`)) {
      ct = ct.includes("</Types>") ? ct.replace("</Types>", `${override}</Types>`) : ct + override;
      zip.file("[Content_Types].xml", ct);
    }
  }
  const relsFile = zip.file("xl/_rels/workbook.xml.rels");
  if (relsFile) {
    let rels = await relsFile.async("string");
    if (!rels.includes(`Target="${partPath.replace(/^xl\//, "")}"`) && !rels.includes(`Target="/${partPath}"`)) {
      const ids = [...rels.matchAll(/\bId="rId(\d+)"/g)].map((m) => Number(m[1]));
      const nextId = Math.max(0, ...ids) + 1;
      const type = contentType.includes("styles")
        ? `${OFFICE_REL_NS}/styles`
        : `${OFFICE_REL_NS}/${relIdHint}`;
      const rel = `<Relationship Id="rId${nextId}" Type="${type}" Target="${partPath.replace(/^xl\//, "")}"/>`;
      rels = rels.includes("</Relationships>")
        ? rels.replace("</Relationships>", `${rel}</Relationships>`)
        : rels + rel;
      zip.file("xl/_rels/workbook.xml.rels", rels);
    }
  }
}

function sanitizeSheetName(name: string): string {
  const clean = name.replace(/[\\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 31);
  return clean || "Summary";
}

function escAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

function summaryCell(ref: string, xf: number | null, content: string): string {
  const s = xf !== null ? ` s="${xf}"` : "";
  return `<c r="${ref}"${s}>${content}</c>`;
}

function summaryTextCell(ref: string, xf: number | null, text: string): string {
  return `<c r="${ref}"${xf !== null ? ` s="${xf}"` : ""} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function summarySheetXml(rows: string[]): string {
  const lastRow = rows.length;
  return (
    XML_DECL +
    `<worksheet xmlns="${SS_NS}" xmlns:r="${OFFICE_REL_NS}">` +
    `<dimension ref="A1:C${lastRow}"/>` +
    `<cols><col min="1" max="1" width="26" customWidth="1"/><col min="2" max="2" width="20" customWidth="1"/><col min="3" max="3" width="18" customWidth="1"/></cols>` +
    `<sheetData>${rows.join("")}</sheetData>` +
    `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `</worksheet>`
  );
}

/** Insert a new sheet part into an existing workbook ZIP, or overwrite the
    part of a sheet that already has `name`. */
async function addOrReplaceSheet(zip: JSZip, name: string, sheetXml: string): Promise<void> {
  const { sheets } = await loadWorkbook(zip);
  const existing = sheets.find((s) => s.name === name);
  if (existing) {
    const p = existing.target.startsWith("xl/") ? existing.target : `xl/${existing.target}`;
    zip.file(p, sheetXml);
    return;
  }

  // Next free worksheet part index.
  let maxN = 0;
  for (const f of Object.keys(zip.files)) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(f);
    if (m) maxN = Math.max(maxN, Number(m[1]));
  }
  const partName = `sheet${maxN + 1}.xml`;
  const partPath = `xl/worksheets/${partName}`;
  zip.file(partPath, sheetXml);

  // workbook.xml — append <sheet> before </sheets>.
  const wbFile = zip.file("xl/workbook.xml");
  let wb = await wbFile!.async("string");
  const ids = [...wb.matchAll(/\bsheetId="(\d+)"/g)].map((m) => Number(m[1]));
  const sheetId = Math.max(0, ...ids) + 1;
  const relsFile = zip.file("xl/_rels/workbook.xml.rels");
  const relsXml = relsFile ? await relsFile.async("string") : "";
  const rIds = [...relsXml.matchAll(/\bId="rId(\d+)"/g)].map((m) => Number(m[1]));
  const rId = `rId${Math.max(0, ...rIds) + 1}`;
  const sheetTag = `<sheet name="${escAttr(name)}" sheetId="${sheetId}" r:id="${rId}"/>`;
  wb = wb.includes("</sheets>")
    ? wb.replace("</sheets>", `${sheetTag}</sheets>`)
    : wb.replace(/<\/workbook>/, `<sheets>${sheetTag}</sheets></workbook>`);
  if (!wb.includes("fullCalcOnLoad")) {
    wb = wb.includes("<calcPr")
      ? wb.replace(/<calcPr\b[^>]*\/>/, (m) => m.replace(/\/>$/, ' fullCalcOnLoad="1"/>'))
      : wb.replace(/<\/workbook>/, `<calcPr fullCalcOnLoad="1"/></workbook>`);
  }
  zip.file("xl/workbook.xml", wb);

  // workbook rels.
  if (relsFile) {
    const rel = `<Relationship Id="${rId}" Type="${OFFICE_REL_NS}/worksheet" Target="worksheets/${partName}"/>`;
    const rels = relsXml.includes("</Relationships>")
      ? relsXml.replace("</Relationships>", `${rel}</Relationships>`)
      : relsXml + rel;
    zip.file("xl/_rels/workbook.xml.rels", rels);
  }

  // [Content_Types].xml override.
  const ctFile = zip.file("[Content_Types].xml");
  if (ctFile) {
    let ct = await ctFile.async("string");
    const override = `<Override PartName="/${partPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
    if (!ct.includes(`PartName="/${partPath}"`)) {
      ct = ct.includes("</Types>") ? ct.replace("</Types>", `${override}</Types>`) : ct + override;
      zip.file("[Content_Types].xml", ct);
    }
  }
}

export async function buildSummarySheet(args: BuildSummaryArgs): Promise<{
  summary: { sheet: string; stats: { column: string; values: Record<string, number> }[] };
  contentBase64?: string;
  outputPath?: string;
}> {
  const buf = resolveInputBytes(args);
  const zip = await JSZip.loadAsync(buf);
  const { sheets } = await loadWorkbook(zip);
  const shared = await loadSharedStrings(zip);

  const src =
    args.sourceSheet === undefined ? sheets[0]
    : typeof args.sourceSheet === "number" ? sheets[args.sourceSheet - 1]
    : sheets.find((s) => s.name === args.sourceSheet);
  if (!src) throw new Error("build_summary_sheet: source sheet not found");

  const rows = await readSheetXml(zip, src.target, shared, 100000, 1000);
  if (rows.length === 0) throw new Error("build_summary_sheet: source sheet is empty");

  const targetName = sanitizeSheetName(args.targetSheet ?? "Summary");
  const styles = await ensureSummaryStyles(zip);

  // Header row = first row; numeric columns need >=2 numeric data cells.
  const header = rows[0].map((c, i) => {
    const v = c.v;
    return v === null || v === undefined || v === "" ? colLetter(i) : String(v);
  });
  const lastRow = rows.length; // 1-based index of last row (header = row 1)
  const srcRef = sheetQuote(src.name);

  const xmlRows: string[] = [];
  xmlRows.push(`<row r="1">${summaryTextCell("A1", styles.title, `Summary of "${src.name}"`)}</row>`);
  xmlRows.push(
    `<row r="3">` +
    summaryTextCell("A3", styles.header, "Column") +
    summaryTextCell("B3", styles.header, "Statistic") +
    summaryTextCell("C3", styles.header, "Value") +
    `</row>`
  );

  // Grids for cached values (source sheet only — formulas reference it).
  const gridNums = new Map<string, number>();
  const gridRaw = new Map<string, unknown>();
  rows.forEach((row, ri) =>
    row.forEach((cell, ci) => {
      const ref = cellRef(ri, ci);
      gridRaw.set(ref, cell.v);
      if (typeof cell.v === "number") gridNums.set(ref, cell.v);
    })
  );
  const grids = new Map<string, Grid>([[src.name, { nums: gridNums, raw: gridRaw }]]);

  const statsResult: { column: string; values: Record<string, number> }[] = [];
  let outRow = 4;

  header.forEach((colName, ci) => {
    if (!isNumericColumn(rows, ci)) return;
    const colL = colLetter(ci);
    const range = `${srcRef}!${colL}2:${colL}${lastRow}`;
    const values: Record<string, number> = {};
    STATS.forEach((stat, si) => {
      const formula = `${stat.fn}(${range})`;
      const cached = evalFormula(formula, grids, src.name) ?? 0;
      values[stat.fn] = cached;
      const cells: string[] = [];
      if (si === 0) cells.push(summaryTextCell(`A${outRow}`, styles.label, colName));
      cells.push(summaryTextCell(`B${outRow}`, null, stat.label));
      cells.push(
        summaryCell(`C${outRow}`, styles.value,
          `<f>${escapeXml(formula)}</f><v>${cached}</v>`)
      );
      xmlRows.push(`<row r="${outRow}">${cells.join("")}</row>`);
      outRow++;
    });
    statsResult.push({ column: colName, values });
  });

  if (statsResult.length === 0) {
    xmlRows.push(
      `<row r="${outRow}">` +
      summaryTextCell(`A${outRow}`, null, "No numeric columns detected in the source sheet.") +
      `</row>`
    );
  }

  const sheetXml = summarySheetXml(xmlRows);
  await addOrReplaceSheet(zip, targetName, sheetXml);

  const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return {
    summary: { sheet: targetName, stats: statsResult },
    ...writeOutput(out, safeOutputPath(args.outputPath)),
  };
}
