# ADR-0025: OpenAI-compatible AI provider, configurable email, and product-owner decisions

**Status:** Accepted (product owner, 2026-11-30). Amends ADR-0013 (email), ADR-0015 (MAPD test data) and ADR-0018 (AI provider).

## Context
Four items were waiting on the product owner. On 2026-11-30 they settled them:
* **Legal advice:** "I am not getting legal advice at this point, we are building an app not running a company".
* **MAPD rate type codes:** "you should be able to look up rate codes".
* **AI provider:** "open ai compatible provider".
* **Email provider:** "configurable email provider".

## Decision
**No legal advice at this stage.** The items that waited on it are no longer blocked:
* **Real MAPD responses may be committed as test fixtures,** with their provenance: source, retrieval date and the CC BY 4.0 attribution.
* **Publishing the repository:** the product owner decided on 2026-12-03 to publish it. Committed MAPD data then counts as re-supplied, which CC BY 4.0 allows with attribution. Secrets stay out of the repository (`.env` is ignored), and fixtures are SYNTHETIC unless their provenance is recorded.
* **Award text, the FWO pay guides (CC BY-NC) and the MAPD terms** are still recorded in `external-dependencies.md`. Their licence notes stay as information, and stop being blockers.

**MAPD rate type codes:** `employee_rate_type_code`, as the FWC developer portal defines it (retrieved 2026-11-30). The official data dictionary page returned 403.

| Code | Meaning |
|---|---|
| AD | Adult |
| JN | Junior |
| AP | Apprentice |
| AA | Adult apprentice |
| TN | Trainee rates |
| XT | Exited from trainee-ship but not an Adult |
| CA | Cadet |

The field may be null, and the portal does not say what null means. MA000001's data agrees with the list:
* AD covers 239 rates: the adult classifications, with every hourly rate.
* AA covers 6 rates (adult apprentice years and stages), AP 13 (apprentice years and stages) and JN 8 (junior ages).
* None of the AA, AP or JN rates is hourly.

**AI provider: `AI_PROVIDER=openai_compatible`** (`packages/ai/src/openai-compatible.js`). It works with any server that speaks the OpenAI Chat Completions API, hosted (OpenAI, OpenRouter and others) or local (Ollama, LM Studio, vLLM, llama.cpp).
* **Settings:**
  * `AI_BASE_URL` and `AI_MODEL` are required;
  * `AI_API_KEY` is an optional secret, sent only as a bearer token;
  * `AI_TIMEOUT_MS` sets the timeout;
  * `AI_RESPONSE_FORMAT` is `json_object`, or `none` for servers that reject JSON mode.
* **What it sends:** exactly the prompt ADR-0018 defines (coded facts and criteria, no names or contact details), at temperature 0.
* **What it returns:** the parsed JSON. It tolerates a ``` fence; prose is passed on so validation rejects it. Validation, labelling and "a person decides" are unchanged.
* **Safety:**
  * plain http is allowed only for loopback or private addresses;
  * no credentials in the URL, and no redirects;
  * failures answer 502 `ai_provider_failed`, with neither the key nor the provider's error text.
* AI still never decides and never calculates.

**Email:** the provider is configuration, not a decision. The existing SMTP driver (ADR-0013) works with any provider: Amazon SES, Postmark, SendGrid, Mailgun, Resend, Microsoft 365, or a local catcher. `.env.example` lists the settings for each. No HTTP-API driver is added: every provider listed accepts SMTP submission.

## Consequences
* Milestone 008 is complete. Which model to use is a deployment setting; no model has been evaluated on classification cases yet.
* **A suggestion holds the request's database transaction while the provider answers,** for up to `AI_TIMEOUT_MS` (60 s by default). This is acceptable for an occasional, staff-triggered action. A job would be needed if suggestions were requested in bulk.
* **A hosted provider receives the coded facts of an employment** (duty and qualification codes, months of experience), never personal details. Pointing `AI_BASE_URL` at a local server keeps even those on AwardWise infrastructure.
* Real MAPD fixtures can now bring the MA000001 verification cases (ADR-0024) into CI.
