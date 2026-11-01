const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const { Prisma } = require('@prisma/client');
const { paidMembershipYears, upgradeInvoiceItems } = require('../src/services/upgradeBilling.ts');
let member, app, category, target, assessment, payments, emails, receipts, requestedAmount;
const now = new Date('2026-02-01T00:00:00Z');
const clean = data => Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Prisma.Decimal.isDecimal(value) ? Number(value) : value]));
const enrich = p => p && ({ ...p, member, application: { ...app, category, pendingUpgradeCategory: target } });
function matches(p, w) {
  return Object.entries(w || {}).every(([key, value]) => {
    if (value && typeof value === 'object') {
      if ('in' in value) return value.in.includes(p[key]);
      if ('not' in value) return p[key] !== value.not && p[key] !== undefined;
      if ('gt' in value) return p[key] > value.gt;
      return true;
    }
    return value === undefined || p[key] === value;
  });
}
const prisma = {
  member: {
    findUnique: async ({ where }) => where.id ? member : null,
    findMany: async () => [],
    update: async ({ data }) => (member = { ...member, ...data })
  },
  application: {
    findUnique: async ({ where }) => where.id === app.id ? { ...app, category } : null,
    findFirst: async () => ({ ...app, category }),
    update: async ({ data }) => { app = { ...app, ...data }; if (data.categoryId === target.id) category = target; return app; }
  },
  membershipCategory: { findFirst: async ({ where }) => where.categoryCode === target.categoryCode && where.location === category.location ? target : null },
  apcAssessment: {
    findFirst: async () => assessment,
    create: async ({ data }) => (assessment = { id: "assessment-new", ...data }),
    findUnique: async () => ({ ...assessment, member, application: { ...app, category } }),
    update: async ({ data }) => (assessment = { ...assessment, ...data })
  },
  financialTransaction: {
    findMany: async ({ where }) => payments.filter(p => matches(p, where)),
    findFirst: async ({ where }) => payments.find(p => matches(p, where)) || null,
    findUnique: async ({ where }) => enrich(payments.find(p => matches(p, where))),
    findUniqueOrThrow: async ({ where }) => { const p = enrich(payments.find(p => matches(p, where))); if (!p) throw new Error('not found'); return p; },
    create: async ({ data }) => { const p = { id: `invoice-${payments.length}`, createdAt: now, clearedAt: null, ...clean(data) }; payments.push(p); return p; },
    update: async ({ where, data }) => { const i = payments.findIndex(p => matches(p, where)); assert.notEqual(i, -1); return payments[i] = { ...payments[i], ...clean(data) }; }
  },
  auditLog: { create: async ({ data }) => data },
  $transaction: async operation => {
    if (Array.isArray(operation)) return Promise.all(operation);
    const snapshot = structuredClone({ member, app, category, assessment, payments });
    try { return await operation(prisma); }
    catch (e) { ({ member, app, category, assessment, payments } = snapshot); throw e; }
  }
};
function mock(path, exports) { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; }
mock('../src/config/db.ts', { prisma });
mock('../src/config/mailer.ts', { sendRawMail: async mail => emails.push(mail), sendMail: async (...args) => emails.push(args) });
mock('../src/services/receiptService.ts', { issuePaymentReceipt: async id => receipts.push(id) });
mock('../src/services/paymentGatewayService.ts', { normalizePhoneNumber: p => p, requestPayment: async ({ amount }) => { requestedAmount = amount; return { data: { success: true, status: 'INITIATED' } }; } });
mock('../src/controllers/applicantController.ts', { finalizeApplicationSubmission: async () => {} });
mock('../src/controllers/teacherController.ts', { finalizeStudentApplicationSubmission: async () => {} });
const progression = require('../src/controllers/progressionController.ts');
const payment = require('../src/controllers/paymentController.ts');
const response = () => ({ status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
async function call(handler, body, user = { id: 'member-1', email: 'admin@example.com' }) { const res = response(); await handler({ user, body }, res); return res; }
function reset(source = 'GrQS', years = 1, stamp = 100000) {
  member = { id: 'member-1', fullName: 'Test Member', email: 'test@example.com', membershipId: 'RIQS-2026-GrQS-0001', membershipClass: source.startsWith('As') ? 'Associate' : 'Graduate', membershipExpiresAt: new Date(`202${years > 1 ? 7 : 6}-12-31T23:59:59Z`) };
  category = { id: 'source', categoryCode: source, categoryName: 'Current Category', location: 'Rwandan', annualRenewalFee: 50000, currency: 'RWF' };
  target = { id: 'target', categoryCode: source.endsWith('QST') ? 'TcQS' : 'PrQS', categoryName: 'Destination Category', annualRenewalFee: 200000, stampFee: stamp, currency: 'RWF' };
  app = { id: 'app-1', memberId: member.id, categoryId: category.id, status: 'Approved', pendingUpgradeClass: null };
  assessment = { id: 'assessment-1', memberId: member.id, applicationId: app.id, status: 'Pending_Approval', proposedStatus: 'Passed', proposedScorePercentage: 80 };
  payments = Array.from({ length: years }, (_, i) => ({ id: `paid-${i}`, memberId: member.id, applicationId: app.id, amount: 50000, currency: 'RWF', txType: i === 0 ? 'First_Year_Fee' : 'Annual_Renewal', status: 'Paid', clearedAt: now, createdAt: now }));
  emails = []; receipts = []; requestedAmount = null;
}
const approve = () => call(progression.approveAPCGrade, { assessmentId: assessment.id, decision: 'Approve' });
const invoice = () => payments.find(p => p.upgradeAssessmentId);

test('only confirmed membership payments count toward two paid years', () => {
  assert.equal(paidMembershipYears([
    { txType: 'First_Year_Fee', status: 'Paid' },
    { txType: 'Annual_Renewal', status: 'Pending_Verification', providerTransactionId: 'gateway', clearedAt: now },
    { txType: 'Annual_Renewal', status: 'Pending_Verification' },
    { txType: 'Annual_Renewal', status: 'Failed' },
    { txType: 'Annual_Renewal', status: 'Refunded' },
    { txType: 'Processing_Fee', status: 'Paid' },
    { txType: 'Stamp_Fee', status: 'Paid', membershipYears: 0 }
  ]), 2);
  assert.deepEqual(upgradeInvoiceItems(3, 50000, 100000).map(p => p.amount), [100000]);
  assert.deepEqual(upgradeInvoiceItems(0, 50000, 100000).map(p => p.amount), [50000, 50000, 100000]);
});

test('first year paid produces an emailed 150,000 invoice without a new-category annual charge', async () => {
  reset(); assert.equal((await approve()).statusCode, 200);
  assert.equal(invoice().amount, 150000);
  assert.deepEqual(invoice().invoiceItems.map(i => [i.description, i.amount]), [['Second year membership fee', 50000], ['APC + Stamp Fee', 100000]]);
  assert.equal(invoice().membershipYears, 1);
  assert.equal(invoice().membershipCoverageUntil.toISOString(), '2027-12-31T23:59:59.000Z');
  assert.equal(member.membershipClass, 'Graduate'); assert.equal(app.pendingUpgradeClass, 'Professional');
  for (const amount of ['50,000', '100,000', '150,000']) assert.ok(emails[0].html.includes(amount));
  assert.equal((await approve()).statusCode, 409);
  assert.equal(payments.filter(p => p.upgradeAssessmentId).length, 1); assert.equal(emails.length, 1);
});

test('all Graduate and Associate routes invoice only 100,000 once two years are paid', async () => {
  for (const source of ['GrQS', 'AsQS', 'GrQST', 'AsQST']) {
    reset(source, 2); assert.equal((await approve()).statusCode, 200, source);
    assert.equal(invoice().amount, 100000); assert.equal(invoice().membershipYears, 0); assert.equal(invoice().invoiceItems.length, 1);
    assert.equal(app.pendingUpgradeClass, source.endsWith('QST') ? 'Technologist' : 'Professional');
  }
});

test('an existing open renewal is included rather than billed twice', async () => {
  reset(); payments.push({ id: 'open-renewal', memberId: member.id, applicationId: app.id, txType: 'Annual_Renewal', status: 'Unpaid', amount: 50000, currency: 'RWF' });
  await approve(); assert.equal(invoice().id, 'open-renewal'); assert.equal(payments.length, 2);
  assert.equal((await call(payment.initiateAnnualRenewalPayment, { mobilephone: '250788123456', cpdDocumentUrl: 'report' })).statusCode, 409);
});

test('unverified proof blocks approval; gateway-confirmed renewal is credited before CPD review', async () => {
  reset(); payments.push({ id: 'renewal', memberId: member.id, txType: 'Annual_Renewal', status: 'Pending_Verification', clearedAt: null });
  assert.equal((await approve()).statusCode, 409);
  assert.equal(assessment.status, 'Pending_Approval'); assert.equal(invoice(), undefined); assert.equal(emails.length, 0);
  payments[1].clearedAt = now; payments[1].providerTransactionId = 'gateway';
  assert.equal((await approve()).statusCode, 200); assert.equal(invoice().amount, 100000);
});

test('manual proof must match the full invoice and activation waits for staff verification', async () => {
  reset(); await approve();
  const body = { transactionId: invoice().id, applicationId: app.id, amount: 1, currency: 'RWF', txType: 'Stamp_Fee', paymentMethod: 'Manual_Payment', transactionReference: 'BANK-1', receiptUrl: 'receipt' };
  assert.equal((await call(payment.submitPayment, body)).statusCode, 400);
  assert.equal((await call(payment.submitPayment, { ...body, amount: 150000 })).statusCode, 201);
  assert.equal(member.membershipClass, 'Graduate');
  assert.equal((await call(payment.verifyPayment, { transactionId: invoice().id, action: 'Paid' })).statusCode, 200);
  assert.equal(member.membershipClass, 'Professional'); assert.equal(app.categoryId, target.id);
  assert.equal(member.membershipExpiresAt.toISOString(), '2027-12-31T23:59:59.000Z');
  assert.equal(assessment.stampFeePaid, true); assert.equal(assessment.licenseIssued, true); assert.equal(app.pendingUpgradeClass, null);
  assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 1); assert.equal(receipts.length, 1);
});

test('Mobile Money pays the stored total and activates the upgrade once', async () => {
  reset('AsQST'); await approve();
  const res = await call(payment.initiateUpgradeFeePayment, { transactionId: invoice().id, mobilephone: '250788123456', amount: 1 });
  assert.equal(res.statusCode, 200); assert.equal(requestedAmount, 150000); assert.equal(member.membershipClass, 'Associate');
  const providerId = invoice().providerTransactionId;
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'VALID');
  assert.equal(invoice().status, 'Paid'); assert.equal(member.membershipClass, 'Technologist');
  assert.equal(member.membershipExpiresAt.toISOString(), '2027-12-31T23:59:59.000Z'); assert.equal(assessment.stampFeePaid, true);
  const membershipId = member.membershipId;
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'VALID');
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'FAILED');
  assert.equal(member.membershipId, membershipId); assert.equal(receipts.length, 1);
  assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 1);
});

test('failed gateway payment preserves the pending upgrade for retry', async () => {
  reset(); await approve(); await call(payment.initiateUpgradeFeePayment, { transactionId: invoice().id, mobilephone: '250788123456' });
  await payment.resolveProcessingFeePaymentByProviderId(invoice().providerTransactionId, 'FAILED');
  assert.equal(invoice().status, 'Failed'); assert.equal(member.membershipClass, 'Graduate'); assert.equal(app.pendingUpgradeClass, 'Professional'); assert.equal(receipts.length, 0);
});

test('grading and failed assessments never issue upgrade invoices', async () => {
  reset(); assessment.status = 'Scheduled';
  assert.equal((await call(progression.gradeAPC, { assessmentId: assessment.id, status: 'Failed' })).statusCode, 200);
  assert.equal(invoice(), undefined); assert.equal(emails.length, 0);
  assert.equal((await approve()).statusCode, 200); assert.equal(invoice(), undefined); assert.equal(app.pendingUpgradeClass, null);
});

test('zero balance activates without a zero-value payment request', async () => {
  reset('GrQST', 2, 0); assert.equal((await approve()).statusCode, 200);
  assert.equal(invoice().amount, 0); assert.equal(invoice().status, 'Paid'); assert.equal(member.membershipClass, 'Technologist'); assert.equal(app.pendingUpgradeClass, null);
  assert.match(emails[0].html, /invoice is cleared/);
});

test('activation failure rolls back clearance so the provider callback can retry safely', async () => {
  reset(); await approve();
  await call(payment.initiateUpgradeFeePayment, { transactionId: invoice().id, mobilephone: '250788123456' });
  const providerId = invoice().providerTransactionId;
  const update = prisma.apcAssessment.update;
  prisma.apcAssessment.update = async () => { throw new Error('temporary write failure'); };
  try { await assert.rejects(payment.resolveProcessingFeePaymentByProviderId(providerId, 'VALID'), /temporary write failure/); }
  finally { prisma.apcAssessment.update = update; }
  assert.equal(invoice().status, 'Pending_Verification'); assert.equal(member.membershipClass, 'Graduate');
  assert.equal(app.pendingUpgradeClass, 'Professional'); assert.equal(receipts.length, 0);
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'VALID');
  assert.equal(invoice().status, 'Paid'); assert.equal(member.membershipClass, 'Professional'); assert.equal(receipts.length, 1);
});

test('previously issued APC first-year invoices remain payable on their original terms', async () => {
  reset(); app.pendingUpgradeClass = 'Professional'; app.pendingUpgradeCategoryId = target.id; app.pendingUpgradeCertCode = 'PrQS';
  payments.push({ id: 'legacy-upgrade', memberId: member.id, applicationId: app.id, amount: 200000, currency: 'RWF', txType: 'First_Year_Fee', status: 'Pending_Verification', clearedAt: null });
  const r = await call(payment.verifyPayment, { transactionId: 'legacy-upgrade', action: 'Paid' });
  assert.equal(r.statusCode, 200); assert.equal(member.membershipClass, 'Professional');
  assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 1);
});

const scheduleBody = { applicationId: 'app-1', assessmentPeriodStart: '2027-01' };
function requested(source = 'GrQS', years = 1) { reset(source, years); assessment.status = 'Requested'; assessment.proposedStatus = null; }

test('scheduling unpaid APC creates an invoice, returns payment required, and never sets a date', async () => {
  requested(); const r = await call(progression.registerAPC, scheduleBody);
  assert.equal(r.statusCode, 402); assert.match(r.body.error, /APC \+ Stamp Fee/); assert.match(r.body.error, /two membership years/);
  assert.equal(assessment.status, 'Requested'); assert.equal(assessment.assessmentPeriodStart, undefined);
  assert.equal(invoice().amount, 150000); assert.equal(emails.length, 1);
  await call(progression.registerAPC, scheduleBody);
  assert.equal(payments.filter(p => p.upgradeAssessmentId).length, 1); assert.equal(emails.length, 1);
});

test('two paid membership years still require APC payment before scheduling for Graduate and Associate routes', async () => {
  for (const source of ['GrQS', 'AsQS', 'GrQST', 'AsQST']) {
    requested(source, 2); assessment.stampFeePaid = true;
    const r = await call(progression.registerAPC, scheduleBody);
    assert.equal(r.statusCode, 402); assert.equal(invoice().amount, 100000); assert.equal(assessment.status, 'Requested');
  }
});

test('manual prepayment unlocks scheduling but upgrade requires a passed assessment and council confirmation', async () => {
  requested(); await call(progression.registerAPC, scheduleBody);
  const fee = invoice();
  await call(payment.submitPayment, { transactionId: fee.id, applicationId: app.id, amount: 150000, currency: 'RWF', txType: 'Stamp_Fee', paymentMethod: 'Manual_Payment', transactionReference: 'PRE-APC', receiptUrl: 'proof' });
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402);
  assert.equal((await call(payment.verifyPayment, { transactionId: fee.id, action: 'Paid' })).statusCode, 200);
  assert.equal(member.membershipClass, 'Graduate'); assert.equal(app.pendingUpgradeClass, null); assert.equal(assessment.licenseIssued, undefined);
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 201);
  assert.equal(assessment.status, 'Scheduled'); assert.equal(member.membershipClass, 'Graduate');
  await call(progression.gradeAPC, { assessmentId: assessment.id, status: 'Passed' });
  assert.equal(member.membershipClass, 'Graduate');
  assert.equal((await approve()).statusCode, 200);
  assert.equal(member.membershipClass, 'Professional'); assert.equal(assessment.licenseIssued, true);
  assert.equal(payments.filter(p => p.upgradeAssessmentId).length, 1);
  assert.equal(invoice().amount, 150000); assert.equal(invoice().status, 'Paid');
});

test('gateway prepayment unlocks assessment scheduling without activating an upgrade', async () => {
  requested('AsQST'); await call(progression.registerAPC, scheduleBody);
  await call(payment.initiateUpgradeFeePayment, { transactionId: invoice().id, mobilephone: '250788123456' });
  await payment.resolveProcessingFeePaymentByProviderId(invoice().providerTransactionId, 'VALID');
  assert.equal(member.membershipClass, 'Associate'); assert.equal(invoice().status, 'Paid'); assert.equal(receipts.length, 1);
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 201);
});

test('bulk scheduling reports blocked candidates and sends no scheduling email for them', async () => {
  requested();
  const r = await call(progression.bulkScheduleApc, { applicationIds: [app.id, app.id], assessmentPeriodStart: '2027-01' });
  assert.equal(r.statusCode, 402); assert.equal(r.body.results.length, 1); assert.equal(r.body.results[0].success, false);
  assert.match(r.body.results[0].error, /must be paid and verified/); assert.equal(assessment.status, 'Requested');
  assert.equal(emails.filter(mail => Array.isArray(mail) && mail[1] === 'apc_scheduled').length, 0);
  invoice().status = 'Paid';
  const partial = await call(progression.bulkScheduleApc, { applicationIds: [app.id, 'missing-app'], assessmentPeriodStart: '2027-01' });
  assert.equal(partial.statusCode, 200); assert.equal(partial.body.results[0].success, true); assert.equal(partial.body.results[1].success, false);
});

test('a paid APC-only invoice never bypasses an unpaid second membership year', async () => {
  requested(); await call(progression.registerAPC, scheduleBody); invoice().membershipYears = 0; invoice().status = 'Paid';
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402); assert.equal(assessment.status, 'Requested');
});
