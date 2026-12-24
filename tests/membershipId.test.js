const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Client } = require('pg');
require('ts-node/register');
const { nextMembershipId, membershipSearchTerm, normalizeMembershipId, legacyMembershipId, changeMembershipCode } = require('../src/utils/membershipId');

function fixture(ids) {
  return {
    $queryRaw: async () => [],
    member: { findMany: async ({ where }) => ids
      .filter(id => where.OR.some(({ membershipId }) => id.startsWith(membershipId.startsWith)))
      .map(membershipId => ({ membershipId })) }
  };
}

test('continues each year and category across gaps, both separators and five-digit numbers', async () => {
  const tx = fixture(['RIQS-2026-GrQS-0073', 'RIQS/2026/GrQS/0002', 'RIQS/2026/GrQST/9999',
    'RIQS/2025/GrQS/10000', 'RIQS/2026/GrQS/invalid', 'RIQS-2026-GrQS-F-0999']);
  assert.equal(await nextMembershipId(tx, 2026, 'GrQS'), 'RIQS/2026/GrQS/0074');
  assert.equal(await nextMembershipId(tx, 2026, 'GrQST'), 'RIQS/2026/GrQST/10000');
  assert.equal(await nextMembershipId(tx, 2025, 'GrQS'), 'RIQS/2025/GrQS/10001');
  assert.equal(await nextMembershipId(tx, 2027, 'GrQS'), 'RIQS/2027/GrQS/0001');
});

test('legacy QR and payer codes keep the same identity, including hyphenated category codes', () => {
  assert.equal(normalizeMembershipId('RIQS-2026-F-PrQS-0021'), 'RIQS/2026/F-PrQS/0021');
  assert.equal(membershipSearchTerm('RIQS/2026/F-PrQS/0021'), 'RIQS/2026/F-PrQS/0021');
  assert.equal(membershipSearchTerm('RIQS-2026-F-PrQS-0021'), 'RIQS/2026/F-PrQS/0021');
  assert.equal(membershipSearchTerm('2026-Gr'), '2026/Gr');
  assert.equal(legacyMembershipId('RIQS/2026/F-PrQS/0021'), 'RIQS-2026-F-PrQS-0021');
  assert.equal(normalizeMembershipId('external-1234'), 'external-1234');
  for (const id of ['RIQS-2026-PrQS-0021', 'RIQS/2026/PrQS/0021']) {
    assert.equal(changeMembershipCode(id, 'FQS'), 'RIQS/2026/FQS/0021');
  }
});

const connectionString = process.env.MEMBERSHIP_ID_TEST_DATABASE_URL;
test('PostgreSQL converts only ID fields, preserves option order and rolls back duplicate numbers', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString });
  const sql = readFileSync(join(__dirname, '../prisma/migrations/20261224193000_slash_membership_ids/migration.sql'), 'utf8')
    .replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, '');
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE members (membership_id text unique);
      CREATE TEMP TABLE firm_shareholders (riqs_membership_id text);
      CREATE TEMP TABLE mentorship_assignments (id int, mentor_registration_number text, preferred_mentors jsonb);
      INSERT INTO members VALUES ('RIQS-2026-GrQS-0073'), ('RIQS/2026/GrQS/0001'), (null);
      INSERT INTO firm_shareholders VALUES ('RIQS-2026-F-PrQS-0012');
      INSERT INTO mentorship_assignments VALUES
        (1, 'RIQS-2026-GrQS-0073', '[{"regNumber":"OTHER-1"},{"regNumber":"RIQS-2026-GrQS-0073","name":"A-B"}]'),
        (2, null, '[]'), (3, null, null);
    `);
    await client.query('SAVEPOINT collision');
    await client.query("INSERT INTO members VALUES ('RIQS/2026/GrQS/0073')");
    await assert.rejects(client.query(sql), { code: '23505' });
    await client.query('ROLLBACK TO collision');
    await client.query(sql);
    await client.query(sql);
    const ids = (await client.query('SELECT membership_id FROM members WHERE membership_id IS NOT NULL')).rows.map(r => r.membership_id);
    assert.deepEqual(ids.sort(), ['RIQS/2026/GrQS/0001', 'RIQS/2026/GrQS/0073']);
    assert.equal(await nextMembershipId(fixture(ids), 2026, 'GrQS'), 'RIQS/2026/GrQS/0074');
    const refs = (await client.query('SELECT * FROM mentorship_assignments ORDER BY id')).rows;
    assert.equal(refs[0].mentor_registration_number, ids[1]);
    assert.deepEqual(refs.map(r => r.preferred_mentors), [[{ regNumber: 'OTHER-1' }, { regNumber: ids[1], name: 'A-B' }], [], null]);
    assert.equal((await client.query('SELECT * FROM firm_shareholders')).rows[0].riqs_membership_id, 'RIQS/2026/F-PrQS/0012');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
