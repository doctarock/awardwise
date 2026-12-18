/**
 * Runs pg_dump and pg_restore: from the PATH, from PG_TOOLS_PATH, or inside a
 * running PostgreSQL container (PG_TOOLS_CONTAINER, for development machines
 * without the client tools). Passwords travel in the environment, never in
 * the arguments, where other users of the machine could read them.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { isLocalHost } from '#platform/config.js';

export function toolCommand(tool, args, connectionString, { config, env = process.env }) {
  const url = new URL(connectionString);
  const container = config.PG_TOOLS_CONTAINER;
  // Seen from inside its own container, a server on this machine is on the standard port.
  const inside = container && isLocalHost(url.hostname);
  const settings = {
    PGHOST: inside ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: inside ? '5432' : url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: config.DATABASE_SSL,
    PGAPPNAME: `awardwise-${tool}`,
  };
  if (config.DATABASE_SSL === 'verify-full') settings.PGSSLROOTCERT = env.PGSSLROOTCERT ?? env.NODE_EXTRA_CA_CERTS ?? 'system';
  const childEnv = { ...env, ...settings };
  if (container) {
    return { command: 'docker', args: ['exec', '-i', ...Object.keys(settings).flatMap((k) => ['-e', k]), container, tool, ...args], env: childEnv };
  }
  return { command: config.PG_TOOLS_PATH ? path.join(config.PG_TOOLS_PATH, tool) : tool, args, env: childEnv };
}

/** Error lines only: the context PostgreSQL adds can quote a row's contents. */
export function safeErrors(stderr) {
  return stderr.split(/\r?\n/).filter((l) => /\b(error|fatal):/i.test(l)).slice(0, 5).join('\n').slice(0, 2000);
}

/**
 * @param {{ config: object, read?: (stdout) => Promise<any>, write?: (stdin) => Promise<any> }} io
 *   read consumes the tool's output; write supplies its input
 */
export async function runTool(tool, args, connectionString, { config, read, write }) {
  const c = toolCommand(tool, args, connectionString, { config });
  const child = spawn(c.command, c.args, { env: c.env, stdio: [write ? 'pipe' : 'ignore', read ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-64_000); });
  const exit = new Promise((resolve) => {
    child.on('error', (error) => resolve({ error }));
    child.on('close', (code) => resolve({ code }));
  });
  const moved = await (read ? read(child.stdout) : write(child.stdin)).then((value) => ({ value }), (error) => ({ error }));
  // If the input broke off, the tool must not mistake that for its end.
  if (moved.error) child.kill();
  const ended = await exit;
  if (ended.error?.code === 'ENOENT') {
    throw new Error(`${c.command} was not found. Install the PostgreSQL 16 client tools, or set PG_TOOLS_PATH or PG_TOOLS_CONTAINER.`);
  }
  if (ended.error) throw ended.error;
  const said = safeErrors(stderr);
  if (said || ended.code) throw new Error(`${tool} failed: ${said || moved.error?.message || `exit code ${ended.code}`}`);
  if (moved.error) throw moved.error;
  return moved.value;
}
