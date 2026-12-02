/**
 * Rules engine (Milestone 006): decimal arithmetic, rule definitions,
 * hand-verified calculation cases and reproducibility. Pure, no database.
 * All award data is SYNTHETIC (tests/fixtures/rules).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { add, dec, DecimalError, divRound, fromInt, mul, round, sub, toFixed, toPlain } from '#rules/decimal.js';
import { DefinitionError, validateDefinition } from '#rules/definition.js';
import { canonical, ENGINE, evaluate, EvaluationError } from '#rules/evaluate.js';

const FIXTURES = new URL('../fixtures/rules/', import.meta.url);
const award = JSON.parse(await readFile(new URL('synthetic-award.json', FIXTURES), 'utf8'));
const { cases } = JSON.parse(await readFile(new URL('cases.json', FIXTURES), 'utf8'));
const run = (input, over = {}) => evaluate({ definition: award.definition, ruleSet: award.ruleSet, version: award.version, content: award.content, input, ...over });

describe('decimal arithmetic (ADR-0016)', () => {
  test('exact addition, subtraction and multiplication; no floating point', () => {
    assert.equal(toPlain(add(dec('0.1'), dec('0.2'))), '0.3');
    assert.equal(toPlain(sub(dec('1'), dec('0.0001'))), '0.9999');
    assert.equal(toPlain(mul(dec('26.3158'), fromInt(80))), '2105.264');
    assert.equal(toFixed(dec('5'), 2), '5.00');
    assert.throws(() => dec(0.1), DecimalError, 'JS numbers are refused');
    assert.throws(() => dec('1e3'), DecimalError);
    assert.throws(() => toFixed(dec('1.005'), 2), /round it explicitly/);
  });

  test('division always names its places and rounding mode', () => {
    assert.equal(toFixed(divRound(dec('1000'), dec('38'), 4, 'half_up'), 4), '26.3158');
    assert.equal(toFixed(divRound(dec('2'), dec('3'), 2, 'down'), 2), '0.66');
    assert.equal(toFixed(divRound(dec('2'), dec('3'), 2, 'up'), 2), '0.67');
    for (const [v, half_up, half_even] of [['2.345', '2.35', '2.34'], ['2.355', '2.36', '2.36'], ['-2.345', '-2.35', '-2.34'], ['0.125', '0.13', '0.12']]) {
      assert.equal(toFixed(round(dec(v), 2, 'half_up'), 2), half_up, `${v} half_up`);
      assert.equal(toFixed(round(dec(v), 2, 'half_even'), 2), half_even, `${v} half_even`);
    }
    assert.throws(() => divRound(dec('1'), dec('0'), 2, 'half_up'), /Division by zero/);
    assert.throws(() => round(dec('1'), 2, 'banker'), /Unknown rounding mode/);
  });
});

describe('rule definitions as data (ADR-0017)', () => {
  test('the synthetic definition is valid', () => {
    assert.equal(validateDefinition(award.definition), award.definition);
  });

  test('every problem is reported, and ambiguity is refused up front', () => {
    const bad = structuredClone(award.definition);
    bad.format = 'other';
    bad.penalties[1].priority = bad.penalties[0].priority; // two penalties with one priority
    bad.penalties[2].from = '18:00';
    bad.penalties[2].to = '06:00'; // crosses midnight
    bad.overtime.push({ ...bad.overtime[0], id: 'overtime-2' }); // second overtime rule for full_time
    bad.minimumEngagement[0].hours = '2.999'; // not whole minutes
    bad.allowances[0].amount = '15.50'; // amounts never belong in rules
    bad.penalties[0].percentage = '110';
    assert.throws(() => validateDefinition(bad), (err) => {
      assert.ok(err instanceof DefinitionError);
      const fields = err.problems.map((p) => p.field);
      for (const f of ['format', 'penalties[1].priority', 'penalties[2].to', 'overtime[1].employmentTypes', 'minimumEngagement[0].hours']) {
        assert.ok(fields.includes(f), `${f} reported (got ${fields.join(', ')})`);
      }
      return true;
    });
  });

  test('rules carry no amounts or percentages: unknown fields are refused', () => {
    const bad = structuredClone(award.definition);
    bad.hourlyRate = '25.00';
    assert.throws(() => validateDefinition(bad), (err) => err.problems.some((p) => p.field === 'hourlyRate'));
  });
});

describe('independently verified calculation cases (SYNTHETIC award)', () => {
  for (const c of cases) {
    test(c.name, () => {
      assert.ok(c.verification?.method && c.verification.working.length, 'every case records how its expected values were obtained');
      if (c.expected.error) {
        assert.throws(() => run(c.input), (err) => err instanceof EvaluationError && err.code === c.expected.error);
        return;
      }
      const result = run(c.input);
      assert.equal(result.totals.amount, c.expected.total);
      const got = result.lines.map((l) => [l.type, l.ruleId, l.type === 'allowance' ? l.quantity : l.minutes, l.amount]);
      assert.deepEqual(got, c.expected.lines);
    });
  }
});

describe('reproducibility and explanation', () => {
  test('same inputs and versions give a byte-identical result, with pinned hashes', async () => {
    const update = process.env.UPDATE_RULE_FIXTURES === '1';
    const snapshots = {};
    for (const c of cases.filter((x) => !x.expected.error)) {
      const a = canonical(run(c.input));
      const b = canonical(run(structuredClone(c.input)));
      assert.equal(a, b, `${c.name} is deterministic`);
      snapshots[c.name] = JSON.parse(a);
    }
    const file = new URL('results.json', FIXTURES);
    const text = `${JSON.stringify(snapshots, null, 1)}\n`;
    if (update) await writeFile(file, text);
    const committed = await readFile(file, 'utf8').catch(() => null);
    assert.ok(committed !== null, 'no committed results (run with UPDATE_RULE_FIXTURES=1 and review)');
    assert.equal(text, committed.replace(/\r\n/g, '\n'), 'results differ from the committed snapshot: an engine change must bump ENGINE and be reviewed');
  });

  test('the result records what produced it and explains every line', () => {
    const r = run(cases[3].input);
    assert.equal(r.engine, ENGINE);
    assert.match(r.ruleSet.definitionSha256, /^[0-9a-f]{64}$/);
    assert.match(r.contentSha256, /^[0-9a-f]{64}$/);
    assert.match(r.inputSha256, /^[0-9a-f]{64}$/);
    assert.ok(r.lines.every((l) => l.clauseKey && l.componentKey && l.formula));
    const steps = new Set(r.trace.map((t) => t.step));
    for (const s of ['ordinary_rate', 'shift', 'segment']) assert.ok(steps.has(s), s);
    const rate = r.trace.find((t) => t.step === 'ordinary_rate');
    assert.deepEqual([rate.componentKey, rate.amount, rate.divisor, rate.hourlyRate], ['min:level-1', '950', '38', '25']);
    // A changed rate changes the content hash and the result.
    const content = structuredClone(award.content);
    content.payComponents[0].amount = '988.0000';
    const r2 = run(cases[3].input, { content });
    assert.notEqual(r2.contentSha256, r.contentSha256);
    assert.notEqual(r2.totals.amount, r.totals.amount);
  });

  test('a rule citing a clause the version lacks, or two ordinary rates, is an error', () => {
    const definition = structuredClone(award.definition);
    definition.penalties[0].clauseKey = '99';
    assert.throws(() => run(cases[0].input, { definition }), (e) => e.code === 'clause_missing');
    const content = structuredClone(award.content);
    content.payComponents.push({ ...content.payComponents[0], component_key: 'min:level-1-again' });
    assert.throws(() => run(cases[0].input, { content }), (e) => e.code === 'ordinary_rate_ambiguous');
  });
});
