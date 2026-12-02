/**
 * Parser registry.
 *
 * A parser turns the bytes of one preserved source document into a
 * ParsedDocument. Parsers are pure and deterministic: no network, no
 * database, no clock, no randomness, so the same bytes and parser version
 * always give the same output (checked by the regression fixtures in
 * tests/fixtures/parsers). Bump `version` (semver) whenever the output for
 * some input changes; every extraction records the version that produced it.
 *
 * @typedef {object} ParsedDocument
 * @property {boolean} declaredSynthetic  the document says it is SYNTHETIC test data
 * @property {{ type: string, code: string, title: string|null }} instrument
 * @property {{ label: string|null, title: string|null, effectiveFrom: string, effectiveTo: string|null,
 *              commencementBasis: string|null, publishedOn: string|null, commencedOn: string|null }} version
 * @property {object} content  knowledgebase content input (validated afterwards by normaliseContent)
 *
 * @typedef {object} Parser
 * @property {string} name
 * @property {string} version
 * @property {string} description
 * @property {string[]} mediaTypes
 * @property {(buffer: Buffer, ctx: { mediaType: string }) => ParsedDocument} parse  throws ParseError
 */
import { awardwiseContentJson } from './awardwise-content-json.js';
import { fwcMapdAward } from './fwc-mapd-award.js';

export { ParseError } from './errors.js';

/** @type {Readonly<Record<string, Parser>>} */
export const PARSERS = Object.freeze(Object.fromEntries([awardwiseContentJson, fwcMapdAward].map((p) => [p.name, p])));

export function getParser(name) {
  return Object.hasOwn(PARSERS, name) ? PARSERS[name] : null;
}

export function describeParsers() {
  return Object.values(PARSERS).map(({ name, version, description, mediaTypes }) => ({ name, version, description, mediaTypes }));
}
