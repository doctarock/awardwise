# ADR-0014: Employment links, self-access and personal records

**Status:** Accepted (Milestone 007, 2026-11-25). Adds one function to the SECURITY DEFINER allow-list (ADR-0007). Uses notifications and email (ADR-0013).

## Context
An employee's AwardWise account is global and belongs to them (ADR-0003, Milestone 002). Employers keep their own employee records, which they must retain whatever happens to the person's account. Milestone 007 connects the two without letting either side see more than it should:
* an employer must not be able to attach someone's account to a record without that person agreeing;
* a person must not be able to claim a record and see an employer's data just by holding an invitation link (links get forwarded);
* qualifications and evidence belong to the person and must survive any employment;
* corrections to the employer's record must be requested, decided and traceable, never silent.

## Decision
**Invitation → claim → verify** (`0009_employment_links.sql`):
1. A member with `employees.manage` invites the person behind an employee record. The email carries a single-use token (minted at send time, stored only as SHA-256; ADR-0013) and expires in 14 days. Re-inviting withdraws the earlier invitation.
2. The person, signed in to their own account, accepts. `workforce.accept_invitation(token_hash)` (SECURITY DEFINER, because the person is not a member and cannot see the invitation) creates a **claimed** link. The token proves only control of the invited address.
3. **A claimed link grants nothing**: the person sees the link and the employer's name; no record, employment, workplace or member.
4. Another member of the organisation verifies or rejects the claim. They see the claimant's account name and email to decide. Rejection needs a reason. **Nobody decides their own claim**: the guard trigger refuses it, and a CHECK constraint (`decided_by <> user_id`) refuses it even for the schema owner.
5. Only a **verified** link lets the person read their own employee record and employments (RLS policies keyed on a verified link). They never write the employer's records.
6. Either side can end a verified link: the person at any time, the employer with a reason. The person can withdraw a claim. Ended, rejected and withdrawn links are final; a new invitation starts again.

**Personal records** (`personal` schema) belong to the person:
* `personal.qualifications` (what the person states; not verified by AwardWise) and `personal.evidence_items` (PDF, PNG, JPEG or plain text, checked against their content, at most `EVIDENCE_MAX_BYTES`, stored under a per-item key `evidence/<user>/<item>`, never content-addressed so files cannot be correlated across people).
* An employer sees an item only through `personal.evidence_shares`, while the share is not withdrawn, **the link is verified** and the item is not archived. All three are checked by RLS. Leaving an employer, or archiving an item, withdraws shares. Opening shared evidence is audited.
* Personal records are never deleted by the application; deletion belongs to the data-deletion workflows of Milestone 015. (Since ADR-0029, they are erased when the person closes their account.)

**Change requests** (`workforce.change_requests`): over their own verified link, the person asks for a correction to a named field (given, family or preferred name, contact email) or "something else", with a reason. The database snapshots the current value. Another member accepts (a field change is applied to the record; row history keeps the old value) or declines with a reason. The requester can withdraw an open request.

**Notifications** (ADR-0013): claims and change requests go to members with `employees.manage`; shared evidence to members with `employees.read`; decisions, ended links and resolved requests to the person; a person leaving goes to the employer. The notify role reads who to address (memberships, organisation names, link and request status), never record contents, request values or token hashes.

## Consequences
* Self-access depends on a verified link only, so an invitation forwarded to the wrong person yields at most a claim that the employer can reject.
* An organisation whose only member is the employee cannot verify that member's own claim. This is deliberate.
* Personal access survives leaving: the account, qualifications, evidence and the history of past employers (their names, the link's status) remain the person's.
* Not built here: effective-dated employment terms (instrument, classification, rate) need confirmed classifications (Milestone 008); claim by organisation code; encrypted personal profile fields (date of birth, address), which wait for the encryption work of Milestone 015; the full employer and employee portals (Milestones 011 and 012). The account page provides the minimum needed to use each workflow.
