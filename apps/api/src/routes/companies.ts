import { Router } from 'express';
import {
  recordIdSchema,
  createCompanySchema,
  listCompaniesQuery,
  updateCompanySchema,
} from '@crm/shared';
import type { Filter } from 'mongodb';
import type { Company } from '../db/schema';
import { newUpdatedRecord, type Db } from '../db/client';
import { tenantDb, tenantHandler } from '../lib/tenant';
import { audit } from '../lib/audit';
import { EXPORT_LIMIT, isoOrNull, sendCsv } from '../lib/csv';
import { ctx, searchPattern } from '../lib/ctx';
import { isUniqueViolation } from '../lib/db';
import { requirePermission } from '../middleware/auth';
import { AppError } from '../middleware/errors';

type CompanyView = Omit<Company, 'workspaceId' | 'nameKey'> & { contactCount: number };

const duplicate = (existingId?: string) =>
  new AppError(409, 'A company with this name already exists', 'duplicate_company', { existingId });

export function companiesRouter(database: Db) {
  const r = Router();
  const wrap = tenantHandler(database);

  function records() {
    return tenantDb().records('companies');
  }

  function list(where: Filter<Company>, sort: Record<string, 1 | -1>, limit: number, skip = 0) {
    const db = tenantDb();
    return records().aggregate<CompanyView>(where, [
      { $sort: sort },
      { $skip: skip },
      { $limit: limit },
      db.lookup('contacts', 'id', 'linked', { id: 1 }, 'companyId', [{ $count: 'count' }]),
      { $set: { contactCount: { $ifNull: [{ $first: '$linked.count' }, 0] } } },
      { $unset: ['_id', 'workspaceId', 'nameKey', 'linked'] },
    ]);
  }

  async function get(id: string) {
    const [row] = await list({ id }, { id: 1 }, 1);
    return row;
  }

  async function assertNameFree(name: string, exceptId?: string) {
    const existing = await records().findOne({
      nameKey: name.toLowerCase(),
      ...(exceptId ? { id: { $ne: exceptId } } : {}),
    });
    if (existing) throw duplicate(existing.id);
  }

  r.get(
    '/',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const { q, page, pageSize } = listCompaniesQuery.parse(req.query);
      const where = q ? { name: searchPattern(q) } : {};
      const items = await list(where, { nameKey: 1, id: 1 }, pageSize, (page - 1) * pageSize);
      const total = await records().count(where);
      res.json({ items, total, page, pageSize });
    }),
  );

  // registered before '/:id' so "export.csv" is never read as an id
  r.get(
    '/export.csv',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const rows = await list({}, { name: 1, id: 1 }, EXPORT_LIMIT);
      await audit(db, {
        actorId: userId,
        action: 'company.exported',
        entityType: 'workspace',
        entityId: db.id,
        metadata: { rows: rows.length },
      });
      sendCsv(
        res,
        'companies',
        ['Name', 'Website', 'Industry', 'Notes', 'Contacts', 'Created'],
        rows.map((c) => [
          c.name,
          c.website,
          c.industry,
          c.notes,
          c.contactCount,
          isoOrNull(c.createdAt),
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
      const input = createCompanySchema.parse(req.body);
      await assertNameFree(input.name);
      let created;
      try {
        created = await records().insert({
          ...newUpdatedRecord(),
          ...input,
          nameKey: input.name.toLowerCase(),
          workspaceId: db.id,
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw duplicate();
        throw err;
      }
      await audit(db, {
        actorId: userId,
        action: 'company.created',
        entityType: 'company',
        entityId: created.id,
      });
      res.status(201).json({ company: await get(created.id) });
    }),
  );

  r.get(
    '/:id',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const company = await get(recordIdSchema.parse(req.params['id']));
      if (!company) throw new AppError(404, 'Company not found', 'not_found');
      res.json({ company });
    }),
  );

  r.patch(
    '/:id',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const input = updateCompanySchema.parse(req.body);
      if (Object.values(input).every((v) => v === undefined)) {
        throw new AppError(400, 'Nothing to update', 'empty_update');
      }
      if (input.name) await assertNameFree(input.name, id);
      let updated;
      try {
        updated = await records().update(
          { id },
          {
            ...input,
            ...(input.name ? { nameKey: input.name.toLowerCase() } : {}),
            updatedAt: new Date(),
          },
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw duplicate();
        throw err;
      }
      if (updated.matchedCount === 0) throw new AppError(404, 'Company not found', 'not_found');
      await audit(db, {
        actorId: userId,
        action: 'company.updated',
        entityType: 'company',
        entityId: id,
        metadata: { fields: Object.keys(input) },
      });
      res.json({ company: await get(id) });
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
      if (!deleted.deletedCount) throw new AppError(404, 'Company not found', 'not_found');
      await db.records('contacts').updateMany({ companyId: id }, { companyId: null });
      await db.records('deals').updateMany({ companyId: id }, { companyId: null });
      await audit(db, {
        actorId: userId,
        action: 'company.deleted',
        entityType: 'company',
        entityId: id,
      });
      res.status(204).end();
    }),
  );

  return r;
}
