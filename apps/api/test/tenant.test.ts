import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { newUpdatedRecord } from '../src/db/client';
import { workspaceTransaction, tenantDb } from '../src/lib/tenant';
import { buildApp, closeDb, collection, db, resetDb, signUp } from './helpers';

beforeEach(resetDb);
afterAll(closeDb);

type Account = Awaited<ReturnType<typeof signUp>>;
const base = (w: Account) => '/api/workspaces/' + w.workspaceId;

async function seed(w: Account, tag: string) {
  const company = await w.agent.post(base(w) + '/companies').send({ name: 'Co ' + tag });
  expect(company.status).toBe(201);
  const contact = await w.agent.post(base(w) + '/contacts').send({
    firstName: 'Person ' + tag,
    companyId: company.body.company.id,
  });
  expect(contact.status).toBe(201);
  const deal = await w.agent.post(base(w) + '/deals').send({
    title: 'Deal ' + tag,
    contactId: contact.body.contact.id,
  });
  expect(deal.status).toBe(201);
  const activity = await w.agent.post(base(w) + '/activities').send({
    type: 'note',
    content: 'Note ' + tag,
    contactId: contact.body.contact.id,
  });
  expect(activity.status).toBe(201);
  return { company: company.body.company, contact: contact.body.contact, deal: deal.body.deal };
}

describe('MongoDB workspace scope', () => {
  it('automatically scopes unfiltered reads, aggregations, updates, and deletes', async () => {
    const { app } = buildApp();
    const mine = await signUp(app);
    const other = await signUp(app);
    await seed(mine, 'A');
    const theirs = await seed(other, 'B');

    expect(() => tenantDb()).toThrow(/outside a workspace scope/);
    await workspaceTransaction(db, mine.workspaceId, true, async (tx) => {
      for (const name of ['companies', 'contacts', 'deals', 'activities'] as const) {
        const rows = await tx.records(name).find();
        expect(rows.map((row) => row.workspaceId)).toEqual([mine.workspaceId]);
      }
      expect(await tx.auditLogs().count()).toBe(4);
      expect(
        await tx.auditLogs().aggregate({}, [{ $match: { workspaceId: other.workspaceId } }]),
      ).toEqual([]);
      const update = await tx
        .records('companies')
        .update({ id: theirs.company.id }, { name: 'Changed' });
      const deletion = await tx.records('deals').delete({ id: theirs.deal.id });
      expect(update.matchedCount).toBe(0);
      expect(deletion.deletedCount).toBe(0);
      await expect(
        tx.records('companies').insert({
          ...newUpdatedRecord(),
          workspaceId: other.workspaceId,
          name: 'Smuggled',
          nameKey: 'smuggled',
          website: null,
          industry: null,
          notes: null,
        }),
      ).rejects.toThrow(/another workspace/);
      expect(Object.keys(tx.auditLogs())).toEqual(['insert', 'count', 'aggregate']);
    });
  });

  it('scopes joins even if stored data has an invalid cross-workspace reference', async () => {
    const { app } = buildApp();
    const mine = await signUp(app);
    const other = await signUp(app);
    const a = await seed(mine, 'A');
    const b = await seed(other, 'B');
    await collection('contacts').updateOne(
      { id: a.contact.id },
      { $set: { companyId: b.company.id } },
    );
    const res = await mine.agent.get(base(mine) + '/contacts/' + a.contact.id);
    expect(res.body.contact.companyName).toBeNull();
    const company = await other.agent.get(base(other) + '/companies/' + b.company.id);
    expect(company.body.company.contactCount).toBe(1);
  });

  it('accepts uppercase UUIDs and removes linked data consistently', async () => {
    const { app } = buildApp();
    const a = await signUp(app);
    const data = await seed(a, 'A');
    const workspace = '/api/workspaces/' + a.workspaceId.toUpperCase();
    const contact = await a.agent.get(workspace + '/contacts/' + data.contact.id.toUpperCase());
    expect(contact.status).toBe(200);
    expect(contact.body.contact.companyId).toBe(data.company.id);
    const created = await a.agent.post(workspace + '/contacts').send({
      firstName: 'Another contact',
      companyId: data.company.id.toUpperCase(),
    });
    expect(created.status).toBe(201);
    expect(created.body.contact.companyId).toBe(data.company.id);

    expect(
      (await a.agent.delete(workspace + '/contacts/' + data.contact.id.toUpperCase())).status,
    ).toBe(204);
    expect(await collection('activities').countDocuments({ workspaceId: a.workspaceId })).toBe(0);
    expect(await collection('deals').findOne({ id: data.deal.id })).toMatchObject({
      contactId: null,
    });
  });

  it('serializes concurrent workspace changes and commits before answering', async () => {
    const { app } = buildApp();
    const a = await signUp(app);
    const responses = await Promise.all([
      a.agent.post(base(a) + '/companies').send({ name: 'Shared name' }),
      a.agent.post(base(a) + '/companies').send({ name: 'SHARED NAME' }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await collection('companies').countDocuments({ workspaceId: a.workspaceId })).toBe(1);
    expect(await collection('audit_logs').countDocuments({ workspaceId: a.workspaceId })).toBe(1);
  });

  it('rolls back writes when the workspace transaction aborts', async () => {
    const { app } = buildApp();
    const a = await signUp(app);
    const record = {
      ...newUpdatedRecord(),
      workspaceId: a.workspaceId,
      name: 'Temporary',
      nameKey: 'temporary',
      website: null,
      industry: null,
      notes: null,
    };
    const rollback = new Error('Roll back test data');
    await expect(
      workspaceTransaction(db, a.workspaceId, true, async (tx) => {
        await tx.records('companies').insert(record);
        expect(await tx.records('companies').findOne({ id: record.id })).toMatchObject(record);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await collection('companies').findOne({ id: record.id })).toBeNull();
  });
});
