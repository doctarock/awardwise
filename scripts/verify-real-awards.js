/**
 * Check real-award calculation cases against the database's published data.
 *
 *   npm run verify:real-awards               every file in tests/real-awards
 *   npm run verify:real-awards -- MA000001   one instrument
 *
 * Each case's expected value was worked out by hand from the award text,
 * independently of the engine and of the data it uses. The cases run through
 * the same service the API uses (published version and rule set in effect),
 * in a read-only transaction. Real MAPD data is not committed (ADR-0015), so
 * this runs against a database that holds it, not in the CI suites.
 *
 * Exit code 0 when every case matches, 1 otherwise.
 */
import { readdir, readFile } from 'node:fs/promises';
import { ConfigError, loadConfig } from '#platform/config.js';
import { createPool } from '#platform/db.js';
import { CalculationRefusedError, evaluateShifts } from '#rules/service.js';

const dir = new URL('../tests/real-awards/', import.meta.url);
const only = process.argv[2];

let config;
try {
  config = loadConfig(process.env, { require: ['MIGRATION_DATABASE_URL'], optional: ['DATABASE_URL'] });
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(err.message + '\n');
    process.exit(78);
  }
  throw err;
}

const files = (await readdir(dir)).filter((f) => f.endsWith('.cases.json') && (!only || f.startsWith(`${only}.`))).sort();
if (files.length === 0) {
  process.stderr.write(`No case files${only ? ` for ${only}` : ''} in tests/real-awards.\n`);
  process.exit(64);
}

const pool = createPool({ connectionString: config.MIGRATION_DATABASE_URL, ssl: config.DATABASE_SSL, max: 1, applicationName: 'awardwise-verify-real-awards' });
let failures = 0;
let missing = 0;
try {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    for (const file of files) {
      const spec = JSON.parse(await readFile(new URL(file, dir), 'utf8'));
      const inst = (await client.query('SELECT id FROM kb.instruments WHERE code = $1', [spec.instrument])).rows[0];
      if (!inst) {
        process.stdout.write(`${spec.instrument}: not in this database; skipped.\n`);
        missing += 1;
        continue;
      }
      process.stdout.write(`${spec.instrument} (expected values from ${spec.source.url}, ${spec.source.currency})\n`);
      for (const c of spec.cases) {
        let actual;
        let result;
        try {
          result = await evaluateShifts(client, inst.id, c.input);
          actual = { outcome: 'calculated', total: result.totals.amount };
        } catch (err) {
          if (!(err instanceof CalculationRefusedError)) throw err;
          actual = { outcome: 'refused', reason: err.details.reason, message: err.message };
        }
        const e = c.expected;
        const ok = actual.outcome === e.outcome && (e.outcome === 'calculated' ? actual.total === e.total : actual.reason === e.reason);
        if (!ok) failures += 1;
        const shown = (x) => (x.outcome === 'calculated' ? x.total : `refused (${x.reason})`);
        process.stdout.write(`  ${ok ? 'ok  ' : 'FAIL'} ${c.name}: expected ${shown(e)}, got ${shown(actual)}${c.awardSays ? ` [award: ${c.awardSays}]` : ''}\n`);
        if (!ok) {
          for (const w of c.working) process.stdout.write(`         award: ${w}\n`);
          if (result) for (const l of result.lines) process.stdout.write(`         line: ${l.date} ${l.type} ${l.rule ?? ''} ${l.percentage ?? ''} ${l.amount}\n`);
          if (actual.message) process.stdout.write(`         refusal: ${actual.message}\n`);
        }
      }
      if (files.length > 1) process.stdout.write('\n');
    }
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
if (process.exitCode !== 1) {
  process.stdout.write(failures === 0 ? `All cases match${missing ? ` (${missing} instrument(s) skipped)` : ''}.\n` : `${failures} case(s) do not match.\n`);
  process.exitCode = failures === 0 ? 0 : 1;
}
