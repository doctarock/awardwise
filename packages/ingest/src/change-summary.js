/**
 * Deterministic description of how a retrieved document differs from the
 * previous one, to help staff triage. It never decides what the change means
 * legally: every content change goes to a human (Milestone 005 adds parsing).
 *
 * - JSON is compared in canonical form (keys sorted, fixed indentation), so a
 *   response that differs only in key order or whitespace is 'format_only'.
 * - Text-like documents get line-level statistics and a short sample of
 *   added/removed lines (multiset comparison: order changes alone are not counted).
 * - Other types (PDF, Word, …) get size information only.
 */

const TEXT_TYPES = new Set(['text/plain', 'text/csv', 'text/html', 'application/xml', 'text/xml', 'application/json']);
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const SAMPLE_LINES = 20;
const SAMPLE_LINE_CHARS = 300;

/** Canonical JSON text: object keys sorted recursively, two-space indent. */
export function canonicalJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2);
}

function lineCounts(lines) {
  const m = new Map();
  for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
}

/** Lines in `b` not matched in `a` (respecting multiplicity), in `b`'s order. */
function unmatched(aCounts, bLines) {
  const remaining = new Map(aCounts);
  const out = [];
  for (const l of bLines) {
    const n = remaining.get(l) ?? 0;
    if (n > 0) remaining.set(l, n - 1);
    else out.push(l);
  }
  return out;
}

export function lineDiff(oldText, newText) {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  const added = unmatched(lineCounts(a), b);
  const removed = unmatched(lineCounts(b), a);
  const sample = (lines) => lines.filter((l) => l.trim()).slice(0, SAMPLE_LINES).map((l) => (l.length > SAMPLE_LINE_CHARS ? `${l.slice(0, SAMPLE_LINE_CHARS)}…` : l));
  return {
    oldLines: a.length,
    newLines: b.length,
    addedLines: added.length,
    removedLines: removed.length,
    addedSample: sample(added),
    removedSample: sample(removed),
  };
}

/**
 * @param {{ mediaType: string, buffer: Buffer, sha256: string } | null} previous
 * @param {{ mediaType: string, buffer: Buffer, sha256: string }} current
 * @returns {{ significance: 'initial'|'content'|'format_only', summary: object }}
 */
export function summariseChange(previous, current) {
  const sizes = { newBytes: current.buffer.length, newSha256: current.sha256, newMediaType: current.mediaType };
  if (!previous) return { significance: 'initial', summary: { ...sizes, comparison: 'none' } };
  const base = { ...sizes, oldBytes: previous.buffer.length, oldSha256: previous.sha256, oldMediaType: previous.mediaType };

  if (previous.mediaType !== current.mediaType) {
    return { significance: 'content', summary: { ...base, comparison: 'media_type_changed' } };
  }
  const tooBig = previous.buffer.length > MAX_TEXT_BYTES || current.buffer.length > MAX_TEXT_BYTES;
  if (!TEXT_TYPES.has(current.mediaType) || tooBig) {
    return { significance: 'content', summary: { ...base, comparison: tooBig ? 'too_large_for_text_comparison' : 'binary' } };
  }

  let oldText = previous.buffer.toString('utf8');
  let newText = current.buffer.toString('utf8');
  let comparison = 'text_lines';
  if (current.mediaType === 'application/json') {
    try {
      oldText = canonicalJson(JSON.parse(oldText));
      newText = canonicalJson(JSON.parse(newText));
      comparison = 'canonical_json_lines';
      if (oldText === newText) return { significance: 'format_only', summary: { ...base, comparison } };
    } catch {
      comparison = 'text_lines';
    }
  }
  return { significance: 'content', summary: { ...base, comparison, ...lineDiff(oldText, newText) } };
}
