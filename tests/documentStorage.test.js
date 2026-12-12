const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');

let storageError = null;
let storageCalls = [];
let writes = [];
let appStatus = 'Approved';
let locked = false;
let linkedProofs = [];
const prisma = {
  $queryRaw: async () => [],
  application: { findUnique: async () => ({ memberId: 'member-1', status: appStatus, category: { processingFee: 10000 }, member: {} }) },
  uploadedDocument: {
    findFirst: async () => ({ id: 'doc-1', isLocked: locked, fileUrl: 'applications/app-1/old.pdf' }),
    deleteMany: value => { writes.push(['deleteMany', value]); return Promise.resolve({}); },
    create: value => { writes.push(['document', value]); return Promise.resolve(value.data); },
    delete: async value => { writes.push(['delete', value]); },
  },
  documentVersion: {
    count: async () => 1,
    create: value => { writes.push(['version', value]); return Promise.resolve(value.data); },
  },
  documentType: { findUnique: async () => ({ isPaymentProof: true }) },
  financialTransaction: {
    findFirst: async () => null,
    findMany: async () => linkedProofs,
    deleteMany: () => { throw new Error('Receipt upload must not create a processing-fee transaction'); },
    create: () => { throw new Error('Receipt upload must not create a processing-fee transaction'); },
  },
  $transaction: async operations => typeof operations === 'function' ? operations(prisma) : Promise.all(operations),
};
const storage = {
  storage: { from(bucket) {
    assert.equal(bucket, 'private-test');
    return {
      async upload(key, bytes, options) { storageCalls.push({ key, bytes, options }); return { data: storageError ? null : { path: key }, error: storageError }; },
      async remove(keys) { storageCalls.push({ keys }); return { data: null, error: storageError }; },
    };
  } },
};
for (const [file, exports] of [['../src/config/db.ts', { prisma }], ['../src/config/storage.ts', { objectStorage: storage, DEFAULT_BUCKET: 'private-test' }]]) {
  const path = require.resolve(file);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
}
const { uploadFile, uploadProfilePhoto, deleteFileByType } = require('../src/controllers/fileController');
function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
function request() {
  return {
    user: { id: 'member-1', email: 'member@example.com', role: 'Standard' },
    body: { applicationId: 'app-1', documentType: 'First_Year_Fee_Receipt', skipTransaction: 'true' },
    params: { applicationId: 'app-1', documentType: 'First_Year_Fee_Receipt' },
    file: { originalname: "J'aime.png", mimetype: 'image/png', size: 3, buffer: Buffer.from([137, 80, 78]) },
  };
}
function reset() { storageError = null; storageCalls = []; writes = []; appStatus = 'Approved'; locked = false; linkedProofs = []; }

test('Manual payment receipt uses private storage and remains replaceable pending verification', async () => {
  reset();
  const res = response();
  const req = request();
  await uploadFile(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.version, 2);
  assert.equal(storageCalls.length, 1);
  assert.deepEqual(storageCalls[0].bytes, req.file.buffer);
  assert.match(storageCalls[0].key, /^applications\/app-1\/First_Year_Fee_Receipt_[0-9a-f-]{36}_J'aime.png$/);
  assert.equal(storageCalls[0].options.contentType, 'image/png');
  const document = writes.find(([type]) => type === 'document')[1].data;
  assert.equal(document.fileUrl, storageCalls[0].key);
  assert.equal(document.isLocked, false);
  assert.equal(writes.find(([type]) => type === 'version')[1].data.fileUrl, document.fileUrl);
});

test('a locked legacy CPD report can be replaced without deleting the report linked to an earlier payment', async () => {
  reset();
  locked = true;
  linkedProofs = [{ receiptUrl: null, cpdDocumentUrl: 'doc-1' }];
  const req = request();
  req.body.documentType = 'CPD_Annual_Report';
  const res = response();
  await uploadFile(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(storageCalls.length, 1);
  const created = writes.find(([type]) => type === 'document')[1].data;
  assert.equal(created.documentType, 'CPD_Annual_Report');
  assert.equal(created.isLocked, false);
  assert.notEqual(created.id, 'doc-1');
  assert.deepEqual(writes.find(([type]) => type === 'deleteMany')[1].where.id.notIn, ['doc-1']);
  assert.equal(writes.find(([type]) => type === 'version')[1].data.versionNumber, 2);
});

test('Provider failures return a useful receipt error and never catalog a failed upload', async () => {
  reset();
  storageError = new Error('Supabase storage: Request failed (HTTP 503).');
  const res = response();
  await uploadFile(request(), res);
  assert.equal(res.statusCode, 500);
  assert.match(res.body.error, /Supabase storage:.*503/);
  assert.equal(writes.length, 0);
});

test('Ownership and document locks still prevent uploads before storage is called', async () => {
  for (const scenario of ['other-member', 'locked']) {
    reset();
    const req = request();
    if (scenario === 'other-member') req.user.id = 'someone-else';
    else { locked = true; req.body.documentType = 'degree'; }
    const res = response();
    await uploadFile(req, res);
    assert.equal(res.statusCode, 403);
    assert.equal(storageCalls.length, 0);
    assert.equal(writes.length, 0);
  }
});

test('Storage deletion failure retains the catalog entry for retry', async () => {
  reset();
  storageError = new Error('MinIO storage: connection unavailable');
  const res = response();
  await deleteFileByType(request(), res);
  assert.equal(res.statusCode, 500);
  assert.equal(writes.length, 0);
  assert.deepEqual(storageCalls[0].keys, ['applications/app-1/old.pdf']);
});

test('Profile photos replace whitespace in storage keys before calling either provider', async () => {
  reset();
  // Stop before profile catalog updates; the storage call is the boundary under test.
  storageError = new Error('Storage check');
  const req = request();
  req.file.originalname = 'my profile photo.png';
  await uploadProfilePhoto(req, response());
  assert.match(storageCalls[0].key, /my_profile_photo.png$/);
});
