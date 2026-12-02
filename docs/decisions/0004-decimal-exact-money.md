# ADR-0004: Money is decimal-exact end to end

**Status:** Accepted (Milestone 001; the arithmetic choice was made in Milestone 006: ADR-0016)

## Context
Authoritative pay calculations must never use binary floating point.

## Decision
* Database: `numeric` for all rates and amounts.
* Driver: `pg` returns `numeric` as strings by default. We never register a float type parser for NUMERIC (OID 1700). An integration test asserts that `0.1 + 0.2` comes back as `'0.3'`.
* JSON APIs carry money as decimal strings (`"28.1200"`), never numbers.
* The rules engine (Milestone 006) will use a decimal library or scaled-BigInt arithmetic with explicit rounding modes. That choice, and the rounding rules (per instrument where specified), will be recorded in a new ADR.

## Consequences
* Frontends format the strings; they never do arithmetic on them.
* Any `Number(...)` on a money value is a defect.
