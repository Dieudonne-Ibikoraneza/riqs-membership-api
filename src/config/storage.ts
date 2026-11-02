import dotenv from 'dotenv';
import path from 'path';
import { createObjectStorage } from '../services/objectStorage';

// Select a provider only after loading the backend environment, regardless of import order.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export { StorageUploadOptions } from '../services/objectStorage';
export const objectStorage = createObjectStorage(process.env);
export const DEFAULT_BUCKET = objectStorage.defaultBucket;
