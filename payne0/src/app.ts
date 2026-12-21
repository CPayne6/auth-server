import 'reflect-metadata';
import { HttpException, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json, type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import type { Pool } from 'pg';
import type { OwnerVerifier } from './identity/index.js';
import { Payne0Store, StoreError } from './db/index.js';
import { AdminController } from './admin.js';
import type { Config } from './config.js';
import { issuer } from './issuer.js';

const assets = new Map([
  ['/admin/', 'index.html'],
  ['/admin/dashboard.js', 'dashboard.js'],
  ['/admin/dashboard.css', 'dashboard.css'],
]);

export async function createApp(config: Config, pool: Pool, verify: OwnerVerifier) {
  const store = new Payne0Store(pool);
  const dispatch = issuer(config, pool, store);
  @Module({ controllers: [AdminController], providers: [{ provide: Payne0Store, useValue: store }] })
  class Payne0Module {}
  const app = await NestFactory.create(Payne0Module, { bodyParser: false, logger: false, abortOnError: false });
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.useGlobalFilters({
    catch(error, host) {
      const res = host.switchToHttp().getResponse<Response>();
      if (error instanceof StoreError && error.code === 'conflict') return res.status(409).json({ error: 'conflict' });
      if ((error instanceof HttpException && error.getStatus() === 404) ||
          (error instanceof StoreError && error.code === 'not-found')) return res.status(404).json({ error: 'not_found' });
      if (error instanceof ZodError || (error instanceof StoreError && error.code === 'invalid')) {
        return res.status(400).json({ error: 'invalid_request' });
      }
      return res.status(503).json({ error: 'unavailable' });
    },
  });
  const parse = json({ limit: '32kb', inflate: false });
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    const get = req.method === 'GET';
    const path = req.path;
    if (get && path === '/health') {
      try { await pool.query('SELECT 1'); return res.json({ ok: true }); }
      catch { return res.status(503).json({ ok: false }); }
    }
    const publicRoute = get && ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server', '/jwks'].includes(path)
      || req.method === 'POST' && path === '/token';
    const browser = get && /^\/(auth|auth\/[a-zA-Z0-9_-]+|interaction\/[a-zA-Z0-9_-]+)$/.test(path);
    if (!publicRoute && !browser && !path.startsWith('/admin/')) return res.sendStatus(404);
    let owner;
    if (!publicRoute) {
      try {
        const assertion = req.get('cf-access-jwt-assertion');
        if (!assertion) throw Error();
        owner = await verify(assertion);
        if (!owner.subject || !(owner.expiresAt > Date.now() / 1000)) throw Error();
      } catch { return res.status(403).json({ error: 'denied' }); }
    }
    if (browser || publicRoute) {
      try { return await dispatch(req, res, owner); }
      catch {
        if (!res.headersSent) return res.status(400).json({ error: 'invalid_request' });
        res.destroy();
        return;
      }
    }
    res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const asset = assets.get(path);
    if (get && asset) {
      return res.sendFile(fileURLToPath(new URL('../dashboard/' + asset, import.meta.url)));
    }
    if (!path.startsWith('/admin/api/')) return res.sendStatus(404);
    if (get) return next();
    if (!['POST', 'PATCH'].includes(req.method) || req.get('origin') !== config.issuer ||
        req.get('x-payne0-request') !== 'dashboard' || !req.is('application/json')) {
      return res.status(403).json({ error: 'denied' });
    }
    parse(req, res, error => error ? res.status(400).json({ error: 'invalid_request' }) : next());
  });
  return app;
}
