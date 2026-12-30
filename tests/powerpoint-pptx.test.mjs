import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { assertOoxmlIntegrity, decodeBase64 } from "./helpers/oooxml-integrity.mjs";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const mod = require(join(ROOT, "internal_plugins", "office-powerpoint", "dist", "index.cjs"));
const component = mod.createPowerPointComponent();

async function call(name, args) {
  return component.invoke(name, args);
}

// 1x1 transparent PNG.
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

test("create_pptx emits complete OOXML part set (no repair dialog risk)", async () => {
  const res = await call("create_pptx", {
    slides: [
      { layout: "title", title: "Defense Deck", subtitle: "Author Name", notes: "Opening notes" },
      { layout: "bullets", title: "Latar Belakang", bullets: ["Point A", { text: "Sub point", level: 1 }, "Point B"], notes: "Bg notes" },
      { layout: "two_column", title: "RM & TU", left: { heading: "RM", items: ["Q1?"] }, right: { heading: "TU", items: ["A1"] } },
      { layout: "table", title: "Hasil", columns: ["Metrik", "Nilai"], rows: [["Acc", "0.9"], ["F1", "0.8"]] },
      { layout: "section", title: "Bagian 2", subtitle: "Details" },
      { layout: "blank", shapes: [{ type: "roundRect", x: 1, y: 1, cx: 3, cy: 1, fill: "#2E75B6", text: "Card", fontSize: 20, bold: true }] },
    ],
  });
  const buf = decodeBase64(res.contentBase64);
  const zip = await assertOoxmlIntegrity(buf, "create_pptx");
  const names = Object.keys(zip.files);
  for (const required of [
    "[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels",
    "ppt/presProps.xml", "ppt/viewProps.xml", "ppt/tableStyles.xml", "ppt/theme/theme1.xml",
    "ppt/slideMasters/slideMaster1.xml", "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    "ppt/slideLayouts/slideLayout1.xml", "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    "ppt/notesMasters/notesMaster1.xml", "ppt/notesMasters/_rels/notesMaster1.xml.rels",
  ]) {
    assert.ok(names.includes(required), `missing part ${required}`);
  }
  assert.equal(res.slideCount, 6);
  const pres = await zip.file("ppt/presentation.xml").async("string");
  assert.match(pres, /cx="12192000" cy="6858000"/);
  // sldIdLst order maps to slide1..6 via rIds.
  const sldIds = [...pres.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(sldIds.length, 6);
});

test("create_pptx embeds PNG image and rejects non-images", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pptx-img-"));
  const pngPath = join(dir, "pic.png");
  writeFileSync(pngPath, PNG_1PX);
  const txtPath = join(dir, "notimg.png");
  writeFileSync(txtPath, "definitely not a png");

  const res = await call("create_pptx", {
    slides: [{ layout: "blank", images: [{ path: pngPath, x: 1, y: 1, cx: 2, cy: 2 }] }],
  });
  const zip = await JSZip.loadAsync(decodeBase64(res.contentBase64));
  assert.ok(zip.file("ppt/media/image1.png"));
  const ct = await zip.file("[Content_Types].xml").async("string");
  assert.match(ct, /Extension="png" ContentType="image\/png"/);
  const slide = await zip.file("ppt/slides/slide1.xml").async("string");
  assert.match(slide, /<p:pic>/);
  const rels = await zip.file("ppt/slides/_rels/slide1.xml.rels").async("string");
  assert.match(rels, /\/image" Target="\.\.\/media\/image1\.png"/);

  await assert.rejects(
    () => call("create_pptx", { slides: [{ layout: "blank", images: [{ path: txtPath, x: 0, y: 0, cx: 1, cy: 1 }] }] }),
    /magic bytes|extension/
  );
});

test("read_pptx returns ordered slides, texts and notes", async () => {
  // Build a 12-slide deck to verify sldIdLst order (slide10 must not precede slide2).
  const slides = [];
  for (let i = 1; i <= 12; i++) {
    slides.push({
      layout: "bullets",
      title: `Slide ${i}`,
      bullets: [`Content of slide ${i}`],
      notes: i === 3 ? "Third slide notes" : undefined,
    });
  }
  const created = await call("create_pptx", { slides });
  const read = await call("read_pptx", { contentBase64: created.contentBase64 });
  assert.equal(read.slideCount, 12);
  assert.ok(Math.abs(read.slideWidthIn - 13.333) < 0.01);
  assert.equal(read.slides.length, 12);
  for (let i = 0; i < 12; i++) {
    assert.equal(read.slides[i].index, i + 1);
    assert.equal(read.slides[i].title, `Slide ${i + 1}`);
    assert.ok(read.slides[i].texts.includes(`Content of slide ${i + 1}`));
  }
  assert.equal(read.slides[2].notes, "Third slide notes");
  assert.equal(read.slides[0].notes, null);
});

test("update_slide_content: cross-run replace, notes, add & remove slides", async () => {
  const created = await call("create_pptx", {
    slides: [
      { layout: "title", title: "Old Title", subtitle: "sub" },
      { layout: "bullets", title: "Body", bullets: ["Alpha beta gamma", "Second point"], notes: "old notes" },
      { layout: "section", title: "End" },
    ],
  });

  // Split a run manually to simulate cross-run text, then replace.
  let zip = await JSZip.loadAsync(decodeBase64(created.contentBase64));
  let s2 = await zip.file("ppt/slides/slide2.xml").async("string");
  s2 = s2.replace("Alpha beta gamma", "Al</a:t></a:r><a:r><a:rPr lang=\"id-ID\" sz=\"2000\" dirty=\"0\"><a:solidFill><a:srgbClr val=\"262626\"/></a:solidFill><a:latin typeface=\"Calibri\"/></a:rPr><a:t>pha beta gamma");
  zip.file("ppt/slides/slide2.xml", s2);
  const splitB64 = (await zip.generateAsync({ type: "nodebuffer" })).toString("base64");

  const res = await call("update_slide_content", {
    contentBase64: splitB64,
    operations: [
      { slide: 1, title: "New Title" },
      { slide: 2, replacements: [{ find: "Alpha beta gamma", replace: "REPLACED" }], notes: "updated notes" },
    ],
    addSlides: [{ layout: "bullets", title: "Added", bullets: ["new bullet"] }],
    removeSlides: [3],
  });
  assert.equal(res.added.length, 1);
  assert.ok(res.removed.includes(3));

  const buf = decodeBase64(res.contentBase64);
  await assertOoxmlIntegrity(buf, "update_slide_content");
  const read = await call("read_pptx", { contentBase64: res.contentBase64 });
  assert.equal(read.slideCount, 3); // 2 kept + 1 added
  assert.equal(read.slides[0].title, "New Title");
  assert.ok(read.slides[1].texts.some((t) => t.includes("REPLACED")));
  assert.equal(read.slides[1].notes, "updated notes");
  assert.equal(read.slides[2].title, "Added");
});

test("export_defense_deck produces structured 8-slide deck", async () => {
  const res = await call("export_defense_deck", {
    title: "Analisis Sentimen Teks Indonesia",
    author: { name: "Budi Santoso", nim: "12345", program: "Informatika", pembimbing: "Dr. Andi" },
    institution: "Universitas X",
    content: {
      latarBelakang: ["Media sosial berkembang pesat", "Sentimen perlu dianalisis"],
      rumusanMasalah: ["Bagaimana akurasi model?"],
      tujuan: ["Membangun model sentimen"],
      metodologi: ["Pengumpulan data", "Pelatihan model"],
      hasil: { table: { columns: ["Model", "Akurasi"], rows: [["CNN", "0.87"], ["LSTM", "0.82"]] } },
      kesimpulan: ["Model CNN unggul"],
      saran: ["Perluas dataset"],
    },
    notes: { cover: "Selamat pagi, saya akan mempresentasikan..." },
  });
  const buf = decodeBase64(res.contentBase64);
  await assertOoxmlIntegrity(buf, "export_defense_deck");
  const read = await call("read_pptx", { contentBase64: res.contentBase64 });
  assert.equal(read.slideCount, 8);
  assert.equal(read.slides[0].title, "Analisis Sentimen Teks Indonesia");
  assert.ok(read.slides[0].texts.join(" ").includes("Budi Santoso"));
  assert.equal(read.slides[0].notes, "Selamat pagi, saya akan mempresentasikan...");
  const hasil = read.slides.find((s) => s.title === "Hasil & Pembahasan");
  assert.ok(hasil.texts.some((t) => t.includes("CNN")));
});
