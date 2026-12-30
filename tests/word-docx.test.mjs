import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { buildComponents } from "../scripts/build-components.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

let word;

before(async () => {
  await buildComponents();
  word = require(join(ROOT, "internal_plugins", "office-word", "dist", "index.cjs")).createWordComponent();
});

const call = (tool, args = {}) => word.invoke(tool, args);
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

async function unzipDocx(contentBase64) {
  return JSZip.loadAsync(Buffer.from(contentBase64, "base64"));
}

async function minimalDocx(documentXmlInner) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<?xml version='1.0'?><Types/>");
  zip.file("word/document.xml", documentXmlInner);
  return zip.generateAsync({ type:"nodebuffer" }).then((b) => b.toString("base64"));
}

test("create_docx + read_docx round-trip: blocks, lists, table, entities", async () => {
  const created = await call("create_docx", {
    title: "Laporan & Uji <1>",
    blocks: [
      { type: "heading", text: "BAB 1", level: 1 },
      { type: "paragraph", text: "Paragraf dengan 'kutip' & <tag>.", alignment: "both" },
      { type: "list", style: "bullet", items: ["item satu", "item dua"] },
      { type: "list", style: "number", items: ["langkah A", "langkah B"] },
      {
        type: "table",
        headerRow: true,
        rows: [
          ["Nama", "Nilai"],
          ["alpha", "10"],
          ["beta", "20"],
        ],
      },
      { type: "pageBreak" },
      { type: "paragraph", text: "Setelah page break." },
    ],
  });
  assert.ok(created.contentBase64.length > 0);

  const zip = await unzipDocx(created.contentBase64);
  for (const part of [
    "[Content_Types].xml",
    "_rels/.rels",
    "word/_rels/document.xml.rels",
    "word/document.xml",
    "word/styles.xml",
    "word/numbering.xml",
  ]) {
    assert.ok(zip.file(part), `missing part ${part}`);
  }

  const read = await call("read_docx", { contentBase64: created.contentBase64 });
  const text = read.text;
  assert.ok(text.includes("Laporan & Uji <1>"), "title round-trip");
  assert.ok(text.includes("Paragraf dengan 'kutip' & <tag>."), "entities round-trip");
  assert.ok(text.includes("item satu") && text.includes("item dua"));
  assert.ok(text.includes("langkah A") && text.includes("langkah B"));
  assert.ok(text.includes("Nama | Nilai") || text.includes("Nama"), "table header");
  assert.ok(text.includes("alpha"), "table cell");
  assert.ok(text.includes("Setelah page break."));
  // Paragraphs must be separated â€” no glued text.
  assert.ok(text.includes("\n"), "expected newline-separated output");
});

test("edit_docx_sections replaces text split across multiple runs", async () => {
  const xml =
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    `<w:p><w:r><w:t xml:space="preserve">Hel</w:t></w:r>` +
    `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">lo </w:t></w:r>` +
    `<w:r><w:t xml:space="preserve">Wor</w:t></w:r>` +
    `<w:r><w:t xml:space="preserve">ld!</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>second para</w:t></w:r></w:p>` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1701"/></w:sectPr>` +
    `</w:body></w:document>`;
  const contentBase64 = await minimalDocx(xml);

  const res = await call("edit_docx_sections", {
    contentBase64,
    replacements: [{ find: "Hello World!", replace: "Halo Dunia!" }],
    append: ["baris tambahan"],
  });
  assert.equal(res.replacementsApplied, 1);

  const zip = await unzipDocx(res.contentBase64);
  const doc = await zip.file("word/document.xml").async("string");
  assert.ok(doc.includes("Halo Dunia!"), "replacement applied across runs");
  assert.ok(!doc.includes("Hello World!"));
  // Appended paragraph must sit inside <w:body> BEFORE the non-self-closing sectPr.
  const sectIdx = doc.lastIndexOf("<w:sectPr");
  const appendIdx = doc.indexOf("baris tambahan");
  assert.ok(appendIdx > -1 && appendIdx < sectIdx, "append must precede sectPr");
  assert.ok(doc.includes("second para"));

  const read = await call("read_docx", { contentBase64: res.contentBase64 });
  assert.ok(read.text.includes("Halo Dunia!"));
  assert.ok(read.text.includes("baris tambahan"));
});

test("edit_docx_sections append works with self-closing sectPr", async () => {
  const xml =
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    `<w:p><w:r><w:t>only para</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`;
  const contentBase64 = await minimalDocx(xml);
  const res = await call("edit_docx_sections", {
    contentBase64,
    append: ["setelah sectPr selfclosing"],
  });
  const zip = await unzipDocx(res.contentBase64);
  const doc = await zip.file("word/document.xml").async("string");
  assert.ok(doc.includes("setelah sectPr selfclosing"));
  assert.ok(doc.indexOf("setelah sectPr selfclosing") < doc.lastIndexOf("<w:sectPr"));
});

test("export_formatted_thesis emits valid academic OOXML", async () => {
  const res = await call("export_formatted_thesis", {
    title: "Studi Kasus X",
    subtitle: "Subjudul",
    author: "Penulis",
    sections: [
      { heading: "BAB 1 PENDAHULUAN", paragraphs: ["Isi bab satu."] },
      {
        heading: "BAB 2",
        paragraphs: ["Paragraf dua."],
        blocks: [{ type: "list", style: "number", items: ["satu", "dua"] }],
      },
    ],
  });

  const zip = await unzipDocx(res.contentBase64);
  const styles = await zip.file("word/styles.xml").async("string");
  const numbering = await zip.file("word/numbering.xml").async("string");
  const docXml = await zip.file("word/document.xml").async("string");

  assert.ok(styles.includes("Times New Roman"), "TNR default font");
  assert.ok(styles.includes('w:sz w:val="24"'), "12pt = 24 half-points");
  assert.ok(styles.includes('w:line="360"'), "1.5 spacing = 360");
  assert.ok(numbering.includes("abstractNum"), "numbering part present");
  assert.ok(docXml.includes('w:w="11906"') && docXml.includes('w:h="16838"'), "A4 page size");
  assert.ok(docXml.includes('w:top="1701"'), "top margin 3cm = 1701 twips");
  assert.ok(docXml.includes('w:left="1701"'), "left margin 3cm");
  assert.ok(docXml.includes('w:right="1134"'), "right margin 2cm = 1134 twips");

  const read = await call("read_docx", { contentBase64: res.contentBase64 });
  assert.ok(read.text.includes("Studi Kasus X"));
  assert.ok(read.text.includes("Isi bab satu."));
  assert.ok(read.text.includes("satu") && read.text.includes("dua"));
});

test("tool parity: component exposes exactly the 5 declared tools", async () => {
  const names = word.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "create_docx",
    "edit_docx_sections",
    "export_formatted_thesis",
    "read_docx",
    "word_com_status",
  ]);
  const status = await call("word_com_status");
  assert.equal(status.available, false);
});
