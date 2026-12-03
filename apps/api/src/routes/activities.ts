import { Router } from 'express';
import {
  recordIdSchema,
  can,
  createActivitySchema,
  listActivitiesQuery,
  updateActivitySchema,
} from '@crm/shared';
import type { Document, Filter } from 'mongodb';
import type { Activity } from '../db/schema';
import { userNameLookup } from '../lib/db';

import { newRecord, type Db } from '../db/client';
import { tenantDb, tenantHandler } from '../lib/tenant';
import { audit } from '../lib/audit';
import { ctx } from '../lib/ctx';
import { requirePermission } from '../middleware/auth';
import { AppError } from '../middleware/errors';

type ActivityView = Omit<Activity, 'workspaceId'> & { createdByName: string | null };

export function activitiesRouter(database: Db) {
  const r = Router();
  const wrap = tenantHandler(database);

  function records() {
    return tenantDb().records('activities');
  }

  function authorJoin(): Document[] {
    return [
      userNameLookup('createdBy'),
      { $set: { createdByName: { $ifNull: [{ $first: '$author.name' }, null] } } },
      { $unset: ['_id', 'workspaceId', 'author'] },
    ];
  }

  async function get(id: string) {
    const [row] = await records().aggregate<ActivityView>({ id }, authorJoin());
    return row;
  }

  async function assertLinks(contactId: string | null, dealId: string | null) {
    const db = tenantDb();
    if (contactId && !(await db.records('contacts').findOne({ id: contactId }))) {
      throw new AppError(400, 'Contact not found in this workspace', 'invalid_contact');
    }
    if (dealId && !(await db.records('deals').findOne({ id: dealId }))) {
      throw new AppError(400, 'Deal not found in this workspace', 'invalid_deal');
    }
  }

  r.get(
    '/',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const { contactId, dealId, type, status, limit } = listActivitiesQuery.parse(req.query);
      const where: Filter<Activity> = {
        ...(contactId ? { contactId } : {}),
        ...(dealId ? { dealId } : {}),
        ...(type ? { type } : {}),
        ...(status
          ? { $and: [{ type: 'task' }], completedAt: status === 'open' ? null : { $ne: null } }
          : {}),
      };
      const items = await records().aggregate<ActivityView>(where, [
        { $sort: { createdAt: -1, id: 1 } },
        { $limit: limit },
        ...authorJoin(),
      ]);
      res.json({ items });
    }),
  );

  r.post(
    '/',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const input = createActivitySchema.parse(req.body);
      await assertLinks(input.contactId, input.dealId);
      const created = await records().insert({
        ...newRecord(),
        ...input,
        dueAt: input.dueAt ? new Date(input.dueAt) : null,
        completedAt: null,
        workspaceId: db.id,
        createdBy: userId,
      });
      await audit(db, {
        actorId: userId,
        action: 'activity.created',
        entityType: 'activity',
        entityId: created.id,
        metadata: { type: input.type },
      });
      res.status(201).json({ activity: await get(created.id) });
    }),
  );

  r.patch(
    '/:id',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const input = updateActivitySchema.parse(req.body);
      if (Object.values(input).every((v) => v === undefined)) {
        throw new AppError(400, 'Nothing to update', 'empty_update');
      }
      const current = await get(id);
      if (!current) throw new AppError(404, 'Activity not found', 'not_found');
      if (current.type !== 'task' && (input.completed !== undefined || input.dueAt !== undefined)) {
        throw new AppError(400, 'Only tasks can be completed or have a due date', 'not_a_task');
      }

      await records().update(
        { id },
        {
          ...(input.content !== undefined ? { content: input.content } : {}),
          ...(input.dueAt !== undefined
            ? { dueAt: input.dueAt ? new Date(input.dueAt) : null }
            : {}),
          ...(input.completed !== undefined
            ? { completedAt: input.completed ? new Date() : null }
            : {}),
        },
      );
      await audit(db, {
        actorId: userId,
        action: input.completed === undefined ? 'activity.updated' : 'activity.completed',
        entityType: 'activity',
        entityId: id,
        metadata:
          input.completed === undefined
            ? { fields: Object.keys(input) }
            : { completed: input.completed },
      });
      res.json({ activity: await get(id) });
    }),
  );

  // admins can remove anything; everyone else can only remove what they wrote themselves
  r.delete(
    '/:id',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId, role } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const current = await get(id);
      if (!current) throw new AppError(404, 'Activity not found', 'not_found');
      if (!can(role, 'data:delete') && current.createdBy !== userId) {
        throw new AppError(403, 'You can only delete your own activities', 'forbidden');
      }
      await records().delete({ id });
      await audit(db, {
        actorId: userId,
        action: 'activity.deleted',
        entityType: 'activity',
        entityId: id,
        metadata: { type: current.type },
      });
      res.status(204).end();
    }),
  );

  return r;
}
