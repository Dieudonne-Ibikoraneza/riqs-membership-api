#!/usr/bin/env node
// Exercise the selected private store without touching membership records or bucket policy.
require('ts-node/register');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { objectStorage, DEFAULT_BUCKET } = require('../src/config/storage');
const { createObjectStorage } = require('../src/services/objectStorage');

(async () => {
  const key = `storage-checks/${randomUUID()}.pdf`;
  const bucket = objectStorage.storage.from(DEFAULT_BUCKET);
  // Similar in size to a scanned receipt; catches failures hidden by tiny probes.
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 128 * 1024, 32);
  bytes.write('%PDF-1.4\n% RIQS temporary storage transport check\n');
  console.log(`Checking ${objectStorage.provider} private storage (${DEFAULT_BUCKET})...`);
  try {
    // Avoid caching the probe as far as the provider allows.
    const upload = await bucket.upload(key, bytes, { contentType: 'application/pdf', cacheControl: '0', upsert: false });
    if (upload.error) throw upload.error;
    const download = await bucket.download(key);
    if (download.error) throw download.error;
    assert.ok(download.data, 'Download returned no data');
    assert.deepEqual(Buffer.from(await download.data.arrayBuffer()), bytes, 'Downloaded bytes differ');
    console.log(`Upload and authenticated download passed (${bytes.length} bytes).`);
  } finally {
    // Always remove only this probe, even if the upload response was lost in transit.
    const cleanup = await bucket.remove([key]);
    if (cleanup.error) {
      console.error(`Temporary object cleanup failed: ${key}`);
      throw cleanup.error;
    }
  }
  // Supabase's CDN can briefly serve a deleted object's previous response, even
  // with max-age=0. A fresh query forces this verification to read current storage.
  const verification = objectStorage.provider === 'supabase'
    ? createObjectStorage(process.env, { fetch: (url, init) => {
      const freshUrl = new URL(url);
      freshUrl.searchParams.set('storageCheck', randomUUID());
      return fetch(freshUrl, init);
    } }).storage.from(DEFAULT_BUCKET)
    : bucket;
  const deleted = await verification.download(key);
  if (deleted.error?.statusCode !== '404') throw deleted.error || new Error('Temporary object still exists after deletion.');
  console.log('Delete and missing-object handling passed. Temporary object removed.');
})().catch(error => {
  console.error(error.message || 'Storage check failed.');
  process.exitCode = 1;
});
