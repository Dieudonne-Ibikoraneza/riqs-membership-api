const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');

const applicationId = '11111111-1111-4111-8111-111111111111';
const entryId = '22222222-2222-4222-8222-222222222222';
const graduate = { id: 'graduate' };
const graduateProfile = { email: 'graduate@example.test', fullName: 'Aline & Kay' };
const mentor = { id: 'mentor' };
const file = { originalname: 'corrected.pdf', mimetype: 'application/pdf', buffer: Buffer.from('test document') };

let assignment, entries, uploaded, removed, afterUpload, emails, failEmail;

function reset() {
  assignment = {
    id: 'assignment', applicationId, mentorRegistrationNumber: 'MENTOR-1',
    status: 'In_Progress', upgradeRequested: false, apcReadiness: 'Unknown',
    yearOneReportUrl: 'cpd-one.pdf', yearTwoReportUrl: 'cpd-two.pdf',
  };
  entries = [
    { id: entryId, applicationId, period: 'Year 1', documentUrl: 'logbook-one.pdf' },
    { id: 'year-two', applicationId, period: 'Year 2', documentUrl: 'logbook-two.pdf' },
  ];
  uploaded = [];
  removed = [];
  afterUpload = undefined;
  emails = [];
  failEmail = false;
}

function matches(row, where) {
  return Object.entries(where).every(([key, value]) =>
    key === 'OR' ? value.some(part => matches(row, part)) : row[key] === value
  );
}

const prisma = {
  application: { findUnique: async () => ({
    status: 'Approved', memberId: graduate.id, member: { membershipId: 'GRAD-1' },
  }) },
  member: { findUnique: async ({ where }) => ({
    membershipId: where.id === mentor.id ? 'MENTOR-1' : 'MENTOR-2', systemRole: 'Mentor',
  }) },
  financialTransaction: { findFirst: async () => null },
  mentorshipAssignment: {
    findUnique: async ({ where, include }) => matches(assignment, where) ? {
      ...assignment,
      ...(include?.application ? { application: { member: graduateProfile } } : {}),
    } : null,
    update: async ({ data }) => Object.assign(assignment, data),
    updateManyAndReturn: async ({ where, data }) => matches(assignment, where)
      ? [{ ...Object.assign(assignment, data) }] : [],
  },
  mentorshipReview: { deleteMany: async () => ({ count: 0 }) },
  logbookEntry: {
    count: async ({ where }) => entries.filter(entry => matches(entry, where)).length,
    findFirst: async ({ where }) => entries.find(entry => matches(entry, where)),
    findMany: async ({ where }) => entries.filter(entry => matches(entry, where)),
    update: async ({ where, data }) => Object.assign(entries.find(entry => matches(entry, where)), data),
  },
  $queryRaw: async () => [],
  $transaction: async callback => callback(prisma),
};
const bucket = {
  upload: async path => { uploaded.push(path); afterUpload?.(); return { error: null }; },
  remove: async paths => { removed.push(...paths); return { error: null }; },
};
for (const [path, exports] of [
  ['../src/config/db.ts', { prisma }],
  ['../src/config/storage.ts', { DEFAULT_BUCKET: 'test', objectStorage: { storage: { from: () => bucket } } }],
  ['../src/config/mailer.ts', { sendMail: async (to, template, payload) => {
    if (failEmail) throw new Error('SMTP unavailable');
    emails.push({ to, template, payload });
  } }],
]) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const { getMentorshipProgress, requestUpgrade, submitLogbookEntry, submitMentorRecommendation, uploadAnnualReport } =
  require('../src/controllers/logbookController.ts');
const { mentorshipCorrectionEmail } = require('../src/config/mentorshipCorrectionEmail.ts');
const { seedMentorshipCorrectionEmail } = require('../src/database/seedMentorshipCorrectionEmail.ts');

async function call(handler, user, body = {}, document) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await handler({ user, body: { applicationId, ...body }, params: { applicationId }, file: document }, res);
  return res;
}

test('mentor returns a submitted upgrade, graduate replaces the files and resubmits the same path', async () => {
  reset();
  const replaceLogbook = () => call(submitLogbookEntry, graduate, { entryId, period: 'Year 1' }, file);
  const replaceCpd = () => call(uploadAnnualReport, graduate, { year: '2' }, file);
  assert.equal((await replaceLogbook()).statusCode, 200);
  assert.equal((await replaceCpd()).statusCode, 200);
  assert.equal((await call(requestUpgrade, graduate, { apcReadiness: 'Ready' })).statusCode, 200);
  assert.equal((await replaceLogbook()).statusCode, 409);
  assert.equal((await replaceCpd()).statusCode, 409);

  assert.equal((await call(submitMentorRecommendation, { id: 'other-mentor' }, { recommend: false, mentorNotes: 'Replace Year 1 logbook' })).statusCode, 403);
  assert.equal((await call(submitMentorRecommendation, mentor, { recommend: false, mentorNotes: '   ' })).statusCode, 400);
  assert.equal(emails.length, 0);
  const notes = 'Replace Year 1 logbook.\nRename the Year 2 CPD file to <CPD> & resubmit.';
  const correction = await call(submitMentorRecommendation, mentor, { recommend: false, mentorNotes: ` ${notes} ` });
  assert.equal(correction.statusCode, 200);
  assert.equal(correction.body.notificationSent, true);
  assert.equal(emails.length, 1);
  const [email] = emails;
  assert.equal(email.to, graduateProfile.email);
  assert.equal(email.template, mentorshipCorrectionEmail.id);
  assert.equal(email.payload.name, 'Aline &amp; Kay');
  assert.equal(email.payload.notes, 'Replace Year 1 logbook.<br>Rename the Year 2 CPD file to &lt;CPD&gt; &amp; resubmit.');
  assert.equal(new URL(email.payload.mentorshipUrl).pathname, '/dashboard/mentorship');
  const progress = (await call(getMentorshipProgress, graduate)).body;
  assert.equal(progress.assignment.status, 'Correction_Required');
  assert.equal(progress.assignment.mentorNotes, notes);
  assert.equal((await call(submitMentorRecommendation, mentor, { recommend: false, mentorNotes: notes })).statusCode, 409);
  assert.equal((await call(submitMentorRecommendation, mentor, { recommend: true })).statusCode, 409);

  const previousLogbook = entries[0].documentUrl;
  const previousCpd = assignment.yearTwoReportUrl;
  assert.equal((await replaceLogbook()).statusCode, 200);
  assert.equal((await replaceCpd()).statusCode, 200);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, entryId);
  assert.equal(entries[0].period, 'Year 1');
  assert.notEqual(entries[0].documentUrl, previousLogbook);
  assert.notEqual(assignment.yearTwoReportUrl, previousCpd);
  assert.equal(assignment.yearOneReportUrl, 'cpd-one.pdf');

  assert.equal((await call(requestUpgrade, graduate, { apcReadiness: 'Not_Ready' })).statusCode, 200);
  assert.equal(assignment.status, 'Pending_Mentor');
  assert.equal(assignment.apcReadiness, 'Ready');
  assert.equal(assignment.mentorNotes, null);
  assert.equal((await call(submitMentorRecommendation, mentor, { recommend: true })).statusCode, 200);
  assert.equal(assignment.status, 'Pending_Reviewer_Board');
  assert.equal(emails.length, 1);
  assert.equal((await call(requestUpgrade, graduate, { apcReadiness: 'Ready' })).statusCode, 409);
});

test('email failure still returns the upgrade to the graduate and reports failed delivery', async () => {
  reset();
  Object.assign(assignment, { status: 'Pending_Mentor', upgradeRequested: true });
  failEmail = true;
  const result = await call(submitMentorRecommendation, mentor, { recommend: false, mentorNotes: 'Replace the Year 1 logbook.' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.notificationSent, false);
  assert.equal(assignment.status, 'Correction_Required');
  assert.equal(assignment.mentorNotes, 'Replace the Year 1 logbook.');
});

test('the targeted template seed can run twice and preserves administrator edits', async () => {
  const rows = new Map();
  const db = { emailTemplate: { createMany: async ({ data, skipDuplicates }) => {
    const before = rows.size;
    for (const row of data) {
      if (rows.has(row.id) && skipDuplicates) continue;
      assert.ok(!rows.has(row.id), 'duplicate template');
      rows.set(row.id, { ...row });
    }
    return { count: rows.size - before };
  } } };
  assert.deepEqual(await seedMentorshipCorrectionEmail(db), { count: 1 });
  const first = rows.get(mentorshipCorrectionEmail.id);
  for (const placeholder of ['name', 'notes', 'mentorshipUrl']) assert.ok(first.body.includes(`{{${placeholder}}}`));
  first.subject = 'Custom subject';
  assert.deepEqual(await seedMentorshipCorrectionEmail(db), { count: 0 });
  assert.equal(rows.get(mentorshipCorrectionEmail.id).subject, 'Custom subject');
  assert.equal(rows.size, 1);
});

test('a replacement that finishes uploading after resubmission keeps the reviewed file in place', async () => {
  for (const [handler, body] of [
    [submitLogbookEntry, { entryId, period: 'Year 1' }],
    [uploadAnnualReport, { year: '1' }],
  ]) {
    reset();
    Object.assign(assignment, { status: 'Correction_Required', upgradeRequested: true });
    afterUpload = () => { assignment.status = 'Pending_Mentor'; };
    assert.equal((await call(handler, graduate, body, file)).statusCode, 409);
    assert.equal(entries[0].documentUrl, 'logbook-one.pdf');
    assert.equal(assignment.yearOneReportUrl, 'cpd-one.pdf');
    assert.deepEqual(removed, uploaded);
  }
});
