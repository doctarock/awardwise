# ADR-0001: Modular monolith on `node:http`, no web framework

**Status:** Accepted (Milestone 001)

## Context
The brief asks for a deliberately simple, inspectable Node.js/JavaScript system with minimal dependencies, one deployable, and clear domain boundaries. The HTTP surface is a JSON REST API plus static files.

## Decision
* One repository, one image, three process types (api, worker, migrate).
* HTTP is served by `node:http` with a small router and pipeline in `packages/platform/src/http/`: request IDs, security headers, rate limiting, body limits, error envelope, static files.
* Domains are packages with explicit public interfaces; no cross-domain table access.

## Consequences
* No Express/Fastify dependency or plugin ecosystem to track; all behaviour is visible in-repo and covered by tests.
* We own correctness for things frameworks provide (body limits, HEAD handling, 405s, traversal-safe static serving), so each has tests.
* Cookie parsing, CSRF protection and input-schema validation will be added in-house in Milestone 002. If schema validation grows large, a JSON Schema validator (e.g. Ajv) will be considered in a new ADR.
