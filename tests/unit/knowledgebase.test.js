import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assessVersion, normaliseContent } from '#knowledgebase/content.js';
import { compareContent, diffByKey } from '#knowledgebase/compare.js';
import { platformRoleHas } from '#knowledgebase/platform-roles.js';
import { contentKey, createFilesystemStorage, sha256Hex } from '#platform/storage.js';

// SYNTHETIC content — not real award data.
const VALID = {
  clauses: [
    { key: '14', heading: 'Classifications', body: 'Synthetic classification clause.' },
    { key: '15', heading: 'Minimum rates', body: 'Synthetic minimum rates clause.' },
    { key: '15.1', parentKey: '15', textStatus: 'not_captured' },
  ],
  definitions: [{ term: 'synthetic employee', definition: 'A made-up person.', clauseKey: '14' }],
  classifications: [{ key: 'level-1', title: 'Synthetic Level 1', levelOrdinal: 1, clauseKey: '14' }],
  payComponents: [
    { key: 'min:level-1', kind: 'minimum_rate', name: 'Level 1 weekly', classificationKey: 'level-1', rateBasis: 'per_week', amount: '1000.0000', clauseKey: '15' },
    { key: 'casual-loading', kind: 'loading', name: 'Casual loading', employmentTypes: ['casual'], rateBasis: 'percentage_of_rate', percentage: '25', clauseKey: '15.1' },
  ],
};

test('valid content is normalised to database rows with ordinals', () => {
  const c = normaliseContent(VALID);
  assert.deepEqual(c.clauses.map((x) => [x.clause_key, x.ordinal, x.text_status]), [['14', 0, 'verbatim'], ['15', 1, 'verbatim'], ['15.1', 2, 'not_captured']]);
  assert.equal(c.payComponents[0].amount, '1000.0000');
  assert.equal(c.payComponents[1].percentage, '25');
  assert.equal(c.payComponents[1].amount, null);
});

test('money must be decimal strings, never JSON numbers', () => {
  const bad = structuredClone(VALID);
  bad.payComponents[0].amount = 1000.5;
  assert.throws(() => normaliseContent(bad), (e) => e.details.some((d) => d.field === 'payComponents[0].amount'));
  bad.payComponents[0].amount = '1000.12345';
  assert.throws(() => normaliseContent(bad), (e) => e.details.some((d) => d.field === 'payComponents[0].amount'));
});

test('every classification and pay component must cite a clause of the same version', () => {
  const bad = structuredClone(VALID);
  bad.classifications[0].clauseKey = '99';
  delete bad.payComponents[0].clauseKey;
  bad.payComponents[1].classificationKey = 'level-9';
  assert.throws(() => normaliseContent(bad), (e) => {
    const fields = e.details.map((d) => d.field);
    assert.ok(fields.includes('classifications[0].clauseKey'));
    assert.ok(fields.includes('payComponents[0].clauseKey'));
    assert.ok(fields.includes('payComponents[1].classificationKey'));
    return true;
  });
});

test('rejects duplicates, unknown fields, bad keys and inconsistent text status', () => {
  const bad = structuredClone(VALID);
  bad.clauses.push({ key: '14', body: 'dup' });
  bad.clauses.push({ key: 'bad key!', body: 'x' });
  bad.clauses.push({ key: '16', textStatus: 'verbatim' });
  bad.extra = [];
  assert.throws(() => normaliseContent(bad), (e) => {
    const msgs = e.details.map((d) => `${d.field}: ${d.message}`).join('\n');
    assert.match(msgs, /duplicate clause key 14/);
    assert.match(msgs, /clauses\[4\]\.key: has an invalid format/);
    assert.match(msgs, /clauses\[5\]\.body: is required/);
    assert.match(msgs, /extra: is not a recognised field/);
    return true;
  });
});

test('percentage components cannot carry amounts and vice versa', () => {
  const bad = structuredClone(VALID);
  bad.payComponents[1].amount = '1.00';
  bad.payComponents[0].percentage = '10';
  assert.throws(() => normaliseContent(bad), (e) => e.details.length === 2);
});

test('assessment: errors block publication, warnings inform reviewers', () => {
  const content = normaliseContent(VALID);
  const version = { effective_from: '2025-07-01', effective_to: null };
  const ok = assessVersion(version, content, { syntheticSource: true, allowSynthetic: true });
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.warnings.some((w) => w.includes('not been captured')));
  const blocked = assessVersion(version, content, { syntheticSource: true, allowSynthetic: false });
  assert.ok(blocked.errors.some((e) => e.includes('synthetic')));
  const early = structuredClone(content);
  early.payComponents[0].effective_from = '2025-06-01';
  assert.ok(assessVersion(version, early, { allowSynthetic: true }).errors.some((e) => e.includes('starts before')));
  const noRate = { ...content, payComponents: [] };
  assert.ok(assessVersion(version, noRate, { allowSynthetic: true }).warnings.some((w) => w.includes('level-1 has no minimum rate')));
});

test('diffByKey reports added, removed, changed and unchanged rows', () => {
  const spec = { key: (r) => r.k, fields: ['v', 'tags'] };
  const d = diffByKey([{ k: 'a', v: 1 }, { k: 'b', v: 2 }, { k: 'c', v: 3, tags: ['x'] }], [{ k: 'b', v: 2 }, { k: 'c', v: 4, tags: ['x'] }, { k: 'd', v: 5 }], spec);
  assert.deepEqual(d.added.map((x) => x.key), ['d']);
  assert.deepEqual(d.removed.map((x) => x.key), ['a']);
  assert.deepEqual(d.changed, [{ key: 'c', changes: { v: { from: 3, to: 4 } } }]);
  assert.equal(d.unchanged, 1);
});

test('compareContent matches pay components by key and start date', () => {
  const a = normaliseContent(VALID);
  const b = structuredClone(a);
  b.payComponents[0].amount = '1035.0000';
  b.clauses[0].body = 'Changed synthetic text.';
  const diff = compareContent(a, b);
  assert.deepEqual(diff.summary.payComponents, { added: 0, removed: 0, changed: 1, unchanged: 1 });
  assert.deepEqual(diff.payComponents.changed[0].changes.amount, { from: '1000.0000', to: '1035.0000' });
  assert.equal(diff.summary.clauses.changed, 1);
});

test('platform roles', () => {
  assert.ok(platformRoleHas('kb_editor', 'kb.edit'));
  assert.ok(!platformRoleHas('kb_editor', 'kb.publish'));
  assert.ok(platformRoleHas('kb_publisher', 'kb.publish'));
  assert.ok(!platformRoleHas('kb_publisher', 'platform_audit.read'));
  assert.ok(platformRoleHas('platform_admin', 'platform_audit.read'));
  assert.ok(!platformRoleHas(null, 'kb.read'));
});

test('filesystem storage: content-addressed, idempotent, never overwrites different bytes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aw-storage-'));
  try {
    const storage = createFilesystemStorage(dir);
    const buf = Buffer.from('synthetic document');
    const key = contentKey(sha256Hex(buf));
    assert.match(key, /^sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
    assert.deepEqual(await storage.putObject(key, buf), { created: true });
    assert.deepEqual(await storage.putObject(key, buf), { created: false });
    await assert.rejects(storage.putObject(key, Buffer.from('different and longer content')), /Refusing to overwrite/);
    const chunks = [];
    for await (const c of await storage.getObjectStream(key)) chunks.push(c);
    assert.equal(Buffer.concat(chunks).toString(), 'synthetic document');
    assert.equal(await storage.headObject('sha256/00/00/missing'), null);
    await assert.rejects(storage.getObjectStream('sha256/00/00/missing'), { code: 'not_found' });
    for (const bad of ['../escape', '/abs', 'a//b', 'UPPER', 'a/../b']) await assert.rejects(storage.headObject(bad), /Invalid storage key/, bad);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('filesystem storage deletes evidence only, one item or one person at a time', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aw-storage-'));
  const [a, b, one, two] = ['a', 'b', '1', '2'].map((d) => `00000000-0000-4000-8000-00000000000${d}`);
  try {
    const storage = createFilesystemStorage(dir);
    const buf = Buffer.from('SYNTHETIC');
    const source = contentKey(sha256Hex(buf));
    const keys = [source, `evidence/${a}/${one}`, `evidence/${a}/${two}`, `evidence/${b}/${one}`];
    for (const k of keys) await storage.putObject(k, buf);
    const present = async () => (await Promise.all(keys.map((k) => storage.headObject(k)))).map(Boolean);
    for (const bad of [source, 'sha256/', 'evidence/', 'evidence', '', `evidence/${a}`, `evidence/${a}/../${b}/`, '../']) {
      await assert.rejects(storage.deletePrefix(bad), /Refusing to delete/, bad);
    }
    assert.deepEqual(await present(), [true, true, true, true]);
    await storage.deletePrefix(keys[1]);
    assert.deepEqual(await present(), [true, false, true, true]);
    await storage.deletePrefix(`evidence/${a}/`);
    await storage.deletePrefix(`evidence/${a}/`);
    assert.deepEqual(await present(), [true, false, false, true]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an as_stated amount must keep the source wording that states its basis', () => {
  const ok = structuredClone(VALID);
  ok.payComponents.push({ key: 'meal', kind: 'expense_allowance', name: 'Meal', rateBasis: 'as_stated', amount: '20.58', conditionsText: 'Payment: for each meal', clauseKey: '15' });
  assert.equal(normaliseContent(ok).payComponents[2].rate_basis, 'as_stated');
  for (const text of [undefined, '', '   ']) {
    const bad = structuredClone(ok);
    bad.payComponents[2].conditionsText = text;
    assert.throws(() => normaliseContent(bad), (e) => e.details.some((d) => d.field === 'payComponents[2].conditionsText'), String(text));
  }
});
