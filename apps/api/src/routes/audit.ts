import type { Db } from '../db/client';
import { Router } from 'express';
import { listAuditQuery } from '@crm/shared';
import { userNameLookup } from '../lib/db';
import type { AuditLog } from '../db/schema';
import { tenantDb, tenantHandler } from '../lib/tenant';
import { requirePermission } from '../middleware/auth';

/** Read-only view of the workspace audit trail. Admins and owners only. */
export function auditRouter(database: Db) {
  const r = Router();
  const wrap = tenantHandler(database);

  r.get(
    '/',
    requirePermission('audit:read'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { page, pageSize, entityType, actorId } = listAuditQuery.parse(req.query);
      const where = { ...(entityType ? { entityType } : {}), ...(actorId ? { actorId } : {}) };
      const logs = db.auditLogs();
      const items = await logs.aggregate<
        Omit<AuditLog, 'workspaceId'> & { actorName: string | null }
      >(where, [
        { $sort: { createdAt: -1, id: -1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
        userNameLookup('actorId'),
        { $set: { actorName: { $ifNull: [{ $first: '$author.name' }, null] } } },
        { $unset: ['_id', 'workspaceId', 'author'] },
      ]);
      const total = await logs.count(where);
      res.json({ items, total, page, pageSize });
    }),
  );

  return r;
}
