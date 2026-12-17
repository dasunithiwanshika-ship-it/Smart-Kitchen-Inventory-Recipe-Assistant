import { Client, types } from 'pg';
import type { WorkerEnv } from './types';

// Keep PostgreSQL DATE (OID 1082) as raw 'YYYY-MM-DD' strings to avoid timezone day-shift.
types.setTypeParser(1082, (val: string) => val);

function buildConnectionConfig(connectionString: string) {
  const needsSsl =
    connectionString.includes('supabase.com') ||
    connectionString.includes('sslmode=require');

  // Strip sslmode from URL query when passing explicit ssl config so pg doesn't override rejectUnauthorized
  let cleanUrl = connectionString;
  if (needsSsl) {
    try {
      const parsed = new URL(connectionString);
      parsed.searchParams.delete('sslmode');
      cleanUrl = parsed.toString();
    } catch {
      cleanUrl = connectionString;
    }
  }

  return {
    connectionString: cleanUrl,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  };
}

export async function withDb<T>(
  env: WorkerEnv,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL secret is not configured on this Worker.');
  }

  const client = new Client(buildConnectionConfig(env.DATABASE_URL));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export async function withTransaction<T>(
  env: WorkerEnv,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  return withDb(env, async (client) => {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  });
}
