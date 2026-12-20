import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';
import * as path from 'path';
import { configuredDatabaseName, assertConnectedDatabase } from './databaseTarget';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Setup Prisma Client with pg adapter
const dbUrl = process.env.DATABASE_URL;
const expectedDatabaseName = configuredDatabaseName(process.env);
// Self-hosted Postgres (see database/ at the repo root) is reached over plain TCP on the
// same server/private network — no TLS needed, unlike the old Supabase connection this
// replaced. `isLocal` here really means "not requiring SSL", covering the container's own
// 127.0.0.1, the `host.docker.internal` hostname, and `riqs-postgres` — its name on the
// shared riqs-net Docker network (see backend/docker-compose.yml's networks entry).
const isLocal = dbUrl?.includes('localhost') || dbUrl?.includes('127.0.0.1') || dbUrl?.includes('host.docker.internal') || dbUrl?.includes('riqs-postgres');

const pool = new Pool({
  connectionString: dbUrl,
  connectionTimeoutMillis: 10000,
  // The Prisma pg adapter serializes/parses timestamps as UTC. Keep the SQL
  // session in UTC even when PostgreSQL's host uses Africa/Kigali or another zone.
  options: '-c timezone=UTC',
  ssl: isLocal ? false : { rejectUnauthorized: false }
});
const adapter = new PrismaPg(pool);
export const prisma = new PrismaClient({ adapter });

export async function verifyDatabaseConnection(): Promise<string> {
  const [database] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  assertConnectedDatabase(database?.name, expectedDatabaseName);
  return database.name;
}
