import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, resetTestDatabase, truncateAll } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

let pool;
let api;

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  api = await startApi(pool);
});
after(async () => {
  await api.stop();
  await pool.end();
});

/** Owner with an organisation, plus helpers. */
async function setupOrg(name = 'SYNTHETIC Co Pty Ltd', email = `owner-${Math.random().toString(36).slice(2)}@example.test`) {
  const owner = api.client();
  const user = await owner.register(email, 'Synthetic Owner');
  const r = await owner.post('/api/v1/organisations', { legalName: name, abn: '51 824 753 556' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { owner, user, org: r.body.data, base: `/api/v1/organisations/${r.body.data.id}` };
}

async function addMember(ctx, role) {
  const email = `${role}-${Math.random().toString(36).slice(2)}@example.test`;
  const c = api.client();
  const user = await c.register(email, `Synthetic ${role}`);
  const r = await ctx.owner.post(`${ctx.base}/members`, { email, role });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { client: c, user, membership: r.body.data };
}

describe('organisations', () => {
  beforeEach(truncateAll);

  test('creating an organisation makes the creator its owner', async () => {
    const { owner, org, base } = await setupOrg();
    assert.equal(org.myRole, 'owner');
    assert.equal(org.abn, '51824753556', 'ABN normalised');
    const list = await owner.get('/api/v1/organisations');
    assert.deepEqual(list.body.data.map((o) => o.id), [org.id]);
    const members = await owner.get(`${base}/members`);
    assert.equal(members.body.data.length, 1);
    assert.equal(members.body.data[0].role, 'owner');
    const audit = await owner.get(`${base}/audit-events`);
    assert.ok(audit.body.data.some((e) => e.action === 'organisation.created'));
  });

  test('invalid ABNs are rejected', async () => {
    const c = api.client();
    await c.register('abn@example.test');
    const r = await c.post('/api/v1/organisations', { legalName: 'X', abn: '51824753557' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.details[0].field, 'abn');
  });

  test('another tenant\'s organisation is indistinguishable from a missing one', async () => {
    const a = await setupOrg('SYNTHETIC A');
    const b = await setupOrg('SYNTHETIC B');
    for (const path of ['', '/members', '/workplaces', '/employees', '/audit-events']) {
      const r = await b.owner.get(`${a.base}${path}`);
      assert.equal(r.status, 404, `GET ${path}`);
    }
    const missing = await b.owner.get('/api/v1/organisations/00000000-0000-4000-8000-000000000999');
    assert.equal(missing.status, 404);
    assert.equal((await b.owner.get('/api/v1/organisations/not-a-uuid')).status, 404);
    const write = await b.owner.post(`${a.base}/workplaces`, { name: 'Intrusion', state: 'VIC' });
    assert.equal(write.status, 404);
    const patch = await b.owner.patch(a.base, { legalName: 'Pwned' });
    assert.equal(patch.status, 404);
    assert.equal((await a.owner.get(a.base)).body.data.legalName, 'SYNTHETIC A');
    const list = await b.owner.get('/api/v1/organisations');
    assert.deepEqual(list.body.data.map((o) => o.legalName), ['SYNTHETIC B']);
  });

  test('ids from another tenant cannot be used inside your own tenant', async () => {
    const a = await setupOrg('SYNTHETIC A');
    const b = await setupOrg('SYNTHETIC B');
    const wpA = (await a.owner.post(`${a.base}/workplaces`, { name: 'A site', state: 'VIC' })).body.data;
    const empA = (await a.owner.post(`${a.base}/employees`, { givenName: 'Syn', familyName: 'A' })).body.data;
    assert.equal((await b.owner.get(`${b.base}/workplaces/${wpA.id}`)).status, 404);
    assert.equal((await b.owner.get(`${b.base}/employees/${empA.id}`)).status, 404);
    assert.equal((await b.owner.patch(`${b.base}/employees/${empA.id}`, { familyName: 'Pwned' })).status, 404);
    // Referencing A's workplace from B's employment is rejected by the composite foreign key.
    const empB = (await b.owner.post(`${b.base}/employees`, { givenName: 'Syn', familyName: 'B' })).body.data;
    const cross = await b.owner.post(`${b.base}/employees/${empB.id}/employments`, { employmentType: 'casual', startDate: '2025-01-01', workplaceId: wpA.id });
    assert.equal(cross.status, 400);
    assert.equal(cross.body.error.message, 'The request references a record that does not exist.');
  });
});

describe('roles and permissions', () => {
  let ctx;
  const members = {};

  before(async () => {
    await truncateAll();
    ctx = await setupOrg();
    for (const role of ['admin', 'hr_manager', 'payroll_officer', 'auditor']) members[role] = await addMember(ctx, role);
  });

  // [method, path suffix, body, roles allowed]
  const MATRIX = [
    ['GET', '', undefined, ['admin', 'hr_manager', 'payroll_officer', 'auditor']],
    ['PATCH', '', { tradingName: 'Synthetic Trading' }, ['admin']],
    ['GET', '/members', undefined, ['admin', 'hr_manager', 'auditor']],
    ['GET', '/workplaces', undefined, ['admin', 'hr_manager', 'payroll_officer', 'auditor']],
    ['POST', '/workplaces', { name: 'Site', state: 'QLD' }, ['admin', 'hr_manager']],
    ['GET', '/employees', undefined, ['admin', 'hr_manager', 'payroll_officer', 'auditor']],
    ['POST', '/employees', { givenName: 'Syn', familyName: 'Matrix' }, ['admin', 'hr_manager']],
    ['GET', '/audit-events', undefined, ['admin', 'auditor']],
  ];

  for (const [method, suffix, body, allowed] of MATRIX) {
    test(`${method} ${suffix || '/'} is limited to: owner, ${allowed.join(', ')}`, async () => {
      for (const role of ['admin', 'hr_manager', 'payroll_officer', 'auditor']) {
        const r = await members[role].client.request(method, `${ctx.base}${suffix}`, body);
        const expected = allowed.includes(role) ? [200, 201] : [403];
        assert.ok(expected.includes(r.status), `${role}: expected ${expected}, got ${r.status} ${JSON.stringify(r.body)}`);
      }
    });
  }

  test('only owners can grant the owner role or change an owner', async () => {
    const r1 = await members.admin.client.patch(`${ctx.base}/members/${members.hr_manager.membership.id}`, { role: 'owner' });
    assert.equal(r1.status, 403);
    const ownerMembership = (await ctx.owner.get(`${ctx.base}/members`)).body.data.find((m) => m.role === 'owner');
    const r2 = await members.admin.client.patch(`${ctx.base}/members/${ownerMembership.id}`, { status: 'suspended' });
    assert.equal(r2.status, 403);
    const r3 = await members.admin.client.patch(`${ctx.base}/members/${members.auditor.membership.id}`, { role: 'payroll_officer' });
    assert.equal(r3.status, 200);
    await members.admin.client.patch(`${ctx.base}/members/${members.auditor.membership.id}`, { role: 'auditor' });
  });

  test('the last active owner cannot be demoted or removed', async () => {
    const ownerMembership = (await ctx.owner.get(`${ctx.base}/members`)).body.data.find((m) => m.role === 'owner');
    const r = await ctx.owner.patch(`${ctx.base}/members/${ownerMembership.id}`, { role: 'admin' });
    assert.equal(r.status, 409);
    const r2 = await ctx.owner.patch(`${ctx.base}/members/${ownerMembership.id}`, { status: 'removed' });
    assert.equal(r2.status, 409);
  });

  test('suspending a member removes their access immediately', async () => {
    const target = await addMember(ctx, 'payroll_officer');
    assert.equal((await target.client.get(`${ctx.base}/employees`)).status, 200);
    await ctx.owner.patch(`${ctx.base}/members/${target.membership.id}`, { status: 'suspended' });
    assert.equal((await target.client.get(`${ctx.base}/employees`)).status, 404);
    const list = await target.client.get('/api/v1/organisations');
    assert.equal(list.body.data.length, 0);
  });

  test('adding members: unknown accounts and duplicates are reported', async () => {
    const unknown = await ctx.owner.post(`${ctx.base}/members`, { email: 'nobody@example.test', role: 'auditor' });
    assert.equal(unknown.status, 404);
    const dup = await ctx.owner.post(`${ctx.base}/members`, { email: members.auditor.user.email, role: 'auditor' });
    assert.equal(dup.status, 409);
  });
});

describe('workplaces, employees and employments', () => {
  let ctx;
  before(async () => {
    await truncateAll();
    ctx = await setupOrg();
  });

  test('workplace defaults timezone from state and validates fields', async () => {
    const r = await ctx.owner.post(`${ctx.base}/workplaces`, { name: 'Perth depot', state: 'WA', postcode: '6000' });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.timezone, 'Australia/Perth');
    const bad = await ctx.owner.post(`${ctx.base}/workplaces`, { name: 'X', state: 'XX', postcode: '60', timezone: 'Europe/London' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.error.details.map((d) => d.field).sort(), ['postcode', 'state', 'timezone']);
    const archived = await ctx.owner.patch(`${ctx.base}/workplaces/${r.body.data.id}`, { status: 'archived' });
    assert.equal(archived.body.data.status, 'archived');
    const active = await ctx.owner.get(`${ctx.base}/workplaces?status=active`);
    assert.ok(!active.body.data.some((w) => w.id === r.body.data.id));
  });

  test('employee lifecycle with employments, history and access audit', async () => {
    const wp = (await ctx.owner.post(`${ctx.base}/workplaces`, { name: 'Ballarat', state: 'VIC' })).body.data;
    const emp = await ctx.owner.post(`${ctx.base}/employees`, { givenName: 'Synthetic', familyName: 'Worker', employeeNumber: 'E001', contactEmail: 'Worker@Example.TEST' });
    assert.equal(emp.status, 201);
    assert.equal(emp.body.data.contactEmail, 'worker@example.test');
    const id = emp.body.data.id;

    const dupNumber = await ctx.owner.post(`${ctx.base}/employees`, { givenName: 'Other', familyName: 'Person', employeeNumber: 'E001' });
    assert.equal(dupNumber.status, 409);

    const job = await ctx.owner.post(`${ctx.base}/employees/${id}/employments`, { workplaceId: wp.id, employmentType: 'part_time', startDate: '2025-07-01', positionTitle: 'Synthetic role' });
    assert.equal(job.status, 201);
    assert.equal(job.body.data.startDate, '2025-07-01', 'dates round-trip without timezone shifts');
    assert.equal(job.body.data.engagement, 'ongoing');

    const badDates = await ctx.owner.patch(`${ctx.base}/employees/${id}/employments/${job.body.data.id}`, { endDate: '2025-06-30' });
    assert.equal(badDates.status, 400);
    const ended = await ctx.owner.patch(`${ctx.base}/employees/${id}/employments/${job.body.data.id}`, { endDate: '2026-06-30' });
    assert.equal(ended.body.data.endDate, '2026-06-30');

    await ctx.owner.patch(`${ctx.base}/employees/${id}`, { preferredName: 'Syn' });
    const detail = await ctx.owner.get(`${ctx.base}/employees/${id}`);
    assert.equal(detail.body.data.preferredName, 'Syn');
    assert.equal(detail.body.data.employments.length, 1);

    const history = await ctx.owner.get(`${ctx.base}/history/employees/${id}`);
    assert.deepEqual(history.body.data.map((h) => h.operation), ['INSERT', 'UPDATE']);
    assert.deepEqual(history.body.data[1].changedFields, ['preferred_name']);
    assert.equal(history.body.data[1].before.preferred_name, null);
    assert.equal(history.body.data[1].changedBy, ctx.user.id);

    const audit = await ctx.owner.get(`${ctx.base}/audit-events?limit=200`);
    const actions = audit.body.data.map((e) => e.action);
    for (const a of ['employee.created', 'employment.created', 'employment.updated', 'employee.updated', 'employee.viewed']) assert.ok(actions.includes(a), a);
  });

  test('employee list: keyset pagination, search and filters', async () => {
    const names = ['Adams', 'Brown', 'Chen', 'Davis', 'Evans'];
    for (const n of names) await ctx.owner.post(`${ctx.base}/employees`, { givenName: 'Page', familyName: `Zz${n}` });
    const seen = [];
    let cursor = null;
    do {
      const r = await ctx.owner.get(`${ctx.base}/employees?q=Zz&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(r.status, 200);
      seen.push(...r.body.data.map((e) => e.familyName));
      cursor = r.body.meta.page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, names.map((n) => `Zz${n}`));
    const wildcard = await ctx.owner.get(`${ctx.base}/employees?q=%25`);
    assert.equal(wildcard.body.data.length, 0, 'LIKE wildcards in search are escaped');
    assert.equal((await ctx.owner.get(`${ctx.base}/employees?limit=0`)).status, 400);
    assert.equal((await ctx.owner.get(`${ctx.base}/employees?cursor=garbage!`)).status, 400);
  });
});
