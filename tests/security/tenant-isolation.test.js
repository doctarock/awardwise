/**
 * Tenant isolation and privilege tests against a real PostgreSQL.
 *
 * Tenant tables are discovered from the catalogue (any table with an
 * organisation_id column), so new tables are covered automatically — and a
 * new table without fixtures fails the "fixtures cover every tenant table"
 * check rather than passing vacuously.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

const DOMAIN_SCHEMAS = ['app', 'identity', 'tenancy', 'workforce', 'audit', 'kb', 'ingest', 'notify', 'personal', 'classification', 'investigation', 'compliance', 'progression', 'payroll'];

/** Tables where the app role may DELETE, with the reason. Changing this list needs review. */
const DELETE_ALLOWED = {
  'identity.auth_throttle': 'throttle counters are reset on successful login',
  'identity.mfa_factors': 'turning two-step verification off or closing the account; own row only (RLS)',
  'identity.mfa_recovery_codes': 'replacing recovery codes, turning two-step off, closing the account; own rows only (RLS)',
  'kb.classifications': 'draft content replacement; trigger blocks deletes outside drafts',
  'kb.clauses': 'draft content replacement; trigger blocks deletes outside drafts',
  'kb.cross_references': 'draft content replacement; trigger blocks deletes outside drafts',
  'kb.definitions': 'draft content replacement; trigger blocks deletes outside drafts',
  'kb.pay_components': 'draft content replacement; trigger blocks deletes outside drafts',
  'payroll.oauth_states': 'a provider sign-in state is used by deleting it, and withdrawn on disconnect; own rows only (RLS), ADR-0037',
  'payroll.provider_tokens': 'disconnecting deletes a connection\'s provider tokens at once, ADR-0037',
};

/** Tables deliberately without RLS, with the reason. Changing this list needs review. */
const RLS_EXEMPT = {
  'identity.auth_throttle': 'hashed throttle counters; no personal or tenant data',
  'tenancy.permissions': 'global read-only catalogue',
  'tenancy.roles': 'global read-only catalogue',
  'tenancy.role_permissions': 'global read-only catalogue',
};

/** The complete set of functions allowed to bypass RLS. Changing this list needs review. */
const SECURITY_DEFINER_ALLOWLIST = [
  'app.current_organisation_id',
  'audit.capture_row_change',
  'identity.account_closure_organisations',
  'identity.account_name_is_kept',
  'identity.close_account',
  'identity.complete_registration', // ADR-0036: the registration link creates the account
  'identity.current_password_hash',
  'identity.find_user_id_by_email',
  'identity.get_login_candidate',
  'identity.reset_password',
  'identity.resolve_session',
  'identity.verify_email',
  'kb.auto_publish',
  'kb.publish_generated_rule_set',
  'platform.apply_retention',
  'tenancy.apply_record_retention', // ADR-0035: closed organisations and records past 7 years
  'tenancy.close_organisation',
  'tenancy.create_organisation',
  'tenancy.reopen_organisation',
  'workforce.accept_invitation',
];

let app;
let owner;
let tenantTables; // [{ name, orgColumn }]

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
  const { rows } = await owner.query(
    `SELECT table_schema || '.' || table_name AS name
       FROM information_schema.columns
      WHERE column_name = 'organisation_id' AND table_schema = ANY($1)
      ORDER BY 1`,
    [DOMAIN_SCHEMAS],
  );
  tenantTables = [{ name: 'tenancy.organisations', orgColumn: 'id' }, ...rows.map((r) => ({ name: r.name, orgColumn: 'organisation_id' }))];
});

after(async () => {
  await app.end();
  await owner.end();
});

async function countRows(ctx, table, where = 'true', params = []) {
  return asContext(app, ctx, async (c) => Number((await c.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params)).rows[0].n));
}

describe('catalogue invariants', () => {
  test('tenant tables were discovered', () => {
    const names = tenantTables.map((t) => t.name);
    for (const expected of ['tenancy.organisations', 'tenancy.memberships', 'tenancy.workplaces', 'workforce.employee_records', 'workforce.employments', 'audit.events', 'audit.row_changes']) {
      assert.ok(names.includes(expected), expected);
    }
  });

  test('every schema is either checked here or a reviewed exemption', async () => {
    // platform: jobs, outbox, migrations and monitoring; no tenant data, read only by staff routes.
    const NOT_DOMAIN = ['platform', 'public'];
    const { rows } = await owner.query(
      "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' ORDER BY 1",
    );
    const unlisted = rows.map((r) => r.nspname).filter((n) => !DOMAIN_SCHEMAS.includes(n) && !NOT_DOMAIN.includes(n));
    assert.deepEqual(unlisted, [], `schemas not covered by these checks: ${unlisted.join(', ')}`);
  });

  test('every table in the domain schemas has RLS enabled, except the reviewed exemptions', async () => {
    const { rows } = await owner.query(
      `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS rls
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1)`,
      [DOMAIN_SCHEMAS],
    );
    const missing = rows.filter((r) => !r.rls && !RLS_EXEMPT[r.name]).map((r) => r.name);
    assert.deepEqual(missing, [], `tables without RLS: ${missing.join(', ')}`);
    const staleExemptions = Object.keys(RLS_EXEMPT).filter((name) => !rows.some((r) => r.name === name));
    assert.deepEqual(staleExemptions, []);
  });

  test('every tenant table has a policy keyed on the verified organisation context', async () => {
    for (const { name } of tenantTables) {
      const [schema, table] = name.split('.');
      const { rows } = await owner.query(
        "SELECT qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2 AND 'awardwise_app' = ANY(roles)",
        [schema, table],
      );
      assert.ok(rows.length > 0, `${name} has no policy for awardwise_app`);
      assert.ok(rows.some((r) => `${r.qual} ${r.with_check}`.includes('current_organisation_id')), `${name} has no organisation-context policy`);
    }
  });

  test('mutable tenant tables have UNIQUE (organisation_id, id) for composite foreign keys', async () => {
    const mutable = tenantTables.filter((t) => t.orgColumn === 'organisation_id' && !t.name.startsWith('audit.'));
    for (const { name } of mutable) {
      const { rows } = await owner.query(
        `SELECT 1 FROM pg_constraint
          WHERE conrelid = $1::regclass AND contype IN ('u', 'p')
            AND (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute WHERE attrelid = conrelid AND attnum = ANY(conkey)) = ARRAY['id', 'organisation_id']`,
        [name],
      );
      assert.equal(rows.length, 1, `${name} lacks UNIQUE (organisation_id, id)`);
    }
  });

  test('foreign keys between tenant tables are composite and include organisation_id', async () => {
    const { rows } = await owner.query(
      `SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent,
              (SELECT array_agg(attname::text) FROM pg_attribute WHERE attrelid = conrelid AND attnum = ANY(conkey)) AS cols
         FROM pg_constraint WHERE contype = 'f'`,
    );
    const tenantNames = new Set(tenantTables.filter((t) => t.orgColumn === 'organisation_id').map((t) => t.name));
    const offenders = rows.filter((r) => tenantNames.has(r.child) && tenantNames.has(r.parent) && !r.cols.includes('organisation_id'));
    assert.deepEqual(offenders, []);
  });

  test('SECURITY DEFINER functions match the reviewed allow-list and pin search_path', async () => {
    const { rows } = await owner.query(
      `SELECT n.nspname || '.' || p.proname AS name, p.proconfig
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY 1`,
    );
    assert.deepEqual(rows.map((r) => r.name), SECURITY_DEFINER_ALLOWLIST);
    for (const r of rows) {
      assert.ok(r.proconfig?.some((c) => c.startsWith('search_path=')), `${r.name} must SET search_path`);
    }
  });

  test('the application role has DELETE privilege only where reviewed', async () => {
    const { rows } = await owner.query(
      `SELECT table_schema || '.' || table_name AS name FROM information_schema.role_table_grants
        WHERE grantee = 'awardwise_app' AND privilege_type IN ('DELETE', 'TRUNCATE') AND table_schema = ANY($1)`,
      [DOMAIN_SCHEMAS],
    );
    assert.deepEqual([...new Set(rows.map((r) => r.name))].sort(), Object.keys(DELETE_ALLOWED).sort());
  });

  test('nothing in the domain schemas is granted to PUBLIC', async () => {
    const { rows } = await owner.query(
      "SELECT table_schema, table_name FROM information_schema.role_table_grants WHERE grantee = 'PUBLIC' AND table_schema = ANY($1)",
      [DOMAIN_SCHEMAS],
    );
    assert.deepEqual(rows, []);
    const fns = await owner.query(
      `SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY($1) AND has_function_privilege('public', p.oid, 'EXECUTE')`,
      [DOMAIN_SCHEMAS],
    );
    assert.deepEqual(fns.rows, []);
  });
});

describe('row visibility', () => {
  test('fixtures cover every tenant table in both tenants (no vacuous passes)', async () => {
    for (const { name, orgColumn } of tenantTables) {
      for (const org of [IDS.orgA, IDS.orgB]) {
        const { rows } = await owner.query(`SELECT count(*)::int AS n FROM ${name} WHERE ${orgColumn} = $1`, [org]);
        assert.ok(rows[0].n > 0, `${name} has no fixture rows for ${org}; add them to tests/helpers/fixtures.js`);
      }
    }
  });

  test('a member sees their own tenant and never the other tenant', async () => {
    for (const { name, orgColumn } of tenantTables) {
      assert.ok((await countRows({ userId: IDS.userA, orgId: IDS.orgA }, name, `${orgColumn} = $1`, [IDS.orgA])) > 0, `${name}: own rows visible`);
      assert.equal(await countRows({ userId: IDS.userA, orgId: IDS.orgA }, name, `${orgColumn} = $1`, [IDS.orgB]), 0, `${name}: other tenant hidden`);
    }
  });

  test('no context means no rows (fail closed)', async () => {
    for (const { name } of tenantTables) assert.equal(await countRows({}, name), 0, name);
    assert.equal(await countRows({}, 'identity.users'), 0);
    assert.equal(await countRows({}, 'identity.sessions'), 0);
  });

  test('claiming an organisation you are not a member of yields nothing', async () => {
    for (const { name, orgColumn } of tenantTables) {
      assert.equal(await countRows({ userId: IDS.userA, orgId: IDS.orgB }, name, `${orgColumn} = $1`, [IDS.orgB]), 0, name);
      assert.equal(await countRows({ userId: IDS.userOutsider, orgId: IDS.orgA }, name, `${orgColumn} = $1`, [IDS.orgA]), 0, name);
    }
  });

  test('a suspended member loses tenant access but can still see their own membership row', async () => {
    const ctx = { userId: IDS.userSuspended, orgId: IDS.orgA };
    for (const { name, orgColumn } of tenantTables) {
      const n = await countRows(ctx, name, `${orgColumn} = $1`, [IDS.orgA]);
      if (name === 'tenancy.memberships') assert.equal(n, 1, 'only their own membership');
      else assert.equal(n, 0, name);
    }
  });

  test('a closed organisation is inaccessible even to its owner', async () => {
    assert.equal(await countRows({ userId: IDS.userA, orgId: IDS.orgClosed }, 'tenancy.workplaces'), 0);
    const r = await asContext(app, { userId: IDS.userA, orgId: IDS.orgClosed }, (c) => c.query('SELECT app.current_organisation_id() AS o'));
    assert.equal(r.rows[0].o, null);
  });

  test('the organisation context function re-checks membership', async () => {
    const get = (ctx) => asContext(app, ctx, async (c) => (await c.query('SELECT app.current_organisation_id() AS o')).rows[0].o);
    assert.equal(await get({ userId: IDS.userA, orgId: IDS.orgA }), IDS.orgA);
    assert.equal(await get({ userId: IDS.userA, orgId: IDS.orgB }), null);
    assert.equal(await get({ userId: IDS.userSuspended, orgId: IDS.orgA }), null);
    assert.equal(await get({ orgId: IDS.orgA }), null);
  });
});

describe('write isolation', () => {
  const expectRls = (promise) => assert.rejects(promise, { code: '42501' });

  test('cannot insert rows into another tenant', async () => {
    const ctx = { userId: IDS.userA, orgId: IDS.orgA };
    await expectRls(asContext(app, ctx, (c) => c.query("INSERT INTO tenancy.workplaces (organisation_id, name, state, timezone) VALUES ($1, 'x', 'VIC', 'Australia/Melbourne')", [IDS.orgB])));
    await expectRls(asContext(app, ctx, (c) => c.query("INSERT INTO workforce.employee_records (organisation_id, given_name, family_name) VALUES ($1, 'x', 'y')", [IDS.orgB])));
    await expectRls(asContext(app, ctx, (c) => c.query("INSERT INTO tenancy.memberships (organisation_id, user_id, role_key) VALUES ($1, $2, 'owner')", [IDS.orgB, IDS.userA])));
    await expectRls(asContext(app, ctx, (c) => c.query("INSERT INTO audit.events (organisation_id, actor_type, action) VALUES ($1, 'user', 'forged.event')", [IDS.orgB])));
  });

  test('cannot grant yourself membership of another organisation', async () => {
    await expectRls(asContext(app, { userId: IDS.userOutsider, orgId: IDS.orgA }, (c) =>
      c.query("INSERT INTO tenancy.memberships (organisation_id, user_id, role_key) VALUES ($1, $2, 'owner')", [IDS.orgA, IDS.userOutsider])));
  });

  test('updates cannot reach or move rows across tenants', async () => {
    const ctx = { userId: IDS.userA, orgId: IDS.orgA };
    const r = await asContext(app, ctx, (c) => c.query("UPDATE tenancy.workplaces SET name = 'pwned' WHERE organisation_id = $1", [IDS.orgB]));
    assert.equal(r.rowCount, 0);
    const e = await asContext(app, ctx, (c) => c.query("UPDATE workforce.employee_records SET family_name = 'pwned' WHERE id = $1", [IDS.employeeB]));
    assert.equal(e.rowCount, 0);
    const o = await asContext(app, ctx, (c) => c.query("UPDATE tenancy.organisations SET legal_name = 'pwned' WHERE id = $1", [IDS.orgB]));
    assert.equal(o.rowCount, 0);
    await expectRls(asContext(app, ctx, (c) => c.query('UPDATE tenancy.workplaces SET organisation_id = $1 WHERE id = $2', [IDS.orgB, IDS.workplaceA])));
    const { rows } = await owner.query("SELECT count(*)::int AS n FROM tenancy.workplaces WHERE name = 'pwned'");
    assert.equal(rows[0].n, 0);
  });

  test('audit records are append-only and history cannot be forged', async () => {
    const ctx = { userId: IDS.userA, orgId: IDS.orgA };
    await expectRls(asContext(app, ctx, (c) => c.query("UPDATE audit.events SET action = 'x.y'")));
    await expectRls(asContext(app, ctx, (c) => c.query('DELETE FROM audit.events')));
    await expectRls(asContext(app, ctx, (c) => c.query('DELETE FROM audit.row_changes')));
    await expectRls(asContext(app, ctx, (c) =>
      c.query("INSERT INTO audit.row_changes (organisation_id, table_name, row_id, operation) VALUES ($1, 'x', $2, 'INSERT')", [IDS.orgA, IDS.employeeA])));
  });

  test('composite foreign keys reject cross-tenant references even for the owner role', async () => {
    await assert.rejects(
      owner.query("INSERT INTO workforce.employments (organisation_id, employee_record_id, workplace_id, employment_type, start_date) VALUES ($1, $2, $3, 'casual', '2025-01-01')",
        [IDS.orgA, IDS.employeeA, IDS.workplaceB]),
      { code: '23503' },
    );
    await assert.rejects(
      owner.query("INSERT INTO workforce.employments (organisation_id, employee_record_id, employment_type, start_date) VALUES ($1, $2, 'casual', '2025-01-01')",
        [IDS.orgA, IDS.employeeB]),
      { code: '23503' },
    );
  });

  test('changes to tenant records are captured with before/after values and actor', async () => {
    await asContext(app, { userId: IDS.userA, orgId: IDS.orgA }, async (c) => {
      await c.query("SELECT set_config('app.request_id', 'req-history-test', true)");
      await c.query("UPDATE workforce.employee_records SET preferred_name = 'Syn' WHERE id = $1", [IDS.employeeA]);
    });
    const { rows } = await owner.query(
      "SELECT changed_by, request_id, changed_fields, old_data->>'preferred_name' AS old, new_data->>'preferred_name' AS new FROM audit.row_changes WHERE row_id = $1 AND operation = 'UPDATE'",
      [IDS.employeeA],
    );
    assert.deepEqual(rows, [{ changed_by: IDS.userA, request_id: 'req-history-test', changed_fields: ['preferred_name'], old: null, new: 'Syn' }]);
  });
});

describe('identity data', () => {
  test('users see themselves and fellow members of the organisation in context only', async () => {
    const ids = async (ctx) => asContext(app, ctx, async (c) => (await c.query('SELECT id FROM identity.users ORDER BY id')).rows.map((r) => r.id));
    assert.deepEqual(await ids({ userId: IDS.userA }), [IDS.userA]);
    // Fellow members, and the person who claimed one of the organisation's employee records (to decide the claim).
    assert.deepEqual(await ids({ userId: IDS.userA, orgId: IDS.orgA }), [IDS.userA, IDS.userSuspended, IDS.personA].sort());
    assert.deepEqual(await ids({ userId: IDS.userOutsider, orgId: IDS.orgA }), [IDS.userOutsider]);
  });

  test('password hashes and session token hashes are unreadable by the application role', async () => {
    await assert.rejects(asContext(app, { userId: IDS.userA }, (c) => c.query('SELECT password_hash FROM identity.users')), { code: '42501' });
    await assert.rejects(asContext(app, { userId: IDS.userA }, (c) => c.query('SELECT token_hash FROM identity.sessions')), { code: '42501' });
  });

  test('users cannot see or change other users\' sessions or profiles', async () => {
    assert.equal(await countRows({ userId: IDS.userA }, 'identity.sessions', 'user_id = $1', [IDS.userB]), 0);
    assert.equal(await countRows({ userId: IDS.userA }, 'identity.sessions'), 1);
    const r = await asContext(app, { userId: IDS.userA }, (c) => c.query("UPDATE identity.users SET display_name = 'pwned' WHERE id = $1", [IDS.userB]));
    assert.equal(r.rowCount, 0);
    const s = await asContext(app, { userId: IDS.userA }, (c) => c.query("UPDATE identity.sessions SET revoked_at = now(), revoked_reason = 'admin' WHERE user_id = $1", [IDS.userB]));
    assert.equal(s.rowCount, 0);
  });

  test('cannot create a user row for someone else', async () => {
    await assert.rejects(
      asContext(app, { userId: IDS.userA }, (c) =>
        c.query("INSERT INTO identity.users (id, email, display_name, password_hash) VALUES (gen_random_uuid(), 'x@example.test', 'x', 'scrypt$1$1$1$a$b')")),
      { code: '42501' },
    );
  });

  test('identity audit events are visible only to their actor', async () => {
    assert.equal(await countRows({ userId: IDS.userA }, 'audit.events', 'organisation_id IS NULL'), 1);
    assert.equal(await countRows({ userId: IDS.userA }, 'audit.events', 'actor_user_id = $1', [IDS.userB]), 0);
  });

  test('email lookup for adding members only works inside an organisation context', async () => {
    const find = (ctx) => asContext(app, ctx, async (c) => (await c.query("SELECT identity.find_user_id_by_email('synthetic-b@example.test') AS id")).rows[0].id);
    assert.equal(await find({ userId: IDS.userA }), null);
    assert.equal(await find({ userId: IDS.userOutsider, orgId: IDS.orgA }), null);
    assert.equal(await find({ userId: IDS.userA, orgId: IDS.orgA }), IDS.userB);
  });

  test('creating an organisation requires an authenticated user context', async () => {
    await assert.rejects(asContext(app, {}, (c) => c.query("SELECT tenancy.create_organisation('x', null, null)")), { code: '42501' });
  });
});
