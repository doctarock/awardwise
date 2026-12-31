/**
 * Outbox event → notifications. Each renderer runs as the notify role and
 * returns [{ kind, recipients: userId[], title, body, link }].
 *
 * Text is written for the reader: plain words, no pay amounts or other
 * sensitive values (the link leads to the detail, behind the usual access
 * checks). Renderers re-read the current state, so a notification reflects
 * what is true when it is sent, not only when the event happened.
 */

/** Ask the job runtime to try again later (not a failure of the event). */
export class NotYet extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = 'NotYet';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Active staff accounts. */
export async function staffRecipients(c) {
  const { rows } = await c.query(
    `SELECT pa.user_id FROM identity.platform_admins pa JOIN identity.users u ON u.id = pa.user_id
      WHERE pa.revoked_at IS NULL AND u.status = 'active' ORDER BY pa.user_id`,
  );
  return rows.map((r) => r.user_id);
}

// An extraction from a feed is offered for automatic publication right after
// its result is recorded. Wait briefly for that decision, so staff are not
// told to review something that is about to be published.
const AUTO_PUBLICATION_WAIT_SECONDS = 60;

/** Active members of an active organisation whose role holds `permission`, except `exclude`. */
export async function memberRecipients(c, organisationId, permission, exclude = null) {
  const { rows } = await c.query(
    `SELECT m.user_id FROM tenancy.memberships m
       JOIN tenancy.role_permissions rp ON rp.role_key = m.role_key AND rp.permission_key = $2
       JOIN tenancy.organisations o ON o.id = m.organisation_id
       JOIN identity.users u ON u.id = m.user_id
      WHERE m.organisation_id = $1 AND m.status = 'active' AND o.status <> 'closed' AND u.status = 'active'
        AND m.user_id IS DISTINCT FROM $3
      ORDER BY m.user_id`,
    [organisationId, permission, exclude],
  );
  return rows.map((r) => r.user_id);
}

async function linkContext(c, linkId) {
  return (await c.query(
    `SELECT l.organisation_id, l.id, l.user_id, l.status, l.closed_by, u.display_name, coalesce(o.trading_name, o.legal_name) AS organisation_name
       FROM workforce.employment_links l JOIN identity.users u ON u.id = l.user_id JOIN tenancy.organisations o ON o.id = l.organisation_id
      WHERE l.id = $1`,
    [linkId],
  )).rows[0];
}

// The employer portal's claims and requests page (Milestone 011).
const employerPage = (organisationId) => `/portal/#/o/${organisationId}/people`;
// The employee portal (Milestone 012).
const EMPLOYERS_PAGE = '/my/#/employers';
const MY_DISPUTES_PAGE = '/my/#/requests';
const myPayCheck = (assessmentId) => `/my/#/pay/${assessmentId}`;

export const RENDERERS = {
  // ---------------------------------------------------------------- Milestone 007 (ADR-0014)

  'workforce.claim_submitted': async ({ c, event }) => {
    const l = await linkContext(c, event.payload.linkId);
    if (!l || l.status !== 'claimed') return [];
    return [{
      kind: 'workforce.claim_submitted',
      recipients: await memberRecipients(c, l.organisation_id, 'employees.manage', l.user_id),
      title: `${l.display_name} claims an employee record at ${l.organisation_name}`,
      body: 'They accepted your invitation. Check that the account belongs to the right person, then verify or reject the claim. Until you verify it, they see nothing of yours.',
      link: employerPage(l.organisation_id),
    }];
  },

  'workforce.claim_decided': async ({ c, event }) => {
    const l = await linkContext(c, event.payload.linkId);
    if (!l) return [];
    const verified = event.payload.status === 'verified';
    return [{
      kind: 'workforce.claim_decided',
      recipients: [l.user_id],
      title: verified ? `${l.organisation_name} verified your employment` : `${l.organisation_name} did not verify your claim`,
      body: verified
        ? 'You can now see your employee record and employment details from this employer, and share evidence with them if you choose.'
        : 'Your claim was rejected. The reason is on your employers page.',
      link: EMPLOYERS_PAGE,
    }];
  },

  'workforce.link_ended': async ({ c, event }) => {
    const l = await linkContext(c, event.payload.linkId);
    if (!l) return [];
    return [{
      kind: 'workforce.link_ended',
      recipients: [l.user_id],
      title: `${l.organisation_name} ended your employment link`,
      body: "You no longer see this employer's record of you, and they no longer see anything you shared. Your account, qualifications and evidence are unaffected.",
      link: EMPLOYERS_PAGE,
    }];
  },

  'workforce.link_left': async ({ c, event }) => {
    const l = await linkContext(c, event.payload.linkId);
    if (!l) return [];
    const withdrawn = event.payload.status === 'withdrawn';
    if (event.payload.accountClosed) {
      return [{
        kind: 'workforce.link_left',
        recipients: await memberRecipients(c, l.organisation_id, 'employees.manage', l.user_id),
        title: `Someone linked to ${l.organisation_name} closed their AwardWise account`,
        body: 'Their link with you has ended, and anything they shared is no longer available to you. Your records of them are unchanged. Any correction or dispute they left open is still yours to answer, but they will not see the answer in AwardWise.',
        link: employerPage(l.organisation_id),
      }];
    }
    return [{
      kind: 'workforce.link_left',
      recipients: await memberRecipients(c, l.organisation_id, 'employees.manage', l.user_id),
      title: withdrawn ? `${l.display_name} withdrew their claim` : `${l.display_name} ended their link with ${l.organisation_name}`,
      body: withdrawn
        ? 'The claim is closed. You can send a new invitation if needed.'
        : 'They no longer see your record of them, and anything they shared is no longer available to you. Your records are unchanged.',
      link: employerPage(l.organisation_id),
    }];
  },

  'workforce.change_request_submitted': async ({ c, event }) => {
    const cr = (await c.query(
      `SELECT c.organisation_id, c.requested_by, c.status, u.display_name FROM workforce.change_requests c
         JOIN identity.users u ON u.id = c.requested_by WHERE c.id = $1`,
      [event.payload.changeRequestId],
    )).rows[0];
    if (!cr || cr.status !== 'open') return [];
    return [{
      kind: 'workforce.change_request_submitted',
      recipients: await memberRecipients(c, cr.organisation_id, 'employees.manage', cr.requested_by),
      title: `${cr.display_name} asked you to correct their record`,
      body: 'Review the request, then accept it (the change is applied and the old value kept in the record history) or decline it with a reason.',
      link: employerPage(cr.organisation_id),
    }];
  },

  'workforce.change_request_resolved': async ({ c, event }) => {
    const cr = (await c.query(
      `SELECT c.requested_by, coalesce(o.trading_name, o.legal_name) AS organisation_name FROM workforce.change_requests c
         JOIN tenancy.organisations o ON o.id = c.organisation_id WHERE c.id = $1`,
      [event.payload.changeRequestId],
    )).rows[0];
    if (!cr) return [];
    const accepted = event.payload.status === 'accepted';
    return [{
      kind: 'workforce.change_request_resolved',
      recipients: [cr.requested_by],
      title: accepted ? `${cr.organisation_name} accepted your correction request` : `${cr.organisation_name} declined your correction request`,
      body: accepted ? 'Their record has been updated.' : 'The reason is on your employers page.',
      link: EMPLOYERS_PAGE,
    }];
  },

  // ---------------------------------------------------------------- Milestone 012 (ADR-0027)

  'workforce.dispute_raised': async ({ c, event }) => {
    const d = (await c.query(
      `SELECT d.organisation_id, d.raised_by, d.status, u.display_name FROM workforce.disputes d
         JOIN identity.users u ON u.id = d.raised_by WHERE d.id = $1`,
      [event.payload.disputeId],
    )).rows[0];
    if (!d || d.status !== 'open') return [];
    return [{
      kind: 'workforce.dispute_raised',
      recipients: await memberRecipients(c, d.organisation_id, 'employees.manage', d.raised_by),
      title: `${d.display_name} raised a dispute about their employment`,
      body: 'Read what they say, look into it, then answer: agreed, partly agreed or not agreed, with your response. They see your answer.',
      link: employerPage(d.organisation_id),
    }];
  },

  'workforce.dispute_resolved': async ({ c, event }) => {
    const d = (await c.query(
      `SELECT d.raised_by, d.outcome, coalesce(o.trading_name, o.legal_name) AS organisation_name FROM workforce.disputes d
         JOIN tenancy.organisations o ON o.id = d.organisation_id WHERE d.id = $1`,
      [event.payload.disputeId],
    )).rows[0];
    if (!d) return [];
    const said = { agreed: 'agreed with', partly_agreed: 'partly agreed with', not_agreed: 'did not agree with' }[d.outcome] ?? 'answered';
    return [{
      kind: 'workforce.dispute_resolved',
      recipients: [d.raised_by],
      title: `${d.organisation_name} ${said} your dispute`,
      body: 'Their response is on your requests page. If you are not satisfied, you can raise it again or seek advice.',
      link: MY_DISPUTES_PAGE,
    }];
  },

  'compliance.assessment_shared': async ({ c, event }) => {
    const out = [];
    for (const linkId of event.payload.linkIds ?? []) {
      const l = await linkContext(c, linkId);
      if (!l || l.status !== 'verified') continue;
      out.push({
        kind: 'compliance.assessment_shared',
        recipients: [l.user_id],
        title: `${l.organisation_name} shared a pay check with you`,
        body: 'It compares what you were paid for a pay period with the minimum under your award, as AwardWise calculates it. You can read it and raise a dispute if something is wrong.',
        link: myPayCheck(event.payload.assessmentId),
      });
    }
    return out;
  },

  // ADR-0035. Nothing is sent if it was reopened before this ran.
  'tenancy.organisation_closed': async ({ c, event }) => {
    const org = (await c.query('SELECT id, coalesce(trading_name, legal_name) AS name, status FROM tenancy.organisations WHERE id = $1', [event.payload.organisationId])).rows[0];
    if (!org || org.status !== 'closed') return [];
    const on = new Date(event.payload.deleteAfter).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Australia/Sydney' });
    const active = (sql) => c.query(sql, [org.id]).then((r) => r.rows.map((x) => x.user_id));
    const members = (await active(
      `SELECT m.user_id FROM tenancy.memberships m JOIN identity.users u ON u.id = m.user_id
        WHERE m.organisation_id = $1 AND m.status = 'active' AND u.status = 'active' ORDER BY m.user_id`,
    )).filter((id) => id !== event.payload.closedBy);
    const employees = await active(
      `SELECT DISTINCT l.user_id FROM workforce.employment_links l JOIN identity.users u ON u.id = l.user_id
        WHERE l.organisation_id = $1 AND l.status = 'verified' AND u.status = 'active' ORDER BY l.user_id`,
    );
    return [{
      kind: 'tenancy.organisation_closed',
      recipients: members,
      title: `${org.name} was closed in AwardWise`,
      body: `An owner closed it, so nobody can use it now. All its records will be deleted on ${on}. Until then an owner can reopen it.`,
      link: '/portal/#/',
    }, {
      kind: 'tenancy.employer_closed',
      recipients: employees,
      title: `${org.name} closed its organisation in AwardWise`,
      body: `Its records about you will be deleted on ${on}. Until then you can still see them and download a copy. Your own qualifications and evidence are not affected.`,
      link: EMPLOYERS_PAGE,
    }];
  },

  'personal.evidence_shared': async ({ c, event }) => {
    const l = await linkContext(c, event.payload.linkId);
    if (!l || l.status !== 'verified') return [];
    return [{
      kind: 'personal.evidence_shared',
      recipients: await memberRecipients(c, l.organisation_id, 'employees.read', l.user_id),
      title: `${l.display_name} shared evidence with ${l.organisation_name}`,
      body: 'You can view it while they keep it shared and their link stays verified.',
      link: employerPage(l.organisation_id),
    }];
  },

  'kb.version_auto_published': async ({ c, event }) => {
    const v = (await c.query(
      `SELECT v.id, v.version_label, i.title FROM kb.instrument_versions v JOIN kb.instruments i ON i.id = v.instrument_id
        WHERE v.id = $1`,
      [event.payload.versionId],
    )).rows[0];
    if (!v) return [];
    const unreviewed = event.payload.reviewStatus === 'unreviewed';
    return [{
      kind: 'kb.version_auto_published',
      recipients: await staffRecipients(c),
      title: `${v.title}: version ${v.version_label} was published automatically${unreviewed ? ', unreviewed' : ''}`,
      body: unreviewed
        ? 'An officially sourced version was published without review and is already in use, flagged unreviewed. '
          + 'Review it against the source, or withdraw it if anything is wrong.'
        : 'A rate-only increase retrieved by a feed was published under a co-signed publication policy. '
          + 'Check it, and withdraw it if anything is wrong.',
      link: `/admin/#/versions/${v.id}`,
    }];
  },

  'ingest.extraction_completed': async ({ c, event, finalAttempt }) => {
    const ex = (await c.query(
      'SELECT id, status, trigger, auto_publication, instrument_code FROM ingest.extractions WHERE id = $1',
      [event.payload.extractionId],
    )).rows[0];
    if (!ex || !['ready', 'quarantined'].includes(ex.status)) return [];
    // Every ready or quarantined extraction is offered to automatic publication (ADR-0022): wait for its decision.
    if (!ex.auto_publication && Number(event.age_seconds) < AUTO_PUBLICATION_WAIT_SECONDS && !finalAttempt) {
      throw new NotYet('Waiting for the automatic publication decision.', 15_000);
    }
    const what = ex.instrument_code ? ` for ${ex.instrument_code}` : '';
    const notEligible = ex.auto_publication?.outcome === 'not_eligible' ? ' It was not eligible for automatic publication; the reasons are on the page.' : '';
    return [{
      kind: 'ingest.extraction_awaiting_decision',
      recipients: await staffRecipients(c),
      title: ex.status === 'quarantined' ? `An extraction${what} was quarantined` : `An extraction${what} is ready for review`,
      body: ex.status === 'quarantined'
        ? 'Validation found something unusual. Review the issues, then release or reject it.'
        : `It passed validation. Propose it as a draft version, or reject it.${notEligible}`,
      link: `/admin/#/ingest/extractions/${ex.id}`,
    }];
  },

  'ingest.change_detected': async ({ c, event }) => {
    const ch = (await c.query(
      'SELECT ch.id, ch.significance, f.name FROM ingest.changes ch JOIN ingest.feeds f ON f.id = ch.feed_id WHERE ch.id = $1',
      [event.payload.changeId],
    )).rows[0];
    if (!ch || !['content', 'initial'].includes(ch.significance)) return [];
    return [{
      kind: 'ingest.change_detected',
      recipients: await staffRecipients(c),
      title: ch.significance === 'initial' ? `${ch.name}: first document retrieved` : `${ch.name}: the source document changed`,
      body: 'The document was retrieved and preserved. Review the change.',
      link: `/admin/#/ingest/changes/${ch.id}`,
    }];
  },
};
