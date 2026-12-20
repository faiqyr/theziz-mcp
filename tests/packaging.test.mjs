import { test } from "node:test";
import assert from "node:assert/strict";
import { zipFileName } from "../scripts/package-components.mjs";
import { assetUrlFor, resolveCatalogTag } from "../scripts/generate-manifest.mjs";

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
