const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');

let application, correctionSource, payments, history, notifications;

function reset(status, paymentRows, { correctionFrom = 'Under_Review', fee = 10000, code = 'FIRM' } = {}) {
  application = {
    id: 'app-1', memberId: 'member-1', categoryId: 'category-1', status, entityType: 'Firm',
    category: { categoryName: 'Firm', categoryCode: code, processingFee: fee, annualRenewalFee: 0 },
    member: { id: 'member-1', email: 'applicant@example.com', fullName: 'Applicant' }
  };
  correctionSource = correctionFrom;
  payments = paymentRows;
  history = [];
  notifications = [];
}

const payment = (status, amount = 10000, txType = 'Processing_Fee') => ({ status, amount, txType });

function applyUpdate({ where, data }) {
  assert.equal(where.id, application.id);
  assert.equal(where.categoryId, application.categoryId);
  if (where.status !== application.status) return false;

  const requiredFee = where.financialTransactions?.some;
  if (requiredFee) {
    assert.deepEqual(requiredFee, { ...payment('Paid', application.category.processingFee), currency: 'RWF' });
    if (!payments.some(row => row.txType === requiredFee.txType && row.status === requiredFee.status && row.amount === requiredFee.amount)) return false;
  }

  Object.assign(application, data);
  return true;
}

const query = run => ({ then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject) });
const prisma = {
  $transaction: async operations => {
    if (typeof operations === 'function') return operations(prisma);
    for (const operation of operations) await operation;
  },
  application: {
    findUnique: async () => ({ ...application, financialTransactions: payments.filter(row => row.txType === 'Processing_Fee') }),
    findUniqueOrThrow: async () => ({ ...application }),
    updateMany: async params => ({ count: Number(applyUpdate(params)) }),
    update: params => query(() => {
      if (!applyUpdate(params)) throw Object.assign(new Error('No matching record'), { code: 'P2025' });
    })
  },
  applicationStatusHistory: {
    findFirst: async () => ({ oldStatus: correctionSource }),
    create: ({ data }) => query(() => history.push(data))
  },
  mentorshipAssignment: { findUnique: async () => null },
  applicationReview: { deleteMany: () => query(() => {}) },
  auditLog: { create: () => query(() => {}) }
};

for (const [moduleName, exports] of [
  ['../src/config/db.ts', { prisma }],
  ['../src/config/mailer.ts', { sendMail: async (_, template) => notifications.push(template) }]
]) {
  const path = require.resolve(moduleName);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
}

const { finalizeApplicationSubmission } = require('../src/controllers/applicantController.ts');
const { handleApproverDecision, handleReviewerAction } = require('../src/controllers/adminController.ts');

async function call(handler, role, action) {
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ user: { id: 'staff', email: 'staff@example.com', role }, body: { applicationId: application.id, action, notes: 'Review note' } }, res);
  return res;
}

test('corrected applications wait for Secretariat forwarding when the fee is awaiting verification or the correction came from the Secretariat', async () => {
  for (const [correctionFrom, payments] of [
    ['Under_Review', [payment('Pending_Verification')]],
    ['Under_Review', [payment('Paid', 5000), payment('Pending_Verification')]],
    ['Pending', [payment('Paid')]]
  ]) {
    reset('Correction_Required', payments, { correctionFrom });
    const result = await finalizeApplicationSubmission(application.id);
    assert.equal(result.application.status, 'Pending');
    assert.equal(history[0].newStatus, 'Pending');
    assert.deepEqual(notifications, ['applicationSubmitted']);
  }
});

test('a reviewer correction returns to the reviewers when the current fee has cleared', async () => {
  reset('Correction_Required', [payment('Failed'), payment('Paid')]);
  const result = await finalizeApplicationSubmission(application.id);
  assert.equal(result.application.status, 'Under_Review');
  assert.equal(history[0].newStatus, 'Under_Review');
  assert.deepEqual(notifications, ['applicationResubmitted']);
});

test('the Secretariat can forward only a cleared current processing fee or an exempt application', async () => {
  for (const rows of [[], [payment('Failed')], [payment('Pending_Verification')], [payment('Paid', 5000)], [payment('Paid', 10000, 'First_Year_Fee')]]) {
    reset('Pending', rows);
    assert.equal((await call(handleReviewerAction, 'Admin', 'ForwardToReviewers')).statusCode, 400);
    assert.equal(application.status, 'Pending');
    assert.deepEqual(history, []);
  }

  for (const [rows, options] of [[[payment('Failed'), payment('Paid')], {}], [[], { fee: 0 }], [[], { code: 'QST' }]]) {
    reset('Pending', rows, options);
    assert.equal((await call(handleReviewerAction, 'Admin_Assistant', 'ForwardToReviewers')).statusCode, 200);
    assert.equal(application.status, 'Under_Review');
    assert.equal(history[0].newStatus, 'Under_Review');
  }
});

test('an application that reached the approval stage with an uncleared fee cannot be approved or returned to reviewers', async () => {
  reset('Pending_Approval', [payment('Pending_Verification')]);
  for (const action of ['Approve', 'ReturnForCorrection']) {
    assert.equal((await call(handleApproverDecision, 'Approver', action)).statusCode, 409);
    assert.equal(application.status, 'Pending_Approval');
  }

  reset('Pending_Approval', [payment('Paid')]);
  assert.equal((await call(handleApproverDecision, 'Approver', 'Approve')).statusCode, 200);
  assert.equal(application.status, 'Approved');
});
