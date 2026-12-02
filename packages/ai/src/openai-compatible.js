/**
 * An AI provider for any server that speaks the OpenAI Chat Completions API
 * (ADR-0025): OpenAI, Azure OpenAI's compatible endpoint, OpenRouter, Groq,
 * Together, a local Ollama (`http://localhost:11434/v1`), LM Studio, vLLM or
 * llama.cpp server.
 *
 * It only carries the prompt built by suggestionPrompt() (coded facts and
 * criteria, no personal details) and returns the parsed JSON object. Whether
 * that object is acceptable is decided by validateSuggestion(), not here.
 * The API key is a secret: it is sent only as a bearer token and never
 * logged, stored or included in an error.
 */

export class AiProviderError extends Error {
  constructor(message, { status = null } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
  }
}

const SYSTEM = [
  'You help an employer choose an award classification. You only suggest; a person decides.',
  'Answer with one JSON object and nothing else, with exactly these keys:',
  '"classificationKey" (one of the candidate keys), "rationale" (at most 2000 characters, citing the facts),',
  '"citedClauses" (an array of clause keys taken from the candidates and duties). Do not invent facts or clauses.',
].join(' ');

/** Parse the model's message: a JSON object, optionally inside a ``` fence. */
export function parseJsonContent(content) {
  if (typeof content !== 'string') throw new AiProviderError('The AI response had no message content.');
  const fenced = content.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const text = fenced ? fenced[1] : content.trim();
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON: hand back the text, so validation rejects it with its reasons.
    return text;
  }
}

/**
 * @param {{ baseUrl: string, model: string, apiKey?: string, timeoutMs?: number, responseFormat?: 'json_object'|'none', fetchImpl?: typeof fetch }} options
 */
export function createOpenAiCompatibleProvider({ baseUrl, model, apiKey, timeoutMs = 60_000, responseFormat = 'json_object', fetchImpl = fetch }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  return {
    name: 'openai_compatible',
    model,
    async suggestClassification(prompt) {
      const body = {
        model,
        temperature: 0,
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify(prompt) }],
        ...(responseFormat === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
      };
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        throw new AiProviderError(timedOut ? `The AI provider did not answer within ${timeoutMs} ms.` : 'The AI provider could not be reached.');
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new AiProviderError(`The AI provider answered HTTP ${res.status}.`, { status: res.status });
      }
      let json;
      try {
        json = await res.json();
      } catch {
        throw new AiProviderError('The AI provider did not answer with JSON.');
      }
      return parseJsonContent(json?.choices?.[0]?.message?.content);
    },
  };
}
