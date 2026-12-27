import JSZip from "jszip";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * PPTX (OOXML PresentationML) helpers built on JSZip.
 *
 * Emits the complete minimal part set so PowerPoint does NOT show the
 * "found a problem with content" repair dialog:
 *   [Content_Types].xml, _rels/.rels, ppt/presentation.xml(+rels),
 *   presProps, viewProps, tableStyles, theme/theme1.xml,
 *   slideMasters/slideMaster1.xml(+rels), slideLayouts/slideLayout1.xml(+rels),
 *   notesMasters/notesMaster1.xml(+rels), slides/slideN.xml(+rels),
 *   notesSlides/notesSlideN.xml(+rels) when speaker notes exist,
 *   media/imageN.* for embedded PNG/JPEG pictures.
 *
 * Slide size: 16:9 = 12192000 x 6858000 EMU (13.333 x 7.5 in),
 *             4:3  = 9144000  x 6858000 EMU (10 x 7.5 in).
 */

const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_DECL = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

const EMU_IN = 914400;
const SLIDE_16_9 = { cx: 12192000, cy: 6858000 };
const SLIDE_4_3 = { cx: 9144000, cy: 6858000 };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function in2emu(v: number): number {
  return Math.round(v * EMU_IN);
}

function escapeXml(s: string): string {
  return String(s)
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

function normHex(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const h = color.replace("#", "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(h) ? h : fallback;
}

/* ─────────────────────────── Types ─────────────────────────── */

export interface PptxPalette {
  primary?: string;
  accent?: string;
  bg?: string;
  text?: string;
}

export interface PptxImage {
  /** Local file path — PNG or JPEG only (magic bytes verified). */
  path: string;
  /** Position/size in inches. */
  x: number; y: number; cx: number; cy: number;
}

export interface PptxShape {
  type?: "rect" | "roundRect" | "ellipse";
  x: number; y: number; cx: number; cy: number; // inches
  fill?: string;
  text?: string;
  textColor?: string;
  fontSize?: number; // pt
  bold?: boolean;
}

interface SlideBase {
  notes?: string;
  images?: PptxImage[];
}

export type PptxSlideSpec = SlideBase & (
  | { layout: "title"; title: string; subtitle?: string }
  | { layout: "section"; title: string; subtitle?: string }
  | { layout: "bullets"; title?: string; bullets: (string | { text: string; level?: number })[] }
  | { layout: "two_column"; title?: string; left: { heading?: string; items: string[] }; right: { heading?: string; items: string[] } }
  | { layout: "table"; title?: string; columns: string[]; rows: string[][] }
  | { layout: "blank"; shapes?: PptxShape[] }
);

export interface CreatePptxArgs {
  slides: PptxSlideSpec[];
  aspect?: "16:9" | "4:3";
  palette?: PptxPalette;
}

export interface PptxSlideRead {
  index: number;
  title: string | null;
  texts: string[];
  notes: string | null;
}

export interface ReadPptxArgs {
  contentBase64: string;
}

export interface PptxTextReplacement {
  find: string;
  replace: string;
}

export interface PptxSlideUpdate {
  /** 1-based slide number. */
  slide: number;
  replacements?: PptxTextReplacement[];
  /** Replace the first text paragraph (title) with this text. */
  title?: string;
  /** Replace body paragraphs of the text-densest shape with bullets. */
  bullets?: (string | { text: string; level?: number })[];
  /** Replace speaker notes (null clears them). */
  notes?: string | null;
}

export interface UpdateSlideContentArgs {
  contentBase64?: string;
  inputPath?: string;
  outputPath?: string;
  operations?: PptxSlideUpdate[];
  addSlides?: PptxSlideSpec[];
  /** 1-based slide numbers to remove. */
  removeSlides?: number[];
}

export interface DefenseDeckArgs {
  title: string;
  author: { name: string; nim?: string; program?: string; pembimbing?: string };
  institution?: string;
  content?: {
    latarBelakang?: string[];
    rumusanMasalah?: string[];
    tujuan?: string[];
    tinjauan?: { heading?: string; items?: string[] };
    metodologi?: string[];
    hasil?: { intro?: string; table?: { columns: string[]; rows: string[][] } };
    kesimpulan?: string[];
    saran?: string[];
  };
  notes?: Partial<Record<string, string>>;
  palette?: PptxPalette;
  outputPath?: string;
}

/* ─────────────────────────── Run / paragraph builders ─────────────────────────── */

interface RunOpts {
  size?: number; // pt
  bold?: boolean;
  italic?: boolean;
  color?: string;
}

function aRun(text: string, o: RunOpts = {}): string {
  const sz = Math.round((o.size ?? 18) * 100);
  const b = o.bold ? ` b="1"` : "";
  const i = o.italic ? ` i="1"` : "";
  const color = o.color ?? "262626";
  return (
    `<a:r><a:rPr lang="id-ID" sz="${sz}"${b}${i} dirty="0">` +
    `<a:solidFill><a:srgbClr val="${normHex(color, "262626")}"/></a:solidFill>` +
    `<a:latin typeface="Calibri"/></a:rPr><a:t>${escapeXml(text)}</a:t></a:r>`
  );
}

const BULLETS = ["\u2022", "\u25E6", "\u25AA"];

function aPara(text: string, o: RunOpts & { level?: number; align?: string; bullet?: boolean; spaceBefore?: number; spaceAfter?: number } = {}): string {
  const pPr: string[] = [];
  if (o.align) pPr.push(`algn="${o.align}"`);
  if (o.bullet) {
    const lvl = Math.min(2, Math.max(0, o.level ?? 0));
    pPr.push(`lvl="${lvl}" marL="${285750 + lvl * 342900}" indent="-285750"`);
  }
  const sp = o.spaceBefore !== undefined || o.spaceAfter !== undefined
    ? `<a:spcBef><a:spcPts val="${Math.round((o.spaceBefore ?? 0) * 100)}"/></a:spcBef>` +
      `<a:spcAft><a:spcPts val="${Math.round((o.spaceAfter ?? 0) * 100)}"/></a:spcAft>`
    : "";
  const pPrXml = pPr.length || sp ? `<a:pPr${pPr.length ? " " + pPr.join(" ") : ""}>${sp}${o.bullet ? `<a:buFont typeface="Arial"/><a:buChar char="${BULLETS[Math.min(2, o.level ?? 0)]}"/>` : ""}</a:pPr>` : "";
  return `<a:p>${pPrXml}${aRun(text, o)}</a:p>`;
}

function bodyText(paras: string[]): string {
  const body = paras.length ? paras.join("") : `<a:p><a:endParaRPr lang="id-ID"/></a:p>`;
  return `<p:txBody><a:bodyPr wrap="square" rtlCol="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>${body}</p:txBody>`;
}

let shapeId = 2;
function nextId(): number {
  return shapeId++;
}
function resetIds() {
  shapeId = 2;
}

const GRP =
  `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;

function solidFill(color: string): string {
  return `<a:solidFill><a:srgbClr val="${normHex(color, "FFFFFF")}"/></a:solidFill>`;
}

function sp(opts: {
  id?: number; name?: string;
  x: number; y: number; cx: number; cy: number; // EMU
  geom?: string; fill?: string; line?: string;
  paras?: string[]; txBody?: string;
}): string {
  const id = opts.id ?? nextId();
  const geom = opts.geom ?? "rect";
  const fill = opts.fill !== undefined ? solidFill(opts.fill) : "";
  const line = opts.line
    ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${normHex(opts.line, "000000")}"/></a:solidFill></a:ln>`
    : "";
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(opts.name ?? `Shape ${id}`)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.cx}" cy="${opts.cy}"/></a:xfrm>` +
    `<a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom>${fill}${line}</p:spPr>` +
    (opts.txBody ?? bodyText(opts.paras ?? [])) +
    `</p:sp>`
  );
}

function pic(rId: string, id: number, x: number, y: number, cx: number, cy: number): string {
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
    `</p:pic>`
  );
}

/* ─────────────────────────── Slide rendering ─────────────────────────── */

interface Palette {
  primary: string;
  accent: string;
  bg: string;
  text: string;
}

function resolvePalette(p?: PptxPalette): Palette {
  return {
    primary: normHex(p?.primary, "1F4E79"),
    accent: normHex(p?.accent, "2E75B6"),
    bg: normHex(p?.bg, "FFFFFF"),
    text: normHex(p?.text, "262626"),
  };
}

interface SlideCtx {
  pal: Palette;
  slideW: number;
  slideH: number;
}

function slideBackground(ctx: SlideCtx): string {
  if (ctx.pal.bg === "FFFFFF") return "";
  return sp({ x: 0, y: 0, cx: ctx.slideW, cy: ctx.slideH, geom: "rect", fill: ctx.pal.bg, paras: [] });
}

function titleBar(ctx: SlideCtx, title: string, subtitle?: string): string[] {
  const shapes: string[] = [];
  shapes.push(
    sp({
      x: in2emu(0.55), y: in2emu(0.32), cx: in2emu(ctx.slideW / EMU_IN - 1.1), cy: in2emu(0.72),
      fill: ctx.pal.primary,
      paras: [aPara(title, { size: 28, bold: true, color: "FFFFFF", align: "l" })],
    })
  );
  if (subtitle) {
    shapes.push(
      sp({
        x: in2emu(0.6), y: in2emu(1.12), cx: in2emu(ctx.slideW / EMU_IN - 1.2), cy: in2emu(0.4),
        paras: [aPara(subtitle, { size: 14, color: "595959", align: "l" })],
      })
    );
  }
  return shapes;
}

function bulletsBody(ctx: SlideCtx, bullets: (string | { text: string; level?: number })[], topIn: number): string {
  const paras = bullets.map((b) => {
    const t = typeof b === "string" ? b : b.text;
    const lvl = typeof b === "string" ? 0 : (b.level ?? 0);
    return aPara(t, { size: 20, color: ctx.pal.text, bullet: true, level: lvl, spaceAfter: 6 });
  });
  const h = ctx.slideH / EMU_IN - topIn - 0.35;
  return sp({
    x: in2emu(0.65), y: in2emu(topIn), cx: in2emu(ctx.slideW / EMU_IN - 1.3), cy: in2emu(h),
    paras,
  });
}

function tableShape(ctx: SlideCtx, xIn: number, yIn: number, wIn: number, columns: string[], rows: string[][]): string {
  const colCount = columns.length;
  const rowCount = rows.length + 1;
  const colW = Math.floor(in2emu(wIn) / colCount);
  const headerH = in2emu(0.42);
  const rowH = in2emu(0.36);
  const grid = Array.from({ length: colCount }, (_, i) =>
    `<a:gridCol w="${i === colCount - 1 ? in2emu(wIn) - colW * (colCount - 1) : colW}"/>`
  ).join("");
  const cell = (text: string, header: boolean, r: number, c: number) => {
    const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
    void ref;
    const paras = [aPara(text, { size: header ? 13 : 12, bold: header, color: header ? "FFFFFF" : ctx.pal.text, align: "l" })];
    const tcPr = header ? `<a:tcPr marL="45720" marR="45720" anchor="ctr">${solidFill(ctx.pal.primary)}</a:tcPr>` : `<a:tcPr marL="45720" marR="45720" anchor="ctr"/>`;
    return `<a:tc><a:txBody><a:bodyPr wrap="square"/><a:lstStyle lvl1pPr="" lvl2pPr="" lvl3pPr="" lvl4pPr="" lvl5pPr="" lvl6pPr="" lvl7pPr="" lvl8pPr="" lvl9pPr=""/>${paras.join("")}</a:txBody>${tcPr}</a:tc>`;
  };
  const trs = [
    `<a:tr h="${headerH}">${columns.map((c, i) => cell(c, true, 0, i)).join("")}</a:tr>`,
    ...rows.map((row, ri) =>
      `<a:tr h="${rowH}">${Array.from({ length: colCount }, (_, ci) => cell(String(row[ci] ?? ""), false, ri + 1, ci)).join("")}</a:tr>`
    ),
  ].join("");
  const id = nextId();
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${in2emu(xIn)}" y="${in2emu(yIn)}"/><a:ext cx="${in2emu(wIn)}" cy="${headerH + rowH * (rowCount - 1)}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}</a:tableStyleId></a:tblPr>` +
    `<a:tblGrid>${grid}</a:tblGrid>${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

function renderSlide(spec: PptxSlideSpec, ctx: SlideCtx, imageRIds: Map<string, string>): string {
  resetIds();
  const W = ctx.slideW / EMU_IN;
  const parts: string[] = [slideBackground(ctx)];

  switch (spec.layout) {
    case "title": {
      parts.push(
        sp({
          x: in2emu(0.8), y: in2emu(2.1), cx: in2emu(W - 1.6), cy: in2emu(1.5),
          paras: [aPara(spec.title, { size: 40, bold: true, color: ctx.pal.primary, align: "ctr" })],
        }),
        sp({
          x: in2emu(0.8), y: in2emu(3.7), cx: in2emu(W - 1.6), cy: in2emu(0.8),
          paras: [
            aPara(spec.subtitle ?? "", { size: 20, color: "595959", align: "ctr" }),
            ...(spec.notes ? [] : []),
          ],
        }),
        sp({ x: in2emu(W / 2 - 1.2), y: in2emu(5.6), cx: in2emu(2.4), cy: in2emu(0.06), geom: "rect", fill: ctx.pal.accent, paras: [] })
      );
      break;
    }
    case "section": {
      parts.push(
        sp({ x: 0, y: in2emu(2.7), cx: ctx.slideW, cy: in2emu(1.9), fill: ctx.pal.primary, paras: [] }),
        sp({
          x: in2emu(0.7), y: in2emu(2.95), cx: in2emu(W - 1.4), cy: in2emu(1.0),
          paras: [aPara(spec.title, { size: 32, bold: true, color: "FFFFFF", align: "l" })],
        })
      );
      if (spec.subtitle) {
        parts.push(
          sp({
            x: in2emu(0.75), y: in2emu(4.0), cx: in2emu(W - 1.5), cy: in2emu(0.6),
            paras: [aPara(spec.subtitle, { size: 16, color: "D9E2F3", align: "l" })],
          })
        );
      }
      break;
    }
    case "bullets": {
      if (spec.title) parts.push(...titleBar(ctx, spec.title));
      parts.push(bulletsBody(ctx, spec.bullets, spec.title ? 1.75 : 0.5));
      break;
    }
    case "two_column": {
      if (spec.title) parts.push(...titleBar(ctx, spec.title));
      const top = spec.title ? 1.75 : 0.5;
      const h = ctx.slideH / EMU_IN - top - 0.35;
      const colW = (W - 1.5) / 2;
      for (const [i, col] of [spec.left, spec.right].entries()) {
        const x = 0.65 + i * (colW + 0.2);
        const paras: string[] = [];
        if (col.heading) paras.push(aPara(col.heading, { size: 18, bold: true, color: ctx.pal.accent, spaceAfter: 8 }));
        for (const item of col.items) paras.push(aPara(item, { size: 16, color: ctx.pal.text, bullet: true, spaceAfter: 5 }));
        parts.push(sp({ x: in2emu(x), y: in2emu(top), cx: in2emu(colW), cy: in2emu(h), paras }));
      }
      break;
    }
    case "table": {
      if (spec.title) parts.push(...titleBar(ctx, spec.title));
      const top = spec.title ? 1.8 : 0.5;
      parts.push(tableShape(ctx, 0.65, top, W - 1.3, spec.columns, spec.rows));
      break;
    }
    case "blank": {
      for (const s of spec.shapes ?? []) {
        parts.push(
          sp({
            x: in2emu(s.x), y: in2emu(s.y), cx: in2emu(s.cx), cy: in2emu(s.cy),
            geom: s.type ?? "rect", fill: s.fill ?? ctx.pal.accent,
            paras: s.text ? [aPara(s.text, { size: s.fontSize ?? 16, bold: s.bold ?? false, color: s.textColor ?? "FFFFFF", align: "ctr" })] : [],
          })
        );
      }
      break;
    }
  }

  // Images (any layout).
  for (const img of spec.images ?? []) {
    const rId = imageRIds.get(img.path);
    if (rId) parts.push(pic(rId, nextId(), in2emu(img.x), in2emu(img.y), in2emu(img.cx), in2emu(img.cy)));
  }

  return (
    XML_DECL +
    `<p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">` +
    `<p:cSld><p:spTree>${GRP}${parts.join("")}</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `</p:sld>`
  );
}

/* ─────────────────────────── Static parts ─────────────────────────── */

function themeXml(): string {
  return (
    XML_DECL +
    `<a:theme xmlns:a="${A}" name="Office Theme">` +
    `<a:themeElements><a:clrScheme name="Office">` +
    `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>` +
    `<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>` +
    `</a:clrScheme>` +
    `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
    `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>` +
    `</a:themeElements></a:theme>`
  );
}

const CLR_MAP =
  `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" ` +
  `accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`;

function slideMasterXml(): string {
  return (
    XML_DECL +
    `<p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">` +
    `<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}</p:spTree></p:cSld>` +
    CLR_MAP +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    `<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400" b="1"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle>` +
    `<p:bodyStyle><a:lvl1pPr><a:defRPr sz="2400"/><a:buChar char="•"/></a:lvl1pPr></p:bodyStyle>` +
    `<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles>` +
    `</p:sldMaster>`
  );
}

function slideLayoutXml(): string {
  return (
    XML_DECL +
    `<p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" type="blank" preserve="1">` +
    `<p:cSld name="Blank"><p:spTree>${GRP}</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `</p:sldLayout>`
  );
}

function notesMasterXml(): string {
  return (
    XML_DECL +
    `<p:notesMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">` +
    `<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}</p:spTree></p:cSld>` +
    CLR_MAP +
    `<p:notesStyle>` +
    `<a:lvl1pPr algn="l"><a:defRPr sz="1200"/></a:lvl1pPr><a:lvl2pPr algn="l"><a:defRPr sz="1200"/></a:lvl2pPr>` +
    `<a:lvl3pPr algn="l"><a:defRPr sz="1200"/></a:lvl3pPr><a:lvl4pPr algn="l"><a:defRPr sz="1200"/></a:lvl4pPr>` +
    `<a:lvl5pPr algn="l"><a:defRPr sz="1200"/></a:lvl5pPr><a:lvl6pPr algn="l"><a:defRPr sz="1200"/></a:lvl6pPr>` +
    `<a:lvl7pPr algn="l"><a:defRPr sz="1200"/></a:lvl7pPr><a:lvl8pPr algn="l"><a:defRPr sz="1200"/></a:lvl8pPr>` +
    `<a:lvl9pPr algn="l"><a:defRPr sz="1200"/></a:lvl9pPr>` +
    `</p:notesStyle></p:notesMaster>`
  );
}

function notesSlideXml(notes: string, slideRId: string, slideW: number, slideH: number): string {
  const paras = notes
    ? [aPara(notes, { size: 14, color: "262626" })]
    : [aPara("", { size: 14 })];
  return (
    XML_DECL +
    `<p:notes xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">` +
    `<p:cSld><p:spTree>${GRP}` +
    // Slide image placeholder.
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>` +
    `<p:nvPr><p:ph type="sldImg" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1600200"/><a:ext cx="5486400" cy="3657600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="id-ID"/></a:p></p:txBody></p:sp>` +
    // Notes body placeholder.
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
    `<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="6400800" y="1600200"/><a:ext cx="5486400" cy="3657600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
    bodyText(paras) +
    `</p:sp></p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `</p:notes>`
  );
  void slideRId; void slideW; void slideH;
}

/* ─────────────────────────── Image handling ─────────────────────────── */

interface LoadedImage {
  partPath: string;
  contentType: string;
  ext: string;
  data: Buffer;
}

function loadImage(spec: PptxImage, index: number): LoadedImage {
  if (spec.path.includes("\0")) throw new Error("pptx: invalid image path");
  const lower = spec.path.toLowerCase();
  const isPng = lower.endsWith(".png");
  const isJpg = lower.endsWith(".jpg") || lower.endsWith(".jpeg");
  if (!isPng && !isJpg) throw new Error(`pptx: unsupported image type "${spec.path}" (PNG/JPEG only)`);
  const data = readFileSync(spec.path);
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
    throw new Error(`pptx: image "${spec.path}" empty or exceeds ${MAX_IMAGE_BYTES} bytes`);
  }
  const pngMagic = data.length > 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  const jpgMagic = data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if ((isPng && !pngMagic) || (isJpg && !jpgMagic)) {
    throw new Error(`pptx: file "${spec.path}" does not match its extension (bad magic bytes)`);
  }
  const ext = isPng ? "png" : "jpeg";
  return {
    partPath: `ppt/media/image${index}.${ext}`,
    contentType: isPng ? "image/png" : "image/jpeg",
    ext,
    data,
  };
}

/* ─────────────────────────── create_pptx ─────────────────────────── */

export interface CreatePptxResult {
  contentBase64: string;
  byteLength: number;
  slideCount: number;
}

interface BuiltSlide {
  xml: string;
  rels: string; // slide .rels content (layout + images + notes placeholders filled later)
  notes: string | null;
  images: { rId: string; partPath: string }[];
}

async function buildSlidePackage(
  spec: PptxSlideSpec,
  ctx: SlideCtx,
  zip: JSZip,
  mediaIndex: { next: number },
): Promise<BuiltSlide> {
  // Load images first so renderSlide can reference rIds.
  const imageRIds = new Map<string, string>();
  const imageParts: { rId: string; partPath: string; img: LoadedImage }[] = [];
  let relIdx = 2; // rId1 reserved for slideLayout
  for (const img of spec.images ?? []) {
    const loaded = loadImage(img, mediaIndex.next++);
    zip.file(loaded.partPath, loaded.data);
    const rId = `rId${relIdx++}`;
    imageRIds.set(img.path, rId);
    imageParts.push({ rId, partPath: loaded.partPath, img: loaded });
  }

  const xml = renderSlide(spec, ctx, imageRIds);

  let rels =
    XML_DECL +
    `<Relationships xmlns="${REL}">` +
    `<Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`;
  for (const ip of imageParts) {
    rels += `<Relationship Id="${ip.rId}" Type="${R}/image" Target="../media/${ip.partPath.split("/").pop()}"/>`;
  }
  rels += `</Relationships>`;

  return { xml, rels, notes: spec.notes ?? null, images: imageParts.map((p) => ({ rId: p.rId, partPath: p.partPath })) };
}

export async function createPptx(args: CreatePptxArgs): Promise<CreatePptxResult> {
  if (!Array.isArray(args.slides) || args.slides.length === 0) {
    throw new Error("create_pptx: slides must be a non-empty array");
  }
  const size = args.aspect === "4:3" ? SLIDE_4_3 : SLIDE_16_9;
  const ctx: SlideCtx = { pal: resolvePalette(args.palette), slideW: size.cx, slideH: size.cy };
  const W_IN = size.cx / EMU_IN;
  const H_IN = size.cy / EMU_IN;

  const zip = new JSZip();
  const mediaIndex = { next: 1 };
  const slides: BuiltSlide[] = [];
  for (const spec of args.slides) slides.push(await buildSlidePackage(spec, ctx, zip, mediaIndex));

  const hasNotes = slides.some((s) => s.notes !== null);
  const hasImages = mediaIndex.next > 1;

  // ── Content types ──
  let overrides =
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
    `<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>` +
    `<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>` +
    `<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>` +
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
    `<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>`;
  slides.forEach((_, i) => {
    overrides += `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`;
  });
  if (hasNotes) {
    slides.forEach((s, i) => {
      if (s.notes !== null) overrides += `<Override PartName="/ppt/notesSlides/notesSlide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
    });
  }
  const defaults =
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    (hasImages ? `<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="jpg" ContentType="image/jpeg"/>` : "");
  zip.file("[Content_Types].xml", XML_DECL + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaults}${overrides}</Types>`);

  // ── Root rels ──
  zip.file("_rels/.rels",
    XML_DECL + `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`);

  // ── Presentation part ──
  const slideRIds = slides.map((_, i) => `rId${i + 3}`).join("");
  void slideRIds;
  const sldIdLst = slides
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`)
    .join("");
  zip.file("ppt/presentation.xml",
    XML_DECL +
    `<p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>` +
    `<p:sldIdLst>${sldIdLst}</p:sldIdLst>` +
    `<p:sldSz cx="${size.cx}" cy="${size.cy}" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/>` +
    `</p:presentation>`);

  let presRels =
    `<Relationship Id="rId1" Type="${R}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
    `<Relationship Id="rId2" Type="${R}/notesMaster" Target="notesMasters/notesMaster1.xml"/>`;
  slides.forEach((_, i) => {
    presRels += `<Relationship Id="rId${i + 3}" Type="${R}/slide" Target="slides/slide${i + 1}.xml"/>`;
  });
  zip.file("ppt/_rels/presentation.xml.rels", XML_DECL + `<Relationships xmlns="${REL}">${presRels}</Relationships>`);

  // ── Static parts ──
  zip.file("ppt/presProps.xml",
    XML_DECL + `<p:presentationPr xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:clrMru><a:srgbClr val="${ctx.pal.primary}"/></p:clrMru></p:presentationPr>`);
  zip.file("ppt/viewProps.xml",
    XML_DECL +
    `<p:viewPr xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">` +
    `<p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr>` +
    `<p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:cSldViewPr></p:slideViewPr>` +
    `<p:notesTextViewPr><p:cViewPr varScale="1"><p:origin x="0" y="0"/></p:cViewPr></p:notesTextViewPr>` +
    `<p:gridSpacing cx="72083" cy="72083"/></p:viewPr>`);
  zip.file("ppt/tableStyles.xml",
    XML_DECL + `<p:tblStyleLst xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`);
  zip.file("ppt/theme/theme1.xml", themeXml());
  zip.file("ppt/slideMasters/slideMaster1.xml", slideMasterXml());
  zip.file("ppt/slideMasters/_rels/slideMaster1.xml.rels",
    XML_DECL + `<Relationships xmlns="${REL}">` +
    `<Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
    `<Relationship Id="rId2" Type="${R}/theme" Target="../theme/theme1.xml"/>` +
    `</Relationships>`);
  zip.file("ppt/slideLayouts/slideLayout1.xml", slideLayoutXml());
  zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    XML_DECL + `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`);
  zip.file("ppt/notesMasters/notesMaster1.xml", notesMasterXml());
  zip.file("ppt/notesMasters/_rels/notesMaster1.xml.rels",
    XML_DECL + `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/theme" Target="../theme/theme1.xml"/></Relationships>`);

  // ── Slides + notes ──
  slides.forEach((s, i) => {
    const n = i + 1;
    zip.file(`ppt/slides/slide${n}.xml`, s.xml);
    // Slide rels may need a notesSlide relationship appended.
    let rels = s.rels;
    if (s.notes !== null) {
      const notesRId = `rId${s.images.length + 2}`;
      rels = rels.replace("</Relationships>",
        `<Relationship Id="${notesRId}" Type="${R}/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/></Relationships>`);
      zip.file(`ppt/notesSlides/notesSlide${n}.xml`, notesSlideXml(s.notes, `rId${n + 2}`, size.cx, size.cy));
      zip.file(`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`,
        XML_DECL + `<Relationships xmlns="${REL}">` +
        `<Relationship Id="rId1" Type="${R}/slide" Target="../slides/slide${n}.xml"/>` +
        `<Relationship Id="rId2" Type="${R}/notesMaster" Target="../notesMasters/notesMaster1.xml"/>` +
        `</Relationships>`);
    }
    zip.file(`ppt/slides/_rels/slide${n}.xml.rels`, rels);
  });

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { contentBase64: buf.toString("base64"), byteLength: buf.length, slideCount: slides.length };
}

/* ─────────────────────────── read_pptx ─────────────────────────── */

function parseRels(xml: string): Map<string, { type: string; target: string }> {
  const out = new Map<string, { type: string; target: string }>();
  const re = /<Relationship\b([^>]*)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = parseAttrs(m[1]);
    if (attrs.Id && attrs.Target) out.set(attrs.Id, { type: attrs.Type ?? "", target: attrs.Target });
  }
  return out;
}

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) out[m[1]] = m[2];
  return out;
}

function resolveTarget(baseDir: string, target: string): string {
  // baseDir like "ppt" or "ppt/slides"; target may be "../slideLayouts/x.xml".
  const parts = (baseDir ? baseDir.split("/") : []).concat(target.split("/"));
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== "." && p !== "") out.push(p);
  }
  return out.join("/");
}

function slideTexts(xml: string): { title: string | null; texts: string[] } {
  const texts: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let m: RegExpExecArray | null;
  while ((m = pRe.exec(xml)) !== null) {
    const inner = m[1];
    const tRe = /<a:t>([\s\S]*?)<\/a:t>/g;
    let t: RegExpExecArray | null;
    const parts: string[] = [];
    while ((t = tRe.exec(inner)) !== null) parts.push(unescapeXml(t[1]));
    const line = parts.join("").trim();
    if (line) texts.push(line);
  }
  return { title: texts[0] ?? null, texts };
}

export async function readPptx(args: ReadPptxArgs): Promise<{
  slideWidthIn: number; slideHeightIn: number; slideCount: number; slides: PptxSlideRead[];
}> {
  const zip = await JSZip.loadAsync(Buffer.from(args.contentBase64, "base64"));
  const presFile = zip.file("ppt/presentation.xml");
  if (!presFile) throw new Error("not a valid .pptx: missing ppt/presentation.xml");
  const presXml = await presFile.async("string");
  const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");
  const presRels = presRelsFile ? parseRels(await presRelsFile.async("string")) : new Map();

  const sz = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"|<p:sldSz\b[^>]*\bcy="(\d+)"[^>]*\bcx="(\d+)"/.exec(presXml);
  const cx = Number(sz?.[1] ?? sz?.[4] ?? SLIDE_16_9.cx);
  const cy = Number(sz?.[2] ?? sz?.[3] ?? SLIDE_16_9.cy);

  // sldIdLst order — NOT alphabetical file order.
  const orderedRIds: string[] = [];
  const idRe = /<p:sldId\b[^>]*\br:id="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(presXml)) !== null) orderedRIds.push(m[1]);

  const slides: PptxSlideRead[] = [];
  for (let i = 0; i < orderedRIds.length; i++) {
    const rel = presRels.get(orderedRIds[i]);
    if (!rel || !rel.target.includes("slides/")) continue;
    const slidePath = resolveTarget("ppt", rel.target);
    const sf = zip.file(slidePath);
    if (!sf) continue;
    const xml = await sf.async("string");
    const { title, texts } = slideTexts(xml);

    // Speaker notes via slide rels.
    let notes: string | null = null;
    const relsPath = slidePath.replace(/([^/]+)$/, "_rels/$1.rels");
    const srelsFile = zip.file(relsPath);
    if (srelsFile) {
      const srels = parseRels(await srelsFile.async("string"));
      for (const r of srels.values()) {
        if (r.type.endsWith("/notesSlide")) {
          const np = resolveTarget("ppt/slides", r.target);
          const nf = zip.file(np);
          if (nf) {
            const nXml = await nf.async("string");
            const nTexts = slideTexts(nXml).texts;
            // Drop the "Slide Image Placeholder" region texts if any.
            notes = nTexts.join("\n").trim() || null;
          }
        }
      }
    }
    slides.push({ index: i + 1, title, texts, notes });
  }

  return { slideWidthIn: cx / EMU_IN, slideHeightIn: cy / EMU_IN, slideCount: slides.length, slides };
}

/* ─────────────────────────── update_slide_content ─────────────────────────── */

function resolveInputBytes(args: { contentBase64?: string; inputPath?: string }): Buffer {
  if (args.contentBase64) return Buffer.from(args.contentBase64, "base64");
  if (args.inputPath) {
    if (args.inputPath.includes("\0")) throw new Error("invalid inputPath");
    return readFileSync(args.inputPath);
  }
  throw new Error("update_slide_content: provide contentBase64 or inputPath");
}

function safeOutputPath(p: string | undefined): string | null {
  if (!p) return null;
  if (p.includes("\0")) throw new Error("invalid outputPath");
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

/** Extract the full <a:pPr .....</a:pPr> (or self-closing) element. */
function extractPPr(pXml: string): string {
  const open = /<a:pPr\b[^>]*>/.exec(pXml);
  if (!open) return "";
  if (open[0].endsWith("/>")) return open[0];
  const closeIdx = pXml.indexOf("</a:pPr>", open.index);
  return closeIdx === -1 ? "" : pXml.slice(open.index, closeIdx + "</a:pPr>".length);
}

/** Find/replace inside ONE <a:p> paragraph, preserving paragraph & run props. */
function replaceInAParagraph(pXml: string, find: string, replace: string): string {
  if (!find) return pXml;
  const runRe = /<a:r>([\s\S]*?)<\/a:r>/g;
  let joined = "";
  let firstRpr = "";
  let m: RegExpExecArray | null;
  let first = true;
  while ((m = runRe.exec(pXml)) !== null) {
    const inner = m[1];
    const tRe = /<a:t>([\s\S]*?)<\/a:t>/.exec(inner);
    if (!tRe) continue;
    if (first) {
      firstRpr = /<a:rPr[\s\S]*?<\/a:rPr>|<a:rPr[^>]*\/>/.exec(inner)?.[0] ?? "";
      first = false;
    }
    joined += unescapeXml(tRe[1]);
  }
  const idx = joined.indexOf(find);
  if (idx === -1) return pXml;
  const newJoined = joined.slice(0, idx) + replace + joined.slice(idx + find.length);
  const pPrXml = extractPPr(pXml);
  return `<a:p>${pPrXml}<a:r>${firstRpr}<a:t>${escapeXml(newJoined)}</a:t></a:r></a:p>`;
}

function applyReplacementsToSlideXml(xml: string, replacements: PptxTextReplacement[]): string {
  let out = xml;
  for (const rep of replacements) {
    out = out.replace(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g, (pXml) => replaceInAParagraph(pXml, rep.find, rep.replace));
  }
  return out;
}

function bulletParasXml(bullets: (string | { text: string; level?: number })[], color: string): string {
  return bullets
    .map((b) => {
      const t = typeof b === "string" ? b : b.text;
      const lvl = typeof b === "string" ? 0 : (b.level ?? 0);
      return aPara(t, { size: 18, color, bullet: true, level: lvl, spaceAfter: 4 });
    })
    .join("");
}

/** Replace paragraphs inside the <p:sp> that contains the most <a:p>. */
function replaceDensestSpParas(xml: string, newParasXml: string): string {
  const spRe = /<p:sp>[\s\S]*?<\/p:sp>/g;
  let best: { start: number; end: number; count: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = spRe.exec(xml)) !== null) {
    const count = (m[0].match(/<a:p\b/g) ?? []).length;
    if (!best || count > best.count) best = { start: m.index, end: m.index + m[0].length, count };
  }
  if (!best || best.count < 2) return xml;
  const block = xml.slice(best.start, best.end);
  const txBodyOpen = block.indexOf("<p:txBody>");
  const txBodyClose = block.indexOf("</p:txBody>");
  if (txBodyOpen === -1 || txBodyClose === -1) return xml;
  const head = block.slice(0, txBodyOpen + "<p:txBody>".length);
  const tail = block.slice(txBodyClose);
  const bodyOpen = head.match(/<a:bodyPr[^>]*>[\s\S]*?<\/a:bodyPr>|<a:bodyPr[^>]*\/>/)?.[0] ?? "<a:bodyPr wrap=\"square\"/>";
  const lstStyle = "<a:lstStyle/>";
  const newBlock =
    head.replace(/<a:bodyPr[\s\S]*?(?:<\/a:bodyPr>|\/>)/, bodyOpen) +
    lstStyle + newParasXml + tail;
  return xml.slice(0, best.start) + newBlock + xml.slice(best.end);
}

function setFirstParagraphText(xml: string, text: string): string {
  const pRe = /<a:p\b[^>]*>[\s\S]*?<\/a:p>/;
  const m = pRe.exec(xml);
  if (!m) return xml;
  const pXml = m[0];
  const tRe = /<a:t>[\s\S]*?<\/a:t>/;
  if (tRe.test(pXml)) {
    return xml.replace(pXml, pXml.replace(tRe, `<a:t>${escapeXml(text)}</a:t>`));
  }
  return xml;
}

function slidePartPath(num: number): string {
  return `ppt/slides/slide${num}.xml`;
}
function slideRelsPath(num: number): string {
  return `ppt/slides/_rels/slide${num}.xml.rels`;
}
function notesPartPath(num: number): string {
  return `ppt/notesSlides/notesSlide${num}.xml`;
}

function relsPathFor(partPath: string): string {
  const idx = partPath.lastIndexOf("/");
  const dir = partPath.slice(0, idx);
  const file = partPath.slice(idx + 1);
  return `${dir}/_rels/${file}.rels`;
}

export async function updateSlideContent(args: UpdateSlideContentArgs): Promise<{
  updated: { slide: number; action: string }[];
  added: number[];
  removed: number[];
  contentBase64?: string;
  outputPath?: string;
}> {
  const buf = resolveInputBytes(args);
  const zip = await JSZip.loadAsync(buf);
  const presFile = zip.file("ppt/presentation.xml");
  if (!presFile) throw new Error("not a valid .pptx: missing ppt/presentation.xml");
  let presXml = await presFile.async("string");
  const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");
  let presRelsXml = presRelsFile ? await presRelsFile.async("string") : "";
  const presRels = parseRels(presRelsXml);

  const ctx: SlideCtx = { pal: resolvePalette(undefined), slideW: SLIDE_16_9.cx, slideH: SLIDE_16_9.cy };
  const sz = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"|<p:sldSz\b[^>]*\bcy="(\d+)"[^>]*\bcx="(\d+)"/.exec(presXml);
  if (sz) {
    ctx.slideW = Number(sz[1] ?? sz[4]);
    ctx.slideH = Number(sz[2] ?? sz[3]);
  }

  // Map slide order -> {sldId, rId, partNum}
  interface SlideEntry { sldId: string; rId: string; num: number; partPath: string }
  const entries: SlideEntry[] = [];
  const slideRe = /<p:sldId\b([^>]*)\/>/g;
  let sm: RegExpExecArray | null;
  const slideOrder: { sldId: string; rId: string }[] = [];
  while ((sm = slideRe.exec(presXml)) !== null) {
    const a = parseAttrs(sm[1]);
    if (a.id && a["r:id"]) slideOrder.push({ sldId: a.id, rId: a["r:id"] });
  }
  for (const so of slideOrder) {
    const rel = presRels.get(so.rId);
    if (!rel) continue;
    const pp = resolveTarget("ppt", rel.target);
    const numM = /slide(\d+)\.xml$/.exec(pp);
    entries.push({ sldId: so.sldId, rId: so.rId, num: numM ? Number(numM[1]) : entries.length + 1, partPath: pp });
  }

  const updated: { slide: number; action: string }[] = [];
  const removed: number[] = [];

  // ── Remove slides (descending order to keep indices stable) ──
  for (const num of [...(args.removeSlides ?? [])].sort((a, b) => b - a)) {
    const entry = entries.find((e) => e.num === num);
    if (!entry) continue;
    // Remove sldId entry.
    presXml = presXml.replace(new RegExp(`<p:sldId\\b[^>]*\\bid="${entry.sldId}"[^>]*/>`), "");
    // Remove presentation rel.
    presRelsXml = presRelsXml.replace(new RegExp(`<Relationship\\b[^>]*\\bId="${entry.rId}"[^>]*/>`), "");
    // Remove slide part, its rels, notes slide (+rels), content-type overrides.
    for (const p of [entry.partPath, relsPathFor(entry.partPath), notesPartPath(num), relsPathFor(notesPartPath(num))]) {
      zip.remove(p);
    }
    const ctFile = zip.file("[Content_Types].xml");
    if (ctFile) {
      let ct = await ctFile.async("string");
      ct = ct
        .replace(new RegExp(`<Override\\b[^>]*PartName="/${entry.partPath.replace(/^ppt\//, "ppt/")}"[^>]*/>`), "")
        .replace(new RegExp(`<Override\\b[^>]*PartName="/ppt/slides/slide${num}\\.xml"[^>]*/>`), "")
        .replace(new RegExp(`<Override\\b[^>]*PartName="/ppt/notesSlides/notesSlide${num}\\.xml"[^>]*/>`), "");
      zip.file("[Content_Types].xml", ct);
    }
    entries.splice(entries.indexOf(entry), 1);
    removed.push(num);
    updated.push({ slide: num, action: "removed" });
  }

  // ── Add slides ──
  const added: number[] = [];
  if (args.addSlides?.length) {
    let maxSlideNum = 0;
    for (const f of Object.keys(zip.files)) {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(f);
      if (m) maxSlideNum = Math.max(maxSlideNum, Number(m[1]));
    }
    let maxRId = 2;
    for (const m of presRelsXml.matchAll(/\bId="rId(\d+)"/g)) maxRId = Math.max(maxRId, Number(m[1]));
    let maxSldId = 255;
    for (const m of presXml.matchAll(/<p:sldId\b[^>]*\bid="(\d+)"/g)) maxSldId = Math.max(maxSldId, Number(m[1]));
    const mediaIndex = { next: 1 };
    for (const spec of args.addSlides) {
      const n = ++maxSlideNum;
      const built = await buildSlidePackage(spec, ctx, zip, mediaIndex);
      zip.file(slidePartPath(n), built.xml);
      let rels = built.rels;
      if (built.notes !== null) {
        const notesRId = `rId${built.images.length + 2}`;
        rels = rels.replace("</Relationships>",
          `<Relationship Id="${notesRId}" Type="${R}/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/></Relationships>`);
        zip.file(notesPartPath(n), notesSlideXml(built.notes, `rId${n + 2}`, ctx.slideW, ctx.slideH));
        zip.file(relsPathFor(notesPartPath(n)),
          XML_DECL + `<Relationships xmlns="${REL}">` +
          `<Relationship Id="rId1" Type="${R}/slide" Target="../slides/slide${n}.xml"/>` +
          `<Relationship Id="rId2" Type="${R}/notesMaster" Target="../notesMasters/notesMaster1.xml"/>` +
          `</Relationships>`);
      }
      zip.file(slideRelsPath(n), rels);
      // Content-type overrides.
      const ctFile = zip.file("[Content_Types].xml");
      if (ctFile) {
        let ct = await ctFile.async("string");
        const add =
          `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>` +
          (built.notes !== null ? `<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>` : "");
        ct = ct.includes("</Types>") ? ct.replace("</Types>", `${add}</Types>`) : ct + add;
        zip.file("[Content_Types].xml", ct);
      }
      const rId = `rId${++maxRId}`;
      const sldId = String(++maxSldId);
      presRelsXml = presRelsXml.includes("</Relationships>")
        ? presRelsXml.replace("</Relationships>", `<Relationship Id="${rId}" Type="${R}/slide" Target="slides/slide${n}.xml"/></Relationships>`)
        : presRelsXml + `<Relationship Id="${rId}" Type="${R}/slide" Target="slides/slide${n}.xml"/>`;
      presXml = presXml.includes("</p:sldIdLst>")
        ? presXml.replace("</p:sldIdLst>", `<p:sldId id="${sldId}" r:id="${rId}"/></p:sldIdLst>`)
        : presXml;
      added.push(n);
      updated.push({ slide: n, action: "added" });
    }
  }

  // ── Per-slide operations ──
  for (const op of args.operations ?? []) {
    const entry = entries.find((e) => e.num === op.slide);
    if (!entry) throw new Error(`update_slide_content: slide ${op.slide} not found`);
    const sf = zip.file(entry.partPath);
    if (!sf) throw new Error(`update_slide_content: part missing for slide ${op.slide}`);
    let xml = await sf.async("string");
    const actions: string[] = [];

    if (op.replacements?.length) {
      xml = applyReplacementsToSlideXml(xml, op.replacements);
      actions.push("replaced-text");
    }
    if (op.title !== undefined) {
      xml = setFirstParagraphText(xml, op.title);
      actions.push("set-title");
    }
    if (op.bullets) {
      xml = replaceDensestSpParas(xml, bulletParasXml(op.bullets, "262626"));
      actions.push("set-bullets");
    }
    if (op.notes !== undefined) {
      const np = notesPartPath(entry.num);
      const nf = zip.file(np);
      if (op.notes === null) {
        zip.remove(np);
        zip.remove(relsPathFor(np));
        const srelsPath = relsPathFor(entry.partPath);
        const srelsFile = zip.file(srelsPath);
        if (srelsFile) {
          let srels = await srelsFile.async("string");
          srels = srels.replace(/<Relationship\b[^>]*Type="[^"]*\/notesSlide"[^>]*\/>/, "");
          zip.file(srelsPath, srels);
        }
        const ctFile = zip.file("[Content_Types].xml");
        if (ctFile) {
          let ct = await ctFile.async("string");
          ct = ct.replace(new RegExp(`<Override\\b[^>]*PartName="/ppt/notesSlides/notesSlide${entry.num}\\.xml"[^>]*/>`), "");
          zip.file("[Content_Types].xml", ct);
        }
        actions.push("cleared-notes");
      } else if (nf) {
        const nXml = await nf.async("string");
        // Replace body placeholder paragraphs.
        const bodyIdx = nXml.indexOf('type="body"');
        const txOpen = nXml.indexOf("<p:txBody>", bodyIdx);
        const txClose = nXml.indexOf("</p:txBody>", txOpen);
        if (txOpen !== -1 && txClose !== -1) {
          const head = nXml.slice(0, txOpen);
          const tail = nXml.slice(txClose + "</p:txBody>".length);
          const bodyPr = /<a:bodyPr[^>]*\/>|<a:bodyPr[^>]*>[\s\S]*?<\/a:bodyPr>/.exec(head.slice(Math.max(0, head.lastIndexOf("<p:sp>"))))?.[0] ?? '<a:bodyPr wrap="square"/>';
          const newTx = `<p:txBody>${bodyPr}<a:lstStyle/>${aPara(op.notes, { size: 14, color: "262626" })}</p:txBody>`;
          zip.file(np, head + newTx + tail);
        }
        actions.push("updated-notes");
      } else {
        // Create notes slide part + rels + slide rel entry + content-type.
        zip.file(np, notesSlideXml(op.notes, `rId${entry.num + 2}`, ctx.slideW, ctx.slideH));
        zip.file(relsPathFor(np),
          XML_DECL + `<Relationships xmlns="${REL}">` +
          `<Relationship Id="rId1" Type="${R}/slide" Target="../slides/slide${entry.num}.xml"/>` +
          `<Relationship Id="rId2" Type="${R}/notesMaster" Target="../notesMasters/notesMaster1.xml"/>` +
          `</Relationships>`);
        const srelsPath = relsPathFor(entry.partPath);
        const srelsFile = zip.file(srelsPath);
        let srels = srelsFile ? await srelsFile.async("string") : XML_DECL + `<Relationships xmlns="${REL}">`;
        if (!srels.includes("</Relationships>")) srels += "</Relationships>";
        const imgCount = (srels.match(/Type="[^"]*\/image"/g) ?? []).length;
        const notesRId = `rId${imgCount + 2}`;
        srels = srels.replace("</Relationships>",
          `<Relationship Id="${notesRId}" Type="${R}/notesSlide" Target="../notesSlides/notesSlide${entry.num}.xml"/></Relationships>`);
        zip.file(srelsPath, srels);
        const ctFile = zip.file("[Content_Types].xml");
        if (ctFile) {
          let ct = await ctFile.async("string");
          ct = ct.includes("</Types>")
            ? ct.replace("</Types>", `<Override PartName="/ppt/notesSlides/notesSlide${entry.num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/></Types>`)
            : ct;
          zip.file("[Content_Types].xml", ct);
        }
        actions.push("added-notes");
      }
    }

    zip.file(entry.partPath, xml);
    updated.push({ slide: op.slide, action: actions.join("+") || "noop" });
  }

  zip.file("ppt/presentation.xml", presXml);
  zip.file("ppt/_rels/presentation.xml.rels", presRelsXml);

  const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return {
    updated: updated.filter((u) => !u.action.startsWith("added") || added.includes(u.slide)),
    added,
    removed,
    ...writeOutput(out, safeOutputPath(args.outputPath)),
  };
}

/* ─────────────────────────── export_defense_deck ─────────────────────────── */

function bulletsOrEmpty(items: string[] | undefined, fallback: string): (string | { text: string; level?: number })[] {
  return items && items.length ? items : [fallback];
}

export async function exportDefenseDeck(args: DefenseDeckArgs): Promise<CreatePptxResult & { outputPath?: string }> {
  const c = args.content ?? {};
  const authorLine = [
    args.author.name,
    args.author.nim ? `NIM: ${args.author.nim}` : null,
    args.author.program ?? null,
    args.author.pembimbing ? `Pembimbing: ${args.author.pembimbing}` : null,
  ].filter(Boolean).join("  •  ");

  const slides: PptxSlideSpec[] = [
    {
      layout: "title",
      title: args.title,
      subtitle: [authorLine, args.institution].filter(Boolean).join("\n"),
      notes: args.notes?.cover ?? "Pembukaan sidang: perkenalan singkat, tujuan penyampaian, dan estimasi waktu.",
    },
    {
      layout: "bullets",
      title: "Latar Belakang",
      bullets: bulletsOrEmpty(c.latarBelakang, "—"),
      notes: args.notes?.latarBelakang,
    },
    {
      layout: "two_column",
      title: "Rumusan Masalah & Tujuan",
      left: { heading: "Rumusan Masalah", items: bulletsOrEmpty(c.rumusanMasalah, "—") },
      right: { heading: "Tujuan Penelitian", items: bulletsOrEmpty(c.tujuan, "—") },
      notes: args.notes?.rumusan,
    },
    {
      layout: "bullets",
      title: c.tinjauan?.heading ?? "Tinjauan Pustaka",
      bullets: bulletsOrEmpty(c.tinjauan?.items, "—"),
      notes: args.notes?.tinjauan,
    },
    {
      layout: "bullets",
      title: "Metodologi",
      bullets: bulletsOrEmpty(c.metodologi, "—"),
      notes: args.notes?.metodologi,
    },
    {
      layout: "table",
      title: "Hasil & Pembahasan",
      columns: c.hasil?.table?.columns ?? ["Metrik", "Nilai", "Keterangan"],
      rows: c.hasil?.table?.rows ?? [["—", "—", "Belum ada data"]],
      notes: [c.hasil?.intro, args.notes?.hasil].filter(Boolean).join("\n") || undefined,
    },
    {
      layout: "two_column",
      title: "Kesimpulan & Saran",
      left: { heading: "Kesimpulan", items: bulletsOrEmpty(c.kesimpulan, "—") },
      right: { heading: "Saran", items: bulletsOrEmpty(c.saran, "—") },
      notes: args.notes?.kesimpulan,
    },
    {
      layout: "section",
      title: "Terima Kasih",
      subtitle: "Pertanyaan & Diskusi",
      notes: args.notes?.closing ?? "Penutup: undang pertanyaan dari peserta sidang.",
    },
  ];

  const result = await createPptx({ slides, palette: args.palette });
  const out = writeOutput(Buffer.from(result.contentBase64, "base64"), safeOutputPath(args.outputPath));
  return { ...result, ...out };
}
