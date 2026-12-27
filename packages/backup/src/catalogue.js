/**
 * What a database holds, described so that two databases can be compared:
 * every table's rows, and every rule that protects them (row security,
 * policies, triggers, constraints, functions, owners and privileges).
 *
 * The main owner is written as "owner", since a restored database may belong
 * to a role with another name.
 */

const OWN_SCHEMAS = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'";
const notExtension = (catalogue, alias) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalogue}'::regclass AND d.objid = ${alias}.oid AND d.deptype = 'e')`;
const MAIN = "main AS (SELECT relowner AS oid FROM pg_class WHERE oid = 'platform.schema_migrations'::regclass)";
const role = (oid) => `CASE WHEN ${oid} = 0 THEN 'PUBLIC' WHEN ${oid} = (SELECT oid FROM main) THEN 'owner' ELSE pg_get_userbyid(${oid})::text END`;
// Who may do what. A missing list means PostgreSQL's defaults, so spell those out.
const acl = (list, kind, owner) =>
  `(SELECT coalesce(string_agg(${role('a.grantee')} || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END, ',' ORDER BY ${role('a.grantee')}, a.privilege_type), 'nobody')
      FROM aclexplode(coalesce(${list}, acldefault('${kind}', ${owner}))) a)`;

const RULES = `
WITH ${MAIN}
SELECT 'schema' AS kind, n.nspname::text AS name, ${acl('n.nspacl', 'n', 'n.nspowner')} AS detail
  FROM pg_namespace n WHERE ${OWN_SCHEMAS} AND n.nspname <> 'public'
UNION ALL
SELECT 'relation', c.oid::regclass::text, concat_ws(' ', c.relkind, ${role('c.relowner')}, 'rls=' || c.relrowsecurity, 'force=' || c.relforcerowsecurity,
       ${acl('c.relacl', 'r', 'c.relowner')}, CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END, c.reloptions::text)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE ${OWN_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm') AND ${notExtension('pg_class', 'c')}
UNION ALL
SELECT 'sequence', c.oid::regclass::text, ${acl('c.relacl', 's', 'c.relowner')}
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${OWN_SCHEMAS} AND c.relkind = 'S'
UNION ALL
SELECT 'column', c.oid::regclass || '.' || a.attname, concat_ws(' ', format_type(a.atttypid, a.atttypmod), 'notnull=' || a.attnotnull, a.attidentity, a.attgenerated,
       pg_get_expr(ad.adbin, ad.adrelid), CASE WHEN a.attacl IS NOT NULL THEN ${acl('a.attacl', 'c', 'c.relowner')} END)
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
 WHERE ${OWN_SCHEMAS} AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL
SELECT 'constraint', k.conrelid::regclass || '.' || k.conname, pg_get_constraintdef(k.oid) || ' validated=' || k.convalidated
  FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE ${OWN_SCHEMAS} AND k.conrelid <> 0
UNION ALL
SELECT 'index', i.indexrelid::regclass::text, pg_get_indexdef(i.indexrelid) || ' valid=' || i.indisvalid
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${OWN_SCHEMAS}
UNION ALL
SELECT 'trigger', t.tgrelid::regclass || '.' || t.tgname, pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${OWN_SCHEMAS} AND NOT t.tgisinternal
UNION ALL
SELECT 'policy', p.polrelid::regclass || '.' || p.polname, concat_ws(' ', p.polcmd, 'permissive=' || p.polpermissive,
       (SELECT string_agg(${role('r')}, ',' ORDER BY ${role('r')}) FROM unnest(p.polroles) r),
       'using ' || pg_get_expr(p.polqual, p.polrelid), 'check ' || pg_get_expr(p.polwithcheck, p.polrelid))
  FROM pg_policy p
UNION ALL
SELECT 'function', p.oid::regprocedure::text, concat_ws(' ', ${role('p.proowner')}, ${acl('p.proacl', 'f', 'p.proowner')}, md5(pg_get_functiondef(p.oid)))
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${OWN_SCHEMAS} AND p.prokind IN ('f', 'p') AND ${notExtension('pg_proc', 'p')}
UNION ALL
SELECT 'extension', extname::text, '' FROM pg_extension`;

/** Every rule, as { "<kind> <name>": detail }. */
export async function readRules(client) {
  const { rows } = await client.query(RULES);
  return Object.fromEntries(rows.map((r) => [`${r.kind} ${r.name}`, r.detail]).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** What differs between two results of readRules, in words. */
export function compareRules(expected, actual) {
  const out = [];
  for (const name of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (!Object.hasOwn(actual, name)) out.push(`${name} is missing`);
    else if (!Object.hasOwn(expected, name)) out.push(`${name} was not expected`);
    else if (expected[name] !== actual[name]) out.push(`${name} differs`);
  }
  return out;
}

const ownTables = (extra = '') =>
  `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OWN_SCHEMAS} AND c.relkind = 'r' AND ${notExtension('pg_class', 'c')} ${extra} ORDER BY 1`;

/** Row count and an order-independent digest of every table. Must run inside a transaction. */
export async function readContents(client) {
  // How values read as text must not depend on the session.
  await client.query(
    `SELECT set_config('timezone', 'UTC', true), set_config('datestyle', 'ISO, YMD', true), set_config('intervalstyle', 'postgres', true),
            set_config('bytea_output', 'hex', true), set_config('extra_float_digits', '1', true)`,
  );
  const { rows } = await client.query(ownTables());
  const tables = {};
  for (const { name } of rows) {
    const { rows: [r] } = await client.query(`SELECT count(*)::text AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS digest FROM ${name} t`);
    tables[name] = { rows: Number(r.n), digest: r.digest };
  }
  return tables;
}

export async function readSequences(client) {
  const { rows } = await client.query(
    `SELECT format('%I.%I', schemaname, sequencename) AS name, coalesce(last_value, 0)::text AS value FROM pg_sequences ORDER BY 1`,
  );
  return Object.fromEntries(rows.map((r) => [r.name, r.value]));
}

/**
 * Stored files the database refers to. Any table with a storage_key column is
 * included, so a new one needs no change here. The hash is of the object as
 * stored: stored_sha256 where a table has one (encrypted files, ADR-0034),
 * otherwise sha256.
 */
export async function readFileReferences(client) {
  const { rows: tables } = await client.query(ownTables(
    "AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'storage_key' AND NOT a.attisdropped)",
  ));
  const files = new Map();
  for (const { name } of tables) {
    const { rows } = await client.query(`SELECT storage_key, coalesce(to_jsonb(t) ->> 'stored_sha256', sha256) AS sha256 FROM ${name} t`);
    for (const r of rows) files.set(r.storage_key, { key: r.storage_key, sha256: r.sha256 });
  }
  return [...files.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
}

/**
 * Roles other than the main owner that the rules name, which of them belong
 * to which, and the functions they own.
 */
export async function readRoles(client) {
  const { rows: [r] } = await client.query(`
    WITH ${MAIN},
    named AS (
      SELECT a.grantee AS oid FROM pg_namespace n, aclexplode(n.nspacl) a WHERE ${OWN_SCHEMAS} AND n.nspname <> 'public'
      UNION SELECT a.grantee FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a WHERE ${OWN_SCHEMAS}
      UNION SELECT a.grantee FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, aclexplode(p.proacl) a WHERE ${OWN_SCHEMAS}
      UNION SELECT p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${OWN_SCHEMAS} AND ${notExtension('pg_proc', 'p')}),
    roles AS (SELECT r.oid, r.rolname::text AS name, r.rolcanlogin AS login FROM named JOIN pg_roles r ON r.oid = named.oid WHERE r.oid NOT IN (SELECT oid FROM main))
    SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('name', name, 'login', login) ORDER BY name), '[]') FROM roles) AS roles,
           (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('role', a.name, 'member', b.name, 'inherit', m.inherit_option, 'set', m.set_option)), '[]')
              FROM pg_auth_members m JOIN roles a ON a.oid = m.roleid JOIN roles b ON b.oid = m.member) AS memberships,
           (SELECT coalesce(jsonb_agg(jsonb_build_object('schema', n.nspname, 'signature', p.oid::regprocedure::text, 'role', o.name) ORDER BY p.oid::regprocedure::text), '[]')
              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN roles o ON o.oid = p.proowner
             WHERE ${OWN_SCHEMAS} AND ${notExtension('pg_proc', 'p')}) AS handovers`);
  return r;
}
