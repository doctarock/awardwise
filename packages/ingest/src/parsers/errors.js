/** A document the parser cannot read. Deterministic: re-running gives the same result, so it is never retried. */
export class ParseError extends Error {
  /** @param {string} message @param {{ field: string|null, message: string }[]} [problems] */
  constructor(message, problems = []) {
    super(message);
    this.name = 'ParseError';
    this.problems = problems;
  }
}
