/**
 * Employee records and employments (employer-maintained).
 *
 * Changes are never silent: every insert/update is captured with before and
 * after values in audit.row_changes by a database trigger.
 */
import { NotFoundError } from '#platform/errors.js';
import { updateRow } from '#organisations/service.js';

export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'casual'];
export const ENGAGEMENTS = ['ongoing', 'fixed_term', 'apprenticeship', 'traineeship'];

const EMPLOYEE_COLUMNS = {
  employeeNumber: 'employee_number', givenName: 'given_name', familyName: 'family_name',
  preferredName: 'preferred_name', contactEmail: 'contact_email', status: 'status',
};

const EMPLOYMENT_COLUMNS = {
  workplaceId: 'workplace_id', positionTitle: 'position_title', employmentType: 'employment_type',
  engagement: 'engagement', startDate: 'start_date', endDate: 'end_date',
};

export function toEmployeeDto(row) {
  return {
    id: row.id,
    employeeNumber: row.employee_number,
    givenName: row.given_name,
    familyName: row.family_name,
    preferredName: row.preferred_name,
    contactEmail: row.contact_email,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toEmploymentDto(row) {
  return {
    id: row.id,
    employeeId: row.employee_record_id,
    workplaceId: row.workplace_id,
    positionTitle: row.position_title,
    employmentType: row.employment_type,
    engagement: row.engagement,
    startDate: row.start_date,
    endDate: row.end_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Escape LIKE wildcards in user-supplied search text. */
export function escapeLike(text) {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Keyset-paginated employee list ordered by (family_name, given_name, id).
 * Fetches limit + 1 rows so the caller can detect a next page.
 */
export async function listEmployees(client, organisationId, { limit, cursor, status, q }) {
  const params = [organisationId];
  const where = ['organisation_id = $1'];
  if (status) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const p = `$${params.length}`;
    where.push(`(given_name ILIKE ${p} OR family_name ILIKE ${p} OR preferred_name ILIKE ${p} OR employee_number ILIKE ${p})`);
  }
  if (cursor) {
    params.push(cursor.f, cursor.g, cursor.i);
    const n = params.length;
    where.push(`(family_name, given_name, id) > ($${n - 2}, $${n - 1}, $${n}::uuid)`);
  }
  params.push(limit + 1);
  const { rows } = await client.query(
    `SELECT * FROM workforce.employee_records WHERE ${where.join(' AND ')}
      ORDER BY family_name, given_name, id LIMIT $${params.length}`,
    params,
  );
  return rows;
}

export const employeeCursor = (row) => ({ f: row.family_name, g: row.given_name, i: row.id });

export async function createEmployee(client, organisationId, input) {
  const cols = Object.keys(input).filter((k) => EMPLOYEE_COLUMNS[k] && input[k] !== undefined);
  const { rows } = await client.query(
    `INSERT INTO workforce.employee_records (organisation_id, created_by, ${cols.map((k) => EMPLOYEE_COLUMNS[k]).join(', ')})
     VALUES ($1, app.current_user_id(), ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
    [organisationId, ...cols.map((k) => input[k])],
  );
  return rows[0];
}

export async function getEmployee(client, organisationId, employeeId) {
  const { rows } = await client.query('SELECT * FROM workforce.employee_records WHERE organisation_id = $1 AND id = $2', [organisationId, employeeId]);
  return rows[0] ?? null;
}

export async function updateEmployee(client, organisationId, employeeId, changes) {
  const row = await updateRow(client, 'workforce.employee_records', EMPLOYEE_COLUMNS, changes, 'organisation_id = $1 AND id = $2', [organisationId, employeeId]);
  if (!row) throw new NotFoundError();
  return row;
}

export async function listEmployments(client, organisationId, employeeId) {
  const { rows } = await client.query(
    'SELECT * FROM workforce.employments WHERE organisation_id = $1 AND employee_record_id = $2 ORDER BY start_date DESC, id',
    [organisationId, employeeId],
  );
  return rows;
}

const EMPLOYMENT_RETURNING = '*';

export async function createEmployment(client, organisationId, employeeId, input) {
  const cols = Object.keys(input).filter((k) => EMPLOYMENT_COLUMNS[k] && input[k] !== undefined);
  const { rows } = await client.query(
    `INSERT INTO workforce.employments (organisation_id, employee_record_id, created_by, ${cols.map((k) => EMPLOYMENT_COLUMNS[k]).join(', ')})
     VALUES ($1, $2, app.current_user_id(), ${cols.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING ${EMPLOYMENT_RETURNING}`,
    [organisationId, employeeId, ...cols.map((k) => input[k])],
  );
  return rows[0];
}

export async function updateEmployment(client, organisationId, employeeId, employmentId, changes) {
  const fields = Object.keys(changes).filter((k) => changes[k] !== undefined && EMPLOYMENT_COLUMNS[k]);
  const params = [organisationId, employeeId, employmentId, ...fields.map((k) => changes[k])];
  const sets = fields.map((k, i) => `${EMPLOYMENT_COLUMNS[k]} = $${i + 4}`);
  const { rows } = await client.query(
    `UPDATE workforce.employments SET ${sets.join(', ')}
      WHERE organisation_id = $1 AND employee_record_id = $2 AND id = $3 RETURNING ${EMPLOYMENT_RETURNING}`,
    params,
  );
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}
