# ADR-0005: Node subpath imports instead of npm workspaces

**Status:** Accepted (Milestone 001)

## Context
The suggested layout has `apps/*` and `packages/*`. npm workspaces would need a `package.json` per package, symlinked `node_modules`, and versioning ceremony for code that is always deployed together.

## Decision
A single root `package.json` with `"imports": { "#platform/*": "./packages/platform/src/*" }`. Each new domain package adds one mapping (e.g. `#knowledgebase/*`). Dependencies are declared once, at the root.

## Consequences
* No tooling or build step: it works in Node, the test runner and Docker.
* Package boundaries are enforced by convention and review, not by the package manager. If that proves insufficient, an import-boundary check can be added to `npm run check`.
