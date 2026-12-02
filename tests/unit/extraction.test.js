/**
 * Extraction: decimal helpers, parsers (regression fixtures), validation
 * rules and change classification. Pure functions, no database.
 * All data is SYNTHETIC.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalDecimal, compareDecimal, difference, exceedsPercent, percentChange, toScaled } from '#ingest/decimal.js';
import { describeParsers, getParser, ParseError, PARSERS } from '#ingest/parsers/index.js';
import { canonicalJson } from '#ingest/change-summary.js';
import { assessExtraction, buildOutput, capIssues, comparableContent, contentIssues, MAX_ISSUES, outputHash } from '#ingest/validation.js';

const FIXTURES = fileURLToPath(new URL('../fixtures/parsers/', import.meta.url));

/** The result a parser produces for one document: output, parse error, or content problems. */
function extractFixture(parser, buffer) {
  const id = `${parser.name}@${parser.version}`;
  let parsed;
  try {
    parsed = parser.parse(buffer, { mediaType: parser.mediaTypes[0] });
  } catch (err) {
    if (!(err instanceof ParseError)) throw err;
    return { parser: id, parseError: { message: err.message, problems: err.problems } };
  }
  try {
    return { parser: id, output: buildOutput(parsed) };
  } catch (err) {
    return { parser: id, contentIssues: contentIssues(err) };
  }
}

const fixture = async (name) => readFile(path.join(FIXTURES, 'awardwise_content_json', `${name}.input.json`));
const parse = async (name) => buildOutput(getParser('awardwise_content_json').parse(await fixture(name)));

describe('decimal helpers', () => {
  test('scale, canonicalise and compare exactly', () => {
    assert.equal(toScaled('24.95'), 249500n);
    assert.equal(toScaled('24.950000'), 249500n, 'trailing zeros beyond 4 places are fine');
    assert.throws(() => toScaled('24.95001'), /More than 4 decimal places/);
    assert.throws(() => toScaled('-1'), /Not a decimal/);
    assert.throws(() => toScaled('1e3'), /Not a decimal/);
    assert.equal(canonicalDecimal('25'), '25.0000');
    assert.equal(canonicalDecimal(null), null);
    assert.equal(compareDecimal('25.0000', '25'), 0);
    assert.equal(compareDecimal('0.1', '0.1001'), -1);
    assert.equal(difference('25.00', '25.875'), '0.8750');
    assert.equal(difference('26', '25.5'), '-0.5000');
  });

  test('percentage change truncates toward zero and never uses floating point', () => {
    assert.equal(percentChange('25.00', '25.8750'), '3.50');
    assert.equal(percentChange('3', '1'), '-66.66');
    assert.equal(percentChange('0', '1'), null);
    // 0.1 + 0.2 style traps: exact.
    assert.equal(percentChange('0.3', '0.6'), '100.00');
    assert.equal(exceedsPercent('100', '110', 10), false, 'exactly 10% is not more than 10%');
    assert.equal(exceedsPercent('100', '110.0001', 10), true);
    assert.equal(exceedsPercent('100', '89.9999', 10), true, 'decreases count by magnitude');
  });
});

describe('parser registry', () => {
  test('every parser has a name, semantic version, description and media types', () => {
    for (const p of Object.values(PARSERS)) {
      assert.match(p.name, /^[a-z][a-z0-9_]{1,62}$/);
      assert.match(p.version, /^\d+\.\d+\.\d+$/);
      assert.ok(p.description && p.mediaTypes.length);
    }
    assert.deepEqual(describeParsers().map((p) => p.name), Object.keys(PARSERS));
    assert.equal(getParser('constructor'), null, 'no prototype lookups');
    assert.equal(getParser('nope'), null);
  });

  test('parser regression fixtures produce exactly the committed results', async () => {
    const update = process.env.UPDATE_PARSER_FIXTURES === '1';
    let cases = 0;
    for (const parserName of await readdir(FIXTURES, { withFileTypes: true })) {
      if (!parserName.isDirectory()) continue;
      const parser = getParser(parserName.name);
      assert.ok(parser, `fixtures for unknown parser ${parserName.name}`);
      const dir = path.join(FIXTURES, parserName.name);
      for (const f of (await readdir(dir)).filter((x) => x.endsWith('.input.json')).sort()) {
        const result = `${canonicalJson(extractFixture(parser, await readFile(path.join(dir, f))))}\n`;
        const expectedPath = path.join(dir, f.replace('.input.json', '.expected.json'));
        if (update) await writeFile(expectedPath, result);
        const expected = await readFile(expectedPath, 'utf8').catch(() => null);
        assert.ok(expected !== null, `${f}: no expected result committed (run with UPDATE_PARSER_FIXTURES=1 and review)`);
        assert.equal(result, expected.replace(/\r\n/g, '\n'), `${parserName.name}/${f} differs from the committed result`);
        cases += 1;
      }
    }
    assert.ok(cases >= 5);
  });

  test('parsing is deterministic', async () => {
    const parser = getParser('awardwise_content_json');
    const buf = await fixture('synthetic-award-v1');
    assert.equal(outputHash(buildOutput(parser.parse(buf))), outputHash(buildOutput(parser.parse(Buffer.from(buf)))));
  });

  test('a byte-order mark is tolerated; the format must be stated exactly', async () => {
    const parser = getParser('awardwise_content_json');
    const buf = await fixture('synthetic-award-v1');
    assert.equal(parser.parse(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf])).instrument.code, 'SYN000100');
    assert.throws(() => parser.parse(Buffer.from('[]')), ParseError);
    assert.throws(() => parser.parse(Buffer.from('{"format":"awardwise.kb-content","formatVersion":2}')), /Unsupported format version/);
  });
});

describe('validation', () => {
  const ctx = (output, over = {}) => ({
    output, source: { is_synthetic: true }, allowSynthetic: true, rateReviewPercent: 10,
    instrument: { id: 'i1', status: 'active' }, previous: null, latestPublished: null, ...over,
  });
  /** Previous content as the database returns it (numeric columns as 4-decimal strings). */
  const asStored = (content) => ({
    ...content,
    payComponents: content.payComponents.map((p) => ({ ...p, amount: canonicalDecimal(p.amount), percentage: canonicalDecimal(p.percentage) })),
  });
  const previousFrom = (content) => ({
    version: { id: 'v1', version_label: 'SYNTHETIC consolidation 1', effective_from: '2026-07-01' },
    content: asStored(content),
  });
  const codes = (r) => r.issues.map((i) => `${i.severity}:${i.code}`);

  test('a first extraction with no published version is ready and classed initial', async () => {
    const r = assessExtraction(ctx(await parse('synthetic-award-v1')));
    assert.equal(r.status, 'ready');
    assert.deepEqual(codes(r), []);
    assert.equal(r.comparison.changeClass, 'initial');
  });

  test('unknown instruments are a warning; synthetic mismatches and disallowed synthetic sources are errors', async () => {
    const out = await parse('synthetic-award-v1');
    assert.deepEqual(codes(assessExtraction(ctx(out, { instrument: null }))), ['warning:instrument_unknown']);
    const mismatch = assessExtraction(ctx(out, { source: { is_synthetic: false } }));
    assert.equal(mismatch.status, 'failed');
    assert.deepEqual(codes(mismatch), ['error:synthetic_mismatch']);
    assert.deepEqual(codes(assessExtraction(ctx(out, { allowSynthetic: false }))), ['error:synthetic_not_allowed']);
    assert.deepEqual(codes(assessExtraction(ctx(out, { instrument: { id: 'i1', status: 'revoked' } }))), ['quarantine:instrument_revoked']);
  });

  test('a rate-only increase within the threshold is ready and classed rate_only, with exact rate changes', async () => {
    const v1 = await parse('synthetic-award-v1');
    const v2 = await parse('synthetic-award-v2-rates');
    const r = assessExtraction(ctx(v2, { previous: previousFrom(v1.content), latestPublished: { id: 'v1', version_label: 'x', effective_from: '2026-07-01' } }));
    assert.equal(r.status, 'ready', JSON.stringify(r.issues));
    assert.equal(r.comparison.changeClass, 'rate_only');
    assert.equal(r.comparison.previousVersionId, 'v1');
    const l1 = r.comparison.rateChanges.find((c) => c.key === 'min:level-1:hourly');
    assert.deepEqual({ from: l1.from, to: l1.to, difference: l1.difference, changePercent: l1.changePercent },
      { from: '25.0000', to: '25.8750', difference: '0.8750', changePercent: '3.50' });
    assert.equal(r.comparison.rateChanges.length, 4, 'the unchanged casual loading is not listed');
  });

  test('identical content compares equal even though the database stores 4 decimal places', async () => {
    const v1 = await parse('synthetic-award-v1');
    const r = assessExtraction(ctx(v1, { previous: previousFrom(v1.content) }));
    assert.equal(r.comparison.changeClass, 'identical');
    assert.deepEqual(r.comparison.rateChanges, []);
  });

  test('decreases, large increases, removals and redefinitions are quarantined', async () => {
    const v1 = await parse('synthetic-award-v1');
    const changed = structuredClone(v1);
    const pc = (key) => changed.content.payComponents.find((p) => p.component_key === key);
    pc('min:level-1:hourly').amount = '24.99';
    pc('min:level-2:hourly').amount = '30.00';
    pc('loading:casual').rate_basis = 'percentage_of_rate';
    pc('loading:casual').kind = 'penalty';
    changed.content.payComponents = changed.content.payComponents.filter((p) => p.component_key !== 'allowance:meal');
    const r = assessExtraction(ctx(changed, { previous: previousFrom(v1.content) }));
    assert.equal(r.status, 'quarantined');
    assert.deepEqual(codes(r).sort(), [
      'quarantine:component_redefined', 'quarantine:component_removed', 'quarantine:rate_change_large', 'quarantine:rate_decreased',
      'warning:rate_order',
    ].sort());
    assert.equal(r.comparison.changeClass, 'structural');
  });

  test('a removed classification is quarantined and the change is structural', async () => {
    const v1 = await parse('synthetic-award-v1');
    const changed = structuredClone(v1);
    changed.content.classifications = changed.content.classifications.filter((c) => c.classification_key !== 'level-3');
    changed.content.payComponents = changed.content.payComponents.filter((p) => p.classification_key !== 'level-3');
    const r = assessExtraction(ctx(changed, { previous: previousFrom(v1.content) }));
    assert.ok(codes(r).includes('quarantine:classification_removed'));
    assert.equal(r.comparison.changeClass, 'structural');
  });

  test('a clause wording change or a new cross-reference makes the change structural, not rate-only', async () => {
    const v1 = await parse('synthetic-award-v1');
    const v2 = await parse('synthetic-award-v2-rates');
    const wording = structuredClone(v2);
    wording.content.clauses.find((c) => c.clause_key === '15').body = 'SYNTHETIC meal allowance text, amended.';
    assert.equal(assessExtraction(ctx(wording, { previous: previousFrom(v1.content) })).comparison.changeClass, 'structural');
    const xref = structuredClone(v2);
    xref.content.crossReferences.push({ from_clause_key: '15', to_clause_key: '14.1', to_instrument_id: null, reference_text: 'See clause 14.1' });
    assert.equal(assessExtraction(ctx(xref, { previous: previousFrom(v1.content) })).comparison.changeClass, 'structural');
  });

  test('a version not after the latest published one, and a zero minimum rate, are quarantined', async () => {
    const v1 = await parse('synthetic-award-v1');
    const zero = structuredClone(v1);
    zero.content.payComponents[0].amount = '0.00';
    const r = assessExtraction(ctx(zero, { latestPublished: { id: 'v9', version_label: 'SYNTHETIC later', effective_from: '2026-07-01' } }));
    assert.deepEqual(codes(r).sort(), ['quarantine:not_after_current', 'quarantine:rate_zero']);
  });

  test('the same checks that block a draft submission make the extraction fail', async () => {
    const v1 = await parse('synthetic-award-v1');
    const early = structuredClone(v1);
    early.content.payComponents[0].effective_from = '2026-01-01';
    const r = assessExtraction(ctx(early));
    assert.equal(r.status, 'failed');
    assert.ok(codes(r).includes('error:version_invalid'));
  });

  test('draft warnings (e.g. clause text not captured) are passed on as warnings', async () => {
    const v1 = await parse('synthetic-award-v1');
    const partial = structuredClone(v1);
    Object.assign(partial.content.clauses.find((c) => c.clause_key === '14'), { body: null, text_status: 'not_captured' });
    const r = assessExtraction(ctx(partial));
    assert.equal(r.status, 'ready');
    assert.deepEqual(codes(r), ['warning:version_warning']);
    assert.match(r.issues[0].message, /not been captured/);
  });

  test('issues are capped, with a note of how many were dropped', () => {
    const many = Array.from({ length: MAX_ISSUES + 10 }, (_, i) => ({ code: 'x', severity: 'warning', message: String(i) }));
    const capped = capIssues(many);
    assert.equal(capped.length, MAX_ISSUES);
    assert.equal(capped.at(-1).code, 'issues_truncated');
    assert.match(capped.at(-1).message, /^11 further/);
  });

  test('comparable content hashes clauses like the database does', () => {
    const [c] = comparableContent({ clauses: [{ heading: 'H', body: null }], definitions: [], crossReferences: [], classifications: [], payComponents: [] }).clauses;
    // The database formula: sha256(coalesce(heading, '') || chr(10) || coalesce(body, '')).
    // tests/integration/extraction.test.js also checks this against a real stored row.
    assert.equal(c.content_hash, createHash('sha256').update('H\n').digest('hex'));
  });
});
