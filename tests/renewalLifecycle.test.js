const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const policy = require('../src/services/renewalPolicy.ts');
const { Prisma } = require('@prisma/client');
let members, invoices, notices, audits, mails, failMail, schedules;
const at = value => new Date(value);
const oct = at('2026-09-30T22:00:00Z');
function reset(fee = 50000) {
  resetAttempts();
  members = [{ id: 'member-1', email: 'member@example.com', fullName: 'Test Member', countryOfOrigin: 'Rwanda', membershipId: 'RIQS-2026-GrQS-0001', membershipExpiresAt: at('2026-12-31T23:59:59Z'), renewalDeactivatedAt: null, isLocked: false, lockedUntil: null }];
  invoices = []; notices = []; audits = []; mails = []; failMail = false; schedules = [];
  application.category.annualRenewalFee = fee;
}
const application = { id: 'app-1', status: 'Approved', memberId: 'member-1', category: { annualRenewalFee: 50000, currency: 'RWF' } };
function eq(a, b) { return a instanceof Date || b instanceof Date ? +a === +b : a instanceof Prisma.Decimal || b instanceof Prisma.Decimal ? Number(a) === Number(b) : (a ?? null) === (b ?? null); }
function match(row, where = {}) {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some(w => match(row, w));
    const actual = row[key];
    if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof Prisma.Decimal)) {
      if ('in' in value && !value.in.includes(actual)) return false;
      if ('not' in value && eq(actual, value.not)) return false;
      if ('lte' in value && (actual == null || actual > value.lte)) return false;
      if ('gt' in value && !(actual > value.gt)) return false;
      return true;
    }
    return value === undefined || eq(actual, value);
  });
}
function clean(data) { return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value instanceof Prisma.Decimal ? Number(value) : value])); }
const prisma = {
  member: {
    findMany: async ({ where }) => members.filter(m => match(m, where)),
    findUnique: async ({ where }) => members.find(m => match(m, where)) || null,
    update: async ({ where, data }) => { const m = members.find(m => match(m, where)); Object.assign(m, clean(data)); return m; },
    deleteMany: async ({ where }) => { const count = members.filter(m => match(m, where)).length; members = members.filter(m => !match(m, where)); return { count }; }
  },
  application: { findUnique: async () => application, findFirst: async () => application, findMany: async () => [] },
  financialTransaction: {
    findFirst: async ({ where }) => invoices.find(i => match(i, where)) || null,
    findUnique: async ({ where }) => { const i = invoices.find(i => match(i, where)); return i ? { ...i, member: members.find(m => m.id === i.memberId) } : null; },
    findUniqueOrThrow: async ({ where }) => invoices.find(i => match(i, where)),
    create: async ({ data }) => {
      if (invoices.some(i => i.memberId === data.memberId && i.renewalYear === data.renewalYear)) throw Object.assign(new Error('duplicate cycle'), { code: 'P2002' });
      const i = { id: `invoice-${invoices.length}`, clearedAt: null, providerTransactionId: null, renewalYear: null, renewalBaseAmount: null, renewalDueAt: null, lateFeeMonths: 0, lateFeeAmount: 0, ...clean(data) }; invoices.push(i); return i;
    },
    update: async ({ where, data }) => { const i = invoices.find(i => match(i, where)); Object.assign(i, clean(data)); return i; },
    updateMany: async ({ where, data }) => { const rows = invoices.filter(i => match(i, where)); rows.forEach(i => Object.assign(i, clean(data))); return { count: rows.length }; }
  },
  renewalReminder: {
    upsert: async ({ where, create }) => { let n = notices.find(n => match(n, where.transactionId_stage)); if (!n) { n = { id: `notice-${notices.length}`, claimedAt: null, sentAt: null, lastError: null, ...create }; notices.push(n); } return n; },
    findFirst: async ({ where }) => notices.find(n => match(n, where)) || null,
    updateMany: async ({ where, data }) => { const rows = notices.filter(n => match(n, where)); rows.forEach(n => Object.assign(n, data)); return { count: rows.length }; },
    update: async ({ where, data }) => { const n = notices.find(n => match(n, where)); Object.assign(n, data); return n; }
  },
  auditLog: { create: async ({ data }) => { audits.push(data); return data; }, findFirst: async () => null },
  $transaction: async operation => {
    if (Array.isArray(operation)) return Promise.all(operation);
    const saved = structuredClone({ members, invoices, notices, audits });
    try { return await operation(prisma); } catch (e) { ({ members, invoices, notices, audits } = saved); throw e; }
  }
};
function mock(path, exports) { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; }
const resetAttempts = require('./support/paymentPrisma').paymentPrisma(prisma);
mock('../src/config/db.ts', { prisma });
mock('../src/config/mailer.ts', { sendRawMail: async mail => { if (failMail) throw new Error('SMTP unavailable'); mails.push(mail); } });
mock('../src/controllers/adminController.ts', { buildDeleteNotificationEmail: name => `Deleted: ${name}` });
mock('node-cron', { schedule: (...args) => { schedules.push(args); return args; } });
const billing = require('../src/services/renewalBilling.ts');
const cron = require('../src/utils/cronJobs.ts');

test('Kigali calendar boundaries define reminders, monthly non-compounding charges, and 12-month deactivation', () => {
  const cycle = policy.renewalCycle(at('2026-12-31T23:59:59Z'));
  assert.equal(cycle.year, 2027); assert.equal(cycle.dueAt.toISOString(), '2026-12-31T22:00:00.000Z');
  assert.equal(policy.reminderStage(cycle.dueAt, at('2026-09-30T21:59:59Z')), null);
  assert.equal(policy.reminderStage(cycle.dueAt, oct), 3);
  assert.equal(policy.reminderStage(cycle.dueAt, at('2026-10-31T22:00:00Z')), 2);
  assert.equal(policy.reminderStage(cycle.dueAt, at('2026-11-30T22:00:00Z')), 1);
  assert.equal(policy.lateMonths(cycle.dueAt, at('2026-12-31T21:59:59Z')), 0);
  assert.equal(policy.lateMonths(cycle.dueAt, cycle.dueAt), 1);
  assert.equal(policy.lateMonths(cycle.dueAt, at('2027-01-31T22:00:00Z')), 2);
  assert.equal(Number(policy.lateFee(50000, 2).total), 55000);
  assert.equal(Number(policy.lateFee(50000, 12).total), 80000);
  assert.equal(policy.deactivationDate(cycle.dueAt).toISOString(), '2027-12-31T22:00:00.000Z');
});

test('all maintenance runs twice per day at midnight and noon Kigali time', () => {
  reset(); cron.startCronJobs();
  assert.equal(schedules.length, 1); assert.equal(schedules[0][0], '0 0,12 * * *');
  assert.deepEqual(schedules[0][2], { timezone: 'Africa/Kigali', noOverlap: true, name: 'riqs-twice-daily-maintenance' });
});

test('October/November/December issue at most three reminders and reuse one invoice across all runs', async () => {
  reset(); await billing.runRenewalChecks(at('2026-09-29T22:00:00Z')); assert.equal(invoices.length, 1); assert.equal(mails.length, 0);
  for (const date of ['2026-09-30T22:00:00Z', '2026-10-01T10:00:00Z', '2026-10-31T22:00:00Z', '2026-11-01T10:00:00Z', '2026-11-30T22:00:00Z', '2026-12-01T10:00:00Z']) await billing.runRenewalChecks(at(date));
  assert.equal(invoices.length, 1); assert.equal(invoices[0].renewalYear, 2027); assert.equal(invoices[0].amount, 50000);
  assert.equal(mails.length, 3); assert.deepEqual(notices.map(n => n.stage), [3, 2, 1]);
});

test('members joining the reminder window late get one current notice instead of a catch-up burst', async () => {
  reset(); await billing.runRenewalChecks(at('2026-12-15T10:00:00Z'));
  assert.equal(mails.length, 1); assert.equal(notices[0].stage, 1);
});

test('payment clears reminders, penalties, and deactivation even while gateway CPD review is pending', async () => {
  for (const status of ['Paid', 'Pending_Verification']) {
    reset(); await billing.runRenewalChecks(oct);
    Object.assign(invoices[0], { status, clearedAt: at('2026-10-15T10:00:00Z'), providerTransactionId: status === 'Paid' ? null : 'gateway-1' });
    await billing.runRenewalChecks(at('2026-11-01T10:00:00Z'));
    await billing.runRenewalChecks(at('2028-01-01T10:00:00Z'));
    assert.equal(mails.length, 1); assert.equal(invoices.length, 1); assert.equal(invoices[0].amount, 50000); assert.equal(members[0].renewalDeactivatedAt, null);
  }
});

test('late fees use the fixed original amount, are idempotent twice daily, and appear as invoice items', async () => {
  reset(); await billing.runRenewalChecks(oct);
  await billing.runRenewalChecks(at('2027-01-01T00:00:00Z')); assert.equal(invoices[0].amount, 52500);
  await billing.runRenewalChecks(at('2027-01-01T10:00:00Z')); assert.equal(invoices[0].amount, 52500);
  application.category.annualRenewalFee = 90000;
  await billing.runRenewalChecks(at('2027-02-01T10:00:00Z')); assert.equal(invoices[0].amount, 55000);
  assert.equal(invoices[0].renewalBaseAmount, 50000); assert.equal(invoices[0].lateFeeMonths, 2); assert.equal(invoices[0].lateFeeAmount, 5000);
  assert.match(invoices[0].invoiceItems[1].description, /5%/); assert.equal(mails.length, 1);
});

test('pending proof keeps its quoted amount; rejected proof resumes accrual and unverified proof cannot avoid deactivation', async () => {
  reset(); await billing.runRenewalChecks(at('2027-01-15T10:00:00Z'));
  invoices[0].status = 'Pending_Verification'; await billing.runRenewalChecks(at('2027-02-15T10:00:00Z'));
  assert.equal(invoices[0].amount, 52500);
  invoices[0].status = 'Failed'; await billing.runRenewalChecks(at('2027-02-15T12:00:00Z')); assert.equal(invoices[0].amount, 55000);
  invoices[0].status = 'Pending_Verification'; await billing.runRenewalChecks(at('2028-01-01T10:00:00Z'));
  assert.ok(members[0].renewalDeactivatedAt); assert.equal(members.length, 1);
});

test('deactivation happens at 12 full months, preserves records and does not enter locked-account deletion', async () => {
  reset(); await billing.runRenewalChecks(at('2027-12-31T21:59:59Z')); assert.equal(members[0].renewalDeactivatedAt, null);
  await billing.runRenewalChecks(at('2027-12-31T22:00:00Z')); assert.ok(members[0].renewalDeactivatedAt);
  assert.equal(audits.filter(a => a.actionType === 'RENEWAL_ACCOUNT_DEACTIVATED').length, 1);
  await billing.runRenewalChecks(at('2028-01-01T10:00:00Z'));
  assert.equal(audits.filter(a => a.actionType === 'RENEWAL_ACCOUNT_DEACTIVATED').length, 1);
  await cron.cleanupExpiredLockedAccounts(at('2028-01-01T10:00:00Z')); assert.equal(members.length, 1); assert.equal(invoices.length, 1);
});

test('existing open invoices retain their principal and are reused; zero-fee categories are exempt', async () => {
  reset(); invoices.push({ id: 'old', memberId: 'member-1', applicationId: application.id, txType: 'Annual_Renewal', status: 'Unpaid', amount: 70000, currency: 'RWF', renewalYear: null, renewalBaseAmount: null, renewalDueAt: null, lateFeeMonths: 0, lateFeeAmount: 0 });
  await billing.runRenewalChecks(oct); assert.equal(invoices.length, 1); assert.equal(invoices[0].id, 'old'); assert.equal(invoices[0].renewalBaseAmount, 70000);
  reset(0); await billing.runRenewalChecks(at('2028-01-01T10:00:00Z')); assert.equal(invoices.length, 0); assert.equal(members[0].renewalDeactivatedAt, null);
});

test('failed reminder delivery is retried and successful delivery is not repeated', async () => {
  reset(); failMail = true; await billing.runRenewalChecks(oct);
  assert.equal(mails.length, 0); assert.equal(notices[0].sentAt, null); assert.match(notices[0].lastError, /SMTP/);
  failMail = false; await billing.runRenewalChecks(at('2026-10-01T10:00:00Z')); await billing.runRenewalChecks(at('2026-10-02T10:00:00Z'));
  assert.equal(mails.length, 1); assert.ok(notices[0].sentAt);
});

test('only explicitly locked accounts past their deadline are deleted', async () => {
  reset(); members.push({ ...members[0], id: 'staff-expired', systemRole: 'Reviewer', isLocked: true, lockedUntil: at('2026-09-30T00:00:00Z') });
  members.push({ ...members[0], id: 'staff-future', isLocked: true, lockedUntil: at('2026-12-01T00:00:00Z') });
  members.push({ ...members[0], id: 'staff-indefinite', isLocked: true, lockedUntil: null });
  await cron.cleanupExpiredLockedAccounts(oct); assert.equal(members.length, 3); assert.equal(members.some(m => m.id === 'staff-expired'), false);
});

// Exercise collection and clearance with the same persisted invoice used by the cron.
let requestedAmount;
mock('../src/services/receiptService.ts', { issuePaymentReceipt: async () => {} });
mock('../src/services/paymentGatewayService.ts', { normalizePhoneNumber: p => p, requestPayment: async ({ amount }) => { requestedAmount = amount; return { data: { success: true, status: 'INITIATED' } }; } });
mock('../src/controllers/applicantController.ts', { finalizeApplicationSubmission: async () => {} });
mock('../src/controllers/teacherController.ts', { finalizeStudentApplicationSubmission: async () => {} });
const paymentsController = require('../src/controllers/paymentController.ts');
async function call(handler, body) {
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ user: { id: 'member-1', email: 'finance@example.com' }, body }, res); return res;
}

test('manual renewal proof cannot reduce the invoice or bypass late fees', async () => {
  reset(); members[0].membershipExpiresAt = at('2025-12-31T23:59:59Z');
  const bill = await billing.ensureMemberRenewalInvoice('member-1');
  assert.ok(Number(bill.amount) > 50000);
  const body = { transactionId: bill.id, applicationId: application.id, amount: 50000, currency: 'RWF', txType: 'Annual_Renewal', paymentMethod: 'Manual_Payment', transactionReference: 'BANK-RENEWAL', receiptUrl: 'proof', cpdDocumentUrl: 'report' };
  assert.equal((await call(paymentsController.submitPayment, body)).statusCode, 400);
  const accepted = await call(paymentsController.submitPayment, { ...body, amount: Number(bill.amount) });
  assert.equal(accepted.statusCode, 201); assert.equal(invoices.length, 1); assert.equal(invoices[0].status, 'Pending_Verification');
});

test('gateway renewal rejects stale quotes, charges the stored total, and prevents a second in-flight attempt', async () => {
  reset(); members[0].membershipExpiresAt = at('2025-12-31T23:59:59Z');
  const bill = await billing.ensureMemberRenewalInvoice('member-1');
  const body = { mobilephone: '250788123456', cpdDocumentUrl: 'report', expectedCurrency: 'RWF', expectedAmount: 50000 };
  assert.equal((await call(paymentsController.initiateAnnualRenewalPayment, body)).statusCode, 400);
  assert.equal((await call(paymentsController.initiateAnnualRenewalPayment, { ...body, expectedAmount: Number(bill.amount) })).statusCode, 200);
  assert.equal(requestedAmount, Number(bill.amount)); assert.equal(invoices.length, 1);
  assert.equal((await call(paymentsController.initiateAnnualRenewalPayment, { ...body, expectedAmount: Number(bill.amount) })).statusCode, 409);
});

test('clearing an early renewal covers its named year rather than the year of payment', async () => {
  reset(); const bill = (await billing.ensureRenewalInvoice(prisma, 'member-1', oct, true)).invoice;
  bill.status = 'Pending_Verification'; bill.receiptUrl = 'proof'; bill.cpdDocumentUrl = 'report';
  const cleared = await call(paymentsController.verifyPayment, { transactionId: bill.id, action: 'Paid' });
  assert.equal(cleared.statusCode, 200);
  assert.equal(members[0].membershipExpiresAt.toISOString(), '2027-12-31T21:59:59.999Z');
});

test('a verified overdue renewal can reactivate the preserved account', async () => {
  reset(); members[0].membershipExpiresAt = at('2024-12-31T23:59:59Z');
  const bill = (await billing.ensureRenewalInvoice(prisma, 'member-1', new Date(), true)).invoice;
  members[0].renewalDeactivatedAt = new Date(); bill.status = 'Pending_Verification'; bill.receiptUrl = 'proof'; bill.cpdDocumentUrl = 'report';
  const cleared = await call(paymentsController.verifyPayment, { transactionId: bill.id, action: 'Paid' });
  assert.equal(cleared.statusCode, 200); assert.equal(members[0].renewalDeactivatedAt, null);
  assert.ok(audits.some(a => a.actionType === 'RENEWAL_ACCOUNT_REACTIVATED'));
});

test('late fees on APC-bundled membership apply only to its membership portion', async () => {
  reset(); members[0].membershipExpiresAt = at('2025-12-31T23:59:59Z');
  invoices.push({ id: 'apc-bundle', memberId: 'member-1', applicationId: application.id, txType: 'Stamp_Fee', upgradeAssessmentId: 'apc-1', membershipYears: 1, status: 'Unpaid', amount: 150000, currency: 'RWF', renewalYear: 2026, renewalDueAt: at('2025-12-31T22:00:00Z'), renewalBaseAmount: 50000, lateFeeMonths: 0, lateFeeAmount: 0, invoiceItems: [{ description: 'Second year membership fee', quantity: 1, unitAmount: 50000, amount: 50000 }, { description: 'APC + Stamp Fee', quantity: 1, unitAmount: 100000, amount: 100000 }] });
  await billing.runRenewalChecks(at('2026-02-01T10:00:00Z'));
  assert.equal(invoices.length, 1); assert.equal(invoices[0].amount, 155000); assert.equal(invoices[0].lateFeeAmount, 5000);
});


test('anniversary renewal reminders, coverage, penalties and deactivation follow November expiry', () => {
  const cycle = policy.renewalCycle(at('2027-11-04T08:00:00Z'));
  assert.equal(cycle.coverageUntil.toISOString(), '2028-11-04T08:00:00.000Z');
  assert.equal(cycle.noticeStart.toISOString(), '2027-08-04T08:00:00.000Z');
  assert.equal(policy.reminderStage(cycle.dueAt, at('2027-08-04T07:59:59Z')), null);
  assert.equal(policy.reminderStage(cycle.dueAt, at('2027-08-04T08:00:00Z')), 3);
  assert.equal(policy.reminderStage(cycle.dueAt, at('2027-09-04T08:00:00Z')), 2);
  assert.equal(policy.reminderStage(cycle.dueAt, at('2027-10-04T08:00:00Z')), 1);
  assert.equal(policy.lateMonths(cycle.dueAt, at('2027-12-04T07:59:59Z')), 1);
  assert.equal(policy.lateMonths(cycle.dueAt, at('2027-12-04T08:00:00Z')), 2);
  assert.equal(policy.deactivationDate(cycle.dueAt).toISOString(), '2028-11-04T08:00:00.000Z');
});


test('payment immediately prepares one next invoice and early maintenance sends no reminder', async () => {
  reset();
  members[0].membershipExpiresAt = at('2027-11-04T08:00:00Z');
  await billing.prepareNextRenewalInvoice(members[0].id);
  await billing.prepareNextRenewalInvoice(members[0].id);
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0].membershipCoverageUntil.toISOString(), '2028-11-04T08:00:00.000Z');
  assert.equal(invoices[0].amount, 50000);
  assert.equal(mails.length, 0);
  await billing.runRenewalChecks(at('2027-01-01T08:00:00Z'));
  assert.equal(invoices.length, 1); assert.equal(mails.length, 0);
});

test('verified renewal prepares the following year while replay cannot create duplicates', async () => {
  reset();
  const bill = await billing.ensureMemberRenewalInvoice(members[0].id, oct);
  bill.status = 'Pending_Verification'; bill.receiptUrl = 'proof'; bill.cpdDocumentUrl = 'report';
  const res = await call(paymentsController.verifyPayment, { transactionId: bill.id, action: 'Paid' });
  assert.equal(res.statusCode, 200);
  assert.equal(invoices.length, 2);
  assert.equal(invoices[1].status, 'Unpaid');
  assert.equal(invoices[1].renewalYear, 2028);
  assert.equal(invoices[1].amount, 50000);
  await billing.prepareNextRenewalInvoice(members[0].id);
  assert.equal(invoices.length, 2);
});


test('an unpaid category annual fee prevents another invoice for the same next year', async () => {
  reset();
  invoices.push({ id: 'category-fee', memberId: members[0].id, txType: 'First_Year_Fee', categoryActivationAssessmentId: 'apc-1', membershipYears: 1, status: 'Unpaid' });
  await billing.prepareNextRenewalInvoice(members[0].id);
  await billing.runRenewalChecks(oct);
  assert.equal(invoices.length, 1); assert.equal(mails.length, 0);
});

test('prepaying next year suppresses the old expiry reminders despite a new unpaid future invoice', async () => {
  reset();
  const bill = await billing.ensureMemberRenewalInvoice(members[0].id, oct);
  bill.status = 'Pending_Verification'; bill.receiptUrl = 'proof'; bill.cpdDocumentUrl = 'report';
  const cleared = await call(paymentsController.verifyPayment, { transactionId: bill.id, action: 'Paid' });
  assert.equal(cleared.statusCode, 200);
  assert.equal(invoices.length, 2);
  assert.equal(invoices[1].status, 'Unpaid');
  for (const date of ['2026-10-01T10:00:00Z', '2026-11-01T10:00:00Z', '2026-12-01T10:00:00Z']) {
    await billing.runRenewalChecks(at(date));
  }
  assert.equal(mails.length, 0);
  assert.equal(notices.length, 0);
  assert.equal(invoices.length, 2);
  // The following unpaid year is reminded only near the extended expiry.
  await billing.runRenewalChecks(at('2027-10-01T10:00:00Z'));
  assert.equal(mails.length, 1);
  assert.equal(notices[0].transactionId, invoices[1].id);
});
