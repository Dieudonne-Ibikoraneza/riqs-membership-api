const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
require('ts-node/register');
const { createObjectStorage, storageProvider } = require('../src/services/objectStorage');

const minioEnv = {
  NODE_ENV: 'production', MINIO_ENDPOINT: 'minio.internal', MINIO_API_PORT: '9000',
  MINIO_ACCESS_KEY: 'test-access', MINIO_SECRET_KEY: 'test-secret', MINIO_BUCKET: 'private-minio',
};
const supabaseEnv = {
  NODE_ENV: 'development', SUPABASE_URL: 'https://storage.example.test/',
  SUPABASE_SERVICE_ROLE_KEY: 'server-only-test-key', SUPABASE_STORAGE_BUCKET: 'private-supabase',
};

function minioFixture() {
  const objects = new Map();
  let connection;
  const missing = () => Object.assign(new Error('Object not found'), { code: 'NoSuchKey' });
  const client = {
    async statObject(bucket, key) { if (!objects.has(`${bucket}/${key}`)) throw missing(); return {}; },
    async putObject(bucket, key, bytes, length, metadata) {
      assert.equal(bytes.length, length);
      objects.set(`${bucket}/${key}`, { bytes: Buffer.from(bytes), metadata });
    },
    async getObject(bucket, key) {
      const object = objects.get(`${bucket}/${key}`);
      if (!object) throw missing();
      // Split chunks, including non-ASCII binary bytes, to exercise download assembly.
      return Readable.from([object.bytes.subarray(0, 3), object.bytes.subarray(3)]);
    },
    async removeObject(bucket, key) { objects.delete(`${bucket}/${key}`); },
  };
  const store = createObjectStorage(minioEnv, { createMinioClient: options => { connection = options; return client; } });
  return { store, client, objects, connection: () => connection };
}

function supabaseFixture() {
  const objects = new Map();
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.headers.Authorization, `Bearer ${supabaseEnv.SUPABASE_SERVICE_ROLE_KEY}`);
    assert.equal(options.headers.apikey, supabaseEnv.SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    const route = new URL(url).pathname.replace('/storage/v1/', '');
    const notFound = () => Response.json({ message: 'Object not found', statusCode: '404' }, { status: 400 });
    if (options.method === 'DELETE') {
      assert.equal(route, 'object/private-supabase');
      for (const key of JSON.parse(options.body).prefixes) objects.delete(key);
      return Response.json([]);
    }
    if (options.method === 'POST') {
      const key = decodeURIComponent(route.replace('object/private-supabase/', ''));
      if (objects.has(key) && options.headers['x-upsert'] === 'false') {
        return Response.json({ message: 'The resource already exists', statusCode: '409' }, { status: 400 });
      }
      objects.set(key, { bytes: Buffer.from(options.body), metadata: options.headers });
      return Response.json({ Key: `private-supabase/${key}` });
    }
    assert.ok(route.startsWith('object/authenticated/private-supabase/'), 'Downloads must use the authenticated route');
    const key = decodeURIComponent(route.replace('object/authenticated/private-supabase/', ''));
    const object = objects.get(key);
    return object ? new Response(object.bytes, { headers: { 'Content-Type': object.metadata['Content-Type'] } }) : notFound();
  };
  const store = createObjectStorage(supabaseEnv, { fetch: request, createMinioClient: () => { throw new Error('Must not initialize MinIO'); } });
  return { store, objects, calls };
}

test('Environment defaults, explicit overrides and provider-specific buckets', () => {
  assert.equal(storageProvider({ NODE_ENV: 'production' }), 'minio');
  assert.equal(storageProvider({ NODE_ENV: 'development' }), 'supabase');
  assert.equal(storageProvider({}), 'supabase');
  assert.equal(storageProvider({ NODE_ENV: 'production', STORAGE_PROVIDER: 'supabase' }), 'supabase');
  assert.equal(storageProvider({ NODE_ENV: 'development', STORAGE_PROVIDER: ' MINIO ' }), 'minio');
  assert.throws(() => storageProvider({ STORAGE_PROVIDER: 's3' }), /STORAGE_PROVIDER/);
  const both = { ...minioEnv, ...supabaseEnv };
  assert.equal(createObjectStorage({ ...both, STORAGE_PROVIDER: 'minio' }).defaultBucket, 'private-minio');
  assert.equal(createObjectStorage({ ...both, STORAGE_PROVIDER: 'supabase' }).defaultBucket, 'private-supabase');
  assert.equal(createObjectStorage({}).defaultBucket, 'riqs-membership');
});

for (const [provider, fixture] of [['minio', minioFixture], ['supabase', supabaseFixture]]) {
  test(`${provider}: private binary uploads, metadata, duplicate rejection, replacement, download and deletion`, async () => {
    const { store, objects } = fixture();
    const bucket = store.storage.from(store.defaultBucket);
    const key = "applications/123/First_Year_Fee_J'aime+#?.png";
    const bytes = Buffer.from([137, 80, 78, 71, 0, 255, 15, 128, 0]);
    assert.equal((await bucket.upload(key, bytes, { contentType: 'image/png', cacheControl: '7200', upsert: false })).error, null);
    const saved = objects.get(provider === 'minio' ? `${store.defaultBucket}/${key}` : key);
    assert.equal(saved.metadata['Content-Type'], 'image/png');
    assert.equal(saved.metadata['Cache-Control'], 'max-age=7200');
    const conflict = await bucket.upload(key, Buffer.from('wrong'), { upsert: false });
    assert.equal(conflict.error.statusCode, '409');
    assert.equal(conflict.data, null);
    const download = await bucket.download(key);
    assert.equal(download.error, null);
    assert.deepEqual(Buffer.from(await download.data.arrayBuffer()), bytes);
    const replacement = Buffer.from('replacement');
    assert.equal((await bucket.upload(key, replacement, { upsert: true })).error, null);
    assert.deepEqual(Buffer.from(await (await bucket.download(key)).data.arrayBuffer()), replacement);
    assert.equal((await bucket.remove([key])).error, null);
    const missing = await bucket.download(key);
    assert.equal(missing.error.statusCode, '404');
    assert.equal(missing.data, null);
  });
}

test('MinIO preserves endpoint, TLS and credentials and does not call Supabase', async () => {
  const fixture = minioFixture();
  await fixture.store.storage.from('private-minio').upload('profiles/id/photo.png', Buffer.from('image'));
  assert.deepEqual(fixture.connection(), {
    endPoint: 'minio.internal', port: 9000, useSSL: false, accessKey: 'test-access', secretKey: 'test-secret',
  });
  let options;
  const store = createObjectStorage({ ...minioEnv, MINIO_USE_SSL: 'true', MINIO_API_PORT: '443' }, {
    createMinioClient: value => { options = value; return fixture.client; },
    fetch: () => { throw new Error('Must not call Supabase'); },
  });
  assert.equal((await store.storage.from('bucket').upload('receipt.pdf', Buffer.from('pdf'))).error, null);
  assert.equal(options.useSSL, true);
  assert.equal(options.port, 443);
});

test('MinIO permission, missing-bucket and connection failures are not treated as an absent file', async () => {
  for (const error of [
    Object.assign(new Error('Access denied'), { code: 'AccessDenied' }),
    Object.assign(new Error('Missing bucket'), { code: 'NoSuchBucket' }),
    new AggregateError([Object.assign(new Error(''), { code: 'ECONNREFUSED' })], ''),
  ]) {
    const fixture = minioFixture();
    fixture.client.statObject = async () => { throw error; };
    const uploaded = await fixture.store.storage.from('bucket').upload('receipt.pdf', Buffer.from('pdf'), { upsert: false });
    assert.ok(uploaded.error.message.length > 'MinIO storage: '.length);
    assert.equal(uploaded.data, null);
    assert.equal(fixture.objects.size, 0);
    if (error.code === 'AccessDenied') assert.equal(uploaded.error.statusCode, '403');
    if (error instanceof AggregateError) assert.match(uploaded.error.message, /ECONNREFUSED/);
  }
});

test('Missing credentials fail clearly for the selected provider without fallback', async () => {
  for (const env of [{ NODE_ENV: 'production' }, { NODE_ENV: 'development' }]) {
    const bucket = createObjectStorage(env).storage.from('bucket');
    for (const result of [await bucket.upload('x.pdf', Buffer.from('pdf')), await bucket.download('x.pdf'), await bucket.remove(['x.pdf'])]) {
      assert.equal(result.data, null);
      assert.match(result.error.message, /Configure (MINIO_ACCESS_KEY|SUPABASE_URL)/);
    }
  }
});

test('Supabase preserves authentication failures, timeouts and deletion errors', async () => {
  for (const [request, message] of [
    [async () => Response.json({ message: 'Invalid API key' }, { status: 403 }), /Invalid API key/],
    [async () => { throw new Error('fetch failed', { cause: { code: 'ETIMEDOUT' } }); }, /ETIMEDOUT/],
    [async () => new Response('gateway down', { status: 503 }), /503/],
  ]) {
    const bucket = createObjectStorage(supabaseEnv, { fetch: request }).storage.from('bucket');
    for (const response of [await bucket.upload('receipt.pdf', Buffer.from('pdf')), await bucket.download('receipt.pdf'), await bucket.remove(['receipt.pdf'])]) {
      assert.equal(response.data, null);
      assert.match(response.error.message, message);
      assert.ok(!response.error.message.includes(supabaseEnv.SUPABASE_SERVICE_ROLE_KEY));
    }
  }
});

test('Supabase object names cannot change the request path or destination', async () => {
  const fixture = supabaseFixture();
  const bucket = fixture.store.storage.from(fixture.store.defaultBucket);
  for (const key of ['../other.pdf', 'folder/../../other.pdf', '/other.pdf', 'folder//other.pdf', 'folder\\other.pdf']) {
    assert.ok((await bucket.upload(key, Buffer.from('pdf'))).error);
    assert.ok((await bucket.download(key)).error);
    assert.ok((await bucket.remove([key])).error);
  }
  assert.equal(fixture.calls.length, 0);
});
