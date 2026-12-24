const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const databaseUrl = process.env.PAYMENT_COLLECTION_TEST_DATABASE_URL;
if (!databaseUrl) {
  test('payment collection concurrency and reconciliation against PostgreSQL', { skip: 'Set PAYMENT_COLLECTION_TEST_DATABASE_URL to a disposable test database' }, () => {});
} else {
  process.env.DATABASE_URL = databaseUrl;
  require('ts-node/register');
  const { prisma } = require('../src/config/db.ts');
  let gatewayCalls = [];
  let gatewayReply = async () => ({ httpStatus: 200, data: { success: true, status: 'PENDING' } });
  let gatewayStatus = 'PENDING';
  function mock(moduleName, exports) {
    const path = require.resolve(moduleName);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  }
  mock('../src/config/mailer.ts', { sendMail: async () => {}, sendRawMail: async () => {} });
  mock('../src/services/receiptService.ts', { issuePaymentReceipt: async () => {} });
  mock('../src/services/paymentGatewayService.ts', {
    normalizePhoneNumber: phone => phone,
    requestPayment: async payload => { gatewayCalls.push(payload); return gatewayReply(payload); },
    getTransactionStatus: async () => ({ data: { success: true, status: gatewayStatus } })
  });
  const controller = require('../src/controllers/paymentController.ts');
  const { handleApproverDecision } = require('../src/controllers/adminController.ts');
  const { createOrUpdateApplication } = require('../src/controllers/applicantController.ts');
  after(async () => prisma.$disconnect());

  async function fixture({ status = 'Approved', amount = 50000, txType = 'First_Year_Fee', invoiceStatus = 'Unpaid' } = {}) {
    const member = await prisma.member.create({ data: { email: `${randomUUID()}@example.invalid`, fullName: 'Payment Test', passwordHash: 'test', membershipId: `TEST-${randomUUID()}`, membershipExpiresAt: new Date('2030-12-31') } });
    const category = await prisma.membershipCategory.create({ data: { categoryName: `Payment Test ${randomUUID()}`, categoryCode: 'GrQS', location: 'Rwandan', entityType: 'Individual', processingFee: 10000, annualRenewalFee: 50000 } });
    const app = await prisma.application.create({ data: { memberId: member.id, categoryId: category.id, status, practiceLocation: 'Rwandan', entityType: 'Individual' } });
    const invoice = await prisma.financialTransaction.create({ data: { memberId: member.id, applicationId: app.id, txType, amount, currency: 'RWF', status: invoiceStatus, transactionReference: `TEST-${randomUUID()}` } });
    const document = await prisma.uploadedDocument.create({ data: { applicationId: app.id, documentType: 'payment', fileName: 'receipt.pdf', fileUrl: 'test/receipt.pdf', fileSizeBytes: 10 } });
    gatewayCalls = [];
    gatewayStatus = 'PENDING';
    gatewayReply = async () => ({ httpStatus: 200, data: { success: true, status: 'PENDING' } });
    return { member, app, invoice, document };
  }
  async function call(handler, fixture, body, role = 'Standard') {
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ user: { id: fixture.member.id, email: fixture.member.email, role }, body }, res);
    return res;
  }
  const quote = f => ({ transactionId: f.invoice.id, mobilephone: '250788000000', expectedAmount: Number(f.invoice.amount), expectedCurrency: 'RWF' });
  const proof = f => ({ transactionId: f.invoice.id, applicationId: f.app.id, txType: f.invoice.txType, amount: Number(f.invoice.amount), currency: 'RWF', paymentMethod: 'Manual_Payment', transactionReference: `BANK-${randomUUID()}`, receiptUrl: f.document.id });

  test('payment and membership dates retain their exact UTC instants in PostgreSQL', async () => {
    const { Client } = require('pg');
    const f = await fixture();
    const instant = new Date('2030-12-31T21:59:59.999Z');
    await prisma.member.update({ where: { id: f.member.id }, data: { membershipExpiresAt: instant } });
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const stored = (await client.query('SELECT membership_expires_at FROM members WHERE id = $1', [f.member.id])).rows[0].membership_expires_at;
      assert.equal(stored.toISOString(), instant.toISOString());
      await client.query('UPDATE members SET membership_expires_at = $1 WHERE id = $2', [instant, f.member.id]);
      const read = await prisma.member.findUniqueOrThrow({ where: { id: f.member.id } });
      assert.equal(read.membershipExpiresAt.toISOString(), instant.toISOString());
    } finally { await client.end(); }
  });

  test('migration backfills legacy attempts and flags historical duplicate processing receipts atomically', async () => {
    const { Client } = require('pg');
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      const schema = `migration_${randomUUID().replaceAll('-', '')}`;
      await client.query(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}, public`);
      await client.query(`CREATE TABLE financial_transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), member_id UUID, application_id UUID,
        provider_transaction_id TEXT, amount NUMERIC, currency TEXT,
        status public."TransactionStatus", tx_type public."TransactionType",
        rejection_reason TEXT, cleared_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now()
      )`);
      await client.query(`INSERT INTO financial_transactions (member_id, application_id, provider_transaction_id, amount, currency, status, tx_type, cleared_at) VALUES
        ($1, $2, 'legacy-failed', 10000, 'RWF', 'Failed', 'Processing_Fee', NULL),
        ($1, $2, NULL, 10000, 'RWF', 'Paid', 'Processing_Fee', now()),
        ($1, $2, NULL, 10000, 'RWF', 'Paid', 'Processing_Fee', now()),
        ($1, $2, 'legacy-renewal', 50000, 'RWF', 'Pending_Verification', 'Annual_Renewal', now())`, [randomUUID(), randomUUID()]);
      const migration = readFileSync(join(__dirname, '../prisma/migrations/20261210190000_gateway_payment_attempts/migration.sql'), 'utf8').replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, '');
      await client.query(migration);
      const attempts = (await client.query('SELECT provider_reference, status FROM gateway_payment_attempts ORDER BY provider_reference')).rows;
      assert.deepEqual(attempts, [{ provider_reference: 'legacy-failed', status: 'Failed' }, { provider_reference: 'legacy-renewal', status: 'Paid' }]);
      assert.equal((await client.query('SELECT count(*) FROM financial_transactions WHERE requires_payment_review')).rows[0].count, '2');
      await client.query("DELETE FROM financial_transactions WHERE provider_transaction_id = 'legacy-failed'");
      assert.equal((await client.query("SELECT count(*) FROM gateway_payment_attempts WHERE provider_reference = 'legacy-failed'")).rows[0].count, '0');
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  test('approval creates the configured first-year invoice and retains the paid processing fee', async () => {
    const f = await fixture({ status: 'Pending_Approval', amount: 10000, txType: 'Processing_Fee', invoiceStatus: 'Paid' });
    const result = await call(handleApproverDecision, f, { applicationId: f.app.id, action: 'Approve' }, 'Approver');
    assert.equal(result.statusCode, 200);
    const invoices = await prisma.financialTransaction.findMany({ where: { applicationId: f.app.id } });
    assert.equal(invoices.length, 2);
    const created = invoices.find(invoice => invoice.txType === 'First_Year_Fee');
    assert.equal(Number(created.amount), 50000);
    assert.equal(created.status, 'Unpaid');
    assert.equal(invoices.find(invoice => invoice.id === f.invoice.id).status, 'Paid');
  });

  test('viewing payments prepares one overdue renewal quote before any collection', async () => {
    const f = await fixture();
    await prisma.member.update({ where: { id: f.member.id }, data: { membershipExpiresAt: new Date(Date.now() - 400 * 86400000) } });
    const results = await Promise.all([call(controller.getPaymentHistory, f), call(controller.getPaymentHistory, f)]);
    for (const result of results) {
      assert.equal(result.statusCode, 200);
      const invoice = result.body.transactions.find(row => row.txType === 'Annual_Renewal');
      assert.ok(invoice);
      assert.equal(Number(invoice.amount), Number(invoice.renewalBaseAmount) + Number(invoice.lateFeeAmount));
      assert.ok(Number(invoice.lateFeeAmount) > 0);
    }
    assert.equal(await prisma.financialTransaction.count({ where: { memberId: f.member.id, txType: 'Annual_Renewal' } }), 1);
    assert.equal(gatewayCalls.length, 0);
  });

  test('first-year collection requires an owned exact invoice, amount and currency', async () => {
    const f = await fixture();
    const other = await fixture();
    for (const [body, status] of [
      [{ mobilephone: '250788000000' }, 400],
      [{ ...quote(f), transactionId: other.invoice.id }, 404],
      [{ ...quote(f), expectedAmount: 10000 }, 400],
      [{ ...quote(f), expectedCurrency: 'USD' }, 400]
    ]) assert.equal((await call(controller.initiateFirstYearFeePayment, f, body)).statusCode, status);
    assert.equal(gatewayCalls.length, 0);
    const result = await call(controller.initiateFirstYearFeePayment, f, quote(f));
    assert.equal(result.body.transactionId, f.invoice.id);
    assert.equal(gatewayCalls[0].amount, 50000);
    assert.equal((await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } })).transactionReference, f.invoice.transactionReference);
  });

  test('staff collections also require an invoice and retain its payer and callback reference', async () => {
    const f = await fixture();
    assert.equal((await call(controller.requestGatewayPayment, f, { amount: 50000, mobilephone: '250788000000', requesttransactionid: 'untracked' }, 'Admin')).statusCode, 400);
    assert.equal(gatewayCalls.length, 0);
    assert.equal((await call(controller.requestGatewayPayment, f, quote(f), 'Standard')).statusCode, 403);
    assert.equal((await call(controller.requestGatewayPayment, f, quote(f), 'Admin')).statusCode, 200);
    assert.equal(gatewayCalls[0].payerCode, f.member.membershipId);
    const attempt = await prisma.gatewayPaymentAttempt.findUniqueOrThrow({ where: { providerReference: gatewayCalls[0].requesttransactionid } });
    assert.equal(attempt.transactionId, f.invoice.id);
  });

  test('a migrated membership keeps the gateway payer code unchanged', async () => {
    const f = await fixture();
    const suffix = String(BigInt('0x' + randomUUID().replaceAll('-', '')));
    await prisma.member.update({ where: { id: f.member.id }, data: { membershipId: `RIQS/2026/PrQS/${suffix}` } });
    assert.equal((await call(controller.requestGatewayPayment, f, quote(f), 'Admin')).statusCode, 200);
    assert.equal(gatewayCalls[0].payerCode, `RIQS-2026-PrQS-${suffix}`);
  });

  test('concurrent collection attempts reserve one provider request before external contact', async () => {
    const f = await fixture();
    gatewayReply = async () => { await new Promise(resolve => setTimeout(resolve, 40)); return { httpStatus: 200, data: { success: true, status: 'PENDING' } }; };
    const results = await Promise.all([call(controller.initiateFirstYearFeePayment, f, quote(f)), call(controller.initiateFirstYearFeePayment, f, quote(f))]);
    assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 409]);
    assert.equal(gatewayCalls.length, 1);
    assert.equal(await prisma.gatewayPaymentAttempt.count({ where: { transactionId: f.invoice.id } }), 1);
  });

  test('new membership activation and payment clearance recover together after a database failure', async () => {
    const f = await fixture();
    await prisma.member.update({ where: { id: f.member.id }, data: { membershipId: null, membershipClass: null, membershipExpiresAt: null } });
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 200);
    const reference = gatewayCalls[0].requesttransactionid;
    const failureTrigger = `activation_failure_${randomUUID().replaceAll('-', '')}`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION ${failureTrigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${f.member.id}'::uuid THEN RAISE EXCEPTION 'Simulated activation write failure'; END IF;
        RETURN NEW;
      END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${failureTrigger} BEFORE UPDATE ON members FOR EACH ROW EXECUTE FUNCTION ${failureTrigger}()`);
    try {
      await assert.rejects(controller.resolveProcessingFeePaymentByProviderId(reference, 'VALID'), /Simulated activation write failure/);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER ${failureTrigger} ON members`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION ${failureTrigger}()`);
    }
    assert.equal((await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } })).status, 'Pending_Verification');
    assert.equal((await prisma.gatewayPaymentAttempt.findUniqueOrThrow({ where: { providerReference: reference } })).status, 'Pending_Verification');
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 409);
    assert.equal(gatewayCalls.length, 1);
    await controller.resolveProcessingFeePaymentByProviderId(reference, 'VALID');
    const active = await prisma.member.findUniqueOrThrow({ where: { id: f.member.id } });
    const paid = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
    assert.equal(paid.status, 'Paid');
    assert.equal(active.membershipClass, 'Graduate');
    assert.match(active.membershipId, /^RIQS\/\d{4}\/GrQS\/\d+$/);
    assert.ok(active.membershipExpiresAt > paid.clearedAt);
    await controller.resolveProcessingFeePaymentByProviderId(reference, 'VALID');
    const repeated = await prisma.member.findUniqueOrThrow({ where: { id: f.member.id } });
    assert.equal(repeated.membershipId, active.membershipId);
    assert.equal(+repeated.membershipExpiresAt, +active.membershipExpiresAt);
  });

  test('manual proof cannot mutate invoice price, use a foreign document or replace a collection in progress', async () => {
    const f = await fixture();
    const other = await fixture();
    assert.equal((await call(controller.submitPayment, f, { ...proof(f), amount: 10000 })).statusCode, 400);
    assert.equal((await call(controller.submitPayment, f, { ...proof(f), receiptUrl: other.document.id })).statusCode, 400);
    await call(controller.initiateFirstYearFeePayment, f, quote(f));
    assert.equal((await call(controller.submitPayment, f, proof(f))).statusCode, 409);
    assert.equal(Number((await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } })).amount), 50000);
  });

  test('concurrent manual submissions update one invoice once and remain pending verification', async () => {
    const f = await fixture();
    const results = await Promise.all([call(controller.submitPayment, f, proof(f)), call(controller.submitPayment, f, proof(f))]);
    assert.deepEqual(results.map(result => result.statusCode).sort(), [201, 409]);
    const invoice = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
    assert.equal(invoice.status, 'Pending_Verification');
    assert.equal(invoice.receiptUrl, f.document.id);
  });

  test('already paid processing fee blocks another manual charge and returns Paid without gateway contact', async () => {
    const f = await fixture({ amount: 10000, txType: 'Processing_Fee', invoiceStatus: 'Paid' });
    const failed = await prisma.financialTransaction.create({ data: { memberId: f.member.id, applicationId: f.app.id, amount: 10000, currency: 'RWF', txType: 'Processing_Fee', status: 'Failed', transactionReference: randomUUID() } });
    const result = await call(controller.initiateProcessingFeePayment, f, { applicationId: f.app.id, mobilephone: '250788000000' });
    assert.equal(result.body.status, 'Paid');
    assert.equal(gatewayCalls.length, 0);
    assert.equal((await call(controller.submitPayment, f, { ...proof(f), transactionId: failed.id })).statusCode, 409);
  });

  test('uncertain provider response remains reserved and callback can arrive before initiation returns', async () => {
    const f = await fixture();
    gatewayReply = async () => { throw new Error('Simulated network timeout'); };
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 409);
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 409);
    assert.equal(gatewayCalls.length, 1);
    const attempt = await prisma.gatewayPaymentAttempt.findFirstOrThrow({ where: { transactionId: f.invoice.id } });
    assert.equal(attempt.status, 'Pending_Verification');
    await controller.resolveProcessingFeePaymentByProviderId(attempt.providerReference, 'VALID');
    assert.equal((await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } })).status, 'Paid');
    const early = await fixture();
    gatewayReply = async payload => {
      await controller.resolveProcessingFeePaymentByProviderId(payload.requesttransactionid, 'VALID');
      return { httpStatus: 200, data: { success: true, status: 'PENDING' } };
    };
    assert.equal((await call(controller.initiateFirstYearFeePayment, early, quote(early))).statusCode, 200);
    assert.equal((await prisma.financialTransaction.findUniqueOrThrow({ where: { id: early.invoice.id } })).status, 'Paid');
  });

  test('late callbacks retain old attempts, never downgrade paid funds and flag two confirmed collections', async () => {
    const f = await fixture();
    gatewayReply = async () => ({ httpStatus: 200, data: { success: true, status: 'FAILED' } });
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 422);
    const oldReference = gatewayCalls[0].requesttransactionid;
    gatewayReply = async () => ({ httpStatus: 200, data: { success: true, status: 'PENDING' } });
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 200);
    const newReference = gatewayCalls[1].requesttransactionid;
    await controller.resolveProcessingFeePaymentByProviderId(oldReference, 'FAILED');
    assert.equal((await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } })).status, 'Pending_Verification');
    await controller.resolveProcessingFeePaymentByProviderId(oldReference, 'VALID');
    await controller.resolveProcessingFeePaymentByProviderId(oldReference, 'FAILED');
    await controller.resolveProcessingFeePaymentByProviderId(newReference, 'VALID');
    const invoice = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
    assert.equal(invoice.status, 'Paid');
    assert.equal(invoice.requiresPaymentReview, true);
    assert.equal(await prisma.gatewayPaymentAttempt.count({ where: { transactionId: invoice.id, status: 'Paid' } }), 2);
    assert.equal(await prisma.auditLog.count({ where: { memberId: f.member.id, actionType: 'DUPLICATE_GATEWAY_PAYMENT_REVIEW' } }), 1);
    await controller.resolveProcessingFeePaymentByProviderId(newReference, 'VALID');
    assert.equal(await prisma.auditLog.count({ where: { memberId: f.member.id, actionType: 'DUPLICATE_GATEWAY_PAYMENT_REVIEW' } }), 1);
  });

  test('confirmed reversals and refunds require reconciliation without erasing the original payment', async () => {
    for (const status of ['REVERSED', 'REFUNDED']) {
      const f = await fixture();
      gatewayReply = async () => ({ httpStatus: 200, data: { success: true, status: 'VALID' } });
      await call(controller.initiateFirstYearFeePayment, f, quote(f));
      const reference = gatewayCalls[0].requesttransactionid;
      const paid = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
      for (let repeat = 0; repeat < 2; repeat++) await controller.resolveProcessingFeePaymentByProviderId(reference, status);
      const reviewed = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
      assert.equal(reviewed.requiresPaymentReview, true);
      assert.equal(reviewed.status, 'Refunded');
      assert.equal(+reviewed.clearedAt, +paid.clearedAt);
      assert.equal(await prisma.auditLog.count({ where: { memberId: f.member.id, actionType: 'GATEWAY_REVERSAL_REVIEW' } }), 1);
      assert.equal((await call(controller.verifyPayment, f, { transactionId: f.invoice.id, action: 'Paid' }, 'Admin')).statusCode, 409);
      assert.equal((await call(controller.initiateFirstYearFeePayment, f, quote(f))).statusCode, 409);
      assert.equal(gatewayCalls.length, 1);
    }
  });

  test('a changed invoice total retains confirmed money for reconciliation and blocks another collection', async () => {
    const f = await fixture();
    await call(controller.initiateFirstYearFeePayment, f, quote(f));
    const reference = gatewayCalls[0].requesttransactionid;
    await prisma.financialTransaction.update({ where: { id: f.invoice.id }, data: { amount: 60000 } });
    await controller.resolveProcessingFeePaymentByProviderId(reference, 'VALID');
    const invoice = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
    assert.equal(invoice.requiresPaymentReview, true);
    assert.equal((await prisma.gatewayPaymentAttempt.findUniqueOrThrow({ where: { providerReference: reference } })).status, 'Paid');
    assert.equal((await call(controller.initiateFirstYearFeePayment, f, { ...quote(f), expectedAmount: 60000 })).statusCode, 409);
    assert.equal(gatewayCalls.length, 1);
  });

  test('late gateway success after a manual proof preserves the confirmed funds for reconciliation', async () => {
    const f = await fixture();
    gatewayReply = async () => ({ httpStatus: 200, data: { success: true, status: 'FAILED' } });
    await call(controller.initiateFirstYearFeePayment, f, quote(f));
    const reference = gatewayCalls[0].requesttransactionid;
    assert.equal((await call(controller.submitPayment, f, proof(f))).statusCode, 201);
    await controller.resolveProcessingFeePaymentByProviderId(reference, 'VALID');
    const invoice = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
    assert.ok(invoice.clearedAt);
    assert.equal(invoice.requiresPaymentReview, true);
    assert.equal(invoice.receiptUrl, f.document.id);
    assert.equal((await call(controller.verifyPayment, f, { transactionId: invoice.id, action: 'Paid' }, 'Admin')).statusCode, 409);
    assert.equal(await prisma.auditLog.count({ where: { memberId: f.member.id, actionType: 'GATEWAY_WITH_MANUAL_PROOF_REVIEW' } }), 1);
  });

  test('manual verification and renewal CPD review are repeatable without changing cleared money', async () => {
    const f = await fixture();
    assert.equal((await call(controller.submitPayment, f, proof(f))).statusCode, 201);
    const results = await Promise.all([call(controller.verifyPayment, f, { transactionId: f.invoice.id, action: 'Paid' }, 'Admin'), call(controller.verifyPayment, f, { transactionId: f.invoice.id, action: 'Paid' }, 'Admin')]);
    assert.deepEqual(results.map(result => result.statusCode), [200, 200]);
    assert.equal(await prisma.auditLog.count({ where: { memberId: f.member.id, actionType: 'PAYMENT_VERIFICATION' } }), 1);
    const renewal = await prisma.financialTransaction.findFirstOrThrow({ where: { memberId: f.member.id, txType: 'Annual_Renewal' } });
    const body = { transactionId: renewal.id, expectedAmount: Number(renewal.amount), expectedCurrency: 'RWF', mobilephone: '250788000000', cpdDocumentUrl: f.document.id };
    const result = await call(controller.initiateAnnualRenewalPayment, f, body);
    assert.equal(result.statusCode, 200);
    await controller.resolveProcessingFeePaymentByProviderId(gatewayCalls[0].requesttransactionid, 'VALID');
    const received = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: renewal.id } });
    assert.equal(received.status, 'Pending_Verification');
    assert.ok(received.clearedAt);
    assert.equal((await call(controller.verifyPayment, f, { transactionId: renewal.id, action: 'Paid' }, 'Admin')).statusCode, 200);
    const cleared = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: renewal.id } });
    assert.equal(cleared.status, 'Paid');
    assert.equal(+cleared.clearedAt, +received.clearedAt);
  });

  test('registration category cannot change during collection', async () => {
    const f = await fixture({ status: 'Draft', amount: 10000, txType: 'Processing_Fee' });
    await call(controller.initiateProcessingFeePayment, f, { applicationId: f.app.id, mobilephone: '250788000000', expectedAmount: 10000, expectedCurrency: 'RWF' });
    const category = await prisma.membershipCategory.create({ data: { categoryName: `Other ${randomUUID()}`, categoryCode: 'GrQST', location: 'Rwandan', entityType: 'Individual', processingFee: 20000, annualRenewalFee: 50000 } });
    const changed = await call(createOrUpdateApplication, f, { practiceLocation: 'Rwandan', entityType: 'Individual', categoryId: category.id });
    assert.equal(changed.statusCode, 409);
    assert.equal((await prisma.application.findUniqueOrThrow({ where: { id: f.app.id } })).categoryId, f.app.categoryId);
  });

  test('maintenance recovers confirmation after the browser closes without starting another collection', async () => {
    const f = await fixture();
    await call(controller.initiateFirstYearFeePayment, f, quote(f));
    gatewayStatus = 'VALID';
    await controller.reconcilePendingGatewayPayments();
    const invoice = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: f.invoice.id } });
    assert.equal(invoice.status, 'Paid');
    assert.equal(gatewayCalls.length, 1);
    const attempt = await prisma.gatewayPaymentAttempt.findFirstOrThrow({ where: { transactionId: f.invoice.id } });
    assert.ok(attempt.lastCheckedAt);
    assert.equal(attempt.status, 'Paid');
  });
}
