import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { type Db } from '../src/db/client';
import { ConsoleEmailService, MemoryEmailService } from '../src/services/email';

const env = { MONGODB_URI: 'mongodb://localhost', JWT_ACCESS_SECRET: 'x'.repeat(40) };

afterEach(() => vi.restoreAllMocks());

describe('deployment settings', () => {
  it('has safe defaults', () => {
    const c = loadConfig(env);
    expect(c).toMatchObject({
      TRUST_PROXY: 1,
      MONGODB_DB: 'crm',
      DB_POOL_MAX: 10,
      DEBUG_CLIENT_IP: false,
    });
  });

  it('accepts overrides and rejects nonsense', () => {
    const c = loadConfig({
      ...env,
      TRUST_PROXY: '2',
      MONGODB_DB: 'crm_preview',
      DB_POOL_MAX: '5',
      DEBUG_CLIENT_IP: 'true',
    });
    expect(c).toMatchObject({
      TRUST_PROXY: 2,
      MONGODB_DB: 'crm_preview',
      DB_POOL_MAX: 5,
      DEBUG_CLIENT_IP: true,
    });
    expect(() => loadConfig({ ...env, MONGODB_URI: 'postgresql://localhost/crm' })).toThrow(
      /MONGODB_URI/,
    );
    expect(() => loadConfig({ ...env, TRUST_PROXY: '9' })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ ...env, DB_POOL_MAX: '0' })).toThrow(/DB_POOL_MAX/);
  });
});

describe('health alias and production email logging', () => {
  it('serves health at /health and /api/health', async () => {
    const app = createApp({
      config: loadConfig(env),
      db: {} as Db,
      email: new MemoryEmailService(),
      checkDb: async () => true,
    });
    expect((await request(app).get('/health')).status).toBe(200);
    expect((await request(app).get('/api/health')).body).toEqual({ status: 'ok', db: 'up' });
  });

  it('never prints email bodies (reset links) in production', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const message = {
      to: 'a@example.com',
      subject: 'Reset your password',
      text: 'https://app/reset?token=SECRET',
      html: '',
    };
    await new ConsoleEmailService(true).send(message);
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET');
    expect(JSON.stringify(log.mock.calls)).toContain('Reset your password');

    log.mockClear();
    await new ConsoleEmailService().send(message);
    expect(JSON.stringify(log.mock.calls)).toContain('SECRET'); // dev still prints the link
  });
});
