import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { assertOoxmlIntegrity, decodeBase64 } from "./helpers/oooxml-integrity.mjs";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const mod = require(join(ROOT, "internal_plugins", "office-excel", "dist", "index.cjs"));
const component = mod.createExcelComponent();

async function call(name, args) {
  return component.invoke(name, args);
}

test("create_xlsx + read_xlsx round-trip (multi-sheet, formulas, styles)", async () => {
  const created = await call("create_xlsx", {
    sheets: [
      {
        name: "Data",
        rows: [
          ["Name", "Score", "Grade"],
          ["Alice & <Bob>", 90, { v: "A", style: { bold: true } }],
          ["=SUM(B2:B2)", 80, "B"], // string that looks like a formula stays a string
          ["Carol", { v: 70, style: { numFmt: "int" } }, "C"],
        ],
      },
      {
        name: "Stats",
        rows: [
          ["Metric", "Value"],
          ["Total", { v: null, f: "SUM(Data!B2:B4)", style: { numFmt: "decimal" } }],
          ["Average", { f: "AVERAGE(Data!B2:B4)" }],
          ["Count", { f: "COUNT(Data!B2:B4)" }],
        ],
      },
    ],
  });
  assert.ok(created.contentBase64);
  const buf = decodeBase64(created.contentBase64);
  await assertOoxmlIntegrity(buf, "create_xlsx");

  const read = await call("read_xlsx", { contentBase64: created.contentBase64 });
  assert.deepEqual(read.sheets, ["Data", "Stats"]);
  const data = read.sheet; // first sheet
  assert.equal(data.name, "Data");
  assert.equal(data.rows[0][0].v, "Name");
  assert.equal(data.rows[1][0].v, "Alice & <Bob>"); // entities unescaped
  assert.equal(data.rows[2][0].v, "=SUM(B2:B2)");   // NOT a formula
  assert.equal(data.rows[2][0].f, undefined);

  const stats = await call("read_xlsx", { contentBase64: created.contentBase64, sheet: "Stats" });
  const total = stats.sheet.rows[1][1];
  assert.equal(total.f, "SUM(Data!B2:B4)");
  assert.equal(total.v, 240); // cached value
  assert.equal(stats.sheet.rows[2][1].v, 80);
  assert.equal(stats.sheet.rows[3][1].v, 3);
});

test("create_xlsx XML contains calcPr, styles, sharedStrings, freeze pane", async () => {
  const created = await call("create_xlsx", {
    sheets: [{ name: "S", rows: [["h1", "h2"], [1, 2]], headerRow: true, freezeHeader: true }],
  });
  const zip = await JSZip.loadAsync(decodeBase64(created.contentBase64));
  const wb = await zip.file("xl/workbook.xml").async("string");
  assert.match(wb, /fullCalcOnLoad="1"/);
  const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
  assert.match(sheet, /state="frozen"/);
  assert.match(sheet, /<cols>/);
  assert.ok(await zip.file("xl/styles.xml"));
  assert.ok(await zip.file("xl/sharedStrings.xml"));
  assert.ok(await zip.file("xl/theme/theme1.xml"));
});

test("update_formulas edits one sheet, preserves others", async () => {
  const created = await call("create_xlsx", {
    sheets: [
      { name: "A", rows: [["x"], [1], [2]] },
      { name: "B", rows: [["keep"], ["me"]] },
    ],
  });
  const upd = await call("update_formulas", {
    contentBase64: created.contentBase64,
    sheet: "A",
    updates: [
      { cell: "B1", formula: "SUM(A2:A3)" },
      { cell: "C5", value: "hello" },
    ],
  });
  assert.equal(upd.updated.length, 2);
  const buf = decodeBase64(upd.contentBase64);
  await assertOoxmlIntegrity(buf, "update_formulas");

  const readA = await call("read_xlsx", { contentBase64: upd.contentBase64, sheet: "A" });
  assert.equal(readA.sheet.rows[0][1].f, "SUM(A2:A3)");
  const readB = await call("read_xlsx", { contentBase64: upd.contentBase64, sheet: "B" });
  assert.equal(readB.sheet.rows[0][0].v, "keep");
});

test("build_summary_sheet adds real formulas + cached values", async () => {
  const created = await call("create_xlsx", {
    sheets: [
      {
        name: "Scores",
        rows: [
          ["Student", "Score"],
          ["A", 10], ["B", 20], ["C", 30], ["D", null],
        ],
      },
    ],
  });
  const res = await call("build_summary_sheet", {
    contentBase64: created.contentBase64,
    sourceSheet: "Scores",
    targetSheet: "Summary",
  });
  const buf = decodeBase64(res.contentBase64);
  await assertOoxmlIntegrity(buf, "build_summary_sheet");
  assert.equal(res.summary.sheet, "Summary");
  assert.equal(res.summary.stats.length, 1);
  assert.equal(res.summary.stats[0].column, "Score");
  assert.equal(res.summary.stats[0].values.SUM, 60);
  assert.equal(res.summary.stats[0].values.AVERAGE, 20);
  assert.equal(res.summary.stats[0].values.MIN, 10);
  assert.equal(res.summary.stats[0].values.MAX, 30);
  assert.equal(res.summary.stats[0].values.COUNT, 3);
  assert.equal(res.summary.stats[0].values.COUNTA, 3);

  const readSum = await call("read_xlsx", { contentBase64: res.contentBase64, sheet: "Summary" });
  const sumRow = readSum.sheet.rows.find((r) => r[1]?.v === "Sum");
  assert.equal(sumRow[2].f, "SUM(Scores!B2:B5)");
  assert.equal(sumRow[2].v, 60);

  // Source sheet untouched.
  const readSrc = await call("read_xlsx", { contentBase64: res.contentBase64, sheet: "Scores" });
  assert.equal(readSrc.sheet.rows[1][1].v, 10);
});

test("read_xlsx errors are informative", async () => {
  const created = await call("create_xlsx", { sheets: [{ name: "Only", rows: [[1]] }] });
  await assert.rejects(
    () => call("read_xlsx", { contentBase64: created.contentBase64, sheet: "Nope" }),
    /not found/
  );
  await assert.rejects(
    () => call("read_xlsx", { contentBase64: "aGVsbG8=" }),
    /zip|workbook/i
  );
});
