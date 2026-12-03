import path from 'node:path';
import dotenv from 'dotenv';
import { createApp } from './app';
import { loadConfig } from './config';
import { createDb, initializeDb } from './db/client';
import { applyServerTimeouts } from './lib/server-timeouts';
import { createEmailService } from './services/email';
import { createGoogleClient } from './services/google';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

async function start() {
  const config = loadConfig();
  const db = createDb(config.MONGODB_URI, config.MONGODB_DB, config.DB_POOL_MAX);
  try {
    const pending = await db.mongo.collection('_crm_migrations').findOne({ complete: false });
    if (pending) throw new Error('The MongoDB data import is still incomplete');
    await initializeDb(db);
  } catch (error) {
    await db.client.close();
    throw error;
  }

  const app = createApp({
    config,
    db,
    email: createEmailService(config),
    google: createGoogleClient(config),
    checkDb: async () => {
      await db.mongo.command({ ping: 1 });
      return true;
    },
  });

  const server = app.listen(config.PORT, () => {
    console.log(`API listening on :${config.PORT}`);
    if (!config.RESEND_API_KEY)
      console.log('Email: RESEND_API_KEY not set, emails print to this console');
    if (!config.GOOGLE_CLIENT_ID) console.log('Google sign-in: not configured');
  });

  applyServerTimeouts(server);

  function shutdown() {
    // never hang: the platform force-kills a container that takes too long to stop
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(() => {
      db.client.close().finally(() => process.exit(0));
    });
    server.closeIdleConnections(); // do not wait for idle keep-alive connections
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((error: unknown) => {
  console.error('API startup failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
