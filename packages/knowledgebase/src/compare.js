/**
 * Structural comparison of two instrument versions, matched by stable keys
 * (clause number, classification key, component key + start date, term).
 * Pure functions: the same inputs always produce the same diff.
 */

const SECTIONS = {
  clauses: { key: (r) => r.clause_key, fields: ['parent_key', 'heading', 'body', 'text_status', 'content_hash'] },
  definitions: { key: (r) => r.term, fields: ['definition', 'clause_key'] },
  classifications: { key: (r) => r.classification_key, fields: ['title', 'stream', 'level_ordinal', 'description', 'clause_key'] },
  payComponents: {
    key: (r) => `${r.component_key}@${r.effective_from ?? ''}`,
    fields: ['kind', 'name', 'classification_key', 'employment_types', 'rate_basis', 'amount', 'percentage', 'conditions', 'conditions_text', 'effective_to', 'clause_key'],
  },
};

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function diffByKey(fromRows, toRows, { key, fields }) {
  const from = new Map(fromRows.map((r) => [key(r), r]));
  const to = new Map(toRows.map((r) => [key(r), r]));
  const added = [];
  const removed = [];
  const changed = [];
  let unchanged = 0;
  for (const [k, row] of to) {
    const prev = from.get(k);
    if (!prev) {
      added.push({ key: k, after: row });
      continue;
    }
    const changes = {};
    for (const f of fields) if (!same(prev[f], row[f])) changes[f] = { from: prev[f] ?? null, to: row[f] ?? null };
    if (Object.keys(changes).length) changed.push({ key: k, changes });
    else unchanged++;
  }
  for (const [k, row] of from) if (!to.has(k)) removed.push({ key: k, before: row });
  const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { added: added.sort(byKey), removed: removed.sort(byKey), changed: changed.sort(byKey), unchanged };
}

/** @param {{ clauses, definitions, classifications, payComponents }} fromContent */
export function compareContent(fromContent, toContent) {
  const out = {};
  for (const [section, spec] of Object.entries(SECTIONS)) {
    out[section] = diffByKey(fromContent[section] ?? [], toContent[section] ?? [], spec);
  }
  out.summary = Object.fromEntries(
    Object.keys(SECTIONS).map((s) => [s, { added: out[s].added.length, removed: out[s].removed.length, changed: out[s].changed.length, unchanged: out[s].unchanged }]),
  );
  return out;
}
