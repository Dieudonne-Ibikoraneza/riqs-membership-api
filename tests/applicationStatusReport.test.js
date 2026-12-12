const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
require('ts-node/register');

const submittedStatuses = ['Pending', 'Under_Review', 'Pending_Approval', 'Correction_Required', 'Approved', 'Rejected'];
const applications = [
  ...[...submittedStatuses, null].map(status => ({ id: String(status), status, submittedAt: null })),
  ...[
    ['before start', 'Approved', '2026-12-11T21:59:59.999Z'],
    ['at start', 'Approved', '2026-12-11T22:00:00.000Z'],
    ['before end', 'Approved', '2026-12-12T21:59:59.999Z'],
    ['at end', 'Approved', '2026-12-12T22:00:00.000Z'],
    ['pending in range', 'Pending', '2026-12-12T12:00:00.000Z'],
    ['draft in range', 'Draft', '2026-12-12T12:00:00.000Z'],
  ].map(([id, status, submittedAt]) => ({
    id, status, submittedAt: new Date(submittedAt), approvedAt: null,
  })),
];
let reportQueries = 0;
const prisma = {
  member: { findUnique: async () => ({ isLocked: false, renewalDeactivatedAt: null }) },
  application: {
    findMany: async ({ where }) => {
      reportQueries++;
      return applications.filter(app => {
        if (!where.status.in.includes(app.status)) return false;
        if (!where.submittedAt) return true;
        if (!app.submittedAt) return false;
        const { gte, lt } = where.submittedAt;
        return (!gte || app.submittedAt >= gte) && (!lt || app.submittedAt < lt);
      });
    },
  },
};

for (const [path, exports] of [
  ['../src/config/db.ts', { prisma }],
  ['../src/config/mailer.ts', {}],
  ['../src/config/storage.ts', {}],
  ['uuid', { v4: () => 'test-uuid' }],
]) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

const adminRoutes = require('../src/routes/adminRoutes.ts').default;
const reportRoute = adminRoutes.stack.find(layer => layer.route?.path === '/reports/application-status').route;

function requestReport(role, query = {}) {
  const headers = {};
  if (role) {
    const token = jwt.sign({ id: 'test-user', role }, process.env.JWT_SECRET || 'super-secret-key');
    headers.authorization = `Bearer ${token}`;
  }
  return new Promise((resolve, reject) => {
    const req = { method: 'GET', headers, query };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ code: this.statusCode, body }); return this; },
    };
    reportRoute.dispatch(req, res, error => reject(error || new Error('No report response')));
  });
}

test('admins and approvers can export all submitted stages', async () => {
  for (const role of ['Admin', 'Approver']) {
    const report = await requestReport(role);
    assert.equal(report.code, 200);
    assert.deepEqual([...new Set(report.body.applications.map(app => app.status))], submittedStatuses);
  }
});

test('each stage filter returns only applications in that current stage', async () => {
  for (const status of submittedStatuses) {
    const report = await requestReport('Approver', { status });
    assert.equal(report.code, 200);
    assert.deepEqual([...new Set(report.body.applications.map(app => app.status))], [status]);
  }
});

test('submission dates combine with status and include the full Kigali calendar day', async () => {
  const dates = { submittedFrom: '2026-12-12', submittedTo: '2026-12-12' };
  const approved = await requestReport('Approver', { status: 'Approved', ...dates });
  assert.equal(approved.code, 200);
  assert.deepEqual(approved.body.applications.map(app => app.id), ['at start', 'before end']);

  const pending = await requestReport('Admin', { status: 'Pending', ...dates });
  assert.equal(pending.code, 200);
  assert.deepEqual(pending.body.applications.map(app => app.id), ['pending in range']);

  const all = await requestReport('Admin', dates);
  assert.equal(all.code, 200);
  assert.deepEqual(all.body.applications.map(app => app.id), ['at start', 'before end', 'pending in range']);
});

test('either submission date may be omitted', async () => {
  const from = await requestReport('Admin', { status: 'Approved', submittedFrom: '2026-12-12' });
  assert.equal(from.code, 200);
  assert.deepEqual(from.body.applications.map(app => app.id), ['at start', 'before end', 'at end']);

  const through = await requestReport('Admin', { status: 'Approved', submittedTo: '2026-12-12' });
  assert.equal(through.code, 200);
  assert.deepEqual(through.body.applications.map(app => app.id), ['before start', 'at start', 'before end']);
});

test('invalid and reversed submission dates are rejected before querying applications', async () => {
  const previousQueries = reportQueries;
  for (const query of [
    { submittedFrom: '2026-02-30' },
    { submittedTo: '2026-12-12T00:00:00Z' },
    { submittedTo: ['2026-12-12', '2026-12-13'] },
    { submittedFrom: '2026-12-13', submittedTo: '2026-12-12' },
  ]) {
    assert.equal((await requestReport('Admin', query)).code, 400);
  }
  assert.equal(reportQueries, previousQueries);
});

test('draft and invalid status filters are rejected before querying applications', async () => {
  const previousQueries = reportQueries;
  for (const status of ['Draft', 'invalid', ['Pending', 'Draft']]) {
    assert.equal((await requestReport('Admin', { status })).code, 400);
  }
  assert.equal(reportQueries, previousQueries);
});

test('other roles and unauthenticated requests cannot fetch reports', async () => {
  const previousQueries = reportQueries;
  assert.equal((await requestReport(null)).code, 401);
  for (const role of ['Admin_Assistant', 'Reviewer', 'Head_Reviewer', 'Standard']) {
    assert.equal((await requestReport(role)).code, 403);
  }
  assert.equal(reportQueries, previousQueries);
});
