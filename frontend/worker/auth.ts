import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import type { Context, Next } from 'hono';
import { withDb } from './db';
import type { AppVariables, UserOut, UserRow, WorkerEnv } from './types';

const encoder = new TextEncoder();

/**
 * Truncate password to 72 UTF-8 bytes to match Python bcrypt behavior.
 */
function truncatePasswordTo72Bytes(password: string): string {
  const bytes = encoder.encode(password);
  if (bytes.length <= 72) return password;
  return new TextDecoder().decode(bytes.slice(0, 72));
}

export async function hashPassword(password: string): Promise<string> {
  const safe = truncatePasswordTo72Bytes(password);
  const salt = await bcrypt.genSalt(12);
  return bcrypt.hash(safe, salt);
}

export async function verifyPassword(plain: string, hashed: string): Promise<boolean> {
  try {
    const safe = truncatePasswordTo72Bytes(plain);
    return await bcrypt.compare(safe, hashed);
  } catch {
    return false;
  }
}

function getJwtKey(env: WorkerEnv): Uint8Array {
  if (!env.JWT_SECRET) {
    throw new Error('JWT_SECRET secret is not configured on this Worker.');
  }
  return encoder.encode(env.JWT_SECRET);
}

export async function createAccessToken(userId: number, env: WorkerEnv): Promise<string> {
  const expireMinutes = Number(env.JWT_EXPIRE_MINUTES || '1440');
  const expSeconds = Math.floor(Date.now() / 1000) + expireMinutes * 60;

  return new SignJWT({ sub: String(userId) })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime(expSeconds)
    .sign(getJwtKey(env));
}

export async function verifyAccessToken(token: string, env: WorkerEnv): Promise<number | null> {
  try {
    const { payload } = await jwtVerify(token, getJwtKey(env), {
      algorithms: ['HS256'],
    });
    if (!payload.sub) return null;
    const id = Number.parseInt(payload.sub, 10);
    return Number.isFinite(id) ? id : null;
  } catch {
    return null;
  }
}

export function serializeUser(row: UserRow): UserOut {
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    is_active: row.is_active,
    notifications_enabled: row.notifications_enabled,
    notification_days_before_expiry: row.notification_days_before_expiry,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function requireAuth(
  c: Context<{ Bindings: WorkerEnv; Variables: AppVariables }>,
  next: Next
) {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ detail: 'Could not validate credentials' }, 401, {
      'WWW-Authenticate': 'Bearer',
    });
  }

  const token = authHeader.slice(7).trim();
  const userId = await verifyAccessToken(token, c.env);
  if (userId === null) {
    return c.json({ detail: 'Could not validate credentials' }, 401, {
      'WWW-Authenticate': 'Bearer',
    });
  }

  const user = await withDb(c.env, async (db) => {
    const res = await db.query<UserRow>('SELECT * FROM public.users WHERE id = $1 LIMIT 1', [
      userId,
    ]);
    return res.rows[0] ?? null;
  });

  if (!user) {
    return c.json({ detail: 'Could not validate credentials' }, 401, {
      'WWW-Authenticate': 'Bearer',
    });
  }

  if (!user.is_active) {
    return c.json({ detail: 'Inactive user' }, 400);
  }

  c.set('user', user);
  await next();
}
