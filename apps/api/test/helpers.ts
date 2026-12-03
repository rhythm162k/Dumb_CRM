import request from 'supertest';
import type { Express } from 'express';
import type { WorkspaceRole } from '@crm/shared';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { createDb } from '../src/db/client';
import type { Collections } from '../src/db/schema';
import { MemoryEmailService } from '../src/services/email';
import type { GoogleClient } from '../src/services/google';
import { TEST_MONGODB_DB, TEST_MONGODB_URI } from './env';

export const db = createDb(TEST_MONGODB_URI, TEST_MONGODB_DB);
export const collection = <K extends keyof Collections>(name: K) =>
  db.mongo.collection<Collections[K]>(name);

const baseEnv = {
  NODE_ENV: 'test',
  MONGODB_URI: TEST_MONGODB_URI,
  MONGODB_DB: TEST_MONGODB_DB,
  JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-1234',
  BCRYPT_COST: '4', // fast hashes in tests
  AUTH_RATE_LIMIT_MAX: '1000',
};

export function buildApp(opts: { google?: GoogleClient; env?: Record<string, string> } = {}) {
  const config = loadConfig({ ...baseEnv, ...opts.env });
  const email = new MemoryEmailService();
  const app = createApp({ config, db, email, google: opts.google, checkDb: async () => true });
  return { app, email, config };
}

export async function resetDb() {
  const names = await db.mongo.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of names) await db.mongo.collection(name).deleteMany({});
}

export const closeDb = () => db.client.close();

export const strongPassword = 'correct-horse-battery';
let counter = 0;
export const uniqueEmail = (prefix = 'user') => `${prefix}${++counter}@example.com`;

export async function signUp(app: Express, overrides: Record<string, unknown> = {}) {
  const agent = request.agent(app);
  const body = { name: 'Test User', email: uniqueEmail(), password: strongPassword, ...overrides };
  const res = await agent.post('/api/auth/register').send(body);
  return {
    agent,
    res,
    body,
    userId: res.body?.user?.id as string,
    workspaceId: res.body?.workspaces?.[0]?.id as string,
  };
}

export async function addMember(workspaceId: string, userId: string, role: WorkspaceRole) {
  await db
    .records('workspace_members')
    .insert({ workspaceId, userId, role, createdAt: new Date() });
}

/** "name=value" pairs from a response's Set-Cookie headers. */
export function cookiePairs(res: { headers: Record<string, unknown> }): string[] {
  const raw = (res.headers['set-cookie'] ?? []) as string[];
  return raw.map((c) => c.split(';')[0] ?? '');
}
