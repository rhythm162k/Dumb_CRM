import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { MongoServerError, type Document } from 'mongodb';
import { createDb, initializeDb } from '../src/db/client';
import type { Collections } from '../src/db/schema';

const collections = {
  users: ['createdAt', 'updatedAt', 'emailVerifiedAt', 'lockedUntil'],
  workspaces: ['createdAt'],
  workspace_members: ['createdAt'],
  refresh_tokens: ['createdAt', 'expiresAt', 'revokedAt'],
  email_tokens: ['createdAt', 'expiresAt', 'usedAt'],
  companies: ['createdAt', 'updatedAt'],
  contacts: ['createdAt', 'updatedAt'],
  deals: ['createdAt', 'updatedAt'],
  activities: ['createdAt', 'dueAt', 'completedAt'],
  audit_logs: ['createdAt'],
} satisfies Record<keyof Collections, string[]>;
type CollectionName = keyof typeof collections;

const collectionNames = Object.keys(collections) as CollectionName[];
const batchSize = 500;

function isCollection(value: unknown): value is CollectionName {
  return typeof value === 'string' && Object.hasOwn(collections, value);
}

function convert(collection: CollectionName, source: Record<string, unknown>): Document {
  // Only rename the row's columns. JSON data such as audit metadata keeps its original keys.
  const row = Object.fromEntries(
    Object.entries(source).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      value,
    ]),
  );
  for (const field of collections[collection]) {
    if (row[field] === null) continue;
    const date = typeof row[field] === 'string' ? new Date(row[field]) : null;
    if (!date || Number.isNaN(date.valueOf())) throw new Error('Invalid date in export');
    row[field] = date;
  }
  if (collection === 'workspace_members') {
    if (typeof row['workspaceId'] !== 'string' || typeof row['userId'] !== 'string') {
      throw new Error('Invalid membership in export');
    }
  } else if (typeof row['id'] !== 'string') {
    throw new Error('Missing record ID in export');
  }
  if (collection === 'users' || collection === 'contacts') {
    const email = row['email'];
    if (typeof email !== 'string' && (collection === 'users' || email !== null)) {
      throw new Error('Invalid email in export');
    }
    row['emailKey'] = typeof email === 'string' ? email.toLowerCase() : null;
  }
  if (collection === 'companies') {
    const name = row['name'];
    if (typeof name !== 'string') throw new Error('Invalid company in export');
    row['nameKey'] = name.toLowerCase();
  }
  if (collection === 'deals') {
    const value = row['value'];
    if (typeof value !== 'number' || !Number.isSafeInteger(Math.round(value * 100))) {
      throw new Error('Invalid deal value in export');
    }
    row['value'] = Math.round(value * 100);
  }
  return row;
}

async function run() {
  const file = process.argv[2];
  const { MONGODB_URI: uri, MONGODB_DB: name } = process.env;
  if (!file || !uri || !name || !/^[a-zA-Z0-9_-]{1,63}$/.test(name)) {
    throw new Error('Set MONGODB_URI and MONGODB_DB and pass the PostgreSQL export file');
  }
  const db = createDb(uri, name);
  const state = db.mongo.collection<{ _id: string; complete: boolean }>('_crm_migrations');
  const counts = new Map<CollectionName, number>(collectionNames.map((key) => [key, 0]));
  const batch: Document[] = [];
  let current: CollectionName | undefined;
  let lineNumber = 0;
  let complete = false;

  async function flush() {
    if (!current || !batch.length) return;
    await db.mongo.collection(current).insertMany(batch);
    counts.set(current, (counts.get(current) ?? 0) + batch.length);
    batch.length = 0;
  }

  try {
    const input = createReadStream(path.resolve(process.env.INIT_CWD ?? process.cwd(), file), {
      encoding: 'utf8',
    });
    try {
      const lines = createInterface({ input, crlfDelay: Infinity });
      for await (const line of lines) {
        lineNumber++;
        const item: {
          format?: unknown;
          version?: unknown;
          collection?: unknown;
          row?: unknown;
          complete?: unknown;
        } = JSON.parse(line);
        if (lineNumber === 1) {
          if (item.format !== 'crm-postgres' || item.version !== 1)
            throw new Error('Invalid export header');
          if (await state.findOne({ _id: 'postgres-import' }))
            throw new Error('This target has a previous import');
          for (const key of collectionNames) {
            if (await db.mongo.collection(key).findOne({}))
              throw new Error('Use a fresh, empty target database');
          }
          await initializeDb(db);
          await state.insertOne({ _id: 'postgres-import', complete: false });
          continue;
        }
        if (complete) throw new Error('Unexpected data after the export footer');
        if (item.complete === true) {
          complete = true;
          continue;
        }
        if (
          !isCollection(item.collection) ||
          !item.row ||
          typeof item.row !== 'object' ||
          Array.isArray(item.row)
        ) {
          throw new Error('Invalid export row');
        }
        if (item.collection !== current) {
          await flush();
          current = item.collection;
        }
        batch.push(convert(current, item.row as Record<string, unknown>));
        if (batch.length === batchSize) await flush();
      }
    } finally {
      input.destroy();
    }
    if (!complete) throw new Error('Export is incomplete');
    await flush();
    for (const [key, count] of counts) {
      if ((await db.mongo.collection(key).countDocuments()) !== count) {
        throw new Error('Count mismatch in ' + key);
      }
      console.log(key + ': ' + count);
    }
    await state.updateOne({ _id: 'postgres-import' }, { $set: { complete: true } });
    console.log('Import complete.');
  } catch (error) {
    const reason =
      error instanceof MongoServerError
        ? 'MongoDB error code ' + error.code
        : error instanceof SyntaxError
          ? 'Invalid JSON in export'
          : error instanceof Error
            ? error.message
            : 'Unknown error';
    throw new Error('Import stopped at line ' + lineNumber + '. ' + reason);
  } finally {
    await db.client.close();
  }
}

run().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
