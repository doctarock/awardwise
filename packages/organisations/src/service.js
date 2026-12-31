/**
 * Organisations, memberships and workplaces.
 *
 * Every function runs inside a transaction whose RLS context has been set by
 * the API. Queries still filter by organisation_id explicitly: RLS is the
 * safety net, not the only filter.
 */
import { ConflictError, ForbiddenError, NotFoundError } from '#platform/errors.js';

// ---------------------------------------------------------------- organisations

export function toOrganisationDto(row) {
  return {
    id: row.id,
    legalName: row.legal_name,
    tradingName: row.trading_name,
    abn: row.abn,
    status: row.status,
    closedAt: row.closed_at ?? null,
    deleteAfter: row.delete_after ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.role_key ? { myRole: row.role_key } : {}),
  };
}

/** Organisations where the current user holds an active membership. */
export async function listMyOrganisations(client) {
  const { rows } = await client.query(
    `SELECT o.*, m.role_key
       FROM tenancy.organisations o
       JOIN tenancy.memberships m ON m.organisation_id = o.id
      WHERE m.user_id = app.current_user_id() AND m.status = 'active'
      ORDER BY o.legal_name, o.id`,
  );
  return rows;
}

export async function createOrganisation(client, { legalName, tradingName, abn }) {
  const { rows } = await client.query('SELECT tenancy.create_organisation($1, $2, $3) AS id', [legalName, tradingName ?? null, abn ?? null]);
  return getOrganisation(client, rows[0].id);
}

export async function getOrganisation(client, organisationId) {
  const { rows } = await client.query('SELECT * FROM tenancy.organisations WHERE id = $1', [organisationId]);
  return rows[0] ?? null;
}

export async function updateOrganisation(client, organisationId, changes) {
  const map = { legalName: 'legal_name', tradingName: 'trading_name', abn: 'abn' };
  const row = await updateRow(client, 'tenancy.organisations', map, changes, 'id = $1', [organisationId]);
  if (!row) throw new NotFoundError();
  return row;
}

// ---------------------------------------------------------------- memberships

export function toMemberDto(row) {
  return {
    id: row.id,
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    accountClosed: row.account_closed,
    role: row.role_key,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The given user's membership in the organisation in context (any status), or null. */
export async function getMembership(client, organisationId, userId) {
  const { rows } = await client.query(
    'SELECT id, organisation_id, user_id, role_key, status FROM tenancy.memberships WHERE organisation_id = $1 AND user_id = $2',
    [organisationId, userId],
  );
  return rows[0] ?? null;
}

const MEMBER_SELECT = `
  SELECT m.id, m.user_id, m.role_key, m.status, m.created_at, m.updated_at, CASE WHEN u.status = 'closed' THEN NULL ELSE u.email END AS email, u.display_name, u.status = 'closed' AS account_closed
    FROM tenancy.memberships m
    JOIN identity.users u ON u.id = m.user_id`;

export async function listMembers(client, organisationId) {
  const { rows } = await client.query(`${MEMBER_SELECT} WHERE m.organisation_id = $1 ORDER BY u.display_name, m.id`, [organisationId]);
  return rows;
}

async function getMember(client, organisationId, membershipId) {
  const { rows } = await client.query(`${MEMBER_SELECT} WHERE m.organisation_id = $1 AND m.id = $2`, [organisationId, membershipId]);
  return rows[0] ?? null;
}

async function activeOwnerCount(client, organisationId) {
  const { rows } = await client.query(
    "SELECT count(*)::int AS n FROM tenancy.memberships WHERE organisation_id = $1 AND role_key = 'owner' AND status = 'active'",
    [organisationId],
  );
  return rows[0].n;
}

/**
 * Add an existing AwardWise user as a member. Only owners may grant the owner role.
 * (Invitations for people without an account arrive in Milestone 007.)
 */
export async function addMember(client, organisationId, { email, role }, actor) {
  if (role === 'owner' && actor.role_key !== 'owner') throw new ForbiddenError('Only an owner can grant the owner role.');
  const { rows } = await client.query('SELECT identity.find_user_id_by_email($1) AS id', [email]);
  const userId = rows[0]?.id;
  if (!userId) throw new NotFoundError('No active AwardWise account uses that email address.');

  const existing = await getMembership(client, organisationId, userId);
  if (existing && existing.status !== 'removed') throw new ConflictError('That person is already a member of this organisation.');
  let membershipId;
  if (existing) {
    await client.query("UPDATE tenancy.memberships SET role_key = $2, status = 'active' WHERE id = $1", [existing.id, role]);
    membershipId = existing.id;
  } else {
    const ins = await client.query(
      'INSERT INTO tenancy.memberships (organisation_id, user_id, role_key, added_by) VALUES ($1, $2, $3, app.current_user_id()) RETURNING id',
      [organisationId, userId, role],
    );
    membershipId = ins.rows[0].id;
  }
  return getMember(client, organisationId, membershipId);
}

/**
 * Change a member's role or status, enforcing:
 *  - only owners may change an owner's membership or grant the owner role;
 *  - the last active owner cannot be demoted, suspended or removed.
 */
export async function updateMember(client, organisationId, membershipId, { role, status }, actor) {
  const target = await getMember(client, organisationId, membershipId);
  if (!target) throw new NotFoundError();
  if (target.account_closed) throw new ConflictError('This person has closed their AwardWise account.');
  const touchesOwner = target.role_key === 'owner' || role === 'owner';
  if (touchesOwner && actor.role_key !== 'owner') {
    throw new ForbiddenError('Only an owner can change an owner\'s membership or grant the owner role.');
  }
  const losesOwner = target.role_key === 'owner' && target.status === 'active' && ((role && role !== 'owner') || (status && status !== 'active'));
  if (losesOwner) {
    // Lock owner memberships so two concurrent demotions can't both pass the check.
    await client.query("SELECT id FROM tenancy.memberships WHERE organisation_id = $1 AND role_key = 'owner' FOR UPDATE", [organisationId]);
    if ((await activeOwnerCount(client, organisationId)) <= 1) {
      throw new ConflictError('An organisation must keep at least one active owner.');
    }
  }
  await updateRow(client, 'tenancy.memberships', { role: 'role_key', status: 'status' }, { role, status }, 'organisation_id = $1 AND id = $2', [organisationId, membershipId]);
  return getMember(client, organisationId, membershipId);
}

// ---------------------------------------------------------------- workplaces

export const AUSTRALIAN_STATES = ['ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA'];
export const AUSTRALIAN_TIMEZONES = [
  'Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Adelaide',
  'Australia/Darwin', 'Australia/Perth', 'Australia/Hobart', 'Australia/Lord_Howe',
  'Australia/Broken_Hill', 'Australia/Eucla', 'Australia/Lindeman',
  'Indian/Christmas', 'Indian/Cocos', 'Pacific/Norfolk',
];
/** Default timezone per state when none is supplied (most populous zone). */
export const DEFAULT_TIMEZONE = {
  ACT: 'Australia/Sydney', NSW: 'Australia/Sydney', NT: 'Australia/Darwin', QLD: 'Australia/Brisbane',
  SA: 'Australia/Adelaide', TAS: 'Australia/Hobart', VIC: 'Australia/Melbourne', WA: 'Australia/Perth',
};

const WORKPLACE_COLUMNS = {
  name: 'name', addressLine1: 'address_line1', addressLine2: 'address_line2', suburb: 'suburb',
  state: 'state', postcode: 'postcode', timezone: 'timezone', status: 'status',
};

export function toWorkplaceDto(row) {
  return {
    id: row.id,
    name: row.name,
    addressLine1: row.address_line1,
    addressLine2: row.address_line2,
    suburb: row.suburb,
    state: row.state,
    postcode: row.postcode,
    timezone: row.timezone,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listWorkplaces(client, organisationId, { status } = {}) {
  const params = [organisationId];
  let where = 'organisation_id = $1';
  if (status) {
    params.push(status);
    where += ' AND status = $2';
  }
  const { rows } = await client.query(`SELECT * FROM tenancy.workplaces WHERE ${where} ORDER BY name, id`, params);
  return rows;
}

export async function createWorkplace(client, organisationId, input) {
  const values = { ...input, timezone: input.timezone ?? DEFAULT_TIMEZONE[input.state] };
  const cols = Object.keys(values).filter((k) => WORKPLACE_COLUMNS[k] && values[k] !== undefined);
  const { rows } = await client.query(
    `INSERT INTO tenancy.workplaces (organisation_id, ${cols.map((k) => WORKPLACE_COLUMNS[k]).join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
    [organisationId, ...cols.map((k) => values[k])],
  );
  return rows[0];
}

export async function getWorkplace(client, organisationId, workplaceId) {
  const { rows } = await client.query('SELECT * FROM tenancy.workplaces WHERE organisation_id = $1 AND id = $2', [organisationId, workplaceId]);
  return rows[0] ?? null;
}

export async function updateWorkplace(client, organisationId, workplaceId, changes) {
  const row = await updateRow(client, 'tenancy.workplaces', WORKPLACE_COLUMNS, changes, 'organisation_id = $1 AND id = $2', [organisationId, workplaceId]);
  if (!row) throw new NotFoundError();
  return row;
}

// ---------------------------------------------------------------- helpers

/**
 * UPDATE only the provided fields. `columnMap` is a fixed allow-list mapping
 * API field names to column names, so no caller-controlled identifiers reach SQL.
 */
export async function updateRow(client, table, columnMap, changes, where, whereParams) {
  const fields = Object.keys(changes).filter((k) => changes[k] !== undefined && Object.hasOwn(columnMap, k));
  if (fields.length === 0) {
    const { rows } = await client.query(`SELECT * FROM ${table} WHERE ${where}`, whereParams);
    return rows[0] ?? null;
  }
  const sets = fields.map((k, i) => `${columnMap[k]} = $${whereParams.length + i + 1}`);
  const { rows } = await client.query(
    `UPDATE ${table} SET ${sets.join(', ')} WHERE ${where} RETURNING *`,
    [...whereParams, ...fields.map((k) => changes[k])],
  );
  return rows[0] ?? null;
}
