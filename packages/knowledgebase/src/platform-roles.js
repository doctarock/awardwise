/**
 * AwardWise staff roles (identity.platform_admins) and their permissions.
 * The database independently requires the publisher role to publish,
 * supersede or withdraw versions (kb.guard_version_update).
 */
export const PLATFORM_PERMISSIONS = Object.freeze({
  KB_READ: 'kb.read',       // see drafts, documents and unpublished material
  KB_EDIT: 'kb.edit',       // sources, documents, instruments, draft versions and content
  KB_PUBLISH: 'kb.publish', // publish and withdraw versions
  INGEST_READ: 'ingest.read',     // feeds, runs, retrieval log, detected changes
  INGEST_REVIEW: 'ingest.review', // acknowledge or dismiss detected changes; request a check
  INGEST_MANAGE: 'ingest.manage', // create, change, enable and disable feeds
  AUDIT_READ: 'platform_audit.read',
  OPERATIONS_READ: 'operations.read',     // worker, queue and error reports (ADR-0031)
  OPERATIONS_MANAGE: 'operations.manage', // mark error reports dealt with
});

const P = PLATFORM_PERMISSIONS;
const ROLE_PERMISSIONS = {
  kb_editor: [P.KB_READ, P.KB_EDIT, P.INGEST_READ, P.INGEST_REVIEW],
  kb_publisher: [P.KB_READ, P.KB_EDIT, P.KB_PUBLISH, P.INGEST_READ, P.INGEST_REVIEW, P.INGEST_MANAGE],
  platform_admin: [P.KB_READ, P.KB_EDIT, P.KB_PUBLISH, P.INGEST_READ, P.INGEST_REVIEW, P.INGEST_MANAGE, P.AUDIT_READ, P.OPERATIONS_READ, P.OPERATIONS_MANAGE],
};

export const PLATFORM_ROLES = Object.keys(ROLE_PERMISSIONS);

export function platformRoleHas(role, permission) {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export function allPlatformPermissions() {
  return Object.values(P);
}
