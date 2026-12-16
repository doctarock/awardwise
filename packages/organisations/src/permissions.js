/**
 * Role → permission catalogue. Loaded once from tenancy.role_permissions at
 * startup (it changes only through migrations).
 */

/** Permissions referenced by code. A test checks these all exist in the database catalogue. */
export const PERMISSIONS = Object.freeze({
  ORGANISATION_READ: 'organisation.read',
  ORGANISATION_MANAGE: 'organisation.manage',
  MEMBERS_READ: 'members.read',
  MEMBERS_MANAGE: 'members.manage',
  WORKPLACES_READ: 'workplaces.read',
  WORKPLACES_MANAGE: 'workplaces.manage',
  EMPLOYEES_READ: 'employees.read',
  EMPLOYEES_MANAGE: 'employees.manage',
  AUDIT_READ: 'audit.read',
  CLASSIFICATION_READ: 'classification.read',
  CLASSIFICATION_MANAGE: 'classification.manage',
  INVESTIGATIONS_READ: 'investigations.read',
  INVESTIGATIONS_MANAGE: 'investigations.manage',
  COMPLIANCE_READ: 'compliance.read',
  COMPLIANCE_MANAGE: 'compliance.manage',
  PAYROLL_READ: 'payroll.read',
  PAYROLL_MANAGE: 'payroll.manage',
});

export const ROLES = Object.freeze(['owner', 'admin', 'hr_manager', 'payroll_officer', 'auditor']);

/** @returns {Promise<{ has(role: string, permission: string): boolean, permissionsFor(role: string): string[], roles: string[], permissions: string[] }>} */
export async function loadPermissionCatalog(db) {
  const { rows: rp } = await db.query('SELECT role_key, permission_key FROM tenancy.role_permissions');
  const { rows: perms } = await db.query('SELECT key FROM tenancy.permissions ORDER BY key');
  const { rows: roles } = await db.query('SELECT key FROM tenancy.roles ORDER BY rank DESC');
  const map = new Map();
  for (const { role_key: role, permission_key: perm } of rp) {
    if (!map.has(role)) map.set(role, new Set());
    map.get(role).add(perm);
  }
  return {
    has: (role, permission) => map.get(role)?.has(permission) ?? false,
    permissionsFor: (role) => [...(map.get(role) ?? [])].sort(),
    roles: roles.map((r) => r.key),
    permissions: perms.map((p) => p.key),
  };
}
