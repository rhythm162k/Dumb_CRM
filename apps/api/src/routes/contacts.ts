import { Router } from 'express';
import {
  recordIdSchema,
  createContactSchema,
  IMPORT_MAX_ROWS,
  importContactsSchema,
  listContactsQuery,
  updateContactSchema,
} from '@crm/shared';
import type { Document, Filter } from 'mongodb';
import type { Contact } from '../db/schema';

import { newUpdatedRecord, type Db } from '../db/client';
import { tenantDb, tenantHandler } from '../lib/tenant';
import { audit } from '../lib/audit';
import { EXPORT_LIMIT, isoOrNull, sendCsv } from '../lib/csv';
import { ctx, searchPattern } from '../lib/ctx';
import { isUniqueViolation } from '../lib/db';
import { requirePermission } from '../middleware/auth';
import { AppError } from '../middleware/errors';
import { importContacts } from '../services/contactImport';

type ContactView = Omit<Contact, 'workspaceId' | 'emailKey' | 'createdBy'> & {
  companyName: string | null;
};

const duplicate = (existing?: { id: string; name: string }) =>
  new AppError(
    409,
    existing
      ? `A contact with this email already exists (${existing.name})`
      : 'A contact with this email already exists',
    'duplicate_contact',
    { existingId: existing?.id },
  );

export function contactsRouter(database: Db) {
  const r = Router();
  const wrap = tenantHandler(database);

  function records() {
    return tenantDb().records('contacts');
  }

  function companyJoin(): Document[] {
    return [
      tenantDb().lookup('companies', 'companyId', 'company', { name: 1 }),
      { $set: { companyName: { $ifNull: [{ $first: '$company.name' }, null] } } },
      { $unset: ['_id', 'workspaceId', 'emailKey', 'createdBy', 'company'] },
    ];
  }

  async function get(id: string) {
    const [row] = await records().aggregate<ContactView>({ id }, companyJoin());
    return row;
  }

  async function assertCompany(companyId: string | null | undefined) {
    if (companyId && !(await tenantDb().records('companies').findOne({ id: companyId }))) {
      throw new AppError(400, 'Company not found in this workspace', 'invalid_company');
    }
  }

  async function assertEmailFree(email: string, exceptId?: string) {
    const existing = await records().findOne({
      emailKey: email.toLowerCase(),
      ...(exceptId ? { id: { $ne: exceptId } } : {}),
    });
    if (existing) {
      throw duplicate({
        id: existing.id,
        name: [existing.firstName, existing.lastName].filter(Boolean).join(' '),
      });
    }
  }

  r.get(
    '/',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const { q, page, pageSize, companyId, tag } = listContactsQuery.parse(req.query);
      const where: Filter<Contact> = {
        ...(companyId ? { companyId } : {}),
        ...(tag ? { tags: tag } : {}),
      };
      const search: Document[] = q
        ? [
            {
              $set: {
                fullName: {
                  $concat: [
                    '$firstName',
                    { $cond: [{ $eq: ['$lastName', null] }, '', { $concat: [' ', '$lastName'] }] },
                  ],
                },
              },
            },
            {
              $match: {
                $or: ['fullName', 'email', 'phone', 'companyName'].map((field) => ({
                  [field]: searchPattern(q),
                })),
              },
            },
            { $unset: 'fullName' },
          ]
        : [];
      const pageStages = [
        { $sort: { createdAt: -1, id: 1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
      ];
      let items: ContactView[];
      let total: number;
      if (q) {
        const [result] = await records().aggregate<{
          items: ContactView[];
          count: { total: number }[];
        }>(where, [
          ...companyJoin(),
          ...search,
          { $facet: { items: pageStages, count: [{ $count: 'total' }] } },
        ]);
        items = result?.items ?? [];
        total = result?.count[0]?.total ?? 0;
      } else {
        items = await records().aggregate<ContactView>(where, [...pageStages, ...companyJoin()]);
        total = await records().count(where);
      }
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
      const rows = await records().aggregate<ContactView>({}, [
        { $sort: { createdAt: 1, id: 1 } },
        { $limit: EXPORT_LIMIT },
        ...companyJoin(),
      ]);
      await audit(db, {
        actorId: userId,
        action: 'contact.exported',
        entityType: 'workspace',
        entityId: db.id,
        metadata: { rows: rows.length },
      });
      sendCsv(
        res,
        'contacts',
        [
          'First name',
          'Last name',
          'Email',
          'Phone',
          'Job title',
          'Company',
          'Tags',
          'Notes',
          'Created',
        ],
        rows.map((c) => [
          c.firstName,
          c.lastName,
          c.email,
          c.phone,
          c.jobTitle,
          c.companyName,
          c.tags.join('; '),
          c.notes,
          isoOrNull(c.createdAt),
        ]),
      );
    }),
  );

  // CSV import: the browser parses the file and maps its columns, this endpoint validates and saves.
  // With dryRun it answers "what would happen?" and changes nothing.
  r.post(
    '/import',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      // cheap length check BEFORE validation: zod collects an issue per bad element, so a huge
      // array of junk would otherwise cost a lot of memory (GHSA-mrhx-c7xc-m3w5)
      const incoming: unknown = (req.body as { rows?: unknown } | undefined)?.rows;
      if (Array.isArray(incoming) && incoming.length > IMPORT_MAX_ROWS) {
        throw new AppError(
          400,
          `Import at most ${IMPORT_MAX_ROWS} rows at a time`,
          'validation_error',
        );
      }
      const { rows, duplicates, dryRun } = importContactsSchema.parse(req.body);
      const result = await importContacts(db, userId, { rows, duplicates, dryRun });
      if (dryRun) res.locals.rollbackWorkspace = true;
      if (!dryRun) {
        // counts only: never row contents
        await audit(db, {
          actorId: userId,
          action: 'contact.imported',
          entityType: 'workspace',
          entityId: db.id,
          metadata: {
            created: result.created,
            updated: result.updated,
            skipped: result.skipped,
            failed: result.failed,
            companiesCreated: result.companiesCreated,
          },
        });
      }
      res.json(result);
    }),
  );

  r.post(
    '/',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const input = createContactSchema.parse(req.body);
      await assertCompany(input.companyId);
      if (input.email) await assertEmailFree(input.email);
      let created;
      try {
        created = await records().insert({
          ...newUpdatedRecord(),
          ...input,
          emailKey: input.email?.toLowerCase() ?? null,
          workspaceId: db.id,
          createdBy: userId,
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw duplicate();
        throw err;
      }
      await audit(db, {
        actorId: userId,
        action: 'contact.created',
        entityType: 'contact',
        entityId: created.id,
      });
      res.status(201).json({ contact: await get(created.id) });
    }),
  );

  r.get(
    '/:id',
    requirePermission('data:read'),
    wrap(async (req, res) => {
      const contact = await get(recordIdSchema.parse(req.params['id']));
      if (!contact) throw new AppError(404, 'Contact not found', 'not_found');
      res.json({ contact });
    }),
  );

  r.patch(
    '/:id',
    requirePermission('data:write'),
    wrap(async (req, res) => {
      const db = tenantDb();
      const { userId } = ctx(req);
      const id = recordIdSchema.parse(req.params['id']);
      const input = updateContactSchema.parse(req.body);
      if (Object.values(input).every((v) => v === undefined)) {
        throw new AppError(400, 'Nothing to update', 'empty_update');
      }
      await assertCompany(input.companyId);
      if (input.email) await assertEmailFree(input.email, id);
      let updated;
      try {
        updated = await records().update(
          { id },
          {
            ...input,
            ...(input.email !== undefined ? { emailKey: input.email?.toLowerCase() ?? null } : {}),
            updatedAt: new Date(),
          },
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw duplicate();
        throw err;
      }
      if (updated.matchedCount === 0) throw new AppError(404, 'Contact not found', 'not_found');
      await audit(db, {
        actorId: userId,
        action: 'contact.updated',
        entityType: 'contact',
        entityId: id,
        metadata: { fields: Object.keys(input) },
      });
      res.json({ contact: await get(id) });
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
      if (!deleted.deletedCount) throw new AppError(404, 'Contact not found', 'not_found');
      await db.records('deals').updateMany({ contactId: id }, { contactId: null });
      await db.records('activities').deleteMany({ contactId: id });
      await audit(db, {
        actorId: userId,
        action: 'contact.deleted',
        entityType: 'contact',
        entityId: id,
      });
      res.status(204).end();
    }),
  );

  return r;
}
