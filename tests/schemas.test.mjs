import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateComponentJson,
  validateReleaseManifest,
} from "../schemas/validate.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const validComponent = {
  id: "office.word",
  name: "TheZiz Word",
  version: "1.2.0",
  apiVersion: 1,
  platform: "win32",
  architecture: "x64",
  entry: "index.cjs",
};

test("validateComponentJson accepts a valid component.json", () => {
  assert.deepEqual(validateComponentJson(validComponent), { ok: true, errors: [] });
});

test("validateComponentJson rejects missing fields and bad values", () => {
  for (const bad of [
    { ...validComponent, id: "office-word" },
    { ...validComponent, version: "1.2" },
    { ...validComponent, apiVersion: 2 },
    { ...validComponent, entry: "../evil.cjs" },
    { ...validComponent, name: "" },
    (() => { const { entry, ...rest } = validComponent; return rest; })(),
  ]) {
    const res = validateComponentJson(bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.ok(res.errors.length > 0);
  }
});

test("shipped component.json files validate", () => {
  for (const pkg of ["office-word", "office-excel", "office-powerpoint"]) {
    const data = JSON.parse(
      readFileSync(join(ROOT, "internal_plugins", pkg, "component.json"), "utf8")
    );
    const res = validateComponentJson(data);
    assert.equal(res.ok, true, `${pkg}: ${res.errors.join("; ")}`);
  }
});

const validManifest = {
  catalogTag: "catalog-20261221",
  generatedAt: new Date().toISOString(),
  components: [
    {
      id: "office.word",
      name: "TheZiz Word",
      version: "1.0.0",
      apiVersion: 1,
      platform: "win32",
      architecture: "x64",
      arch: "x64",
      zipFile: "office.word-1.0.0-win32-x64.zip",
      sha256: "a".repeat(64),
      size: 12345,
      sizeBytes: 12345,
      assetUrl:
        "https://github.com/faiqyr/theziz-mcp/releases/download/catalog-20261221/office.word-1.0.0-win32-x64.zip",
    },
  ],
};

test("validateReleaseManifest accepts a valid manifest", () => {
  assert.deepEqual(validateReleaseManifest(validManifest), { ok: true, errors: [] });
});

test("validateReleaseManifest rejects bad hashes, sizes, URLs", () => {
  const cases = [
    { ...validManifest.components[0], sha256: "zz" },
    { ...validManifest.components[0], size: -1 },
    { ...validManifest.components[0], size: 1.5 },
    { ...validManifest.components[0], zipFile: "../x.zip" },
    { ...validManifest.components[0], assetUrl: "https://evil.example.com/x.zip" },
    { ...validManifest.components[0], assetUrl: "https://github.com/other/repo/releases/download/t/x.zip" },
    // releases/latest/download/ is forbidden inside assetUrl (must be immutable tag)
    {
      ...validManifest.components[0],
      assetUrl:
        "https://github.com/faiqyr/theziz-mcp/releases/latest/download/office.word-1.0.0-win32-x64.zip",
    },
    // additive alias fields must stay consistent
    { ...validManifest.components[0], arch: "arm64" },
    { ...validManifest.components[0], sizeBytes: 999 },
    { ...validManifest.components[0], apiVersion: 0 },
    { ...validManifest.components[0], apiVersion: 1.5 },
  ];
  for (const c of cases) {
    const res = validateReleaseManifest({ ...validManifest, components: [c] });
    assert.equal(res.ok, false, JSON.stringify(c));
  }
});
