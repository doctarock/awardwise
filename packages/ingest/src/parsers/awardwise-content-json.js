/**
 * Parser for AwardWise's own structured content format
 * ("awardwise.kb-content", format version 1): a JSON document prepared by
 * staff (or produced by a future source-specific converter) that states the
 * instrument, the version metadata and the content in the same shape the
 * admin console's draft import uses.
 *
 * This is not a parser for any official source. Parsers for official formats
 * (e.g. the FWC MAPD API) are added once their real formats have been
 * verified (see docs/architecture/external-dependencies.md).
 */
import { isValidDate } from '#platform/validation.js';
import { COMMENCEMENT_BASES, INSTRUMENT_CODE, INSTRUMENT_TYPES } from '#knowledgebase/content.js';
import { ParseError } from './errors.js';

export const FORMAT = 'awardwise.kb-content';
export const FORMAT_VERSION = 1;

const TOP_LEVEL = ['format', 'formatVersion', 'synthetic', 'instrument', 'version', 'content'];
const INSTRUMENT_FIELDS = ['type', 'code', 'title'];
const VERSION_FIELDS = ['label', 'title', 'effectiveFrom', 'effectiveTo', 'commencementBasis', 'publishedOn', 'commencedOn'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const awardwiseContentJson = Object.freeze({
  name: 'awardwise_content_json',
  version: '1.0.0',
  description: `AwardWise structured content (${FORMAT}, format version ${FORMAT_VERSION}).`,
  mediaTypes: ['application/json'],

  parse(buffer) {
    let doc;
    try {
      doc = JSON.parse(buffer.toString('utf8').replace(/^﻿/, ''));
    } catch {
      throw new ParseError('The document is not valid JSON.');
    }
    if (!isObject(doc)) throw new ParseError('The document must be a JSON object.');
    if (doc.format !== FORMAT) throw new ParseError(`The document is not in the ${FORMAT} format.`, [{ field: 'format', message: `must be "${FORMAT}"` }]);
    if (doc.formatVersion !== FORMAT_VERSION) {
      throw new ParseError(`Unsupported format version (this parser reads version ${FORMAT_VERSION}).`, [{ field: 'formatVersion', message: `must be ${FORMAT_VERSION}` }]);
    }

    const problems = [];
    const fail = (field, message) => problems.push({ field, message });
    const unknown = (obj, allowed, prefix) => {
      for (const k of Object.keys(obj)) if (!allowed.includes(k)) fail(`${prefix}${k}`, 'is not a recognised field');
    };
    const text = (field, v, { required = false, max }) => {
      if (v === undefined || v === null) {
        if (required) fail(field, 'is required');
        return null;
      }
      if (typeof v !== 'string' || v.trim() === '') return fail(field, 'must be a non-empty string'), null;
      if (v.length > max) return fail(field, `must be at most ${max} characters`), null;
      return v;
    };
    const date = (field, v, { required = false } = {}) => {
      if (v === undefined || v === null) {
        if (required) fail(field, 'is required');
        return null;
      }
      if (!isValidDate(v)) return fail(field, 'must be a valid date (YYYY-MM-DD)'), null;
      return v;
    };

    unknown(doc, TOP_LEVEL, '');
    if (doc.synthetic !== undefined && typeof doc.synthetic !== 'boolean') fail('synthetic', 'must be true or false');

    const inst = isObject(doc.instrument) ? doc.instrument : (fail('instrument', 'must be an object'), {});
    unknown(inst, INSTRUMENT_FIELDS, 'instrument.');
    if (!INSTRUMENT_TYPES.includes(inst.type)) fail('instrument.type', `must be one of: ${INSTRUMENT_TYPES.join(', ')}`);
    const code = text('instrument.code', inst.code, { required: true, max: 64 });
    if (code && !INSTRUMENT_CODE.test(code)) fail('instrument.code', 'has an invalid format');

    const ver = isObject(doc.version) ? doc.version : (fail('version', 'must be an object'), {});
    unknown(ver, VERSION_FIELDS, 'version.');
    const effectiveFrom = date('version.effectiveFrom', ver.effectiveFrom, { required: true });
    const effectiveTo = date('version.effectiveTo', ver.effectiveTo);
    if (effectiveFrom && effectiveTo && effectiveTo <= effectiveFrom) fail('version.effectiveTo', 'must be after effectiveFrom');
    if (ver.commencementBasis !== undefined && ver.commencementBasis !== null && !COMMENCEMENT_BASES.includes(ver.commencementBasis)) {
      fail('version.commencementBasis', `must be one of: ${COMMENCEMENT_BASES.join(', ')}`);
    }
    if (!isObject(doc.content)) fail('content', 'must be an object');

    const result = {
      declaredSynthetic: doc.synthetic === true,
      instrument: { type: inst.type ?? null, code, title: text('instrument.title', inst.title, { max: 500 }) },
      version: {
        label: text('version.label', ver.label, { max: 200 }),
        title: text('version.title', ver.title, { max: 500 }),
        effectiveFrom,
        effectiveTo,
        commencementBasis: ver.commencementBasis ?? null,
        publishedOn: date('version.publishedOn', ver.publishedOn),
        commencedOn: date('version.commencedOn', ver.commencedOn),
      },
      content: doc.content,
    };
    if (problems.length) throw new ParseError('The document does not match the format.', problems);
    return result;
  },
});
