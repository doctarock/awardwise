/**
 * The OpenAI-compatible AI provider (ADR-0025), against a local HTTP server
 * that imitates the Chat Completions API. No network beyond loopback. All
 * data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ConfigError, loadConfig } from '#platform/config.js';
import { AiProviderError, createAiProvider, validateSuggestion } from '#ai/suggestions.js';
import { parseJsonContent } from '#ai/openai-compatible.js';

const BASE = { DATABASE_URL: 'postgres://app:s3cret@localhost:5432/awardwise' };
const KEY = 'sk-synthetic-test-key-0123456789';
const prompt = {
  task: 'SYNTHETIC', facts: { duties: ['pack'], qualifications: [] },
  candidates: [{ classificationKey: 'level-1', title: 'SYNTHETIC Level 1', outcome: 'meets', clauseKey: '14.1', satisfied: [], unsatisfied: [], unknown: [] }],
  duties: [], qualifications: [], responseSchema: {},
};

let server;
let baseUrl;
const seen = [];
let reply = () => ({ status: 200, body: { choices: [{ message: { content: '{"classificationKey":"level-1","rationale":"Packs goods.","citedClauses":["14.1"]}' } }] } });

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      const r = reply();
      if (r.hang) return;
      res.writeHead(r.status, { 'content-type': r.contentType ?? 'application/json' });
      res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/v1/`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const provider = (extra = {}) => createAiProvider(loadConfig({ ...BASE, AI_PROVIDER: 'openai_compatible', AI_BASE_URL: baseUrl, AI_MODEL: 'synthetic-model', ...extra }));

describe('configuration', () => {
  test('openai_compatible needs a base URL and a model; https unless local; no credentials in the URL', () => {
    const problems = (env) => {
      try { loadConfig({ ...BASE, AI_PROVIDER: 'openai_compatible', ...env }); } catch (err) { if (err instanceof ConfigError) return err.problems.join('\n'); throw err; }
      return '';
    };
    assert.match(problems({}), /AI_BASE_URL is required[\s\S]*AI_MODEL is required/);
    assert.match(problems({ AI_BASE_URL: 'http://api.example.test/v1', AI_MODEL: 'm' }), /must use https/);
    assert.equal(problems({ AI_BASE_URL: 'http://localhost:11434/v1', AI_MODEL: 'm' }), '');
    assert.equal(problems({ AI_BASE_URL: 'https://api.example.test/v1', AI_MODEL: 'm', AI_API_KEY: KEY }), '');
    assert.match(problems({ AI_BASE_URL: 'https://u:p@api.example.test/v1', AI_MODEL: 'm' }), /must not contain credentials/);
    assert.doesNotMatch(problems({ AI_BASE_URL: 'nonsense', AI_MODEL: 'm', AI_API_KEY: KEY }), new RegExp(KEY));
  });

  test('none gives no provider', () => {
    assert.equal(createAiProvider(loadConfig(BASE)), null);
  });
});

describe('the provider', () => {
  test('posts the prompt to chat/completions with the model, temperature 0, JSON mode and the key', async () => {
    seen.length = 0;
    const p = provider({ AI_API_KEY: KEY });
    assert.deepEqual([p.name, p.model], ['openai_compatible', 'synthetic-model']);
    const out = await p.suggestClassification(prompt);
    assert.deepEqual(out, { classificationKey: 'level-1', rationale: 'Packs goods.', citedClauses: ['14.1'] });
    const [r] = seen;
    assert.equal(r.method, 'POST');
    assert.equal(r.url, '/v1/chat/completions');
    assert.equal(r.headers.authorization, `Bearer ${KEY}`);
    assert.equal(r.body.model, 'synthetic-model');
    assert.equal(r.body.temperature, 0);
    assert.deepEqual(r.body.response_format, { type: 'json_object' });
    assert.deepEqual(JSON.parse(r.body.messages[1].content), prompt, 'the user message is exactly the built prompt');
    assert.deepEqual(validateSuggestion(out, { candidateKeys: ['level-1'], clauseKeys: ['14.1'] }).classificationKey, 'level-1');
  });

  test('sends no key when none is configured, and no response_format when turned off', async () => {
    seen.length = 0;
    await provider({ AI_RESPONSE_FORMAT: 'none' }).suggestClassification(prompt);
    assert.equal(seen[0].headers.authorization, undefined);
    assert.equal('response_format' in seen[0].body, false);
  });

  test('HTTP errors, non-JSON bodies and timeouts become provider errors that never carry the key', async () => {
    const failsWith = async (r, extra = {}) => {
      reply = () => r;
      try {
        await provider({ AI_API_KEY: KEY, ...extra }).suggestClassification(prompt);
      } catch (err) {
        assert.ok(err instanceof AiProviderError, err.message);
        assert.doesNotMatch(err.message, new RegExp(KEY));
        return err;
      }
      assert.fail('expected a provider error');
    };
    try {
      assert.equal((await failsWith({ status: 401, body: { error: { message: `bad key ${KEY}` } } })).status, 401);
      assert.match((await failsWith({ status: 200, body: '<html>', contentType: 'text/html' })).message, /did not answer with JSON/);
      assert.match((await failsWith({ status: 200, body: { choices: [] } })).message, /no message content/);
      assert.match((await failsWith({ hang: true }, { AI_TIMEOUT_MS: '1000' })).message, /within 1000 ms/);
    } finally {
      reply = () => ({ status: 200, body: { choices: [{ message: { content: '{}' } }] } });
    }
  });

  test('a fenced JSON answer is read; prose is passed on for validation to reject', () => {
    assert.deepEqual(parseJsonContent('```json\n{"a":1}\n```'), { a: 1 });
    assert.equal(parseJsonContent('I think level 1.'), 'I think level 1.');
  });
});
