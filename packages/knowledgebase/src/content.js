/**
 * Validation and normalisation of version content submitted for a draft.
 *
 * Money and percentages must be decimal strings (ADR-0004), never JSON numbers.
 * Every classification and pay component must cite a clause of the same
 * version: nothing enters the knowledgebase without a source reference.
 */
import { ValidationError } from '#platform/errors.js';
import { isUuid, isValidDate } from '#platform/validation.js';

export const INSTRUMENT_TYPES = ['modern_award', 'enterprise_agreement', 'legislation', 'regulation', 'determination', 'guidance', 'other_instrument'];
export const INSTRUMENT_CODE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
export const COMMENCEMENT_BASES = ['on_date', 'first_full_pay_period_on_or_after'];
export const LIMITS = { clauses: 5000, definitions: 5000, crossReferences: 10000, classifications: 2000, payComponents: 20000 };
export const PAY_KINDS = ['minimum_rate', 'wage_allowance', 'expense_allowance', 'penalty', 'loading', 'overtime'];
/** `as_stated`: the basis is only the source wording (conditionsText); the rules engine never applies it automatically (ADR-0015). */
export const RATE_BASES = ['per_hour', 'per_week', 'per_year', 'per_day', 'per_shift', 'per_occasion', 'per_km', 'percentage_of_rate', 'as_stated'];
export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'casual'];

const CLAUSE_KEY = /^[A-Za-z0-9][A-Za-z0-9.()_-]{0,63}$/;
const CLASSIFICATION_KEY = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const COMPONENT_KEY = /^[a-z0-9][a-z0-9._:-]{0,149}$/;
const AMOUNT = /^\d{1,10}(\.\d{1,4})?$/;
const PERCENT = /^\d{1,4}(\.\d{1,4})?$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @returns {{ clauses: object[], definitions: object[], crossReferences: object[], classifications: object[], payComponents: object[] }}
 */
export function normaliseContent(input) {
  const problems = [];
  const fail = (field, message) => problems.push({ field, message });
  if (!isPlainObject(input)) throw new ValidationError('The request body must be a JSON object.');
  const allowed = Object.keys(LIMITS);
  for (const k of Object.keys(input)) if (!allowed.includes(k)) fail(k, 'is not a recognised field');

  const list = (name) => {
    const v = input[name] ?? [];
    if (!Array.isArray(v)) {
      fail(name, 'must be an array');
      return [];
    }
    if (v.length > LIMITS[name]) fail(name, `must contain at most ${LIMITS[name]} items`);
    return v;
  };
  const str = (path, v, { required = false, max = 1000, pattern } = {}) => {
    if (v === undefined || v === null || v === '') {
      if (required) fail(path, 'is required');
      return null;
    }
    if (typeof v !== 'string') return fail(path, 'must be a string'), null;
    if (v.length > max) return fail(path, `must be at most ${max} characters`), null;
    if (pattern && !pattern.test(v)) return fail(path, 'has an invalid format'), null;
    return v;
  };
  const obj = (path, v) => {
    if (v === undefined || v === null) return {};
    if (!isPlainObject(v)) return fail(path, 'must be an object'), {};
    return v;
  };

  const clauseKeys = new Set();
  const clauses = list('clauses').map((c, i) => {
    const p = `clauses[${i}]`;
    if (!isPlainObject(c)) return fail(p, 'must be an object'), null;
    const key = str(`${p}.key`, c.key, { required: true, max: 64, pattern: CLAUSE_KEY });
    if (key && clauseKeys.has(key)) fail(`${p}.key`, `duplicate clause key ${key}`);
    if (key) clauseKeys.add(key);
    const body = str(`${p}.body`, c.body, { max: 200000 });
    const textStatus = c.textStatus ?? (body === null ? 'not_captured' : 'verbatim');
    if (!['verbatim', 'not_captured'].includes(textStatus)) fail(`${p}.textStatus`, 'must be verbatim or not_captured');
    if (textStatus === 'verbatim' && body === null) fail(`${p}.body`, 'is required when textStatus is verbatim');
    if (textStatus === 'not_captured' && body !== null) fail(`${p}.body`, 'must be empty when textStatus is not_captured');
    return {
      clause_key: key,
      parent_key: str(`${p}.parentKey`, c.parentKey, { max: 64, pattern: CLAUSE_KEY }),
      ordinal: i,
      heading: str(`${p}.heading`, c.heading, { max: 500 }),
      body,
      text_status: textStatus,
      source_location: str(`${p}.sourceLocation`, c.sourceLocation, { max: 200 }),
    };
  });
  clauses.forEach((c, i) => {
    if (c?.parent_key && !clauseKeys.has(c.parent_key)) fail(`clauses[${i}].parentKey`, `refers to unknown clause ${c.parent_key}`);
    if (c?.parent_key && c.parent_key === c.clause_key) fail(`clauses[${i}].parentKey`, 'cannot refer to itself');
  });
  const citeClause = (path, v) => {
    const key = str(path, v, { required: true, max: 64, pattern: CLAUSE_KEY });
    if (key && !clauseKeys.has(key)) fail(path, `cites clause ${key}, which is not in this version`);
    return key;
  };

  const terms = new Set();
  const definitions = list('definitions').map((d, i) => {
    const p = `definitions[${i}]`;
    if (!isPlainObject(d)) return fail(p, 'must be an object'), null;
    const term = str(`${p}.term`, d.term, { required: true, max: 200 });
    if (term && terms.has(term)) fail(`${p}.term`, `duplicate term ${term}`);
    if (term) terms.add(term);
    return { term, definition: str(`${p}.definition`, d.definition, { required: true, max: 20000 }), clause_key: citeClause(`${p}.clauseKey`, d.clauseKey) };
  });

  const crossReferences = list('crossReferences').map((x, i) => {
    const p = `crossReferences[${i}]`;
    if (!isPlainObject(x)) return fail(p, 'must be an object'), null;
    const toInstrumentId = x.toInstrumentId ?? null;
    if (toInstrumentId !== null && !isUuid(toInstrumentId)) fail(`${p}.toInstrumentId`, 'must be a valid identifier');
    const toClauseKey = x.toClauseKey == null ? null : citeClause(`${p}.toClauseKey`, x.toClauseKey);
    return {
      from_clause_key: citeClause(`${p}.fromClauseKey`, x.fromClauseKey),
      to_clause_key: toClauseKey,
      to_instrument_id: toInstrumentId,
      reference_text: str(`${p}.referenceText`, x.referenceText, { required: true, max: 1000 }),
    };
  });

  const classificationKeys = new Set();
  const classifications = list('classifications').map((c, i) => {
    const p = `classifications[${i}]`;
    if (!isPlainObject(c)) return fail(p, 'must be an object'), null;
    const key = str(`${p}.key`, c.key, { required: true, max: 100, pattern: CLASSIFICATION_KEY });
    if (key && classificationKeys.has(key)) fail(`${p}.key`, `duplicate classification key ${key}`);
    if (key) classificationKeys.add(key);
    if (c.levelOrdinal !== undefined && c.levelOrdinal !== null && (!Number.isInteger(c.levelOrdinal) || c.levelOrdinal < 0)) {
      fail(`${p}.levelOrdinal`, 'must be a non-negative integer');
    }
    return {
      classification_key: key,
      title: str(`${p}.title`, c.title, { required: true, max: 300 }),
      stream: str(`${p}.stream`, c.stream, { max: 200 }),
      level_ordinal: Number.isInteger(c.levelOrdinal) ? c.levelOrdinal : null,
      description: str(`${p}.description`, c.description, { max: 20000 }),
      clause_key: citeClause(`${p}.clauseKey`, c.clauseKey),
      external_ids: obj(`${p}.externalIds`, c.externalIds),
    };
  });

  const componentKeys = new Set();
  const payComponents = list('payComponents').map((c, i) => {
    const p = `payComponents[${i}]`;
    if (!isPlainObject(c)) return fail(p, 'must be an object'), null;
    const key = str(`${p}.key`, c.key, { required: true, max: 150, pattern: COMPONENT_KEY });
    const effectiveFrom = c.effectiveFrom ?? null;
    const effectiveTo = c.effectiveTo ?? null;
    if (effectiveFrom !== null && !isValidDate(effectiveFrom)) fail(`${p}.effectiveFrom`, 'must be a valid date (YYYY-MM-DD)');
    if (effectiveTo !== null && !isValidDate(effectiveTo)) fail(`${p}.effectiveTo`, 'must be a valid date (YYYY-MM-DD)');
    if (effectiveFrom && effectiveTo && effectiveTo <= effectiveFrom) fail(`${p}.effectiveTo`, 'must be after effectiveFrom');
    const uniq = `${key}@${effectiveFrom ?? ''}`;
    if (key && componentKeys.has(uniq)) fail(`${p}.key`, `duplicate component ${uniq}`);
    componentKeys.add(uniq);

    const kind = c.kind;
    if (!PAY_KINDS.includes(kind)) fail(`${p}.kind`, `must be one of: ${PAY_KINDS.join(', ')}`);
    const rateBasis = c.rateBasis;
    if (!RATE_BASES.includes(rateBasis)) fail(`${p}.rateBasis`, `must be one of: ${RATE_BASES.join(', ')}`);
    let amount = null;
    let percentage = null;
    if (rateBasis === 'percentage_of_rate') {
      if (typeof c.percentage !== 'string' || !PERCENT.test(c.percentage)) fail(`${p}.percentage`, 'must be a decimal string such as "125" or "25.5"');
      else percentage = c.percentage;
      if (c.amount !== undefined && c.amount !== null) fail(`${p}.amount`, 'must be empty for percentage_of_rate');
    } else {
      if (typeof c.amount !== 'string' || !AMOUNT.test(c.amount)) fail(`${p}.amount`, 'must be a decimal string with up to 4 decimal places, e.g. "24.9500"');
      else amount = c.amount;
      if (c.percentage !== undefined && c.percentage !== null) fail(`${p}.percentage`, 'is only allowed for percentage_of_rate');
    }
    let employmentTypes = null;
    if (c.employmentTypes !== undefined && c.employmentTypes !== null) {
      if (!Array.isArray(c.employmentTypes) || c.employmentTypes.length === 0 || !c.employmentTypes.every((t) => EMPLOYMENT_TYPES.includes(t))) {
        fail(`${p}.employmentTypes`, `must be a non-empty array of: ${EMPLOYMENT_TYPES.join(', ')}`);
      } else employmentTypes = [...new Set(c.employmentTypes)];
    }
    if (rateBasis === 'as_stated' && (typeof c.conditionsText !== 'string' || c.conditionsText.trim() === '')) {
      fail(`${p}.conditionsText`, 'is required when rateBasis is as_stated (it states the basis)');
    }
    const classificationKey = str(`${p}.classificationKey`, c.classificationKey, { max: 100, pattern: CLASSIFICATION_KEY });
    if (classificationKey && !classificationKeys.has(classificationKey)) fail(`${p}.classificationKey`, `refers to unknown classification ${classificationKey}`);
    const sourceDocumentId = c.sourceDocumentId ?? null;
    if (sourceDocumentId !== null && !isUuid(sourceDocumentId)) fail(`${p}.sourceDocumentId`, 'must be a valid identifier');
    return {
      component_key: key,
      kind,
      name: str(`${p}.name`, c.name, { required: true, max: 300 }),
      classification_key: classificationKey,
      employment_types: employmentTypes,
      rate_basis: rateBasis,
      amount,
      percentage,
      conditions: obj(`${p}.conditions`, c.conditions),
      conditions_text: str(`${p}.conditionsText`, c.conditionsText, { max: 5000 }),
      effective_from: effectiveFrom,
      effective_to: effectiveTo,
      clause_key: citeClause(`${p}.clauseKey`, c.clauseKey),
      source_document_id: sourceDocumentId,
      external_ids: obj(`${p}.externalIds`, c.externalIds),
    };
  });

  if (problems.length) throw new ValidationError('The knowledgebase content is invalid.', problems.slice(0, 200));
  return { clauses, definitions, crossReferences, classifications, payComponents };
}

/**
 * Checks that need the version's metadata. Errors block submission and
 * publication; warnings are shown to reviewers.
 */
export function assessVersion(version, content, { syntheticSource, allowSynthetic }) {
  const errors = [];
  const warnings = [];
  if (syntheticSource && !allowSynthetic) errors.push('The version comes from a synthetic source, which is not allowed in this environment.');
  if (content.clauses.length === 0) errors.push('A version must contain at least one clause.');
  for (const pc of content.payComponents) {
    if (pc.effective_from && pc.effective_from < version.effective_from) {
      errors.push(`Pay component ${pc.component_key} starts before the version takes effect.`);
    }
    if (pc.effective_to && version.effective_to && pc.effective_to > version.effective_to) {
      errors.push(`Pay component ${pc.component_key} ends after the version ends.`);
    }
    if (pc.kind === 'minimum_rate' && !pc.classification_key) warnings.push(`Minimum rate ${pc.component_key} is not linked to a classification.`);
  }
  const rated = new Set(content.payComponents.filter((pc) => pc.kind === 'minimum_rate').map((pc) => pc.classification_key));
  for (const c of content.classifications) {
    if (!rated.has(c.classification_key)) warnings.push(`Classification ${c.classification_key} has no minimum rate.`);
  }
  const notCaptured = content.clauses.filter((c) => c.text_status === 'not_captured').length;
  if (notCaptured) warnings.push(`${notCaptured} clause(s) are cited but their text has not been captured.`);
  return { errors, warnings };
}
