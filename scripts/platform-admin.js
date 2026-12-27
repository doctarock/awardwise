/**
 * Grant, revoke and list AwardWise staff (platform administrator) roles.
 *
 *   node scripts/platform-admin.js list
 *   node scripts/platform-admin.js grant <email> <kb_editor|kb_publisher|platform_admin>
 *   node scripts/platform-admin.js revoke <email>
 *   node scripts/platform-admin.js reset-second-factor <email>   (lost phone and recovery codes, ADR-0032)
 *   node scripts/platform-admin.js encrypt-stored-data            (payroll uploads and evidence files: encrypt
 *                                                                 old ones, or re-encrypt after a key change, ADR-0034)
 *
 * Deliberately NOT exposed through the API: staff roles are granted by an
 * operator with schema-owner credentials (MIGRATION_DATABASE_URL), and every
 * change is written to the audit log.
 */
import { ConfigError, loadConfig } from '#platform/config.js';
import { createPool } from '#platform/db.js';
import { PLATFORM_ROLES } from '#knowledgebase/platform-roles.js';
import { dataKeys } from '#platform/encryption.js';
import { createStorage } from '#platform/storage.js';
import { encryptStoredPayloads } from '#payroll/encrypt-stored.js';
import { encryptStoredEvidence } from '#personal/encrypt-stored.js';

const [command, email, role] = process.argv.slice(2);
const usage = () => {
  process.stderr.write('Usage: platform-admin.js list | grant <email> <role> | revoke <email> | reset-second-factor <email> | encrypt-stored-data\n');
  process.stderr.write(`Roles: ${PLATFORM_ROLES.join(', ')}\n`);
  process.exit(64);
};
if (!['list', 'grant', 'revoke', 'reset-second-factor', 'encrypt-stored-data'].includes(command)) usage();
if (!['list', 'encrypt-stored-data'].includes(command) && !email) usage();
if (command === 'grant' && !PLATFORM_ROLES.includes(role)) usage();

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

const pool = createPool({ connectionString: config.MIGRATION_DATABASE_URL, ssl: config.DATABASE_SSL, max: 1, applicationName: 'awardwise-platform-admin' });
try {
  if (command === 'encrypt-stored-data') {
    const keys = dataKeys(config);
    if (!keys) throw new Error('Set DATA_ENCRYPTION_KEY first (and DATA_ENCRYPTION_PREVIOUS_KEYS if the key was changed).');
    const r = await encryptStoredPayloads(pool, keys);
    process.stdout.write(`Payroll uploads: encrypted ${r.encrypted}, re-encrypted ${r.reencrypted} under key ${keys.current.id}. ${r.remaining} left.\n`);
    const e = await encryptStoredEvidence(pool, createStorage(config), keys);
    process.stdout.write(`Evidence files: encrypted ${e.encrypted}, re-encrypted ${e.reencrypted}. ${e.remaining} left.\n`);
    for (const key of e.leftover) process.stdout.write(`Could not delete the old copy ${key}; nothing refers to it, so remove it by hand.\n`);
    if (r.remaining === 0 && e.remaining === 0) process.stdout.write('Previous keys are no longer needed for stored data; keep them as long as backups made with them.\n');
  } else if (command === 'list') {
    const { rows } = await pool.query(
      `SELECT u.email, pa.role, pa.granted_at, pa.revoked_at
         FROM identity.platform_admins pa JOIN identity.users u ON u.id = pa.user_id ORDER BY u.email`,
    );
    for (const r of rows) process.stdout.write(`${r.email}\t${r.role}\t${r.revoked_at ? `revoked ${r.revoked_at.toISOString()}` : 'active'}\n`);
  } else {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT id FROM identity.users WHERE email = lower($1)', [email]);
      if (!rows[0]) throw new Error(`No AwardWise account uses ${email}`);
      const userId = rows[0].id;
      if (command === 'reset-second-factor') {
        // Only after checking who is asking, outside AwardWise. They are signed out everywhere.
        const r = await client.query('DELETE FROM identity.mfa_factors WHERE user_id = $1', [userId]);
        if (r.rowCount === 0) throw new Error(`${email} does not have two-step verification on`);
        await client.query('DELETE FROM identity.mfa_recovery_codes WHERE user_id = $1', [userId]);
        await client.query("UPDATE identity.sessions SET revoked_at = now(), revoked_reason = 'admin' WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
        await client.query(
          "INSERT INTO audit.events (actor_type, action, target_type, target_id, details) VALUES ('system', 'identity.second_factor_reset', 'user', $1, '{\"via\":\"cli\"}'::jsonb)",
          [userId],
        );
        await client.query('COMMIT');
        process.stdout.write(`Removed two-step verification from ${email} and signed them out. They can sign in with their password and set it up again.\n`);
      } else if (command === 'grant') {
        await client.query(
          `INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)
           ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, revoked_at = NULL, granted_at = now()`,
          [userId, role],
        );
      } else {
        const r = await client.query('UPDATE identity.platform_admins SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
        if (r.rowCount === 0) throw new Error(`${email} has no active platform role`);
      }
      if (command !== 'reset-second-factor') {
        await client.query(
          `INSERT INTO audit.events (actor_type, action, target_type, target_id, details)
           VALUES ('system', $1, 'user', $2, $3::jsonb)`,
          [`platform_admin.${command === 'grant' ? 'granted' : 'revoked'}`, userId, JSON.stringify({ role: role ?? null, via: 'cli' })],
        );
        await client.query('COMMIT');
        process.stdout.write(`${command === 'grant' ? `Granted ${role} to` : 'Revoked platform role from'} ${email}\n`);
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
