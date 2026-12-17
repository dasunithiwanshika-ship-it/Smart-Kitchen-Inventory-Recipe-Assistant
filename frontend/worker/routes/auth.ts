import { Hono } from 'hono';
import {
  createAccessToken,
  hashPassword,
  requireAuth,
  serializeUser,
  verifyPassword,
} from '../auth';
import { withDb } from '../db';
import type { AppVariables, UserRow, WorkerEnv } from '../types';

export const authRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

authRoutes.post('/register', async (c) => {
  const body = await c.req.json<{ email?: string; password?: string; full_name?: string }>();
  const email = (body.email ?? '').trim().toLowerCase();
  const password = body.password ?? '';
  const fullName = (body.full_name ?? '').trim();

  if (!email || !email.includes('@')) {
    return c.json({ detail: 'Valid email is required.' }, 422);
  }
  if (password.length < 6) {
    return c.json({ detail: 'Password must be at least 6 characters.' }, 422);
  }
  if (!fullName) {
    return c.json({ detail: 'Full name is required.' }, 422);
  }

  const hashedPassword = await hashPassword(password);

  const result = await withDb(c.env, async (db) => {
    const existing = await db.query<{ id: number }>(
      'SELECT id FROM public.users WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    if (existing.rows.length > 0) {
      return { conflict: true as const };
    }

    const inserted = await db.query<UserRow>(
      `INSERT INTO public.users
         (email, hashed_password, full_name, is_active, notifications_enabled, notification_days_before_expiry)
       VALUES ($1, $2, $3, TRUE, TRUE, 3)
       RETURNING *`,
      [email, hashedPassword, fullName]
    );
    return { conflict: false as const, user: inserted.rows[0] };
  });

  if (result.conflict) {
    return c.json({ detail: 'An account with this email already exists.' }, 400);
  }

  const token = await createAccessToken(result.user.id, c.env);
  return c.json(
    {
      access_token: token,
      token_type: 'bearer',
      user: serializeUser(result.user),
    },
    201
  );
});

authRoutes.post('/login', async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>();
  const email = (body.email ?? '').trim().toLowerCase();
  const password = body.password ?? '';

  if (!email || !password) {
    return c.json({ detail: 'Invalid email or password.' }, 401);
  }

  const user = await withDb(c.env, async (db) => {
    const res = await db.query<UserRow>(
      'SELECT * FROM public.users WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    return res.rows[0] ?? null;
  });

  if (!user || !(await verifyPassword(password, user.hashed_password))) {
    return c.json({ detail: 'Invalid email or password.' }, 401);
  }

  const token = await createAccessToken(user.id, c.env);
  return c.json({
    access_token: token,
    token_type: 'bearer',
    user: serializeUser(user),
  });
});

authRoutes.get('/me', requireAuth, (c) => {
  const user = c.get('user');
  return c.json(serializeUser(user));
});

authRoutes.put('/profile', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{
    full_name?: string;
    notifications_enabled?: boolean;
    notification_days_before_expiry?: number;
  }>();

  const fullName = body.full_name !== undefined ? body.full_name : user.full_name;
  const notifEnabled =
    body.notifications_enabled !== undefined
      ? Boolean(body.notifications_enabled)
      : user.notifications_enabled;
  const notifDays =
    body.notification_days_before_expiry !== undefined
      ? Number(body.notification_days_before_expiry)
      : user.notification_days_before_expiry;

  if (notifDays < 1 || notifDays > 14) {
    return c.json({ detail: 'notification_days_before_expiry must be between 1 and 14.' }, 422);
  }

  const updated = await withDb(c.env, async (db) => {
    const res = await db.query<UserRow>(
      `UPDATE public.users
       SET full_name = $1,
           notifications_enabled = $2,
           notification_days_before_expiry = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [fullName, notifEnabled, notifDays, user.id]
    );
    return res.rows[0];
  });

  return c.json(serializeUser(updated));
});
