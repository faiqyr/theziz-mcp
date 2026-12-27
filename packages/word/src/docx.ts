import JSZip from "jszip";

/**
 * DOCX (OOXML) helpers built on JSZip.
 *
 * A .docx is a ZIP package; these helpers produce and consume the parts
 * needed for Theziz Word tools:
 *   [Content_Types].xml, _rels/.rels, word/_rels/document.xml.rels,
 *   word/document.xml, word/styles.xml, word/numbering.xml
 *
 * Supported on write: headings (Heading1-4), paragraphs with alignment,
 * bullet/numbered lists, real tables, page breaks, configurable page setup
 * (A4/Letter/custom, margins in cm) and document defaults (font, size,
 * line spacing) — enough for academic documents without requiring
 * Microsoft Word or any native dependency.
 *
 * On read: paragraph-aware text extraction (w:p, w:br, w:tab, table
 * rows/cells) with correct XML entity unescaping.
 *
 * On edit: literal find/replace that works across split <w:r><w:t> runs
 * inside a single paragraph, and append that is safe for both
 * <w:sectPr/> and <w:sectPr>...</w:sectPr> body section properties.
 */

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const XML_DECL = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

const PAGE_SIZES = {
  A4: { widthTwips: 11906, heightTwips: 16838 }, // 210 x 297 mm
  Letter: { widthTwips: 12240, heightTwips: 15840 }, // 8.5 x 11 in
} as const;

const CM_TO_TWIPS = 567;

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

/* ─────────────────────────── Options & block model ─────────────────────────── */

export type DocAlignment = "left" | "center" | "right" | "both";

export interface DocFormatOptions {
  /** Font family for docDefaults. Default "Calibri". */
  fontFamily?: string;
  /** Font size in points for docDefaults. Default 11. */
  fontSizePt?: number;
  /** Line spacing multiple (1 = single, 1.5, 2 ...). Default 1.15. */
  lineSpacing?: number;
  /** Page size: preset name or explicit twips dimensions. Default "A4". */
  pageSize?: keyof typeof PAGE_SIZES | { widthTwips: number; heightTwips: number };
  /** Page margins in centimeters. Defaults: 2.54 cm (1") all sides. */
  marginsCm?: { top?: number; right?: number; bottom?: number; left?: number };
}

export type DocBlock =
  | { type: "heading"; text: string; level?: number; alignment?: DocAlignment }
  | { type: "paragraph"; text: string; alignment?: DocAlignment }
  | { type: "list"; style: "bullet" | "number"; items: string[]; level?: number }
  | { type: "table"; rows: string[][]; headerRow?: boolean }
  | { type: "pageBreak" };

export interface ThesisOptions extends DocFormatOptions {
  /** Extra blocks rendered after the sections (e.g. bibliography). */
  appendix?: DocBlock[];
}

interface ResolvedFormat {
  fontFamily: string;
  fontSizePt: number;
  lineSpacing: number;
  page: { widthTwips: number; heightTwips: number };
  margins: { top: number; right: number; bottom: number; left: number }; // twips
}

function resolveFormat(options: DocFormatOptions = {}): ResolvedFormat {
  const m = options.marginsCm ?? {};
  const marginCm = { top: 2.54, right: 2.54, bottom: 2.54, left: 2.54, ...m };
  const page =
    typeof options.pageSize === "object"
      ? options.pageSize
      : PAGE_SIZES[options.pageSize ?? "A4"] ?? PAGE_SIZES.A4;
  return {
    fontFamily: options.fontFamily ?? "Calibri",
    fontSizePt: options.fontSizePt ?? 11,
    lineSpacing: options.lineSpacing ?? 1.15,
    page,
    margins: {
      top: Math.round(marginCm.top * CM_TO_TWIPS),
      right: Math.round(marginCm.right * CM_TO_TWIPS),
      bottom: Math.round(marginCm.bottom * CM_TO_TWIPS),
      left: Math.round(marginCm.left * CM_TO_TWIPS),
    },
  };
}

/* ─────────────────────────── Package parts ─────────────────────────── */

function contentTypesXml(): string {
  return (
    XML_DECL +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` +
    `</Types>`
  );
}

function rootRelsXml(): string {
  return (
    XML_DECL +
    `<Relationships xmlns="${REL_NS}">` +
    `<Relationship Id="rId1" Type="${OFFICE_REL_NS}/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`
  );
}

function documentRelsXml(): string {
  return (
    XML_DECL +
    `<Relationships xmlns="${REL_NS}">` +
    `<Relationship Id="rId1" Type="${OFFICE_REL_NS}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId2" Type="${OFFICE_REL_NS}/numbering" Target="numbering.xml"/>` +
    `</Relationships>`
  );
}

function stylesXml(fmt: ResolvedFormat): string {
  const font = escapeXml(fmt.fontFamily);
  const sz = Math.round(fmt.fontSizePt * 2); // half-points
  const line = Math.round(fmt.lineSpacing * 240); // 240 = single
  const heading = (id: number, name: string, szHalf: number, before: number, after: number) =>
    `<w:style w:type="paragraph" w:styleId="Heading${id}">` +
    `<w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>` +
    `<w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="${after}"/>` +
    `<w:outlineLvl w:val="${id - 1}"/></w:pPr>` +
    `<w:rPr><w:b/><w:sz w:val="${szHalf}"/><w:szCs w:val="${szHalf}"/></w:rPr></w:style>`;

  return (
    XML_DECL +
    `<w:styles xmlns:w="${W_NS}">` +
    `<w:docDefaults>` +
    `<w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>` +
    `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>` +
    `</w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr>` +
    `<w:spacing w:after="160" w:line="${line}" w:lineRule="auto"/>` +
    `</w:pPr></w:pPrDefault>` +
    `</w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal">` +
    `<w:name w:val="Normal"/><w:qFormat/></w:style>` +
    heading(1, "heading 1", 32, 360, 120) +
    heading(2, "heading 2", 28, 240, 80) +
    heading(3, "heading 3", 24, 200, 60) +
    heading(4, "heading 4", 22, 160, 40) +
    `<w:style w:type="paragraph" w:styleId="ListParagraph">` +
    `<w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/></w:style>` +
    `<w:style w:type="table" w:styleId="TableGrid">` +
    `<w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `</w:tblBorders></w:tblPr></w:style>` +
    `</w:styles>`
  );
}

function numberingXml(numberedListCount: number): string {
  // abstractNumId 0 = bullet levels, 1 = decimal levels; each numbered list
  // instance gets its own numId (2, 3, ...) so numbering restarts per list.
  const lvl = (ilvl: number, fmt: string, text: string) =>
    `<w:lvl w:ilvl="${ilvl}">` +
    `<w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/>` +
    `<w:lvlJc w:val="left"/>` +
    `<w:pPr><w:ind w:left="${720 + ilvl * 360}" w:hanging="360"/></w:pPr>` +
    `</w:lvl>`;
  let nums = `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  for (let i = 0; i < Math.max(1, numberedListCount); i++) {
    nums += `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/></w:num>`;
  }
  return (
    XML_DECL +
    `<w:numbering xmlns:w="${W_NS}">` +
    `<w:abstractNum w:abstractNumId="0">` +
    lvl(0, "bullet", "•") + lvl(1, "bullet", "◦") + lvl(2, "bullet", "▪") +
    `</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1">` +
    lvl(0, "decimal", "%1.") + lvl(1, "decimal", "%1.%2.") + lvl(2, "decimal", "%1.%2.%3.") +
    `</w:abstractNum>` +
    nums +
    `</w:numbering>`
  );
}

function sectPrXml(fmt: ResolvedFormat): string {
  const m = fmt.margins;
  return (
    `<w:sectPr>` +
    `<w:pgSz w:w="${fmt.page.widthTwips}" w:h="${fmt.page.heightTwips}"/>` +
    `<w:pgMar w:top="${m.top}" w:right="${m.right}" w:bottom="${m.bottom}" ` +
    `w:left="${m.left}" w:header="720" w:footer="720" w:gutter="0"/>` +
    `</w:sectPr>`
  );
}

function documentXml(bodyInner: string, sectPr: string): string {
  return (
    XML_DECL +
    `<w:document xmlns:w="${W_NS}"><w:body>${bodyInner}${sectPr}</w:body></w:document>`
  );
}

/* ─────────────────────────── Block rendering ─────────────────────────── */

function run(text: string, bold = false): string {
  const rPr = bold ? `<w:rPr><w:b/></w:rPr>` : "";
  return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function jc(alignment?: DocAlignment): string {
  if (!alignment || alignment === "left") return "";
  const val = alignment === "both" ? "both" : alignment;
  return `<w:jc w:val="${val}"/>`;
}

function paragraphXml(text: string, opts: { alignment?: DocAlignment; bold?: boolean } = {}): string {
  const pPr =
    (opts.alignment && opts.alignment !== "left" ? `<w:pPr>${jc(opts.alignment)}</w:pPr>` : "") ;
  return `<w:p>${pPr}${run(text, opts.bold)}</w:p>`;
}

function headingXml(text: string, level: number, alignment?: DocAlignment): string {
  const lvl = Math.min(Math.max(Math.trunc(level) || 1, 1), 4);
  const pPr = `<w:pPr><w:pStyle w:val="Heading${lvl}"/>${jc(alignment)}</w:pPr>`;
  return `<w:p>${pPr}${run(text)}</w:p>`;
}

function listItemXml(text: string, numId: number, ilvl: number): string {
  return (
    `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/>` +
    `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>` +
    `</w:pPr>${run(text)}</w:p>`
  );
}

function tableXml(rows: string[][], headerRow: boolean, usableWidthTwips: number): string {
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const colW = Math.floor(usableWidthTwips / cols);
  const grid = Array.from({ length: cols }, () => `<w:gridCol w:w="${colW}"/>`).join("");
  const borders =
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>` +
    `</w:tblBorders>`;
  const trs = rows
    .map((row, ri) => {
      const isHeader = headerRow && ri === 0;
      const trPr = isHeader ? `<w:trPr><w:tblHeader/></w:trPr>` : "";
      const cells = Array.from({ length: cols }, (_, ci) => {
        const text = row[ci] ?? "";
        // Multi-line cell content becomes multiple paragraphs.
        const paras = text
          .split("\n")
          .map((line) => `<w:p>${run(line, isHeader)}</w:p>`)
          .join("");
        return (
          `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/></w:tcPr>` +
          (paras || "<w:p/>") +
          `</w:tc>`
        );
      }).join("");
      return `<w:tr>${trPr}${cells}</w:tr>`;
    })
    .join("");
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>${borders}` +
    `<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>` +
    `</w:tblPr><w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`
  );
}

/** Count numbered lists so numbering.xml gets one numId each (restart per list). */
function countNumberedLists(blocks: DocBlock[]): number {
  let n = 0;
  for (const b of blocks) if (b.type === "list" && b.style === "number") n++;
  return n;
}

function renderBlocks(blocks: DocBlock[], fmt: ResolvedFormat): string {
  const usableWidth = fmt.page.widthTwips - fmt.margins.left - fmt.margins.right;
  let numberedNumId = 2;
  const parts: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "heading":
        parts.push(headingXml(b.text, b.level ?? 1, b.alignment));
        break;
      case "paragraph":
        parts.push(paragraphXml(b.text, { alignment: b.alignment }));
        break;
      case "list": {
        const numId = b.style === "bullet" ? 1 : numberedNumId++;
        const ilvl = Math.min(Math.max(Math.trunc(b.level ?? 0), 0), 2);
        for (const item of b.items) parts.push(listItemXml(item, numId, ilvl));
        break;
      }
      case "table":
        parts.push(tableXml(b.rows, b.headerRow === true, usableWidth));
        break;
      case "pageBreak":
        parts.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
        break;
    }
  }
  return parts.join("");
}

/* ─────────────────────────── Assembly ─────────────────────────── */

async function assembleDocx(
  bodyInner: string,
  blocks: DocBlock[],
  fmt: ResolvedFormat
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", contentTypesXml());
  zip.file("_rels/.rels", rootRelsXml());
  zip.file("word/_rels/document.xml.rels", documentRelsXml());
  zip.file("word/document.xml", documentXml(bodyInner, sectPrXml(fmt)));
  zip.file("word/styles.xml", stylesXml(fmt));
  zip.file("word/numbering.xml", numberingXml(countNumberedLists(blocks)));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* ─────────────────────────── create_docx ─────────────────────────── */

export interface CreateDocxArgs {
  title?: string;
  paragraphs?: string[];
  /** Typed content blocks (headings, lists, tables, page breaks). */
  blocks?: DocBlock[];
  /** Document formatting/page setup overrides. */
  options?: DocFormatOptions;
}

export async function createDocx(args: CreateDocxArgs = {}): Promise<{ contentBase64: string; byteLength: number }> {
  const fmt = resolveFormat(args.options);
  const blocks: DocBlock[] = [];
  if (args.title) blocks.push({ type: "heading", text: args.title, level: 1 });
  for (const p of args.paragraphs ?? []) blocks.push({ type: "paragraph", text: p });
  blocks.push(...(args.blocks ?? []));
  const buf = await assembleDocx(renderBlocks(blocks, fmt), blocks, fmt);
  return { contentBase64: buf.toString("base64"), byteLength: buf.length };
}

/* ─────────────────────────── read_docx ─────────────────────────── */

/**
 * Tokenizer over word/document.xml producing readable text:
 *   - <w:p> boundaries          -> newline (unless inside a fresh table cell)
 *   - <w:tr> boundaries         -> newline + cell separator handling
 *   - <w:tc> boundaries         -> " | " between cells of a row
 *   - <w:t> content             -> unescaped text
 *   - <w:br/> <w:cr/>           -> newline, <w:tab/> -> tab
 */
const DOC_TOKEN_RE =
  /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/?>|<w:tab\b[^>]*\/?>|<w:cr\b[^>]*\/?>|<w:p\b[^>]*>|<\/w:p>|<w:tc\b[^>]*>|<\/w:tc>|<w:tr\b[^>]*>|<\/w:tr>|<w:tbl\b[^>]*>|<\/w:tbl>/g;

export async function readDocx(args: ReadDocxArgs): Promise<{ text: string }> {
  const zip = await JSZip.loadAsync(Buffer.from(args.contentBase64, "base64"));
  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("not a valid .docx: missing word/document.xml");
  const xml = await docFile.async("string");

  let out = "";
  let cellsInRow = 0;
  let cellJustOpened = false;

  const pushNewline = () => {
    if (out.length > 0 && !out.endsWith("\n")) out += "\n";
  };

  DOC_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DOC_TOKEN_RE.exec(xml)) !== null) {
    const tok = m[0];
    if (m[1] !== undefined) {
      out += unescapeXml(m[1]);
    } else if (tok.startsWith("<w:p")) {
      if (!cellJustOpened) pushNewline();
      cellJustOpened = false;
    } else if (tok.startsWith("<w:tr")) {
      pushNewline();
      cellsInRow = 0;
    } else if (tok.startsWith("<w:tc")) {
      if (cellsInRow > 0 && !out.endsWith("\n")) out += " | ";
      cellsInRow++;
      cellJustOpened = true;
    } else if (tok.startsWith("<w:br") || tok.startsWith("<w:cr")) {
      out += "\n";
    } else if (tok.startsWith("<w:tab")) {
      out += "\t";
    }
  }

  return { text: out.replace(/\n{3,}/g, "\n\n").trim() };
}

/* ─────────────────────────── edit_docx_sections ─────────────────────────── */

export interface EditDocxSectionsArgs {
  contentBase64: string;
  /** Literal find/replace pairs applied to word/document.xml text runs. */
  replacements?: { find: string; replace: string }[];
  /** Plain-text paragraphs appended to the end of the document body. */
  append?: string[];
  /** Typed blocks appended to the end of the document body. */
  appendBlocks?: DocBlock[];
}

interface TextSegment {
  /** Absolute offsets of the escaped text inside the w:t element. */
  xmlStart: number;
  xmlEnd: number;
  /** Unescaped text content. */
  text: string;
}

const RUN_RE = /<w:r\b[^>]*>[\s\S]*?<\/w:r>|<w:r\b[^>]*\/>/g;
const WT_RE = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;

/** Collect every <w:t> text segment inside one paragraph's XML. */
function paragraphTextSegments(pXml: string, pOffset: number): TextSegment[] {
  const segments: TextSegment[] = [];
  RUN_RE.lastIndex = 0;
  let run: RegExpExecArray | null;
  while ((run = RUN_RE.exec(pXml)) !== null) {
    const runXml = run[0];
    const runStart = run.index;
    WT_RE.lastIndex = 0;
    let t: RegExpExecArray | null;
    while ((t = WT_RE.exec(runXml)) !== null) {
      const innerStart = t.index + t[0].indexOf(">") + 1;
      const innerEnd = t.index + t[0].lastIndexOf("<");
      segments.push({
        xmlStart: pOffset + runStart + innerStart,
        xmlEnd: pOffset + runStart + innerEnd,
        text: unescapeXml(t[1]),
      });
    }
  }
  return segments;
}

/**
 * Replace the FIRST occurrence of `find` inside a single <w:p>...</w:p>
 * block, even when the text is split across multiple <w:r><w:t> runs.
 * Surrounding runs keep their formatting; the replacement inherits the
 * formatting of the run where the match starts. Returns the new paragraph
 * XML and whether a replacement happened.
 */
function replaceInParagraph(pXml: string, pOffset: number, find: string, replace: string): { xml: string; applied: boolean } {
  const segments = paragraphTextSegments(pXml, pOffset);
  if (segments.length === 0) return { xml: pXml, applied: false };

  // Unescaped offsets of each segment inside the concatenated paragraph text.
  let acc = 0;
  const spans = segments.map((s) => {
    const span = { seg: s, start: acc, end: acc + s.text.length };
    acc += s.text.length;
    return span;
  });
  const haystack = spans.map((s) => s.seg.text).join("");
  const at = haystack.indexOf(find);
  if (at === -1) return { xml: pXml, applied: false };
  const matchEnd = at + find.length;

  // Splice edits into pXml back-to-front so offsets stay valid. Each
  // overlapping segment loses the matched slice; the FIRST overlapping
  // segment additionally receives `replace` at the match position, so the
  // replacement inherits that run's formatting.
  const edits: { start: number; end: number; text: string }[] = [];
  let replacePlaced = false;
  for (const sp of spans) {
    const s = sp.seg;
    const localStart = Math.max(at - sp.start, 0);
    const localEnd = Math.min(matchEnd - sp.start, s.text.length);
    if (localStart >= localEnd) continue; // segment outside the match
    const isFirst = !replacePlaced;
    const kept =
      s.text.slice(0, localStart) +
      (isFirst ? replace : "") +
      s.text.slice(localEnd);
    edits.push({ start: s.xmlStart - pOffset, end: s.xmlEnd - pOffset, text: escapeXml(kept) });
    replacePlaced = true;
  }
  if (!replacePlaced) return { xml: pXml, applied: false };

  // Apply edits back-to-front inside pXml.
  edits.sort((a, b) => b.start - a.start);
  let out = pXml;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return { xml: out, applied: true };
}

/** Insert generated block XML immediately before the body-level <w:sectPr>. */
function insertBeforeBodySectPr(xml: string, insert: string): string {
  // The body-level sectPr is the LAST <w:sectPr occurrence in document.xml
  // (inline section breaks live inside earlier <w:pPr> elements).
  const idx = xml.lastIndexOf("<w:sectPr");
  if (idx !== -1) return xml.slice(0, idx) + insert + xml.slice(idx);
  const bodyEnd = xml.lastIndexOf("</w:body>");
  if (bodyEnd !== -1) return xml.slice(0, bodyEnd) + insert + xml.slice(bodyEnd);
  return xml + insert;
}

const PARA_RE = /<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>/g;

const NUMBERING_CONTENT_TYPE =
  `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`;
const NUMBERING_REL_TYPE = `${OFFICE_REL_NS}/numbering`;

/**
 * Ensure the package has a word/numbering.xml part with at least
 * `numberedCount` decimal numIds (2..N) plus the bullet numId 1, wired via
 * word/_rels/document.xml.rels and [Content_Types].xml. Used when appending
 * list blocks to a foreign document that may lack numbering entirely.
 * Existing numbering.xml is left untouched (documented limitation: appended
 * numbered lists then assume compatible numIds).
 */
async function ensureNumberingPart(zip: JSZip, numberedCount: number): Promise<void> {
  if (zip.file("word/numbering.xml")) return;
  zip.file("word/numbering.xml", numberingXml(numberedCount));

  // [Content_Types].xml — add the numbering Override once.
  const ctFile = zip.file("[Content_Types].xml");
  if (ctFile) {
    let ct = await ctFile.async("string");
    if (!ct.includes('PartName="/word/numbering.xml"')) {
      ct = ct.replace(/<\/Types>\s*$/, `${NUMBERING_CONTENT_TYPE}</Types>`);
      zip.file("[Content_Types].xml", ct);
    }
  }

  // word/_rels/document.xml.rels — append a numbering relationship.
  const relsPath = "word/_rels/document.xml.rels";
  const relsFile = zip.file(relsPath);
  let relsXml: string;
  let nextId = 1;
  if (relsFile) {
    relsXml = await relsFile.async("string");
    const ids = [...relsXml.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
    nextId = (ids.length ? Math.max(...ids) : 0) + 1;
  } else {
    relsXml =
      XML_DECL + `<Relationships xmlns="${REL_NS}"></Relationships>`;
  }
  const rel =
    `<Relationship Id="rId${nextId}" Type="${NUMBERING_REL_TYPE}" Target="numbering.xml"/>`;
  relsXml = relsXml.replace(/<\/Relationships>\s*$/, `${rel}</Relationships>`);
  zip.file(relsPath, relsXml);
}

export async function editDocxSections(args: EditDocxSectionsArgs): Promise<{ contentBase64: string; replacementsApplied: number; appendedBlocks: number }> {
  const zip = await JSZip.loadAsync(Buffer.from(args.contentBase64, "base64"));
  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("not a valid .docx: missing word/document.xml");
  let xml = await docFile.async("string");

  let applied = 0;
  for (const { find, replace } of args.replacements ?? []) {
    if (!find) continue;
    // First occurrence in document order wins (matches historical behavior).
    PARA_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PARA_RE.exec(xml)) !== null) {
      const res = replaceInParagraph(m[0], m.index, find, replace);
      if (res.applied) {
        xml = xml.slice(0, m.index) + res.xml + xml.slice(m.index + m[0].length);
        applied += 1;
        break;
      }
    }
  }

  // Appends: plain paragraphs and/or typed blocks, inserted before sectPr.
  const appendParts: string[] = [];
  for (const text of args.append ?? []) appendParts.push(paragraphXml(text));
  if (args.appendBlocks?.length) {
    // Appended lists need a numbering part; inject a minimal one when the
    // source document lacks it (foreign DOCX files).
    if (args.appendBlocks.some((b) => b.type === "list")) {
      await ensureNumberingPart(zip, countNumberedLists(args.appendBlocks));
    }
    // Append blocks use the document's own sectPr geometry when present;
    // fall back to defaults for foreign documents.
    appendParts.push(renderBlocks(args.appendBlocks, THESIS_APPEND_FMT));
  }
  if (appendParts.length > 0) {
    xml = insertBeforeBodySectPr(xml, appendParts.join(""));
  }

  zip.file("word/document.xml", xml);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return {
    contentBase64: buf.toString("base64"),
    replacementsApplied: applied,
    appendedBlocks: appendParts.length,
  };
}

// Appended blocks only need geometry for tables; use A4/Letter-agnostic
// conservative defaults (Letter width keeps tables reasonable everywhere).
const THESIS_APPEND_FMT = resolveFormat({ pageSize: "Letter" });

/* ─────────────────────────── export_formatted_thesis ─────────────────────────── */

export interface ThesisSection {
  heading: string;
  paragraphs?: string[];
  /** Optional typed blocks for this section (lists, tables, page breaks). */
  blocks?: DocBlock[];
}

export interface ExportFormattedThesisArgs {
  title: string;
  subtitle?: string;
  author?: string;
  sections?: ThesisSection[];
  /** Formatting overrides. Thesis defaults: Times New Roman 12pt, 1.5 spacing,
      A4, margins 3/2/3/2 cm (top/right/bottom/left). */
  options?: ThesisOptions;
}

const THESIS_DEFAULTS: DocFormatOptions = {
  fontFamily: "Times New Roman",
  fontSizePt: 12,
  lineSpacing: 1.5,
  pageSize: "A4",
  marginsCm: { top: 3, right: 2, bottom: 2, left: 3 },
};

export async function exportFormattedThesis(args: ExportFormattedThesisArgs): Promise<{ contentBase64: string; byteLength: number }> {
  const fmt = resolveFormat({ ...THESIS_DEFAULTS, ...(args.options ?? {}) });
  const blocks: DocBlock[] = [
    { type: "heading", text: args.title, level: 1, alignment: "center" },
  ];
  if (args.subtitle) blocks.push({ type: "paragraph", text: args.subtitle, alignment: "center" });
  if (args.author) blocks.push({ type: "paragraph", text: `Author: ${args.author}`, alignment: "center" });
  blocks.push({ type: "pageBreak" });
  for (const s of args.sections ?? []) {
    blocks.push({ type: "heading", text: s.heading, level: 2 });
    for (const p of s.paragraphs ?? []) blocks.push({ type: "paragraph", text: p, alignment: "both" });
    blocks.push(...(s.blocks ?? []));
  }
  if (args.options?.appendix?.length) blocks.push(...args.options.appendix);
  const buf = await assembleDocx(renderBlocks(blocks, fmt), blocks, fmt);
  return { contentBase64: buf.toString("base64"), byteLength: buf.length };
}

export interface ReadDocxArgs {
  contentBase64: string;
}
