import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipFileName, packageComponents } from "../scripts/package-components.mjs";
import { buildComponents } from "../scripts/build-components.mjs";
import { assetUrlFor, resolveCatalogTag } from "../scripts/generate-manifest.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPONENTS_DIR = join(ROOT, "dist", "components");

function zipHashes() {
  const map = {};
  for (const f of readdirSync(COMPONENTS_DIR).filter((x) => x.endsWith(".zip"))) {
    map[f] = createHash("sha256").update(readFileSync(join(COMPONENTS_DIR, f))).digest("hex");
  }
  return map;
}

before(async () => {
  await buildComponents();
  await packageComponents();
});

test("zipFileName follows <id>-<version>-<platform>-<arch>.zip", () => {
  assert.equal(
    zipFileName({ id: "office.word", version: "1.2.0", platform: "win32", architecture: "x64" }),
    "office.word-1.2.0-win32-x64.zip"
  );
});

test("assetUrlFor builds immutable tagged release URLs", () => {
  assert.equal(
    assetUrlFor("catalog-20261221", "office.word-1.2.0-win32-x64.zip"),
    "https://github.com/faiqyr/theziz-mcp/releases/download/catalog-20261221/office.word-1.2.0-win32-x64.zip"
  );
});

test("resolveCatalogTag prefers --tag arg, then env, then date", () => {
  assert.equal(resolveCatalogTag(["node", "s", "--tag=v1"], {}), "v1");
  assert.equal(resolveCatalogTag(["node", "s"], { CATALOG_TAG: "env-tag" }), "env-tag");
  assert.match(resolveCatalogTag(["node", "s"], {}), /^catalog-\d{8}$/);
});

test("OTA ZIPs are byte-reproducible across rebuilds (fixed entry timestamps)", async () => {
  const first = zipHashes();
  assert.ok(Object.keys(first).length >= 3, "expected at least 3 component ZIPs");
  await packageComponents();
  const second = zipHashes();
  assert.deepEqual(second, first, "rebuild must produce identical SHA-256 per ZIP");
});
