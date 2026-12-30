import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateRegistryExtension,
  validateRegistryIndex,
  validateComponentJson,
  canTransitionLifecycle,
  lifecycleToLegacyStatus,
  LIFECYCLE_STATUSES,
  normalizeDependency,
} from '../schemas/validate.mjs';
import {
  analyzeDependencyGraph,
  computeEffectivePermissions,
  normalizeDependencies,
  deriveOwnership,
  catalogFingerprint,
  buildRegistryIndex,
} from '../scripts/registry-core.mjs';
import { indexJson } from '../scripts/generate-registry-index.mjs';

const CTX = {
  componentIds: new Set(['office.word']),
  categorySlugs: new Set(['office']),
  skillSlugs: new Set(['thesis-abstract-reviewer']),
  registryIds: new Set(['office.word', 'thesis-abstract-reviewer', 'ext-a', 'ext-b', 'ext-c']),
};

const BASE = {
  id: 'ext-a', kind: 'plugin', slug: 'ext-a', name: 'A',
  status: 'published', extensionType: 'connector', version: '1.0.0',
};

/* â”€â”€ 1. Lifecycle state machine â”€â”€ */

test('lifecycle: all valid transitions accepted', () => {
  const valid = [
    ['draft', 'submitted'],
    ['submitted', 'in_review'],
    ['in_review', 'approved'],
    ['in_review', 'draft'],
    ['approved', 'published'],
    ['published', 'suspended'],
    ['published', 'revoked'],
    ['published', 'deprecated'],
    ['suspended', 'in_review'],
    ['suspended', 'revoked'],
    ['deprecated', 'revoked'],
  ];
  for (const [f, t] of valid) assert.ok(canTransitionLifecycle(f, t), `${f} -> ${t}`);
});

test('lifecycle: invalid transitions rejected (revoked terminal, skips)', () => {
  const invalid = [
    ['revoked', 'draft'], ['revoked', 'published'], ['revoked', 'in_review'],
    ['draft', 'published'], ['draft', 'approved'], ['submitted', 'published'],
    ['in_review', 'published'], ['approved', 'draft'], ['published', 'draft'],
    ['published', 'approved'], ['published', 'in_review'], ['suspended', 'published'],
    ['suspended', 'draft'], ['deprecated', 'published'], ['draft', 'revoked'],
  ];
  for (const [f, t] of invalid) assert.equal(canTransitionLifecycle(f, t), false, `${f} -> ${t}`);
});

test('lifecycle: legacy status mapping', () => {
  assert.equal(lifecycleToLegacyStatus('published'), 'published');
  assert.equal(lifecycleToLegacyStatus('deprecated'), 'published');
  for (const s of ['draft', 'submitted', 'in_review', 'approved']) {
    assert.equal(lifecycleToLegacyStatus(s), 'draft');
  }
  for (const s of ['suspended', 'revoked']) {
    assert.equal(lifecycleToLegacyStatus(s), 'unpublished');
  }
});

test('lifecycle: manifest status must agree with lifecycleStatus', () => {
  const ok = { ...BASE, lifecycleStatus: 'published', status: 'published' };
  assert.ok(validateRegistryExtension(ok, CTX).ok);
  const bad = { ...BASE, lifecycleStatus: 'submitted', status: 'published' };
  const res = validateRegistryExtension(bad, CTX);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('inconsistent')));
  // deprecated requires supersededBy
  const depNoSup = { ...BASE, lifecycleStatus: 'deprecated', status: 'published' };
  assert.equal(validateRegistryExtension(depNoSup, CTX).ok, false);
  const depOk = { ...BASE, lifecycleStatus: 'deprecated', status: 'published', supersededBy: 'ext-b' };
  assert.ok(validateRegistryExtension(depOk, CTX).ok);
  // revoked requires revocation block
  const revNoBlock = { ...BASE, lifecycleStatus: 'revoked', status: 'unpublished' };
  assert.equal(validateRegistryExtension(revNoBlock, CTX).ok, false);
  const revOk = {
    ...BASE, lifecycleStatus: 'revoked', status: 'unpublished',
    revocation: { reason: 'malware', severity: 'critical', revokedAt: '2026-01-01T00:00:00Z' },
  };
  assert.ok(validateRegistryExtension(revOk, CTX).ok);
  const revBadSev = { ...revOk, revocation: { ...revOk.revocation, severity: 'meh' } };
  assert.equal(validateRegistryExtension(revBadSev, CTX).ok, false);
});

test('lifecycle: statusHistory validates shape, reasons, transitions', () => {
  const good = {
    ...BASE, lifecycleStatus: 'published', status: 'published',
    statusHistory: [
      { status: 'draft', actor: 'dev', at: '2026-01-01T00:00:00Z', reason: 'init' },
      { status: 'submitted', actor: 'dev', at: '2026-01-02T00:00:00Z', reason: 'ready' },
      { status: 'in_review', actor: 'admin', at: '2026-01-03T00:00:00Z', reason: 'queue' },
      { status: 'approved', actor: 'admin', at: '2026-01-04T00:00:00Z', reason: 'lgtm' },
      { status: 'published', actor: 'ci', at: '2026-01-05T00:00:00Z', reason: 'release' },
    ],
  };
  assert.ok(validateRegistryExtension(good, CTX).ok, JSON.stringify(validateRegistryExtension(good, CTX).errors));
  // illegal transition inside history
  const badTrans = { ...good, statusHistory: [good.statusHistory[0], { ...good.statusHistory[1], status: 'published' }] };
  assert.equal(validateRegistryExtension(badTrans, CTX).ok, false);
  // empty reason rejected
  const badReason = { ...good, statusHistory: [{ status: 'draft', actor: 'a', at: '2026-01-01T00:00:00Z', reason: '' }] };
  assert.equal(validateRegistryExtension(badReason, CTX).ok, false);
  // last entry must match lifecycleStatus
  const mismatch = { ...good, statusHistory: good.statusHistory.slice(0, -1) };
  assert.equal(validateRegistryExtension(mismatch, CTX).ok, false);
});

/* â”€â”€ 2. Dependency graph â”€â”€ */

test('deps: normalizeDependency accepts all forms', () => {
  assert.deepEqual(normalizeDependency('office.word'), { id: 'office.word' });
  assert.deepEqual(normalizeDependency('office.word@^1.0.0'), { id: 'office.word', range: '^1.0.0' });
  assert.deepEqual(normalizeDependency({ id: 'office.word', range: '^1.0.0' }), { id: 'office.word', range: '^1.0.0' });
  assert.deepEqual(normalizeDependency({ id: 'office.word', version: '1.2.0', optional: true }), { id: 'office.word', range: '1.2.0', optional: true });
  assert.equal(normalizeDependency(42), null);
  assert.equal(normalizeDependency({}), null);
});

test('deps: manifest accepts string, id@range, and object forms', () => {
  for (const dep of ['office.word', 'office.word@^1.0.0', { id: 'office.word', range: '^1.0.0' }, { id: 'office.word' }]) {
    const res = validateRegistryExtension({ ...BASE, dependencies: [dep] }, CTX);
    assert.ok(res.ok, `${JSON.stringify(dep)}: ${res.errors.join('; ')}`);
  }
  // self-dependency and unknown id format rejected
  assert.equal(validateRegistryExtension({ ...BASE, dependencies: ['ext-a'] }, CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...BASE, dependencies: ['Bad ID'] }, CTX).ok, false);
});

test('deps: missing dependency and circular dependency detected', () => {
  const entries = [
    { id: 'ext-a', dependencies: ['ext-b', 'ghost-ext'] },
    { id: 'ext-b', dependencies: ['ext-c'] },
    { id: 'ext-c', dependencies: ['ext-a'] },
  ];
  const known = new Set(['ext-a', 'ext-b', 'ext-c']);
  const { missing, cycles } = analyzeDependencyGraph(entries, known);
  assert.deepEqual(missing, [{ id: 'ext-a', dependency: 'ghost-ext' }]);
  assert.equal(cycles.length, 1);
  assert.ok(cycles[0].join('>').includes('ext-a'));
  // acyclic graph -> no cycles
  const ok = analyzeDependencyGraph(
    [{ id: 'a', dependencies: ['b'] }, { id: 'b', dependencies: [] }],
    new Set(['a', 'b']),
  );
  assert.deepEqual(ok.cycles, []);
  assert.deepEqual(ok.missing, []);
});

test('deps: normalizeDependencies sorts + dedupes deterministically', () => {
  const out = normalizeDependencies(['b-ext', 'a-ext@^1.0.0', { id: 'a-ext', range: '^1.0.0' }, 'a-ext']);
  assert.deepEqual(out.map((d) => d.id), ['a-ext', 'a-ext', 'b-ext']);
});

/* â”€â”€ 3. effectivePermissions â”€â”€ */

test('perms: recursive union across transitive deps, sorted unique', () => {
  const byId = new Map([
    ['root', { permissions: ['fs:read', 'net:web'], dependencies: ['mid'] }],
    ['mid', { permissions: ['net:api'], dependencies: ['leaf'] }],
    ['leaf', { permissions: ['fs:write', 'net:web'] }],
  ]);
  assert.deepEqual(computeEffectivePermissions('root', byId), [
    'fs:read', 'fs:write', 'net:api', 'net:web',
  ]);
  // cycle-safe
  const cyc = new Map([
    ['a', { permissions: ['p1'], dependencies: ['b'] }],
    ['b', { permissions: ['p2'], dependencies: ['a'] }],
  ]);
  assert.deepEqual(computeEffectivePermissions('a', cyc), ['p1', 'p2']);
});

/* â”€â”€ 4. External submission rules â”€â”€ */

test('external: license required + must permit redistribution', () => {
  const ext = { ...BASE, ownership: 'external', license: 'MIT' };
  // inferable runtime? connector w/o componentId/package/remote -> undefined -> error
  const noRuntime = validateRegistryExtension(ext, CTX);
  assert.equal(noRuntime.ok, false);
  assert.ok(noRuntime.errors.some((e) => e.includes('externalRuntimeType')));
  // skill runtime ok
  const skill = { ...BASE, kind: 'skill', ownership: 'external', license: 'Apache-2.0' };
  assert.ok(validateRegistryExtension(skill, CTX).ok, JSON.stringify(validateRegistryExtension(skill, CTX).errors));
  // missing license rejected
  const noLic = { ...skill }; delete noLic.license;
  assert.equal(validateRegistryExtension(noLic, CTX).ok, false);
  // non-redistributable license rejected
  const badLic = { ...skill, license: 'LicenseRef-Proprietary' };
  assert.equal(validateRegistryExtension(badLic, CTX).ok, false);
  const ncLic = { ...skill, license: 'CC-BY-NC-4.0' };
  assert.equal(validateRegistryExtension(ncLic, CTX).ok, false);
});

test('external: remote-mcp-https requires public https endpoint; local-component rejected', () => {
  const mk = (over) => ({
    ...BASE, ownership: 'external', license: 'MIT',
    connection: { mode: 'remote-mcp', endpoint: 'https://mcp.example.com/rpc' },
    ...over,
  });
  assert.ok(validateRegistryExtension(mk({}), CTX).ok);
  // http endpoint rejected even for external remote
  const http = mk({ connection: { mode: 'remote-mcp', endpoint: 'http://mcp.example.com/rpc' } });
  assert.equal(validateRegistryExtension(http, CTX).ok, false);
  // localhost endpoint rejected for production external
  const local = mk({ connection: { mode: 'remote-mcp', endpoint: 'https://localhost:9/rpc' } });
  assert.equal(validateRegistryExtension(local, CTX).ok, false);
  // explicit local-component runtime rejected
  const lc = { ...BASE, ownership: 'external', license: 'MIT', externalRuntimeType: 'local-component' };
  assert.equal(validateRegistryExtension(lc, CTX).ok, false);
  // componentId/package implies local-component -> rejected for external
  const pkg = { ...BASE, ownership: 'external', license: 'MIT', componentId: 'office.word' };
  assert.equal(validateRegistryExtension(pkg, CTX).ok, false);
});

test('external: internal ownership unaffected by runtime rules', () => {
  const internal = { ...BASE, ownership: 'internal', componentId: 'office.word' };
  const res = validateRegistryExtension(internal, CTX);
  assert.ok(res.ok, res.errors.join('; '));
  // deriveOwnership fallback
  assert.equal(deriveOwnership({ sourceType: 'official' }), 'internal');
  assert.equal(deriveOwnership({ sourceType: 'github' }), 'external');
  assert.equal(deriveOwnership({ sourceType: 'official', ownership: 'external' }), 'external');
});

/* â”€â”€ 5. toolHints / MCP metadata â”€â”€

test('toolHints: name<=64, title non-empty, readOnly/destructive hint required', () => {
  const ok = { ...BASE, toolHints: [{ name: 'read_docx', title: 'Read DOCX', readOnlyHint: true }] };
  assert.ok(validateRegistryExtension(ok, CTX).ok);
  const longName = 'x'.repeat(65);
  assert.equal(validateRegistryExtension({ ...BASE, toolHints: [{ name: longName, title: 't', readOnlyHint: true }] }, CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...BASE, toolHints: [{ name: 't', title: '', readOnlyHint: true }] }, CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...BASE, toolHints: [{ name: 't', title: 't' }] }, CTX).ok, false);
  assert.ok(validateRegistryExtension({ ...BASE, toolHints: [{ name: 't', title: 't', destructiveHint: true }] }, CTX).ok);
});

test('component.json: tool names >64 chars rejected', () => {
  const comp = {
    id: 'office.test', name: 'T', version: '1.0.0', apiVersion: 1,
    platform: 'win32', architecture: 'x64', entry: 'index.cjs',
    tools: [{ type: 'function', function: { name: 'x'.repeat(65), description: 'd' } }],
  };
  assert.equal(validateComponentJson(comp).ok, false);
});

/* â”€â”€ 6. Index-level fields & determinism â”€â”€ */

test('index: sequence monotonic, revoked sorted, fields deterministic', () => {
  const fixed = new Date('2026-01-01T00:00:00.000Z');
  const a = indexJson({ now: fixed }).index;
  const b = indexJson({ now: fixed }).index;
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'two runs must be byte-identical');
  assert.ok(Number.isInteger(a.sequence) && a.sequence >= 1);
  assert.ok(Array.isArray(a.revoked));
  // revoked sorted by id then version
  const keys = a.revoked.map((r) => `${r.id}@${r.version}`);
  assert.deepEqual(keys, [...keys].sort());
});

test('index: expiresAt/keyId optional and validated', () => {
  const fixed = new Date('2026-01-01T00:00:00.000Z');
  const plain = indexJson({ now: fixed }).index;
  assert.equal(plain.expiresAt, undefined);
  const withExp = indexJson({ now: fixed, expiresAt: '2027-01-01T00:00:00Z', keyId: 'primary' }).index;
  assert.equal(withExp.expiresAt, '2027-01-01T00:00:00Z');
  assert.equal(withExp.keyId, 'primary');
  // sequence bumps when release fields change (new catalog release)
  assert.ok(withExp.sequence >= plain.sequence);
  assert.ok(validateRegistryIndex(withExp).ok);
});

test('index: sequence bumps only on content change', () => {
  const fixed = new Date('2026-01-01T00:00:00.000Z');
  const first = indexJson({ now: fixed, prevIndex: undefined }).index;
  // Simulate unchanged content: prevIndex = first -> same sequence
  const second = indexJson({ now: fixed, prevIndex: first }).index;
  assert.equal(second.sequence, first.sequence);
  // Changed content (extra expiresAt) -> sequence+1
  const third = indexJson({ now: fixed, expiresAt: '2027-01-01T00:00:00Z', prevIndex: first }).index;
  assert.equal(third.sequence, first.sequence + 1);
});

test('index: catalogFingerprint ignores volatile fields', () => {
  const idx = { items: [{ id: 'a' }], categories: [], revoked: [] };
  const fp1 = catalogFingerprint(idx);
  const fp2 = catalogFingerprint({ ...idx, generatedAt: 'x', registryVersion: 'y', sequence: 99 });
  assert.equal(fp1, fp2);
});

test('index: existing items carry ecosystem fields', () => {
  const { index } = buildRegistryIndex();
  for (const it of index.items) {
    assert.ok(['internal', 'external'].includes(it.ownership), `${it.id} ownership`);
    assert.ok(['bundled', 'optional'].includes(it.installPolicy), `${it.id} installPolicy`);
    assert.ok(it.lifecycleStatus, `${it.id} lifecycleStatus`);
    assert.ok(Array.isArray(it.effectivePermissions), `${it.id} effectivePermissions`);
  }
  const word = index.items.find((i) => i.id === 'office.word');
  assert.equal(word.ownership, 'internal'); // sourceType official
  assert.equal(word.installPolicy, 'bundled'); // OTA components ship with Desktop
  assert.equal(word.lifecycleStatus, 'published');
});

test('index: validateRegistryIndex accepts sequence/expiresAt/keyId/revoked', () => {
  const idx = {
    schemaVersion: 1, generatedAt: new Date().toISOString(),
    items: [{ kind: 'plugin', id: 'x', slug: 'x', name: 'X' }],
    sequence: 3, expiresAt: '2027-01-01T00:00:00Z', keyId: 'primary',
    revoked: [{ id: 'old.plugin', version: '1.0.0', reason: 'malware', severity: 'critical', revokedAt: '2026-01-01T00:00:00Z' }],
  };
  const res = validateRegistryIndex(idx);
  assert.ok(res.ok, res.errors.join('; '));
  assert.equal(validateRegistryIndex({ ...idx, sequence: 0 }).ok, false);
  assert.equal(validateRegistryIndex({ ...idx, revoked: [{ id: 'x', severity: 'bogus' }] }).ok, false);
});
