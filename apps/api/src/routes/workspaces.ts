import { Router } from 'express';
import { recordIdSchema, WORKSPACE_ROLES } from '@crm/shared';
import { z } from 'zod';
import type { Config } from '../config';
import type { Db } from '../db/client';
import { wrap } from '../lib/async';
import { authenticate, requireMember, requirePermission } from '../middleware/auth';
import { AppError } from '../middleware/errors';
import { createWorkspace, getMember, listWorkspacesFor } from '../services/workspaces';

const createSchema = z.object({ name: z.string().trim().min(1).max(100) });
const roleSchema = z.object({ role: z.enum(WORKSPACE_ROLES) });

export function workspacesRouter({ config, db }: { config: Config; db: Db }) {
  const r = Router();
  r.use(authenticate(config));

  r.get(
    '/',
    wrap(async (req, res) => {
      res.json({ workspaces: await listWorkspacesFor(db, req.userId ?? '') });
    }),
  );

  r.post(
    '/',
    wrap(async (req, res) => {
      const { name } = createSchema.parse(req.body);
      const workspace = await createWorkspace(db, req.userId ?? '', name);
      res
        .status(201)
        .json({ workspace: { id: workspace.id, name: workspace.name, role: 'owner' } });
    }),
  );

  // everything below is scoped to one workspace the caller must belong to
  const scoped = Router({ mergeParams: true });
  r.use('/:workspaceId', requireMember(db), scoped);

  scoped.get(
    '/',
    wrap(async (req, res) => {
      const ws = req.workspace;
      const row = await db.records('workspaces').findOne({ id: ws?.id ?? '' });
      if (!row) throw new AppError(404, 'Workspace not found', 'not_found');
      res.json({ workspace: { id: row.id, name: row.name, role: ws?.role } });
    }),
  );

  scoped.get(
    '/members',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const members = await db
        .records('workspace_members')
        .aggregate({ workspaceId: req.workspace?.id ?? '' }, [
          {
            $lookup: {
              from: 'users',
              localField: 'userId',
              foreignField: 'id',
              as: 'user',
              pipeline: [{ $project: { _id: 0, name: 1, email: 1 } }],
            },
          },
          { $unwind: '$user' },
          { $project: { _id: 0, userId: 1, role: 1, name: '$user.name', email: '$user.email' } },
        ]);
      res.json({ members });
    }),
  );

  scoped.patch(
    '/members/:userId',
    requirePermission('members:manage'),
    wrap(async (req, res) => {
      const { role } = roleSchema.parse(req.body);
      const targetId = recordIdSchema.parse(req.params['userId']);
      const actor = req.workspace;
      if (!actor) throw new AppError(404, 'Workspace not found', 'not_found');

      if (targetId === req.userId) {
        throw new AppError(400, 'You cannot change your own role', 'invalid_target');
      }
      const target = await getMember(db, actor.id, targetId);
      if (!target) throw new AppError(404, 'Member not found', 'not_found');

      // only owners may grant or change the owner role
      if ((target.role === 'owner' || role === 'owner') && actor.role !== 'owner') {
        throw new AppError(403, 'Only an owner can change owner roles', 'forbidden');
      }
      const updated = await db
        .records('workspace_members')
        .update({ workspaceId: actor.id, userId: targetId, role: target.role }, { role });
      if (!updated.matchedCount)
        throw new AppError(409, 'Member changed. Try again.', 'member_changed');
      res.json({ member: { userId: targetId, role } });
    }),
  );

  scoped.delete(
    '/members/:userId',
    requirePermission('members:manage'),
    wrap(async (req, res) => {
      const targetId = recordIdSchema.parse(req.params['userId']);
      const actor = req.workspace;
      if (!actor) throw new AppError(404, 'Workspace not found', 'not_found');

      if (targetId === req.userId) {
        throw new AppError(400, 'You cannot remove yourself', 'invalid_target');
      }
      const target = await getMember(db, actor.id, targetId);
      if (!target) throw new AppError(404, 'Member not found', 'not_found');
      if (target.role === 'owner' && actor.role !== 'owner') {
        throw new AppError(403, 'Only an owner can remove an owner', 'forbidden');
      }
      const deleted = await db.records('workspace_members').delete({
        workspaceId: actor.id,
        userId: targetId,
        role: target.role,
      });
      if (!deleted.deletedCount)
        throw new AppError(409, 'Member changed. Try again.', 'member_changed');
      res.status(204).end();
    }),
  );

  return r;
}
