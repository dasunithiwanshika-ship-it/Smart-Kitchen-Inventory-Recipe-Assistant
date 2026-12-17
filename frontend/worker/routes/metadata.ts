import { Hono } from 'hono';
import { withDb } from '../db';
import type { AppVariables, CategoryOut, StorageLocationOut, WorkerEnv } from '../types';

export const metadataRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

metadataRoutes.get('/categories', async (c) => {
  const rows = await withDb(c.env, async (db) => {
    const res = await db.query<CategoryOut>(
      'SELECT id, name, icon, description FROM public.categories ORDER BY id ASC'
    );
    return res.rows;
  });
  return c.json(rows);
});

metadataRoutes.get('/storage-locations', async (c) => {
  const rows = await withDb(c.env, async (db) => {
    const res = await db.query<StorageLocationOut>(
      'SELECT id, name, icon, temperature_type FROM public.storage_locations ORDER BY id ASC'
    );
    return res.rows;
  });
  return c.json(rows);
});
