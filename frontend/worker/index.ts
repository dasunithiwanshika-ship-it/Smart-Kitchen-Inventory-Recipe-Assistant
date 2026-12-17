import { Hono } from 'hono';
import { analyticsRoutes } from './routes/analytics';
import { assistantRoutes } from './routes/assistant';
import { authRoutes } from './routes/auth';
import { barcodeRoutes } from './routes/barcode';
import { inventoryRoutes } from './routes/inventory';
import { leftoversRoutes } from './routes/leftovers';
import { metadataRoutes } from './routes/metadata';
import { recipesRoutes } from './routes/recipes';
import type { AppVariables, WorkerEnv } from './types';

const app = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

app.get('/api/health', (c) => {
  return c.json({ status: 'healthy', version: '1.0.0', runtime: 'cloudflare-workers' });
});

app.route('/api/auth', authRoutes);
app.route('/api/inventory', inventoryRoutes);
app.route('/api/leftovers', leftoversRoutes);
app.route('/api/recipes', recipesRoutes);
app.route('/api/barcode', barcodeRoutes);
app.route('/api/analytics', analyticsRoutes);
app.route('/api/assistant', assistantRoutes);
app.route('/api', metadataRoutes);

app.all('/api/*', (c) => {
  return c.json({ detail: 'API endpoint not found.' }, 404);
});

app.all('*', (c) => {
  return c.env.ASSETS.fetch(c.req.raw);
});

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      message: 'unhandled worker error',
      path: new URL(c.req.url).pathname,
      method: c.req.method,
      error: err instanceof Error ? err.message : String(err),
    })
  );
  return c.json(
    { detail: 'An internal error occurred. Please try again or check your parameters.' },
    500
  );
});

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<WorkerEnv>;
