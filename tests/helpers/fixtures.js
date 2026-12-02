/**
 * SYNTHETIC test fixtures — not real people, organisations or legal data.
 *
 * Seeds two tenants (A and B) plus edge-case users, directly as the schema
 * owner (bypassing RLS), so security tests can check what the application
 * role can and cannot see.
 */
import { withTransaction } from '#platform/db.js';

export const IDS = {
  userA: '00000000-0000-4000-8000-00000000000a', // owner of org A
  userB: '00000000-0000-4000-8000-00000000000b', // owner of org B
  userOutsider: '00000000-0000-4000-8000-00000000000c', // no memberships
  userSuspended: '00000000-0000-4000-8000-00000000000d', // suspended member of A
  orgA: '10000000-0000-4000-8000-00000000000a',
  orgB: '10000000-0000-4000-8000-00000000000b',
  orgClosed: '10000000-0000-4000-8000-0000000000cc', // closed org, userA is owner
  workplaceA: '20000000-0000-4000-8000-00000000000a',
  workplaceB: '20000000-0000-4000-8000-00000000000b',
  employeeA: '30000000-0000-4000-8000-00000000000a',
  employeeB: '30000000-0000-4000-8000-00000000000b',
  employmentA: '40000000-0000-4000-8000-00000000000a',
  employmentB: '40000000-0000-4000-8000-00000000000b',
  // Milestone 007: a person in each tenant with a verified link to that tenant's employee record.
  personA: '00000000-0000-4000-8000-0000000000e1',
  personB: '00000000-0000-4000-8000-0000000000e2',
  invitationA: '50000000-0000-4000-8000-00000000000a',
  invitationB: '50000000-0000-4000-8000-00000000000b',
  linkA: '60000000-0000-4000-8000-00000000000a',
  linkB: '60000000-0000-4000-8000-00000000000b',
  evidenceA: '70000000-0000-4000-8000-00000000000a',
  evidenceB: '70000000-0000-4000-8000-00000000000b',
  // Milestone 008: a SYNTHETIC award draft and rule set (global), and a classification request per tenant.
  classInstrument: '80000000-0000-4000-8000-000000000001',
  classVersion: '80000000-0000-4000-8000-000000000002',
  classRuleSet: '80000000-0000-4000-8000-000000000003',
  classRequestA: '81000000-0000-4000-8000-00000000000a',
  classRequestB: '81000000-0000-4000-8000-00000000000b',
  // Milestone 008 follow-on (ADR-0019): an investigation case and a finished run per tenant.
  investigationCaseA: '82000000-0000-4000-8000-00000000000a',
  investigationCaseB: '82000000-0000-4000-8000-00000000000b',
  investigationRunA: '83000000-0000-4000-8000-00000000000a',
  investigationRunB: '83000000-0000-4000-8000-00000000000b',
  // Milestone 009: an assessment with a discrepancy finding and an open remediation per tenant.
  assessmentA: '84000000-0000-4000-8000-00000000000a',
  assessmentB: '84000000-0000-4000-8000-00000000000b',
  findingA: '85000000-0000-4000-8000-00000000000a',
  findingB: '85000000-0000-4000-8000-00000000000b',
  remediationA: '86000000-0000-4000-8000-00000000000a',
  remediationB: '86000000-0000-4000-8000-00000000000b',
  // Milestone 010: a progression review per tenant.
  reviewA: '87000000-0000-4000-8000-00000000000a',
  reviewB: '87000000-0000-4000-8000-00000000000b',
};

const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj'; // not a real password hash

export async function seedTwoTenants(owner) {
  const q = (sql, params) => owner.query(sql, params);
  await q(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'synthetic-a@example.test', 'Synthetic Owner A', $5),
       ($2, 'synthetic-b@example.test', 'Synthetic Owner B', $5),
       ($3, 'synthetic-outsider@example.test', 'Synthetic Outsider', $5),
       ($4, 'synthetic-suspended@example.test', 'Synthetic Suspended', $5)`,
    [IDS.userA, IDS.userB, IDS.userOutsider, IDS.userSuspended, HASH],
  );
  await q(
    `INSERT INTO identity.sessions (user_id, token_hash, idle_expires_at, absolute_expires_at) VALUES
       ($1, decode(repeat('aa', 32), 'hex'), now() + interval '1 hour', now() + interval '1 day'),
       ($2, decode(repeat('bb', 32), 'hex'), now() + interval '1 hour', now() + interval '1 day')`,
    [IDS.userA, IDS.userB],
  );
  await q(
    `INSERT INTO tenancy.organisations (id, legal_name, created_by, status) VALUES
       ($1, 'SYNTHETIC Org A Pty Ltd', $4, 'active'),
       ($2, 'SYNTHETIC Org B Pty Ltd', $5, 'active'),
       ($3, 'SYNTHETIC Closed Org', $4, 'closed')`,
    [IDS.orgA, IDS.orgB, IDS.orgClosed, IDS.userA, IDS.userB],
  );
  await q(
    `INSERT INTO tenancy.memberships (organisation_id, user_id, role_key, status) VALUES
       ($1, $3, 'owner', 'active'),
       ($2, $4, 'owner', 'active'),
       ($1, $5, 'hr_manager', 'suspended'),
       ($6, $3, 'owner', 'active')`,
    [IDS.orgA, IDS.orgB, IDS.userA, IDS.userB, IDS.userSuspended, IDS.orgClosed],
  );
  await q(
    `INSERT INTO tenancy.workplaces (organisation_id, id, name, state, timezone) VALUES
       ($1, $3, 'SYNTHETIC Workplace A', 'VIC', 'Australia/Melbourne'),
       ($2, $4, 'SYNTHETIC Workplace B', 'NSW', 'Australia/Sydney')`,
    [IDS.orgA, IDS.orgB, IDS.workplaceA, IDS.workplaceB],
  );
  await q(
    `INSERT INTO workforce.employee_records (organisation_id, id, given_name, family_name) VALUES
       ($1, $3, 'Synthetic', 'Employee-A'),
       ($2, $4, 'Synthetic', 'Employee-B')`,
    [IDS.orgA, IDS.orgB, IDS.employeeA, IDS.employeeB],
  );
  await q(
    `INSERT INTO workforce.employments (organisation_id, id, employee_record_id, workplace_id, employment_type, start_date) VALUES
       ($1, $3, $5, $7, 'casual', '2025-01-06'),
       ($2, $4, $6, $8, 'full_time', '2025-02-03')`,
    [IDS.orgA, IDS.orgB, IDS.employmentA, IDS.employmentB, IDS.employeeA, IDS.employeeB, IDS.workplaceA, IDS.workplaceB],
  );
  await q(
    `INSERT INTO audit.events (organisation_id, actor_user_id, actor_type, action) VALUES
       ($1, $3, 'user', 'synthetic.org_event'),
       ($2, $4, 'user', 'synthetic.org_event'),
       (NULL, $3, 'user', 'synthetic.identity_event'),
       (NULL, $4, 'user', 'synthetic.identity_event')`,
    [IDS.orgA, IDS.orgB, IDS.userA, IDS.userB],
  );
  await seedEmploymentLinks(owner);
  await seedClassification(owner);
  await seedInvestigations(owner);
  await seedCompliance(owner);
  await seedProgression(owner);
  // audit.row_changes rows are produced by the history triggers above.
}

/**
 * Milestone 007 rows for both tenants: an accepted invitation, a verified link
 * (decided by the tenant's owner), a change request and an evidence share, each
 * made by the person in their own user context so the guard triggers run.
 */
async function seedEmploymentLinks(owner) {
  await owner.query(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'synthetic-person-a@example.test', 'Synthetic Person A', $3),
       ($2, 'synthetic-person-b@example.test', 'Synthetic Person B', $3)`,
    [IDS.personA, IDS.personB, HASH],
  );
  for (const t of [
    { org: IDS.orgA, owner: IDS.userA, person: IDS.personA, emp: IDS.employeeA, inv: IDS.invitationA, link: IDS.linkA, ev: IDS.evidenceA },
    { org: IDS.orgB, owner: IDS.userB, person: IDS.personB, emp: IDS.employeeB, inv: IDS.invitationB, link: IDS.linkB, ev: IDS.evidenceB },
  ]) {
    await withTransaction(owner, async (c) => {
      await c.query(
        `INSERT INTO workforce.invitations (organisation_id, id, employee_record_id, email, created_by, expires_at, accepted_at, accepted_by)
         VALUES ($1, $2, $3, 'invited@example.test', $4, now() + interval '14 days', now(), $5)`,
        [t.org, t.inv, t.emp, t.owner, t.person],
      );
      await c.query(
        `INSERT INTO workforce.employment_links (organisation_id, id, employee_record_id, user_id, invitation_id, status, decided_at, decided_by)
         VALUES ($1, $2, $3, $4, $5, 'verified', now(), $6)`,
        [t.org, t.link, t.emp, t.person, t.inv, t.owner],
      );
    }, { settings: { 'app.user_id': t.owner } });
    await withTransaction(owner, async (c) => {
      await c.query(
        "INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason) VALUES ($1, $2, $3, 'preferred_name', 'Syn', 'SYNTHETIC')",
        [t.org, t.link, t.emp],
      );
      await c.query(
        `INSERT INTO personal.evidence_items (id, user_id, description, media_type, byte_size, sha256, storage_key)
         VALUES ($1, $2, 'SYNTHETIC certificate', 'text/plain', 9, repeat('a', 64), $3)`,
        [t.ev, t.person, `evidence/${t.person}/${t.ev}`],
      );
      await c.query('INSERT INTO personal.evidence_shares (organisation_id, evidence_item_id, link_id) VALUES ($1, $2, $3)', [t.org, t.ev, t.link]);
    }, { settings: { 'app.user_id': t.person } });
  }
}

/**
 * Milestone 008 rows: a SYNTHETIC instrument with a draft version and rule
 * set (the requests only reference them), and in each tenant a request, a
 * needs-evidence decision and an AI suggestion, made through the guards.
 */
async function seedClassification(owner) {
  await withTransaction(owner, async (c) => {
    const source = (await c.query("INSERT INTO kb.sources (key, name, authority, kind, is_synthetic) VALUES ('synthetic-class-fixture', 'SYNTHETIC', 'Nobody', 'manual', true) RETURNING id")).rows[0].id;
    const doc = (await c.query(
      "INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method) VALUES ($1, 'text/plain', 9, repeat('c', 64), 'sha256/cc/cc/x', 'upload') RETURNING id",
      [source])).rows[0].id;
    await c.query("INSERT INTO kb.instruments (id, instrument_type, code, title, authority, source_id) VALUES ($1, 'modern_award', 'SYN000900', 'SYNTHETIC Award', 'Nobody', $2)", [IDS.classInstrument, source]);
    await c.query("INSERT INTO kb.instrument_versions (id, instrument_id, version_label, title, effective_from, source_document_id) VALUES ($1, $2, 'SYNTHETIC', 'SYNTHETIC', '2026-07-01', $3)", [IDS.classVersion, IDS.classInstrument, doc]);
    await c.query(
      `INSERT INTO kb.rule_sets (id, instrument_id, version_label, effective_from, definition)
       VALUES ($1, $2, 'SYNTHETIC', '2026-07-01', '{"format":"awardwise.rules/1"}'::jsonb)`,
      [IDS.classRuleSet, IDS.classInstrument]);
  }, { settings: { 'app.user_id': IDS.userA } });
  const assessment = { candidates: [{ classificationKey: 'level-1', outcome: 'meets' }], ambiguous: false };
  for (const t of [{ org: IDS.orgA, user: IDS.userA, emp: IDS.employmentA, req: IDS.classRequestA }, { org: IDS.orgB, user: IDS.userB, emp: IDS.employmentB, req: IDS.classRequestB }]) {
    await withTransaction(owner, async (c) => {
      await c.query(
        `INSERT INTO classification.requests (organisation_id, id, employment_id, instrument_id, as_at, rule_set_id, kb_version_id, facts, assessment)
         VALUES ($1, $2, $3, $4, '2026-08-01', $5, $6, '{"duties":["pack"]}'::jsonb, $7::jsonb)`,
        [t.org, t.req, t.emp, IDS.classInstrument, IDS.classRuleSet, IDS.classVersion, JSON.stringify(assessment)]);
      await c.query("INSERT INTO classification.decisions (organisation_id, request_id, outcome, reason) VALUES ($1, $2, 'needs_evidence', 'SYNTHETIC')", [t.org, t.req]);
      await c.query(
        "INSERT INTO classification.ai_suggestions (organisation_id, request_id, provider, model, classification_key, rationale, cited_clauses) VALUES ($1, $2, 'test', 'synthetic', 'level-1', 'SYNTHETIC', ARRAY['14'])",
        [t.org, t.req]);
    }, { settings: { 'app.user_id': t.user } });
  }
}

/** ADR-0019 rows: one case with one completed run per tenant, written as the system role. */
async function seedInvestigations(owner) {
  for (const t of [{ org: IDS.orgA, emp: IDS.employmentA, c: IDS.investigationCaseA, r: IDS.investigationRunA }, { org: IDS.orgB, emp: IDS.employmentB, c: IDS.investigationCaseB, r: IDS.investigationRunB }]) {
    await owner.query(
      "INSERT INTO investigation.cases (organisation_id, id, employment_id, kind, subject, title, raised_by_role) VALUES ($1, $2, $3, 'award_change', 'SYN|2027-07-01', 'SYNTHETIC case', 'system')",
      [t.org, t.c, t.emp]);
    await owner.query(
      `INSERT INTO investigation.runs (organisation_id, id, case_id, trigger, input, input_sha256, status, result, result_sha256, conclusion_state, completed_at)
       VALUES ($1, $2, $3, 'new_version', '{"scenario":{},"evidence":{"records":[]}}'::jsonb, repeat('a', 64), 'completed', '{"final":{}}'::jsonb, repeat('b', 64), 'leading', now())`,
      [t.org, t.r, t.c]);
    await owner.query('UPDATE investigation.cases SET latest_run_id = $2 WHERE id = $1', [t.c, t.r]);
  }
}

/** Milestone 009 rows, made by each tenant's owner through the guards. */
async function seedCompliance(owner) {
  for (const t of [
    { org: IDS.orgA, user: IDS.userA, emp: IDS.employmentA, a: IDS.assessmentA, f: IDS.findingA, r: IDS.remediationA },
    { org: IDS.orgB, user: IDS.userB, emp: IDS.employmentB, a: IDS.assessmentB, f: IDS.findingB, r: IDS.remediationB },
  ]) {
    await withTransaction(owner, async (c) => {
      await c.query(
        `INSERT INTO compliance.assessments (organisation_id, id, employment_id, period_start, period_end, engine, input, input_sha256, result, result_sha256,
                expected_total, paid_total, difference, overall_category, trigger)
         VALUES ($1, $2, $3, '2026-08-03', '2026-08-09', 'synthetic', '{"shifts":[]}'::jsonb, repeat('a', 64), '{"reconciliation":{"comparisons":[]}}'::jsonb, repeat('b', 64),
                '205.00', '200.00', '-5.00', 'confirmed_discrepancy', 'employer')`,
        [t.org, t.a, t.emp]);
      await c.query(
        "INSERT INTO compliance.findings (organisation_id, id, assessment_id, ordinal, category, code, title, detail, amount) VALUES ($1, $2, $3, 0, 'confirmed_discrepancy', 'shortfall', 'SYNTHETIC', 'SYNTHETIC', '5.00')",
        [t.org, t.f, t.a]);
    }, { settings: { 'app.user_id': t.user } });
    await withTransaction(owner, (c) => c.query(
      "INSERT INTO compliance.remediations (organisation_id, id, finding_id, amount) VALUES ($1, $2, $3, '5.00')", [t.org, t.r, t.f]),
    { settings: { 'app.user_id': t.user } });
  }
}

/** Milestone 010 rows: a competency review per tenant, by the tenant's owner. */
async function seedProgression(owner) {
  for (const t of [{ org: IDS.orgA, user: IDS.userA, emp: IDS.employmentA, id: IDS.reviewA }, { org: IDS.orgB, user: IDS.userB, emp: IDS.employmentB, id: IDS.reviewB }]) {
    await withTransaction(owner, (c) => c.query(
      "INSERT INTO progression.reviews (organisation_id, id, employment_id, rule_set_id, path_id, requirement_id, outcome) VALUES ($1, $2, $3, $4, 'l1-to-l2', 'competency', 'accepted')",
      [t.org, t.id, t.emp, IDS.classRuleSet]), { settings: { 'app.user_id': t.user } });
  }
}

/** Run fn as the application role with the given request context. */
export function asContext(appPool, { userId, orgId } = {}, fn) {
  const settings = {};
  if (userId) settings['app.user_id'] = userId;
  if (orgId) settings['app.organisation_id'] = orgId;
  return withTransaction(appPool, fn, { settings });
}
