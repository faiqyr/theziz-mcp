import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import {
  checkEntryName,
  auditZipFile,
  auditPackages,
} from "../scripts/audit-packages.mjs";
import { buildComponents } from "../scripts/build-components.mjs";
import { packageComponents } from "../scripts/package-components.mjs";
import { generateManifest } from "../scripts/generate-manifest.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const COMPONENT_JSON = JSON.stringify({
  id: "office.test",
  name: "Test",
  version: "1.0.0",
  apiVersion: 1,
  platform: "win32",
  architecture: "x64",
  entry: "index.cjs",
  expectedTools: ["status"],
});

async function makeZip(entries) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

function tmpZip(buf, name = "test.zip") {
  const dir = mkdtempSync(join(tmpdir(), "theziz-audit-"));
  const p = join(dir, name);
  writeFileSync(p, buf);
  return { dir, path: p };
}

test("checkEntryName rejects traversal, absolute, backslash, NUL", () => {
  for (const bad of ["../evil.txt", "a/../../b.txt", "/abs.txt", "C:/x.txt", "a\\b.txt", "a\0b.txt"]) {
    assert.ok(checkEntryName(bad).length > 0, `should reject ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(checkEntryName("component.json"), []);
  assert.deepEqual(checkEntryName("LICENSES/NOTICE.txt"), []);
});

test("auditZipFile rejects forbidden files and secrets", async () => {
  // NB: "../evil.txt" can't be produced via JSZip.generateAsync (it
  // normalizes the name); traversal rejection is covered by the
  // checkEntryName unit test above and applies to foreign ZIPs.
  const cases = [
    { ".env": "SECRET=1", "component.json": COMPONENT_JSON, "index.cjs": "" },
    { "keys.pem": "x", "component.json": COMPONENT_JSON, "index.cjs": "" },
    { "mcp.cjs": "// must not ship", "component.json": COMPONENT_JSON, "index.cjs": "" },
    { "node_modules/foo/index.js": "x", "component.json": COMPONENT_JSON, "index.cjs": "" },
    {
      "leak.txt": "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
      "component.json": COMPONENT_JSON,
      "index.cjs": "",
    },
  ];
  for (const entries of cases) {
    const { dir, path } = tmpZip(await makeZip(entries));
    try {
      const res = await auditZipFile(path);
      assert.ok(res.errors.length > 0, `expected errors for ${Object.keys(entries)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("auditZipFile accepts a clean OTA zip and checks entry presence", async () => {
  const { dir, path } = tmpZip(
    await makeZip({
      "component.json": COMPONENT_JSON,
      "index.cjs": "module.exports = {}",
      "LICENSES/NOTICE.txt": "ok",
    })
  );
  try {
    const res = await auditZipFile(path, {
      componentJson: JSON.parse(COMPONENT_JSON),
    });
    assert.deepEqual(res.errors, []);
    assert.equal(res.componentJson.id, "office.test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auditZipFile flags missing entry file and sha mismatch", async () => {
  const { dir, path } = tmpZip(
    await makeZip({
      "component.json": COMPONENT_JSON.replace('"index.cjs"', '"missing.cjs"'),
      "index.cjs": "x",
    })
  );
  try {
    const res = await auditZipFile(path, {
      manifestEntry: { sha256: "0".repeat(64), size: 1, sizeBytes: 1, version: "1.0.0" },
    });
    assert.ok(res.errors.some((e) => e.includes("not found inside ZIP")));
    assert.ok(res.errors.some((e) => e.includes("sha256 mismatch")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

before(async () => {
  await buildComponents();
  await packageComponents();
  generateManifest({ catalogTag: "audit-test-tag" });
});

test("auditPackages passes on the real build (parity + checksums)", async () => {
  const report = await auditPackages();
  assert.deepEqual(report.errors, []);
  assert.equal(report.components.length, 3);
  for (const c of report.components) {
    assert.ok(Array.isArray(c.runtimeTools) && c.runtimeTools.length > 0, `${c.id} runtime tools`);
  }
});
