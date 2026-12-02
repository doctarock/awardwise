/**
 * AI assistance (ADR-0018): provider abstraction and output validation.
 *
 * AI may SUGGEST; it never decides and never calculates. A provider receives
 * only the coded facts and the award's criteria (no names, emails or other
 * personal details) and must return a suggestion that names one of the
 * assessed classifications, gives a short rationale and cites only clauses of
 * the version. Anything else is rejected. Accepted suggestions are stored
 * labelled `ai_suggestion` and are shown as such; they cannot become a
 * decision without a person recording one.
 *
 * Providers: none (default) or openai_compatible (ADR-0025). A provider is an object:
 *   { name: string, model: string, suggestClassification(prompt) → Promise<unknown> }
 */
import { AiProviderError, createOpenAiCompatibleProvider } from './openai-compatible.js';

export { AiProviderError };

export class AiUnavailableError extends Error {
  constructor(message = 'AI suggestions are not configured (AI_PROVIDER=none).') {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

export class AiOutputError extends Error {
  constructor(problems) {
    super('The AI output did not match the required schema and was discarded.');
    this.name = 'AiOutputError';
    this.problems = problems;
  }
}

/** The configured provider, or null when AI_PROVIDER=none. */
export function createAiProvider(config, { fetchImpl } = {}) {
  if (!config.AI_PROVIDER || config.AI_PROVIDER === 'none') return null;
  if (config.AI_PROVIDER === 'openai_compatible') {
    return createOpenAiCompatibleProvider({
      baseUrl: config.AI_BASE_URL, model: config.AI_MODEL, apiKey: config.AI_API_KEY,
      timeoutMs: config.AI_TIMEOUT_MS, responseFormat: config.AI_RESPONSE_FORMAT, ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  throw new Error(`Unknown AI provider: ${config.AI_PROVIDER}`);
}

/** What a provider may see: coded facts and the criteria. No personal data. */
export function suggestionPrompt(assessment, criteria) {
  return {
    task: 'Suggest which one classification best fits these facts. You must choose one of the candidate classification keys and cite only the given clause keys. A person will decide; your answer is only a suggestion.',
    facts: assessment.facts,
    candidates: assessment.candidates.map((c) => ({
      classificationKey: c.classificationKey, title: c.title, outcome: c.outcome, clauseKey: c.clauseKey,
      satisfied: c.satisfied.map((r) => r.requirement), unsatisfied: c.unsatisfied.map((r) => r.requirement), unknown: c.unknown.map((r) => r.requirement),
    })),
    duties: (criteria.duties ?? []).map(({ code, description, clauseKey }) => ({ code, description, clauseKey })),
    qualifications: (criteria.qualifications ?? []).map(({ code, description }) => ({ code, description })),
    responseSchema: { classificationKey: 'string (one of the candidates)', rationale: 'string, at most 2000 characters', citedClauses: 'array of clause keys from the candidates and duties' },
  };
}

/** Validate a provider's raw output. Returns { classificationKey, rationale, citedClauses } or throws AiOutputError. */
export function validateSuggestion(output, { candidateKeys, clauseKeys }) {
  const problems = [];
  if (output === null || typeof output !== 'object' || Array.isArray(output)) throw new AiOutputError([{ field: '', message: 'must be an object' }]);
  for (const k of Object.keys(output)) if (!['classificationKey', 'rationale', 'citedClauses'].includes(k)) problems.push({ field: k, message: 'is not allowed' });
  if (typeof output.classificationKey !== 'string' || !candidateKeys.includes(output.classificationKey)) {
    problems.push({ field: 'classificationKey', message: 'must be one of the assessed classifications' });
  }
  if (typeof output.rationale !== 'string' || !output.rationale.trim() || output.rationale.length > 2000) {
    problems.push({ field: 'rationale', message: 'must be text of at most 2000 characters' });
  }
  const cited = output.citedClauses;
  if (!Array.isArray(cited) || cited.length === 0 || cited.length > 50 || !cited.every((c) => typeof c === 'string' && clauseKeys.includes(c))) {
    problems.push({ field: 'citedClauses', message: 'must cite one or more clause keys of the version' });
  }
  if (problems.length) throw new AiOutputError(problems);
  return { classificationKey: output.classificationKey, rationale: output.rationale.trim(), citedClauses: [...new Set(cited)].sort() };
}
