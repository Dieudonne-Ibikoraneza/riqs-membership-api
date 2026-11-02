import { Client as MinioClient } from 'minio';

export interface StorageUploadOptions {
  contentType?: string;
  /** Cache lifetime in seconds. */
  cacheControl?: string;
  /** Defaults to true for compatibility with the existing storage adapter. */
  upsert?: boolean;
}

type StorageError = Error & { statusCode?: string };
interface StorageResult<T> {
  data: T | null;
  error: StorageError | null;
}

type MinioConnection = Pick<MinioClient, 'putObject' | 'statObject' | 'getObject' | 'removeObject'>;
interface StorageDependencies {
  createMinioClient?: (options: ConstructorParameters<typeof MinioClient>[0]) => MinioConnection;
  fetch?: typeof fetch;
}

export function storageProvider(env: NodeJS.ProcessEnv): 'minio' | 'supabase' {
  const provider = env.STORAGE_PROVIDER?.trim().toLowerCase()
    || (env.NODE_ENV === 'production' ? 'minio' : 'supabase');
  if (provider !== 'minio' && provider !== 'supabase') {
    throw new Error('STORAGE_PROVIDER must be minio or supabase.');
  }
  return provider;
}

function errorDetails(error: any): string {
  if (error?.message?.trim()) {
    const cause = error.cause?.code;
    return `${error.message}${cause ? ` (${cause})` : ''}`;
  }
  if (error?.errors?.length) return error.errors.map(errorDetails).join('; ');
  return error?.code || 'Storage request failed.';
}

function normalizeError(provider: string, error: any): StorageError {
  const code = error?.code;
  const statusCode = ['NoSuchKey', 'NoSuchObject', 'NotFound', 'NoSuchBucket'].includes(code) ? '404'
    : ['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch'].includes(code) ? '403'
    : error?.statusCode ? String(error.statusCode) : undefined;
  return Object.assign(new Error(`${provider === 'minio' ? 'MinIO' : 'Supabase'} storage: ${errorDetails(error)}`), { statusCode });
}

// Encode each segment without letting an object key become a URL query or path traversal.
function encodedPath(key: string): string {
  const parts = key.split('/');
  if (parts.some(part => !part || part === '.' || part === '..') || key.includes('\\')) {
    throw new Error('Invalid storage object path.');
  }
  return parts.map(encodeURIComponent).join('/');
}

/** Shared private storage for documents, receipts, photos and logbooks.
 * Never fall back to a different provider after an error: existing keys belong to this store.
 */
export function createObjectStorage(env: NodeJS.ProcessEnv, dependencies: StorageDependencies = {}) {
  const provider = storageProvider(env);
  const defaultBucket = (provider === 'minio' ? env.MINIO_BUCKET : env.SUPABASE_STORAGE_BUCKET)
    || 'riqs-membership';
  const fetchStorage = dependencies.fetch || fetch;
  let minio: MinioConnection | undefined;

  // Initialize only the selected provider. Missing credentials use the result contract
  // instead of crashing unrelated API routes when this module is first imported.
  function minioClient(): MinioConnection {
    if (minio) return minio;
    if (!env.MINIO_ACCESS_KEY || !env.MINIO_SECRET_KEY) {
      throw new Error('Configure MINIO_ACCESS_KEY and MINIO_SECRET_KEY in the backend environment.');
    }
    const port = Number(env.MINIO_API_PORT || 9000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MINIO_API_PORT must be a valid TCP port.');
    const options = {
      endPoint: env.MINIO_ENDPOINT || 'localhost',
      port,
      useSSL: env.MINIO_USE_SSL === 'true',
      accessKey: env.MINIO_ACCESS_KEY,
      secretKey: env.MINIO_SECRET_KEY,
    };
    minio = dependencies.createMinioClient ? dependencies.createMinioClient(options) : new MinioClient(options);
    return minio;
  }

  async function supabaseRequest(resource: string, init: RequestInit = {}): Promise<Response> {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the backend environment.');
    }
    const base = new URL(env.SUPABASE_URL);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('SUPABASE_URL must be the HTTP(S) project URL.');
    }
    const response = await fetchStorage(`${base.href.replace(/\/$/, '')}/storage/v1/${resource}`, {
      ...init,
      headers: {
        ...init.headers,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      },
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    if (!response.ok) {
      const body: any = await response.json().catch(() => ({}));
      const message = body.message || body.error || `Request failed (HTTP ${response.status}).`;
      // Storage sometimes reports a missing object as statusCode 404 inside HTTP 400.
      throw Object.assign(new Error(message), { statusCode: String(body.statusCode || response.status) });
    }
    return response;
  }

  async function result<T>(operation: () => Promise<T>): Promise<StorageResult<T>> {
    try { return { data: await operation(), error: null }; }
    catch (error) { return { data: null, error: normalizeError(provider, error) }; }
  }

  return {
    provider,
    defaultBucket,
    storage: {
      from(bucket: string) {
        return {
          upload(key: string, buffer: Buffer, options: StorageUploadOptions = {}) {
            return result(async () => {
              if (provider === 'minio') {
                const client = minioClient();
                if (options.upsert === false) {
                  let exists = false;
                  try { await client.statObject(bucket, key); exists = true; }
                  catch (error) {
                    if (normalizeError(provider, error).statusCode !== '404') throw error;
                    if ((error as any)?.code === 'NoSuchBucket') throw error;
                  }
                  if (exists) throw Object.assign(new Error('The resource already exists.'), { statusCode: '409' });
                }
                const metadata: Record<string, string> = {};
                if (options.contentType) metadata['Content-Type'] = options.contentType;
                if (options.cacheControl) metadata['Cache-Control'] = `max-age=${options.cacheControl}`;
                await client.putObject(bucket, key, buffer, buffer.length, metadata);
              } else {
                const response = await supabaseRequest(`object/${encodeURIComponent(bucket)}/${encodedPath(key)}`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': options.contentType || 'application/octet-stream',
                    'Cache-Control': `max-age=${options.cacheControl || '3600'}`,
                    'x-upsert': String(options.upsert ?? true),
                  },
                  body: new Uint8Array(buffer),
                });
                await response.arrayBuffer();
              }
              return { path: key };
            });
          },
          download(key: string) {
            return result(async () => {
              if (provider === 'supabase') {
                const response = await supabaseRequest(`object/authenticated/${encodeURIComponent(bucket)}/${encodedPath(key)}`);
                const bytes = await response.arrayBuffer();
                return { type: response.headers.get('content-type') || 'application/octet-stream', arrayBuffer: async () => bytes };
              }
              const stream = await minioClient().getObject(bucket, key);
              const chunks: Buffer[] = [];
              for await (const chunk of stream) chunks.push(Buffer.from(chunk));
              const buffer = Buffer.concat(chunks);
              return {
                type: 'application/octet-stream',
                arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
              };
            });
          },
          remove(keys: string[]) {
            return result(async () => {
              if (keys.length) {
                if (provider === 'minio') {
                  await Promise.all(keys.map(key => minioClient().removeObject(bucket, key)));
                } else {
                  keys.forEach(encodedPath);
                  const response = await supabaseRequest(`object/${encodeURIComponent(bucket)}`, {
                    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: keys }),
                  });
                  await response.arrayBuffer();
                }
              }
              return null;
            });
          },
        };
      },
    },
  };
}
