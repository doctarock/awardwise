/**
 * Where the tests find pg_dump and pg_restore: as configured, or on the PATH,
 * or in the container that `npm run db:up` starts.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function pgToolsEnv() {
  const { PG_TOOLS_PATH, PG_TOOLS_CONTAINER } = process.env;
  if (PG_TOOLS_PATH || PG_TOOLS_CONTAINER) return { PG_TOOLS_PATH, PG_TOOLS_CONTAINER };
  if (await run('pg_dump', ['--version']).then(() => true, () => false)) return {};
  const container = await run('docker', ['compose', 'ps', '-q', 'postgres']).then((r) => r.stdout.trim(), () => '');
  if (!container) throw new Error('Backup tests need pg_dump: install the PostgreSQL 16 client tools, set PG_TOOLS_PATH, or run `npm run db:up`.');
  return { PG_TOOLS_CONTAINER: container };
}
