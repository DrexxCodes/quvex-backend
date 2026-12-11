import fp from 'fastify-plugin';
import { forbidden, unauthorized } from '../lib/errors.js';
import { scopeForRoute } from '../modules/iam/route-scopes.js';
import { hasScopes } from './rbac.js';

const methodsOf = (m: string | readonly string[]): string[] => (Array.isArray(m) ? [...m] : [m as string]);

/**
 * The admin access policy, enforced in one place.
 *  - startup: every route under /admin must have a scope in modules/iam/route-scopes.ts, otherwise the server refuses to boot;
 *  - every request: the caller must be an active admin holding that scope (401 for guests, 403 otherwise).
 * Routes keep their own `requireRole('admin')` too; this hook runs first and is the stricter check.
 */
export default fp(
  async (app) => {
    app.addHook('onRoute', (route) => {
      if (!route.url.startsWith('/admin')) return;
      for (const method of methodsOf(route.method)) {
        if (method === 'OPTIONS') continue;
        if (!scopeForRoute(method, route.url)) throw new Error(`No admin scope mapped for ${method} ${route.url}. Add it to modules/iam/route-scopes.ts.`);
      }
    });

    app.addHook('preValidation', async (req) => {
      const url = req.routeOptions.url;
      if (!url?.startsWith('/admin')) return;
      if (!req.auth) throw unauthorized();
      const scope = scopeForRoute(req.method, url);
      if (!scope || !hasScopes(req.auth, [scope])) throw forbidden();
    });
  },
  { name: 'scopes', dependencies: ['auth', 'rbac'] },
);
