/**
 * Notification kinds. Every notification has one; preferences are per kind.
 *
 *   audience  staff         AwardWise staff (identity.platform_admins)
 *             organisation  members of one organisation who hold `permission`
 *             personal      one person, about their own account or records
 *   email     whether email is on when the person has not chosen
 *
 * In-app notifications cannot be turned off; email can, for every kind.
 * Account-security emails (verification and password-reset links) are not
 * notifications and are always sent.
 */
export const NOTIFICATION_KINDS = Object.freeze({
  'kb.version_auto_published': {
    audience: 'staff', email: true,
    label: 'A version was published automatically (under a co-signed policy, or unreviewed)',
  },
  'ingest.extraction_awaiting_decision': {
    audience: 'staff', email: false,
    label: 'An extraction is quarantined or ready, and waits for a decision',
  },
  'ingest.change_detected': {
    audience: 'staff', email: false,
    label: 'A feed retrieved a new or changed source document',
  },
  // Milestone 007 (ADR-0014). Organisation kinds go to active members whose role holds `permission`.
  'workforce.claim_submitted': {
    audience: 'organisation', permission: 'employees.manage', email: true,
    label: 'Someone accepted an invitation and claims one of your employee records',
  },
  'workforce.link_left': {
    audience: 'organisation', permission: 'employees.manage', email: false,
    label: 'A person withdrew their claim or ended their link with your organisation',
  },
  'workforce.change_request_submitted': {
    audience: 'organisation', permission: 'employees.manage', email: true,
    label: 'An employee asked you to correct their record',
  },
  'personal.evidence_shared': {
    audience: 'organisation', permission: 'employees.read', email: false,
    label: 'An employee shared evidence with your organisation',
  },
  'workforce.claim_decided': {
    audience: 'personal', email: true,
    label: 'An employer verified or rejected your claim',
  },
  'workforce.link_ended': {
    audience: 'personal', email: true,
    label: 'An employer ended your employment link',
  },
  'workforce.change_request_resolved': {
    audience: 'personal', email: true,
    label: 'An employer accepted or declined your correction request',
  },
  // Milestone 012 (ADR-0027).
  'workforce.dispute_raised': {
    audience: 'organisation', permission: 'employees.manage', email: true,
    label: 'An employee raised a dispute about their employment',
  },
  'workforce.dispute_resolved': {
    audience: 'personal', email: true,
    label: 'An employer answered your dispute',
  },
  'compliance.assessment_shared': {
    audience: 'personal', email: true,
    label: 'An employer shared a pay check with you',
  },
  // ADR-0035. Both are sent by email unless turned off: the records are deleted after 30 days.
  'tenancy.organisation_closed': {
    audience: 'organisation', permission: 'organisation.read', email: true,
    label: 'An owner closed an organisation you belong to',
  },
  'tenancy.employer_closed': {
    audience: 'personal', email: true,
    label: 'An employer closed its organisation in AwardWise',
  },
});

export function isKind(kind) {
  return Object.hasOwn(NOTIFICATION_KINDS, kind);
}

/** Kinds a person can receive, for the preferences page. */
export function kindsFor({ isStaff, isMember = false }) {
  return Object.entries(NOTIFICATION_KINDS)
    .filter(([, k]) => (k.audience === 'staff' ? isStaff : k.audience === 'organisation' ? isMember : true))
    .map(([kind, k]) => ({ kind, ...k }));
}
