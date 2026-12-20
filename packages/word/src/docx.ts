import JSZip from "jszip";

/**
 * Minimal DOCX (OOXML) helpers built on JSZip.
 *
 * A .docx is a ZIP package; these helpers produce and consume the small
 * subset of parts needed for Theziz Word tools: [Content_Types].xml,
 * _rels/.rels and word/document.xml.
 */

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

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

function paragraph(text: string): string {
  return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function heading(text: string, level = 1): string {
  const sz = 32 - Math.min(level, 4) * 4; // 28..16 half-points
  return (
    `<w:p><w:pPr><w:pStyle w:val="Heading${Math.min(level, 4)}"/></w:pPr>` +
    `<w:r><w:rPr><w:b/><w:sz w:val="${sz}"/></w:rPr>` +
    `<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
  );
}

function documentXml(bodyInner: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${W_NS}"><w:body>${bodyInner}` +
    `<w:sectPr/></w:body></w:document>`
  );
}

async function assembleDocx(bodyInner: string, extra?: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", CONTENT_TYPES);
  zip.file("_rels/.rels", ROOT_RELS);
  zip.file("word/document.xml", documentXml(bodyInner));
  if (extra) for (const [path, content] of Object.entries(extra)) zip.file(path, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

export interface CreateDocxArgs {
  title?: string;
  paragraphs?: string[];
}

export async function createDocx(args: CreateDocxArgs = {}): Promise<{ contentBase64: string; byteLength: number }> {
  const body = [
    args.title ? heading(args.title, 1) : "",
    ...(args.paragraphs ?? []).map(paragraph),
  ].join("");
  const buf = await assembleDocx(body);
  return { contentBase64: buf.toString("base64"), byteLength: buf.length };
}

export interface ReadDocxArgs {
  contentBase64: string;
}

export async function readDocx(args: ReadDocxArgs): Promise<{ text: string }> {
  const zip = await JSZip.loadAsync(Buffer.from(args.contentBase64, "base64"));
  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("not a valid .docx: missing word/document.xml");
  const xml = await docFile.async("string");
  const parts: string[] = [];
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) parts.push(unescapeXml(m[1]));
  return { text: parts.join("") };
}

export interface EditDocxSectionsArgs {
  contentBase64: string;
  /** Literal find/replace pairs applied to word/document.xml. */
  replacements?: { find: string; replace: string }[];
  /** Paragraphs appended to the end of the document body. */
  append?: string[];
}

export async function editDocxSections(args: EditDocxSectionsArgs): Promise<{ contentBase64: string; replacementsApplied: number }> {
  const zip = await JSZip.loadAsync(Buffer.from(args.contentBase64, "base64"));
  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("not a valid .docx: missing word/document.xml");
  let xml = await docFile.async("string");

  let applied = 0;
  for (const { find, replace } of args.replacements ?? []) {
    if (find.length === 0) continue;
    const idx = xml.indexOf(escapeXml(find));
    if (idx === -1) continue;
    xml = xml.slice(0, idx) + escapeXml(replace) + xml.slice(idx + escapeXml(find).length);
    applied += 1;
  }

  if (args.append?.length) {
    const insert = args.append.map(paragraph).join("");
    xml = xml.replace(/<w:sectPr\/>/, `${insert}<w:sectPr/>`);
  }

  zip.file("word/document.xml", xml);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { contentBase64: buf.toString("base64"), replacementsApplied: applied };
}

export interface ThesisSection {
  heading: string;
  paragraphs?: string[];
}

export interface ExportFormattedThesisArgs {
  title: string;
  subtitle?: string;
  author?: string;
  sections?: ThesisSection[];
}

export async function exportFormattedThesis(args: ExportFormattedThesisArgs): Promise<{ contentBase64: string; byteLength: number }> {
  const bodyParts: string[] = [heading(args.title, 1)];
  if (args.subtitle) bodyParts.push(paragraph(args.subtitle));
  if (args.author) bodyParts.push(paragraph(`Author: ${args.author}`));
  bodyParts.push("");
  for (const s of args.sections ?? []) {
    bodyParts.push(heading(s.heading, 2));
    for (const p of s.paragraphs ?? []) bodyParts.push(paragraph(p));
  }
  const buf = await assembleDocx(bodyParts.join(""));
  return { contentBase64: buf.toString("base64"), byteLength: buf.length };
}
