import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '#platform/http/router.js';

const h = () => null;

test('matches static and parameterised routes', () => {
  const r = createRouter();
  r.get('/api/v1/employees', h).get('/api/v1/employees/:employeeId', h);
  assert.deepEqual(r.match('GET', '/api/v1/employees').params, {});
  assert.deepEqual(r.match('GET', '/api/v1/employees/abc%20d').params, { employeeId: 'abc d' });
  assert.equal(r.match('GET', '/api/v1/employees/a/b'), null);
});

test('exact segments win over parameters regardless of registration order', () => {
  const r = createRouter();
  const param = () => 'param';
  const exact = () => 'exact';
  r.get('/things/:id', param).get('/things/new', exact);
  assert.equal(r.match('GET', '/things/new').route.handler, exact);
  assert.equal(r.match('GET', '/things/42').route.handler, param);
});

test('reports allowed methods for a path/method mismatch', () => {
  const r = createRouter();
  r.get('/x', h).post('/x', h);
  assert.deepEqual(r.match('DELETE', '/x'), { allowed: ['GET', 'HEAD', 'POST'] });
});

test('HEAD falls back to GET routes', () => {
  const r = createRouter();
  r.get('/x', h);
  assert.ok(r.match('HEAD', '/x').route);
});

test('rejects malformed percent-encoding instead of throwing', () => {
  const r = createRouter();
  r.get('/x/:id', h);
  assert.equal(r.match('GET', '/x/%E0%A4%A'), null);
});

test('rejects duplicate routes and duplicate parameter names', () => {
  const r = createRouter();
  r.get('/a/:id', h);
  assert.throws(() => r.get('/a/:id', h), /already registered/);
  assert.throws(() => r.get('/b/:id/c/:id', h), /Duplicate parameter/);
  assert.throws(() => r.get('no-slash', h), /must start/);
});
