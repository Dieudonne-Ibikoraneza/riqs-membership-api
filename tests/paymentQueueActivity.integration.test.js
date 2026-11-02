const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

const connectionString = process.env.PAYMENT_QUEUE_TEST_DATABASE_URL;
// Uses a separate schema inside a rolled-back transaction. Never changes real payments.
test('PostgreSQL recovers payment dates and keeps new submissions first without cron/PDF reshuffling', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN');
    const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query(`
      CREATE TABLE uploaded_documents (id UUID PRIMARY KEY, uploaded_at TIMESTAMPTZ);
      CREATE TABLE financial_transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), created_at TIMESTAMPTZ DEFAULT now(),
        status TEXT, transaction_reference TEXT, provider_transaction_id TEXT,
        payment_method TEXT, cleared_at TIMESTAMPTZ, receipt_url TEXT, cpd_document_url TEXT,
        amount DECIMAL(12,2) DEFAULT 10000, late_fee_amount DECIMAL(12,2) DEFAULT 0,
        invoice_url TEXT
      );
    `);
    const older = randomUUID(), newer = randomUUID(), receipt = randomUUID(), cpd = randomUUID();
    await client.query('INSERT INTO uploaded_documents VALUES ($1, $2), ($3, $4)', [receipt, '2026-11-01T10:00:00Z', cpd, '2026-11-01T11:00:00Z']);
    await client.query(`INSERT INTO financial_transactions (id, created_at, status, transaction_reference, receipt_url, cpd_document_url)
      VALUES ($1, '2026-09-03', 'Pending_Verification', 'manual-ref', $3, $4),
             ($2, '2026-10-26', 'Paid', 'historical-ref', 'legacy/non-uuid.pdf', NULL)`, [older, newer, receipt, cpd]);
    // Let this test own the transaction, including rolling back the migration DDL.
    const migration = readFileSync(join(__dirname, '../prisma/migrations/20261101210000_payment_queue_activity/migration.sql'), 'utf8')
      .replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, '');
    await client.query(migration);
    const queue = async () => (await client.query('SELECT * FROM financial_transactions ORDER BY activity_at DESC, id DESC')).rows;
    let rows = await queue();
    assert.equal(rows[0].id, older, 'Recent proof on an older invoice must come first');
    assert.equal(rows[0].activity_at.toISOString(), '2026-11-01T11:00:00.000Z');
    assert.equal(rows[0].created_at.toISOString(), '2026-09-03T00:00:00.000Z', 'Invoice creation date must be retained');
    assert.equal(rows[1].activity_at.toISOString(), '2026-10-26T00:00:00.000Z');

    await client.query(`UPDATE financial_transactions SET amount=11000, late_fee_amount=1000, invoice_url='regenerated.pdf' WHERE id=$1`, [older]);
    assert.equal((await queue())[0].activity_at.toISOString(), '2026-11-01T11:00:00.000Z', 'Background fee/PDF updates must not reorder payments');

    await client.query(`UPDATE financial_transactions SET status='Failed' WHERE id=$1`, [newer]);
    await client.query(`UPDATE financial_transactions SET status='Pending_Verification', transaction_reference='new-submission', payment_method='Manual_Payment', receipt_url=$2 WHERE id=$1`, [newer, receipt]);
    rows = await queue();
    assert.equal(rows[0].id, newer, 'Resubmitting an old invoice must move it to the top');
    const submittedAt = rows[0].activity_at;
    assert.equal(rows[0].created_at.toISOString(), '2026-10-26T00:00:00.000Z');
    await client.query('UPDATE financial_transactions SET receipt_url=$2 WHERE id=$1', [newer, cpd]);
    assert.ok((await queue())[0].activity_at >= submittedAt, 'Replacement proof must count as new activity');

    await client.query(`UPDATE financial_transactions SET status='Paid', cleared_at=statement_timestamp() WHERE id=$1`, [newer]);
    const verifiedAt = (await queue())[0].activity_at.toISOString();
    await client.query(`UPDATE financial_transactions SET receipt_url='generated-receipt.pdf' WHERE id=$1`, [newer]);
    assert.equal((await queue())[0].activity_at.toISOString(), verifiedAt, 'Generating the official receipt must not move a verified transaction');
    await client.query(`UPDATE financial_transactions SET status=status, cleared_at=cleared_at WHERE id=$1`, [newer]);
    assert.equal((await queue())[0].activity_at.toISOString(), verifiedAt, 'Repeated unchanged updates must not reorder the queue');

    const imported = randomUUID();
    await client.query(`INSERT INTO financial_transactions (id, created_at, status) VALUES ($1, '2020-01-01', 'Paid')`, [imported]);
    assert.equal((await queue()).find(row => row.id === imported).activity_at.toISOString(), '2020-01-01T00:00:00.000Z', 'Backdated imports must keep their historical position');
    // Equal timestamps remain deterministic across filters and pages.
    await client.query(`UPDATE financial_transactions SET activity_at='2025-01-01'`);
    const tied = await queue();
    assert.deepEqual(tied.map(row => row.id), [older, newer, imported].sort().reverse());
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
