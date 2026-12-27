import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildManifestEntries,
  backfillEntryAliases,
} from "../scripts/generate-manifest.mjs";
import { validateReleaseManifest } from "../shared/schemas/validate.mjs";

const TAG_A = "v1.0.4";
const TAG_B = "v1.1.0";

function oldStyleEntry(id, version, sha, size, tag = TAG_A) {
  // Entries as published before additive fields existed.
  return {
    id,
    name: `TheZiz ${id.split(".")[1]}`,
    version,
    platform: "win32",
    architecture: "x64",
    zipFile: `${id}-${version}-win32-x64.zip`,
    sha256: sha,
    size,
    assetUrl: `https://github.com/faiqyr/theziz-mcp/releases/download/${tag}/${id}-${version}-win32-x64.zip`,
    expectedTools: ["status"],
  };
}

const componentJson = (id, version, sha) => ({
  id,
  name: `TheZiz ${id.split(".")[1]}`,
  version,
  apiVersion: 1,
  platform: "win32",
  architecture: "x64",
  entry: "index.cjs",
});

test("cumulative manifest: bumping one plugin preserves others' immutable entries", () => {
  const prev = {
    components: [
      oldStyleEntry("office.excel", "1.0.0", "a".repeat(64), 2533),
      oldStyleEntry("office.powerpoint", "1.0.0", "b".repeat(64), 2550),
      oldStyleEntry("office.word", "1.2.2", "c".repeat(64), 63600),
    ],
  };

  // New release: only office.word changed (1.2.2 -> 1.3.0, new sha/size).
  const items = [
    { c: componentJson("office.excel", "1.0.0"), zipFile: "office.excel-1.0.0-win32-x64.zip", sha256: "a".repeat(64), size: 2533 },
    { c: componentJson("office.powerpoint", "1.0.0"), zipFile: "office.powerpoint-1.0.0-win32-x64.zip", sha256: "b".repeat(64), size: 2550 },
    { c: componentJson("office.word", "1.3.0"), zipFile: "office.word-1.3.0-win32-x64.zip", sha256: "d".repeat(64), size: 70000 },
  ];

  const components = buildManifestEntries({ prev, items, catalogTag: TAG_B });
  assert.equal(components.length, 3);

  const byId = Object.fromEntries(components.map((c) => [c.id, c]));

  // Unchanged plugins: entry preserved verbatim + additive backfill.
  for (const id of ["office.excel", "office.powerpoint"]) {
    const e = byId[id];
    assert.equal(e.version, "1.0.0");
    assert.ok(e.assetUrl.includes(`/download/${TAG_A}/`), `${id} assetUrl must keep old tag`);
    assert.equal(e.sha256, prev.components.find((c) => c.id === id).sha256);
    assert.equal(e.size, prev.components.find((c) => c.id === id).size);
    // Backfilled aliases for the startup registry.
    assert.equal(e.arch, "x64");
    assert.equal(e.sizeBytes, e.size);
    assert.equal(e.apiVersion, 1);
    assert.deepEqual(e.expectedTools, ["status"]);
  }

  // Changed plugin: fresh immutable assetUrl under the NEW tag + aliases.
  const w = byId["office.word"];
  assert.equal(w.version, "1.3.0");
  assert.ok(w.assetUrl.includes(`/download/${TAG_B}/office.word-1.3.0-win32-x64.zip`));
  assert.equal(w.sha256, "d".repeat(64));
  assert.equal(w.size, 70000);
  assert.equal(w.sizeBytes, 70000);
  assert.equal(w.arch, "x64");
  assert.equal(w.architecture, "x64");
  assert.equal(w.apiVersion, 1);

  // Whole manifest must still pass schema validation.
  const check = validateReleaseManifest({
    schemaVersion: 1,
    catalogVersion: "1.1.0",
    catalogTag: TAG_B,
    generatedAt: new Date().toISOString(),
    components,
  });
  assert.deepEqual(check, { ok: true, errors: [] });
});

test("backfillEntryAliases never mutates integrity fields", () => {
  const entry = oldStyleEntry("office.excel", "1.0.0", "e".repeat(64), 42);
  const out = backfillEntryAliases(entry);
  assert.equal(out.sha256, entry.sha256);
  assert.equal(out.size, entry.size);
  assert.equal(out.assetUrl, entry.assetUrl);
  assert.equal(out.arch, "x64");
  assert.equal(out.sizeBytes, 42);
  assert.equal(out.apiVersion, 1);
  // Input object untouched.
  assert.equal(entry.arch, undefined);
});

test("new entries always carry additive alias fields", () => {
  const components = buildManifestEntries({
    prev: null,
    items: [
      { c: componentJson("office.word", "2.0.0"), zipFile: "office.word-2.0.0-win32-x64.zip", sha256: "f".repeat(64), size: 1 },
    ],
    catalogTag: TAG_B,
  });
  const e = components[0];
  assert.equal(e.apiVersion, 1);
  assert.equal(e.arch, e.architecture);
  assert.equal(e.sizeBytes, e.size);
  assert.ok(!e.assetUrl.includes("/latest/download/"));
});
