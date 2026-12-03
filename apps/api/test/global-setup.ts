import { createDb, initializeDb } from '../src/db/client';
import { TEST_MONGODB_DB, TEST_MONGODB_URI } from './env';

export default async function setup() {
  const db = createDb(TEST_MONGODB_URI, TEST_MONGODB_DB);
  try {
    await initializeDb(db);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      'MongoDB test setup failed. Start the Compose db service or set TEST_MONGODB_URI. ' + reason,
    );
  } finally {
    await db.client.close();
  }
}
