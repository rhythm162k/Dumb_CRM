import { Router } from 'express';
import {
  recordIdSchema,
  DEAL_STAGES,
  createDealSchema,
  listDealsQuery,
  moveDealSchema,
  updateDealSchema,
} from '@crm/shared';
import type { Filter } from 'mongodb';
import type { Deal } from '../db/schema';
import { joinedContactName } from '../lib/db';

import { newUpdatedRecord, type Db } from '../db/client';
import { tenantDb, tenantHandler } from '../lib/tenant';
import { audit } from '../lib/audit';
import { EXPORT_LIMIT, isoOrNull, sendCsv } from '../lib/csv';
import { ctx, searchPattern } from '../lib/ctx';
import { requirePermission } from '../middleware/auth';
import { AppError } from '../middleware/errors';

type DealView = Omit<Deal, 'workspaceId'> & {
  contactName: string | null;
  companyName: string | null;
};

export function dealsRouter(database: Db) {
  const r = Router();
  const wrap = tenantHandler(database);

  function records() {
    return tenantDb().records('deals');
  }

  async function list(where: Filter<Deal>, limit: number, q?: string) {
    const db = tenantDb();
    return records().aggregate<DealView>(where, [
      db.lookup('contacts', 'contactId', 'contact', { firstName: 1, lastName: 1 }),
      db.lookup('companies', 'companyId', 'company', { name: 1 }),
      {
        $set: {
          contactName: joinedContactName,
          companyName: { $ifNull: [{ $first: '$company.name' }, null] },
          value: { $divide: ['$value', 100] },
          stageOrder: { $indexOfArray: [DEAL_STAGES, '$stage'] },
        },
      },
      ...(q
        ? [{ $match: { $or: [{ title: searchPattern(q) }, { companyName: searchPattern(q) }] } }]
        : []),
      { $sort: { stageOrder: 1, position: 1, createdAt: 1, id: 1 } },
      { $limit: limit },
      { $unset: ['_id', 'workspaceId', 'contact', 'company', 'stageOrder'] },
    ]);
  }

  async function get(id: string) {
    const [row] = await list({ id }, 1);
    return row;
  }

  async function assertLinks(contactId?: string | null, companyId?: string | null) {
    const db = tenantDb();
    if (contactId && !(await db.records('contacts').findOne({ id: contactId }))) {
      throw new AppError(400, 'Contact not found in this workspace', 'invalid_contact');
    }
    if (companyId && !(await db.records('companies').findOne({ id: companyId }))) {
      throw new AppError(400, 'Company not found in this workspace', 'invalid_company');
    }
  }

  async function nextPosition(stage: Deal['stage']) {
    const top = await records().findOne({ stage }, { sort: { position: -1 } });
    return (top?.position ?? -1) + 1;
  }

  // whole board in one request (a small-team CRM never has thousands of open deals)
  r.get(
    '/',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const { q, stage } = listDealsQuery.parse(req.query);
      const items = await list(stage ? { stage } : {}, 500, q);
      res.json({ items });
    }),
  );

  // registered before '/:id' so "export.csv" is never read as an id
  r.get(
    '/export.csv',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const rows = await list({}, EXPORT_LIMIT);
      await audit(db, {
        actorId: userId,
        action: 'deal.exported',
        entityType: 'workspace',
        entityId: db.id,
        metadata: { rows: rows.length },
      });
      sendCsv(
        res,
        'deals',
        ['Title', 'Value', 'Currency', 'Stage', 'Company', 'Contact', 'Expected close', 'Created'],
        rows.map((d) => [
          d.title,
          d.value,
          d.currency,
          d.stage,
          d.companyName,
          d.contactName,
          d.expectedCloseDate,
          isoOrNull(d.createdAt),
        ]),
      );
    }),
  );

  r.post(
    '/',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const input = createDealSchema.parse(req.body);
      await assertLinks(input.contactId, input.companyId);
      const created = await records().insert({
        ...newUpdatedRecord(),
        ...input,
        value: Math.round(input.value * 100),
        position: await nextPosition(input.stage),
        workspaceId: db.id,
        ownerId: userId,
      });
      await audit(db, {
        actorId: userId,
        action: 'deal.created',
        entityType: 'deal',
        entityId: created.id,
      });
      res.status(201).json({ deal: await get(created.id) });
    }),
  );

  r.get(
    '/:id',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const deal = await get(recordIdSchema.parse(req.params['id']));
      if (!deal) throw new AppError(404, 'Deal not found', 'not_found');
      res.json({ deal });
    }),
  );

  r.patch(
    '/:id',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const input = updateDealSchema.parse(req.body);
      if (Object.values(input).every((v) => v === undefined)) {
        throw new AppError(400, 'Nothing to update', 'empty_update');
      }
      await assertLinks(input.contactId, input.companyId);
      const { value, ...rest } = input;
      const updated = await records().update(
        { id },
        {
          ...rest,
          ...(value !== undefined ? { value: Math.round(value * 100) } : {}),
          updatedAt: new Date(),
        },
      );
      if (!updated.matchedCount) throw new AppError(404, 'Deal not found', 'not_found');
      await audit(db, {
        actorId: userId,
        action: 'deal.updated',
        entityType: 'deal',
        entityId: id,
        metadata: { fields: Object.keys(input) },
      });
      res.json({ deal: await get(id) });
    }),
  );

  // kanban drag-and-drop: change stage and/or slot; the target column is renumbered 0..n-1
  r.post(
    '/:id/move',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const { stage, position } = moveDealSchema.parse(req.body);

      const current = await records().findOne({ id });
      if (!current) throw new AppError(404, 'Deal not found', 'not_found');

      // The target slot counts only the other cards, even when there are gaps in their positions.
      const others = await records().find(
        { stage, id: { $ne: id } },
        { sort: { position: 1, createdAt: 1, id: 1 } },
      );
      const order = others.map((card) => card.id);
      order.splice(Math.min(position, order.length), 0, id);
      const oldPositions = new Map(others.map((card) => [card.id, card.position]));

      const deals = records();
      const updates: Parameters<typeof deals.updateBatch>[0] = [];
      for (const [slot, cardId] of order.entries()) {
        if (cardId === id) {
          updates.push({
            filter: { id },
            fields: { stage, position: slot, updatedAt: new Date() },
          });
        } else if (oldPositions.get(cardId) !== slot) {
          updates.push({ filter: { id: cardId }, fields: { position: slot } });
        }
      }
      await deals.updateBatch(updates);

      await audit(db, {
        actorId: userId,
        action: 'deal.moved',
        entityType: 'deal',
        entityId: id,
        metadata: { from: current.stage, to: stage },
      });
      res.json({ deal: await get(id) });
    }),
  );

  r.delete(
    '/:id',
    requirePermission('data:delete'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const deleted = await records().delete({ id });
      if (!deleted.deletedCount) throw new AppError(404, 'Deal not found', 'not_found');
      await db.records('activities').deleteMany({ dealId: id });
      await audit(db, {
        actorId: userId,
        action: 'deal.deleted',
        entityType: 'deal',
        entityId: id,
      });
      res.status(204).end();
    }),
  );

  return r;
}
