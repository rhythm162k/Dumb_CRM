import { randomUUID } from 'node:crypto';
import {
  MongoClient,
  type ClientSession,
  type Collection,
  type Db as MongoDb,
  type Document,
  type Filter,
  type FindOptions,
  type OptionalUnlessRequiredId,
  type UpdateFilter,
} from 'mongodb';
import type { Collections, TenantCollection } from './schema';

export function newRecord() {
  return { id: randomUUID(), createdAt: new Date() };
}

export function newUpdatedRecord() {
  const record = newRecord();
  return { ...record, updatedAt: record.createdAt };
}

type RecordChanges<T> = Partial<Omit<T, 'workspaceId' | 'id'>>;

class Records<T extends Document> {
  constructor(
    private readonly collection: Collection<T>,
    private readonly session?: ClientSession,
    private readonly workspaceId?: string,
  ) {}

  private filter(filter: Filter<T>): Filter<T> {
    return this.workspaceId
      ? ({ $and: [{ workspaceId: this.workspaceId }, filter] } as Filter<T>)
      : filter;
  }

  find(filter: Filter<T> = {}, options: FindOptions = {}) {
    return this.collection
      .find<T>(this.filter(filter), {
        ...options,
        projection: { _id: 0 },
        session: this.session,
      })
      .toArray();
  }

  async findOne(filter: Filter<T>, options: FindOptions = {}) {
    return this.collection.findOne<T>(this.filter(filter), {
      ...options,
      projection: { _id: 0 },
      session: this.session,
    });
  }

  count(filter: Filter<T> = {}) {
    return this.collection.countDocuments(this.filter(filter), { session: this.session });
  }

  aggregate<R extends Document>(filter: Filter<T>, pipeline: Document[]) {
    return this.collection
      .aggregate<R>([{ $match: this.filter(filter) }, ...pipeline], { session: this.session })
      .toArray();
  }

  private document(record: T) {
    if (this.workspaceId && record.workspaceId !== this.workspaceId) {
      throw new Error('Cannot insert a record into another workspace');
    }
    return { ...record } as OptionalUnlessRequiredId<T>;
  }

  private changes(fields: RecordChanges<T>) {
    if ('workspaceId' in fields || 'id' in fields) throw new Error('Record identity is immutable');
    return { $set: fields } as UpdateFilter<T>;
  }

  async insert(record: T) {
    await this.collection.insertOne(this.document(record), { session: this.session });
    return record;
  }

  async insertMany(records: T[]) {
    if (!records.length) return;
    await this.collection.insertMany(
      records.map((record) => this.document(record)),
      {
        session: this.session,
      },
    );
  }

  update(filter: Filter<T>, fields: RecordChanges<T>) {
    return this.collection.updateOne(this.filter(filter), this.changes(fields), {
      session: this.session,
    });
  }

  updateMany(filter: Filter<T>, fields: RecordChanges<T>) {
    return this.collection.updateMany(this.filter(filter), this.changes(fields), {
      session: this.session,
    });
  }

  async updateBatch(updates: { filter: Filter<T>; fields: RecordChanges<T> }[]) {
    if (!updates.length) return;
    await this.collection.bulkWrite(
      updates.map(({ filter, fields }) => ({
        updateOne: { filter: this.filter(filter), update: this.changes(fields) },
      })),
      { ordered: true, session: this.session },
    );
  }

  delete(filter: Filter<T>) {
    return this.collection.deleteOne(this.filter(filter), { session: this.session });
  }

  deleteMany(filter: Filter<T>) {
    return this.collection.deleteMany(this.filter(filter), { session: this.session });
  }
}

export class WorkspaceDb {
  constructor(
    private readonly mongo: MongoDb,
    readonly id: string,
    private readonly session: ClientSession,
  ) {
    if (!id) throw new Error('Workspace scope is required');
  }

  records<K extends Exclude<TenantCollection, 'audit_logs'>>(name: K) {
    return new Records(this.mongo.collection<Collections[K]>(name), this.session, this.id);
  }

  auditLogs() {
    const logs = new Records(
      this.mongo.collection<Collections['audit_logs']>('audit_logs'),
      this.session,
      this.id,
    );
    return {
      insert: logs.insert.bind(logs),
      count: logs.count.bind(logs),
      aggregate: logs.aggregate.bind(logs),
    };
  }

  // Both the source query and the joined records must belong to this workspace.
  lookup(
    name: TenantCollection,
    localField: string,
    as: string,
    projection: Document,
    foreignField = 'id',
    tail: Document[] = [],
  ): Document {
    return {
      $lookup: {
        from: name,
        localField,
        foreignField,
        pipeline: [
          { $match: { workspaceId: this.id } },
          { $project: { _id: 0, ...projection } },
          ...tail,
        ],
        as,
      },
    };
  }
}

type IdentityCollection = Exclude<keyof Collections, TenantCollection>;

export class Db {
  constructor(
    readonly client: MongoClient,
    readonly mongo: MongoDb,
    private readonly session?: ClientSession,
  ) {}

  records<K extends IdentityCollection>(name: K) {
    return new Records(this.mongo.collection<Collections[K]>(name), this.session);
  }

  transaction<T>(run: (tx: Db) => Promise<T>): Promise<T> {
    if (this.session) return run(this);
    return this.client.withSession((session) =>
      session.withTransaction(() => run(new Db(this.client, this.mongo, session))),
    );
  }
}

export function createDb(uri: string, name: string, maxPoolSize = 10) {
  const client = new MongoClient(uri, {
    maxPoolSize,
    serverSelectionTimeoutMS: 20_000,
    socketTimeoutMS: 35_000,
    waitQueueTimeoutMS: 10_000,
    ignoreUndefined: true,
  });
  return new Db(client, client.db(name));
}

export async function initializeDb(db: Db) {
  const { mongo } = db;
  const topology = await mongo.command({ hello: 1 });
  if (!topology['setName'] && topology['msg'] !== 'isdbgrid') {
    throw new Error('MongoDB must be a replica set or sharded cluster for CRM transactions');
  }

  await mongo.collection('users').createIndexes([
    { key: { id: 1 }, unique: true },
    { key: { emailKey: 1 }, unique: true },
    {
      key: { googleId: 1 },
      unique: true,
      partialFilterExpression: { googleId: { $type: 'string' } },
    },
  ]);
  await mongo.collection('workspaces').createIndex({ id: 1 }, { unique: true });
  await mongo
    .collection('workspace_members')
    .createIndexes([{ key: { workspaceId: 1, userId: 1 }, unique: true }, { key: { userId: 1 } }]);
  for (const name of ['refresh_tokens', 'email_tokens']) {
    await mongo
      .collection(name)
      .createIndexes([
        { key: { id: 1 }, unique: true },
        { key: { tokenHash: 1 }, unique: true },
        { key: { userId: 1 } },
      ]);
  }

  await mongo.collection('companies').createIndexes([
    { key: { id: 1 }, unique: true },
    { key: { workspaceId: 1, nameKey: 1 }, unique: true },
  ]);
  await mongo.collection('contacts').createIndexes([
    { key: { id: 1 }, unique: true },
    { key: { workspaceId: 1, companyId: 1 } },
    { key: { workspaceId: 1, createdAt: -1, id: 1 } },
    {
      key: { workspaceId: 1, emailKey: 1 },
      unique: true,
      partialFilterExpression: { emailKey: { $type: 'string' } },
    },
  ]);
  await mongo
    .collection('deals')
    .createIndexes([
      { key: { id: 1 }, unique: true },
      { key: { workspaceId: 1, stage: 1, position: 1 } },
      { key: { workspaceId: 1, contactId: 1 } },
      { key: { workspaceId: 1, companyId: 1 } },
    ]);
  await mongo
    .collection('activities')
    .createIndexes([
      { key: { id: 1 }, unique: true },
      { key: { workspaceId: 1, type: 1, completedAt: 1, dueAt: 1 } },
      { key: { workspaceId: 1, contactId: 1 } },
      { key: { workspaceId: 1, dealId: 1 } },
      { key: { workspaceId: 1, createdAt: -1, id: 1 } },
    ]);
  await mongo
    .collection('audit_logs')
    .createIndexes([
      { key: { id: 1 }, unique: true },
      { key: { workspaceId: 1, createdAt: -1, id: -1 } },
    ]);
}
