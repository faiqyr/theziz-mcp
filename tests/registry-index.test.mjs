import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildRegistryIndex,
  loadComponents,
  loadCategories,
  loadExtensionManifests,
  parseSkillMarkdown,
} from '../scripts/registry-core.mjs';
import {
  validateRegistryExtension,
  validateRegistryIndex,
} from '../shared/schemas/validate.mjs';
import { validateRegistry } from '../scripts/validate-registry.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, 'registry', 'extensions');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tz-registry-index-'));
}

/* ── 1. repo state: real manifests all validate ── */

test('registry: every committed extension manifest validates', () => {
  const components = loadComponents();
  const categories = loadCategories();
  const skills = new Set(
    fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name),
  );
  const ctx = {
    componentIds: new Set(components.keys()),
    categorySlugs: new Set(categories.keys()),
    skillSlugs: skills,
  };
  const manifests = loadExtensionManifests();
  assert.ok(manifests.length >= 40, `expected the full connector catalog, got ${manifests.length}`);
  for (const { file, data } of manifests) {
    const check = validateRegistryExtension(data, ctx);
    assert.ok(check.ok, `${file}: ${check.errors.join('; ')}`);
  }
});

test('registry: office.* manifests bind to real component.json ids', () => {
  const components = loadComponents();
  for (const id of ['office.word', 'office.excel', 'office.powerpoint']) {
    assert.ok(components.has(id), `missing component.json for ${id}`);
    const file = path.join(EXT_DIR, `${id}.json`);
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(m.componentId, id);
    assert.equal(m.status, 'published');
  }
});

/* ── 2. index generation ── */

test('index: only published items emitted; office.pdf excluded', () => {
  const { index } = buildRegistryIndex();
  const ids = index.items.map((i) => i.id);
  assert.ok(!ids.includes('office.pdf'), 'unpublished office.pdf leaked into index');
  assert.ok(ids.includes('office.word'));
  assert.ok(ids.includes('zotero'));
  assert.ok(ids.includes('thesis-abstract-reviewer'), 'skills/ package missing from index');
  const pdf = loadExtensionManifests().find((e) => e.data.id === 'office.pdf');
  assert.equal(pdf.data.status, 'unpublished');
});

test('index: item shape mirrors RegistryCatalogItem contract', () => {
  const { index } = buildRegistryIndex();
  const word = index.items.find((i) => i.id === 'office.word');
  assert.equal(word.kind, 'plugin');
  assert.equal(word.extensionType, 'plugin');
  assert.equal(word.componentId, 'office.word');
  assert.equal(word.latestVersion, '1.3.0'); // from component.json, not duplicated
  assert.equal(word.distributionPolicy, 'available');
  assert.equal(word.trustTier, 'verified');
  // OTA components must NOT carry binary integrity fields in the index.
  assert.equal(word.sha256, undefined);
  assert.equal(word.assetUrl, undefined);
  assert.equal(word.sizeBytes, undefined);

  const zot = index.items.find((i) => i.id === 'zotero');
  assert.equal(zot.extensionType, 'connector');
  assert.equal(zot.componentId, null);
  assert.equal(zot.auth === undefined || typeof zot === 'object', true);

  const skill = index.items.find((i) => i.id === 'thesis-abstract-reviewer');
  assert.equal(skill.kind, 'skill');
  assert.equal(skill.commandSlug, 'thesis-abstract-reviewer');
  assert.equal(skill.latestVersion, '1.0.0');
});

test('index: categories resolve slug -> display name', () => {
  const { index } = buildRegistryIndex();
  const word = index.items.find((i) => i.id === 'office.word');
  assert.deepEqual(word.category, { slug: 'office', name: 'Office' });
  const slugs = index.categories.map((c) => c.slug);
  for (const s of ['office', 'research', 'productivity', 'developer-tools', 'other-integrations', 'academic-writing']) {
    assert.ok(slugs.includes(s), `missing category ${s}`);
  }
});

test('index: validateRegistryIndex accepts generated output', () => {
  const { index } = buildRegistryIndex();
  const check = validateRegistryIndex(index);
  assert.ok(check.ok, check.errors.join('; '));
});

test('index: committed registry/index.json is fresh', () => {
  const report = validateRegistry();
  assert.ok(report.ok, report.errors.join('\n'));
});

/* ── 3. schema edge cases ── */

const VALID = {
  id: 'test-ext', kind: 'plugin', slug: 'test-ext', name: 'Test',
  status: 'published', extensionType: 'connector', version: '1.0.0',
};

test('schema: rejects bad id, missing status, OTA package block', () => {
  const ctx = { componentIds: new Set(['office.word']), categorySlugs: new Set(), skillSlugs: new Set() };
  assert.equal(validateRegistryExtension({ ...VALID, id: 'Bad ID!' }, ctx).ok, false);
  assert.equal(validateRegistryExtension({ ...VALID, id: 'a..b' }, ctx).ok, false);
  const noStatus = { ...VALID }; delete noStatus.status;
  assert.equal(validateRegistryExtension(noStatus, ctx).ok, false);
  // OTA-bound entries cannot smuggle a package block (integrity lives in manifest.json)
  const ota = { ...VALID, componentId: 'office.word', package: { url: 'https://github.com/o/r/releases/download/v1/x.zip', sha256: 'a'.repeat(64), sizeBytes: 1, format: 'zip' } };
  assert.equal(validateRegistryExtension(ota, ctx).ok, false);
  // unknown componentId rejected
  assert.equal(validateRegistryExtension({ ...VALID, componentId: 'office.nope' }, ctx).ok, false);
  // connector without version rejected when published
  const noVer = { ...VALID }; delete noVer.version;
  assert.equal(validateRegistryExtension(noVer, ctx).ok, false);
});

test('schema: unpublished entries may omit version', () => {
  const ctx = { componentIds: new Set(), categorySlugs: new Set(), skillSlugs: new Set() };
  const draft = { ...VALID, status: 'unpublished' };
  delete draft.version;
  const check = validateRegistryExtension(draft, ctx);
  assert.ok(check.ok, check.errors.join('; '));
});

test('schema: non-OTA package block validates format rules', () => {
  const ctx = { componentIds: new Set(), categorySlugs: new Set(), skillSlugs: new Set() };
  const ok = {
    ...VALID,
    package: {
      url: 'https://github.com/faiqyr/other-repo/releases/download/v1.0.0/bundle.zip',
      sha256: 'b'.repeat(64), sizeBytes: 1234, format: 'zip',
    },
  };
  assert.ok(validateRegistryExtension(ok, ctx).ok);
  const badSha = { ...ok, package: { ...ok.package, sha256: 'xyz' } };
  assert.equal(validateRegistryExtension(badSha, ctx).ok, false);
  const badUrl = { ...ok, package: { ...ok.package, url: 'https://evil.example.com/x.zip' } };
  assert.equal(validateRegistryExtension(badUrl, ctx).ok, false);
});

/* ── 4. skill parsing ── */

test('skills: SKILL.md frontmatter parses with required fields', () => {
  const p = path.join(ROOT, 'skills', 'thesis-abstract-reviewer', 'SKILL.md');
  const { frontmatter } = parseSkillMarkdown(fs.readFileSync(p, 'utf8'));
  assert.equal(frontmatter.name, 'thesis-abstract-reviewer');
  assert.equal(frontmatter.commandSlug, 'thesis-abstract-reviewer');
  assert.match(frontmatter.version, /^\d+\.\d+\.\d+/);
  assert.ok(frontmatter.description.length > 10);
});
