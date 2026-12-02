/**
 * Base rule generation (ADR-0023) and the engine features it relies on:
 * penalty families resolved per classification, and refusals for penalties
 * the rules do not express. All data is SYNTHETIC.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateBaseRules, GENERATOR } from '#rules/generate.js';
import { evaluate, EvaluationError } from '#rules/evaluate.js';
import { DefinitionError, validateDefinition } from '#rules/definition.js';

const doc = JSON.parse(await readFile(new URL('../fixtures/rules/base-rules-award.json', import.meta.url), 'utf8'));

/** The fixture as knowledgebase rows (what getVersionContent returns). */
const content = {
  clauses: doc.content.clauses.map((c, i) => ({ clause_key: c.key, heading: c.heading, ordinal: i + 1 })),
  classifications: doc.content.classifications.map((c) => ({ classification_key: c.key, title: c.title, level_ordinal: c.levelOrdinal })),
  payComponents: doc.content.payComponents.map((p) => ({
    component_key: p.key, kind: p.kind, name: p.name, classification_key: p.classificationKey ?? null, rate_basis: p.rateBasis,
    amount: p.amount ?? null, percentage: p.percentage ? `${p.percentage}.0000` : null, conditions_text: p.conditionsText ?? null,
    clause_key: p.clauseKey, effective_from: null, effective_to: null,
  })),
};
const version = { id: '00000000-0000-4000-8000-000000000001', label: 'SYNTHETIC base rules 1' };
const generated = generateBaseRules({ version, content });

function run(employee, shifts, publicHolidays) {
  return evaluate({
    definition: generated.definition,
    ruleSet: { id: 'rs', label: 'generated', effectiveFrom: '2026-07-01', effectiveTo: null },
    version: { ...version, effectiveFrom: '2026-07-01', effectiveTo: null },
    content, input: { employee, shifts, ...(publicHolidays ? { publicHolidays } : {}) },
  });
}
const shift = (id, date, from = '09:00', to = '13:00') => ({ id, start: `${date}T${from}`, end: `${date}T${to}` });
const refusal = (fn) => {
  try { fn(); } catch (err) { if (err instanceof EvaluationError) return err; throw err; }
  return null;
};

describe('generating base rules from a version', () => {
  test('is deterministic, valid, and records its generator', () => {
    assert.equal(generated.generator, GENERATOR);
    assert.deepEqual(generateBaseRules({ version, content: structuredClone(content) }), generated);
    assert.doesNotThrow(() => validateDefinition(generated.definition));
    assert.doesNotMatch(JSON.stringify(generated.definition), /"(amount|percentage)"/, 'rules never hold amounts');
  });

  test('whole-day ordinary-time penalties become family rules; the public holiday outranks Sunday', () => {
    const byFamily = Object.fromEntries(generated.definition.penalties.map((p) => [p.componentFamily, p]));
    assert.deepEqual(Object.keys(byFamily).sort(), ['fwc:penalty:1', 'fwc:penalty:2']);
    assert.deepEqual([byFamily['fwc:penalty:1'].days, byFamily['fwc:penalty:1'].from, byFamily['fwc:penalty:1'].to], [['sun'], '00:00', '24:00']);
    assert.deepEqual(byFamily['fwc:penalty:1'].employmentTypes, ['full_time', 'part_time']);
    assert.ok(byFamily['fwc:penalty:2'].priority > byFamily['fwc:penalty:1'].priority);
    assert.equal(byFamily['fwc:penalty:1'].clauseKey, '20');
  });

  test('conditions the data cannot express are gaps; ordinary-time ones refuse their days', () => {
    const gapFor = (family) => generated.gaps.find((g) => g.componentFamily === family);
    assert.match(gapFor('fwc:penalty:3').reason, /not a whole day/);
    assert.equal(gapFor('fwc:penalty:3').refused, true);
    assert.match(gapFor('fwc:penalty:4').reason, /shift type/);
    assert.equal(gapFor('fwc:penalty:4').refused, undefined, 'shift type is unknown to the engine, so nothing can be refused');
    assert.match(gapFor('fwc:penalty:5').reason, /casual loading/);
    assert.equal(gapFor('fwc:penalty:6'), undefined, 'ordinary hours at 100% is the ordinary rate itself');
    assert.deepEqual(generated.definition.notModelled.map((n) => [n.componentFamily, n.days, n.employmentTypes]), [
      ['fwc:penalty:3', ['sat'], ['full_time', 'part_time']],
      ['fwc:penalty:5', ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'public_holiday'], ['casual']],
    ]);
    assert.ok(generated.gaps.some((g) => g.subject === 'overtime'));
    assert.ok(generated.gaps.some((g) => g.subject === 'minimum_engagement'));
    assert.deepEqual(generated.gaps.find((g) => g.subject === 'ordinary_rate').classificationKeys, ['level-3']);
  });

  test('structured allowances get a claim code; wording-only ones are gaps', () => {
    assert.deepEqual(generated.definition.allowances, [
      { id: 'allow-expense-allowance-1', clauseKey: '15', componentKey: 'fwc:expense-allowance:1', claim: 'expense_allowance_1' },
    ]);
    assert.match(generated.gaps.find((g) => g.componentKey === 'fwc:wage-allowance:2').reason, /only wording/);
  });
});

describe('the engine with generated rules', () => {
  test('a family penalty uses the employee\'s own component', () => {
    const l1 = run({ classificationKey: 'level-1', employmentType: 'full_time' }, [shift('s1', '2026-07-05')]);
    const l2 = run({ classificationKey: 'level-2', employmentType: 'full_time' }, [shift('s1', '2026-07-05')]);
    assert.deepEqual(l1.lines.map((l) => [l.type, l.componentKey, l.percentage, l.amount]), [['penalty', 'fwc:penalty:1:br1', '200', '240.00']]);
    assert.deepEqual(l2.lines.map((l) => [l.type, l.componentKey, l.percentage, l.amount]), [['penalty', 'fwc:penalty:1:br2', '175', '224.00']]);
    const ph = run({ classificationKey: 'level-1', employmentType: 'part_time' }, [shift('s1', '2026-07-05')], ['2026-07-05']);
    assert.equal(ph.lines[0].componentKey, 'fwc:penalty:2:br1');
  });

  test('a weekday is ordinary time', () => {
    const r = run({ classificationKey: 'level-2', employmentType: 'full_time' }, [shift('s1', '2026-07-06')]);
    assert.deepEqual(r.lines.map((l) => [l.type, l.amount]), [['ordinary', '128.00']]);
  });

  test('a day with an unexpressed penalty is refused, never paid at the ordinary rate', () => {
    const err = refusal(() => run({ classificationKey: 'level-1', employmentType: 'full_time' }, [shift('s1', '2026-07-04')]));
    assert.equal(err?.code, 'rule_not_modelled');
    assert.match(err.message, /2026-07-04.*nm-penalty-3/);
    assert.equal(refusal(() => run({ classificationKey: 'level-1', employmentType: 'casual' }, [shift('s1', '2026-07-06')]))?.code, 'rule_not_modelled');
  });

  test('a period with family rules that state nothing for the classification is refused (ADR-0024)', () => {
    // The Saturday family has no row for level 2: the data does not say what level 2 is paid on Saturday.
    const sat = refusal(() => run({ classificationKey: 'level-2', employmentType: 'full_time' }, [shift('s1', '2026-07-04')]));
    assert.equal(sat?.code, 'component_family_missing');
    assert.match(sat.message, /2026-07-04.*nm-penalty-3.*level-2/);
    // The casual family has no row for level 2 either: never paid as ordinary time without the loading.
    assert.equal(refusal(() => run({ classificationKey: 'level-2', employmentType: 'casual' }, [shift('s1', '2026-07-06')]))?.code, 'component_family_missing');
    // A weekday with no family rules stays ordinary time.
    assert.equal(run({ classificationKey: 'level-2', employmentType: 'full_time' }, [shift('s1', '2026-07-06')]).lines[0].type, 'ordinary');
  });

  test('groups with their own families each get their own; a classification in neither is refused', () => {
    // Split the Sunday family as MAPD does for two employee groups: level 1 in one family, level 2 in another.
    const split = structuredClone(content);
    split.payComponents.find((p) => p.component_key === 'fwc:penalty:1:br2').component_key = 'fwc:penalty:7:br2';
    const def = structuredClone(generated.definition);
    const sun = def.penalties.find((p) => p.componentFamily === 'fwc:penalty:1');
    def.penalties.push({ ...sun, id: 'pen-penalty-7', componentFamily: 'fwc:penalty:7', priority: sun.priority + 1 });
    split.payComponents.push({ ...split.payComponents.find((p) => p.component_key === 'min:level-1:hourly'), component_key: 'min:level-4:hourly', classification_key: 'level-4' });
    split.classifications.push({ classification_key: 'level-4', title: 'SYNTHETIC Level 4', level_ordinal: 4 });
    const go = (classificationKey) => evaluate({
      definition: def, ruleSet: { id: 'rs', label: 'g', effectiveFrom: '2026-07-01', effectiveTo: null },
      version: { ...version, effectiveFrom: '2026-07-01', effectiveTo: null }, content: split,
      input: { employee: { classificationKey, employmentType: 'full_time' }, shifts: [shift('s1', '2026-07-05')] },
    });
    assert.deepEqual(go('level-1').lines.map((l) => [l.componentKey, l.amount]), [['fwc:penalty:1:br1', '240.00']]);
    assert.deepEqual(go('level-2').lines.map((l) => [l.componentKey, l.amount]), [['fwc:penalty:7:br2', '224.00']]);
    assert.equal(refusal(() => go('level-4'))?.code, 'component_family_missing');
  });

  test('a classification without an hourly rate is refused', () => {
    assert.equal(refusal(() => run({ classificationKey: 'level-3', employmentType: 'full_time' }, [shift('s1', '2026-07-06')]))?.code, 'ordinary_rate_missing');
  });

  test('a family must resolve to one component per classification', () => {
    const doubled = structuredClone(content);
    doubled.payComponents.push({ ...doubled.payComponents.find((p) => p.component_key === 'fwc:penalty:1:br1'), component_key: 'fwc:penalty:1:br1b' });
    const err = refusal(() => evaluate({
      definition: generated.definition, ruleSet: { id: 'rs', label: 'g', effectiveFrom: '2026-07-01', effectiveTo: null },
      version: { ...version, effectiveFrom: '2026-07-01', effectiveTo: null }, content: doubled,
      input: { employee: { classificationKey: 'level-1', employmentType: 'full_time' }, shifts: [shift('s1', '2026-07-06')] },
    }));
    assert.equal(err?.code, 'component_family_ambiguous');
  });

  test('a penalty names a component key or a family, not both', () => {
    const bad = structuredClone(generated.definition);
    bad.penalties[0].componentKey = 'fwc:penalty:1:br1';
    assert.throws(() => validateDefinition(bad), (e) => e instanceof DefinitionError && e.problems.some((p) => /componentKey/.test(p.field)));
    const noReason = structuredClone(generated.definition);
    delete noReason.notModelled[0].reason;
    assert.throws(() => validateDefinition(noReason), DefinitionError);
  });
});
