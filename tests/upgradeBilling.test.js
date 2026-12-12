const { test, mock: testMock } = require('node:test');
// Keep the fixture's unpaid membership anniversary ahead of the test clock.
testMock.timers.enable({ apis: ['Date'], now: new Date('2026-11-01T00:00:00Z') });
const assert = require('node:assert/strict');
require('ts-node/register');
const { Prisma } = require('@prisma/client');
const { paidMembershipYears, upgradeInvoiceItems } = require('../src/services/upgradeBilling.ts');
let member, app, category, target, assessment, mentorship, payments, emails, receipts, requestedAmount;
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
    findUnique: async ({ where }) => where.id === app.id ? { ...app, category, member, mentorshipAssignment: mentorship, apcAssessments: assessment ? [assessment] : [] } : null,
    findFirst: async () => ({ ...app, category }),
    update: async ({ data }) => { app = { ...app, ...data }; if (data.categoryId === target.id) category = target; return app; }
  },
  mentorshipAssignment: { updateMany: async ({ where, data }) => { if (mentorship.status !== where.status) return { count: 0 }; mentorship = { ...mentorship, ...data }; return { count: 1 }; } },
  membershipCategory: { findFirst: async ({ where }) => where.categoryCode === target.categoryCode && where.location === category.location ? target : null },
  apcAssessment: {
    findFirst: async () => assessment,
    create: async ({ data }) => (assessment = { id: "assessment-new", ...data }),
    findUnique: async () => ({ ...assessment, member, application: { ...app, category, mentorshipAssignment: mentorship } }),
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
    const snapshot = structuredClone({ member, app, category, assessment, mentorship, payments });
    try { return await operation(prisma); }
    catch (e) { ({ member, app, category, assessment, mentorship, payments } = snapshot); throw e; }
  }
};
function mock(path, exports) { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; }
const resetAttempts = require('./support/paymentPrisma').paymentPrisma(prisma);
mock('../src/config/db.ts', { prisma });
mock('../src/config/mailer.ts', { sendRawMail: async mail => emails.push(mail), sendMail: async (...args) => emails.push(args) });
mock('../src/services/receiptService.ts', { issuePaymentReceipt: async id => receipts.push(id) });
mock('../src/services/paymentGatewayService.ts', { normalizePhoneNumber: p => p, requestPayment: async ({ amount }) => { requestedAmount = amount; return { data: { success: true, status: 'INITIATED' } }; } });
mock('../src/controllers/applicantController.ts', { finalizeApplicationSubmission: async () => {} });
mock('../src/controllers/teacherController.ts', { finalizeStudentApplicationSubmission: async () => {} });
const progression = require('../src/controllers/progressionController.ts');
const payment = require('../src/controllers/paymentController.ts');
const admin = require('../src/controllers/adminController.ts');
const response = () => ({ status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
async function call(handler, body, user = { id: 'member-1', email: 'admin@example.com', role: 'Admin' }) { const res = response(); await handler({ user, body }, res); return res; }
function reset(source = 'GrQS', years = 1, stamp = 100000) {
  resetAttempts();
  member = { id: 'member-1', fullName: 'Test Member', email: 'test@example.com', membershipId: 'RIQS-2026-GrQS-0001', membershipClass: source.startsWith('As') ? 'Associate' : 'Graduate', membershipExpiresAt: new Date(`202${years > 1 ? 7 : 6}-11-04T08:00:00Z`) };
  category = { id: 'source', categoryCode: source, categoryName: 'Current Category', location: 'Rwandan', annualRenewalFee: 50000, currency: 'RWF' };
  target = { id: 'target', categoryCode: source.endsWith('QST') ? 'TcQS' : 'PrQS', categoryName: 'Destination Category', annualRenewalFee: 200000, stampFee: stamp, currency: 'RWF' };
  app = { id: 'app-1', memberId: member.id, categoryId: category.id, status: 'Approved', pendingUpgradeClass: null };
  assessment = { id: 'assessment-1', memberId: member.id, applicationId: app.id, status: 'Requested', proposedStatus: null };
  mentorship = { id: 'mentorship-1', status: 'Pending_Admin_Review', apcReadiness: 'Ready' };
  payments = Array.from({ length: years }, (_, i) => ({ id: `paid-${i}`, memberId: member.id, applicationId: app.id, amount: 50000, currency: 'RWF', txType: i === 0 ? 'First_Year_Fee' : 'Annual_Renewal', status: 'Paid', clearedAt: now, createdAt: now }));
  emails = []; receipts = []; requestedAmount = null;
}
const approveMentorship = () => call(admin.approveMentorshipUpgrade, { applicationId: app.id });
const approveGrade = () => call(progression.approveAPCGrade, { assessmentId: assessment.id, decision: 'Approve' });
const invoice = () => payments.find(p => p.upgradeAssessmentId);
const scheduleBody = { applicationId: 'app-1', assessmentPeriodStart: '2027-01' };
async function submitManual() {
  return call(payment.submitPayment, { transactionId: invoice().id, applicationId: app.id, amount: invoice().amount, currency: 'RWF', txType: 'Stamp_Fee', paymentMethod: 'Manual_Payment', transactionReference: 'BANK-1', receiptUrl: 'proof' });
}
async function verify() { return call(payment.verifyPayment, { transactionId: invoice().id, action: 'Paid' }); }
async function pass() {
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 201);
  assert.equal((await call(progression.gradeAPC, { assessmentId: assessment.id, status: 'Passed' })).statusCode, 200);
  return approveGrade();
}

test('only confirmed membership money counts as paid years', () => {
  assert.equal(paidMembershipYears([{ txType: 'First_Year_Fee', status: 'Paid' }, { txType: 'Annual_Renewal', status: 'Pending_Verification', providerTransactionId: 'gateway', clearedAt: now }, { txType: 'Annual_Renewal', status: 'Pending_Verification' }, { txType: 'Annual_Renewal', status: 'Failed' }]), 2);
  assert.deepEqual(upgradeInvoiceItems(0, 50000, 100000).map(i => i.amount), [50000, 50000, 100000]);
});

test('mentorship approval issues and emails the 150K invoice before scheduling, grading or class change', async () => {
  reset(); const r = await approveMentorship(); assert.equal(r.statusCode, 200);
  assert.equal(mentorship.status, 'Approved'); assert.equal(assessment.status, 'Requested');
  assert.equal(invoice().amount, 150000);
  assert.deepEqual(invoice().invoiceItems.map(i => [i.description, i.amount]), [['Second year membership fee', 50000], ['APC + Stamp Fee', 100000]]);
  assert.equal(invoice().membershipCoverageUntil.toISOString(), '2027-11-04T08:00:00.000Z');
  assert.equal(member.membershipClass, 'Graduate'); assert.equal(app.pendingUpgradeClass, null);
  assert.equal(emails.length, 1); assert.match(emails[0].html, /150,000/);
  assert.equal((await approveMentorship()).statusCode, 400);
  assert.equal(payments.filter(p => p.upgradeAssessmentId).length, 1); assert.equal(emails.length, 1);
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402);
  assert.equal(assessment.status, 'Requested'); assert.equal(emails.length, 1);
});

test('Graduate and Associate QS/technologist routes charge only APC once two years are paid', async () => {
  for (const source of ['GrQS', 'AsQS', 'GrQST', 'AsQST']) {
    reset(source, 2); assert.equal((await approveMentorship()).statusCode, 200, source);
    assert.equal(invoice().amount, 100000); assert.equal(invoice().membershipYears, 0); assert.equal(invoice().invoiceItems.length, 1);
    assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402);
  }
});

test('approval reuses an unpaid renewal, and an unverified proof rolls the entire approval back', async () => {
  reset(); payments.push({ id: 'renewal', memberId: member.id, applicationId: app.id, txType: 'Annual_Renewal', status: 'Unpaid', amount: 50000, currency: 'RWF' });
  await approveMentorship(); assert.equal(invoice().id, 'renewal'); assert.equal(payments.length, 2);
  assert.equal((await call(payment.initiateAnnualRenewalPayment, { mobilephone: '250788123456', cpdDocumentUrl: 'report', expectedAmount: invoice().amount, expectedCurrency: 'RWF' })).statusCode, 409);
  reset(); payments.push({ id: 'renewal', memberId: member.id, txType: 'Annual_Renewal', status: 'Pending_Verification', clearedAt: null });
  assert.equal((await approveMentorship()).statusCode, 409);
  assert.equal(mentorship.status, 'Pending_Admin_Review'); assert.equal(invoice(), undefined); assert.equal(emails.length, 0);
  payments[1].clearedAt = now; payments[1].providerTransactionId = 'gateway';
  assert.equal((await approveMentorship()).statusCode, 200); assert.equal(invoice().amount, 100000);
});

test('manual APC payment must match the invoice, unlocks scheduling, and waits for a passed assessment', async () => {
  reset(); await approveMentorship();
  const amount = invoice().amount;
  assert.equal((await call(payment.submitPayment, { transactionId: invoice().id, applicationId: app.id, amount: 1, currency: 'RWF', txType: 'Stamp_Fee', paymentMethod: 'Manual_Payment', transactionReference: 'BAD' })).statusCode, 400);
  invoice().amount = amount;
  assert.equal((await submitManual()).statusCode, 201);
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402);
  assert.equal((await verify()).statusCode, 200);
  assert.equal(member.membershipClass, 'Graduate'); assert.equal(assessment.licenseIssued, undefined);
  const quoted = invoice().transactionReference;
  assert.equal((await pass()).statusCode, 200);
  assert.equal(member.membershipClass, 'Graduate'); assert.equal(assessment.licenseIssued, false);
  const activation = payments.find(p => p.categoryActivationAssessmentId);
  assert.equal(payments.filter(p => p.txType === 'Annual_Renewal' && p.status === 'Unpaid').length, 0);
  assert.equal(activation.amount, 200000); assert.equal(activation.status, 'Unpaid');
  assert.equal((await call(payment.submitPayment, { transactionId: activation.id, applicationId: app.id, amount: 200000, currency: 'RWF', txType: 'First_Year_Fee', paymentMethod: 'Manual_Payment', transactionReference: 'CATEGORY-PAID', receiptUrl: 'new-category-proof' })).statusCode, 201);
  assert.equal((await call(payment.verifyPayment, { transactionId: activation.id, action: 'Paid' })).statusCode, 200);
  assert.equal(member.membershipClass, 'Professional'); assert.equal(assessment.licenseIssued, true);
  assert.equal(member.membershipExpiresAt.toISOString(), '2028-11-04T08:00:00.000Z');
  assert.equal(invoice().transactionReference, quoted); assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 1);
  assert.equal(emails.filter(mail => !Array.isArray(mail) && mail.subject.includes('Payment Required')).length, 1);
  assert.equal(emails.at(-1)[1], 'membershipActivated'); assert.equal(receipts.length, 2);
  assert.equal((await approveGrade()).statusCode, 409);
});

test('gateway prepayment unlocks scheduling and activates Technologist only after council confirmation', async () => {
  reset('AsQST'); await approveMentorship();
  await call(payment.initiateUpgradeFeePayment, { transactionId: invoice().id, expectedAmount: invoice().amount, expectedCurrency: 'RWF', mobilephone: '250788123456' });
  assert.equal(requestedAmount, 150000);
  const providerId = invoice().providerTransactionId;
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'VALID');
  assert.equal(member.membershipClass, 'Associate'); assert.equal(invoice().status, 'Paid'); assert.equal(receipts.length, 1);
  assert.equal((await pass()).statusCode, 200); assert.equal(member.membershipClass, 'Associate');
  const activation = payments.find(p => p.categoryActivationAssessmentId);
  assert.equal((await call(payment.initiateFirstYearFeePayment, { transactionId: payments.find(p => p.categoryActivationAssessmentId)?.id || 'legacy', expectedAmount: 200000, expectedCurrency: 'RWF', mobilephone: '250788123456' })).statusCode, 200);
  assert.equal(requestedAmount, 200000);
  await payment.resolveProcessingFeePaymentByProviderId(payments.find(p => p.categoryActivationAssessmentId).providerTransactionId, 'VALID');
  assert.equal(member.membershipClass, 'Technologist');
  const expiry = member.membershipExpiresAt.toISOString();
  assert.equal(expiry, '2028-11-04T08:00:00.000Z');
  await payment.resolveProcessingFeePaymentByProviderId(payments.find(p => p.categoryActivationAssessmentId).providerTransactionId, 'VALID');
  assert.equal(member.membershipExpiresAt.toISOString(), expiry);
  const id = member.membershipId;
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'VALID');
  await payment.resolveProcessingFeePaymentByProviderId(providerId, 'FAILED');
  assert.equal(member.membershipId, id); assert.equal(receipts.length, 2); assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 1);
});

test('council confirmation never creates a late APC invoice or approves unpaid fees', async () => {
  for (const hasInvoice of [false, true]) {
    reset(); if (hasInvoice) await approveMentorship();
    assessment.status = 'Pending_Approval'; assessment.proposedStatus = 'Passed';
    const count = payments.length;
    const r = await approveGrade(); assert.equal(r.statusCode, 402);
    assert.equal(payments.length, count); assert.equal(assessment.status, 'Pending_Approval'); assert.equal(member.membershipClass, 'Graduate');
  }
});

test('no invoice is issued before mentorship approval, including when scheduling is attempted directly', async () => {
  reset(); const r = await call(progression.registerAPC, scheduleBody);
  assert.equal(r.statusCode, 409); assert.equal(invoice(), undefined); assert.equal(emails.length, 0);
});

test('failed payment preserves the early invoice for retry without issuing another', async () => {
  reset(); await approveMentorship();
  await call(payment.initiateUpgradeFeePayment, { transactionId: invoice().id, expectedAmount: invoice().amount, expectedCurrency: 'RWF', mobilephone: '250788123456' });
  await payment.resolveProcessingFeePaymentByProviderId(invoice().providerTransactionId, 'FAILED');
  assert.equal(invoice().status, 'Failed'); assert.equal(member.membershipClass, 'Graduate'); assert.equal(app.pendingUpgradeClass, null);
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402); assert.equal(payments.filter(p => p.upgradeAssessmentId).length, 1);
});

test('bulk scheduling blocks unpaid candidates without sending scheduling email', async () => {
  reset(); await approveMentorship();
  const r = await call(progression.bulkScheduleApc, { applicationIds: [app.id, app.id], assessmentPeriodStart: '2027-01' });
  assert.equal(r.statusCode, 402); assert.equal(r.body.results.length, 1); assert.equal(assessment.status, 'Requested');
  assert.equal(emails.filter(mail => Array.isArray(mail) && mail[1] === 'apc_scheduled').length, 0);
  invoice().status = 'Paid'; invoice().membershipYears = 0;
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 402);
});

test('free APC still needs two paid years and never shortens future membership coverage', async () => {
  reset('GrQST', 2, 0); target.annualRenewalFee = 0; member.membershipExpiresAt = new Date('2090-12-31T23:59:59Z');
  await approveMentorship(); assert.equal(invoice().status, 'Paid'); assert.equal(invoice().amount, 0);
  assert.equal(member.membershipExpiresAt.toISOString(), '2090-12-31T23:59:59.000Z');
  assert.equal((await pass()).statusCode, 200); assert.equal(member.membershipClass, 'Technologist');
});

test('legacy Professional first-year bills cannot trigger another stamp invoice or a new collection', async () => {
  reset(); app.pendingUpgradeClass = 'Professional'; app.pendingUpgradeCategoryId = target.id; app.pendingUpgradeCertCode = 'PrQS';
  payments.push({ id: 'legacy', memberId: member.id, applicationId: app.id, txType: 'First_Year_Fee', amount: 200000, currency: 'RWF', status: 'Pending_Verification', receiptUrl: 'proof' });
  const r = await call(payment.verifyPayment, { transactionId: 'legacy', action: 'Paid' });
  assert.equal(r.statusCode, 409); assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 0);
  payments.at(-1).status = 'Unpaid';
  assert.equal((await call(payment.initiateFirstYearFeePayment, { transactionId: payments.find(p => p.categoryActivationAssessmentId)?.id || 'legacy', expectedAmount: 200000, expectedCurrency: 'RWF', mobilephone: '250788123456' })).statusCode, 409);
  assert.equal(requestedAmount, null);
});

// Prisma's real array transaction defers execution until submitted. These mocks normally
// resolve eagerly, so retain independent snapshots to catch a later stale expiry write.
test('Associate manual and gateway activation preserve the newly extended expiry', async () => {
  for (const gateway of [false, true]) {
    reset(); member.membershipExpiresAt = new Date('2026-07-17T17:49:09Z');
    app.pendingUpgradeClass = 'Associate'; app.pendingUpgradeCategoryId = target.id; app.pendingUpgradeCertCode = 'AsQS';
    const fee = { id: 'associate-fee', memberId: member.id, applicationId: app.id, txType: 'First_Year_Fee', amount: 50000, currency: 'RWF', status: 'Pending_Verification', clearedAt: null, receiptUrl: 'proof' };
    payments.push(fee);
    if (gateway) {
      const attempt = await prisma.gatewayPaymentAttempt.create({ data: { transactionId: fee.id, providerReference: 'associate-provider', amount: fee.amount, currency: fee.currency } });
      fee.providerTransactionId = attempt.providerReference;
      await payment.applyGatewayFeeResult(fee, 'VALID');
    }
    else assert.equal((await call(payment.verifyPayment, { transactionId: fee.id, action: 'Paid' })).statusCode, 200);
    assert.equal(member.membershipClass, 'Associate'); assert.ok(member.membershipExpiresAt > new Date());
    assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 0);
  }
});

test('invoice failure rolls back newly created assessment and mentorship approval without emailing', async () => {
  reset(); assessment = null;
  const create = prisma.financialTransaction.create;
  prisma.financialTransaction.create = async () => { throw new Error('temporary invoice failure'); };
  try {
    assert.equal((await approveMentorship()).statusCode, 500);
    assert.equal(assessment, null); assert.equal(mentorship.status, 'Pending_Admin_Review'); assert.equal(emails.length, 0);
  } finally { prisma.financialTransaction.create = create; }
});
test('clearance failure is retryable and does not mark a failed write paid or send a receipt', async () => {
  reset(); await approveMentorship(); await submitManual();
  const update = prisma.apcAssessment.update;
  prisma.apcAssessment.update = async () => { throw new Error('temporary assessment write failure'); };
  try {
    assert.equal((await verify()).statusCode, 500);
    assert.equal(invoice().status, 'Pending_Verification'); assert.equal(member.membershipClass, 'Graduate'); assert.equal(receipts.length, 0);
  } finally { prisma.apcAssessment.update = update; }
  assert.equal((await verify()).statusCode, 200); assert.equal(invoice().status, 'Paid'); assert.equal(receipts.length, 1);
});
test('an existing paid invoice cannot bypass revoked mentorship approval', async () => {
  reset(); await approveMentorship(); await submitManual(); await verify();
  mentorship.status = 'Pending_Admin_Review';
  assert.equal((await call(progression.registerAPC, scheduleBody)).statusCode, 409);
  assert.equal(assessment.status, 'Requested');
});

test('paying a reconciled historical stamp bill completes its passed APC without changing membership ID', async () => {
  reset('GrQS', 2); await approveMentorship();
  member.membershipClass = 'Professional'; const membershipId = member.membershipId;
  assessment.status = 'Passed'; assessment.licenseIssued = false;
  await submitManual(); assert.equal((await verify()).statusCode, 200);
  assert.equal(member.membershipId, membershipId); assert.equal(assessment.stampFeePaid, true); assert.equal(assessment.licenseIssued, true);
  assert.equal(payments.filter(p => p.txType === 'Stamp_Fee').length, 1);
});
