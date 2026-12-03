import type { infer as SchemaOutput, ZodError } from 'zod';
import { importContactRowSchema, type importContactsSchema } from '@crm/shared';
import { newUpdatedRecord, type WorkspaceDb } from '../db/client';
import type { Company, Contact } from '../db/schema';

interface ImportRowError {
  /** 0-based position in the submitted rows */
  row: number;
  message: string;
}

export interface ImportResult {
  dryRun: boolean;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  companiesCreated: number;
  /** the first few problems; `failed` is the full count */
  errors: ImportRowError[];
}

const MAX_REPORTED_ERRORS = 100;

const FIELD_LABEL: Record<string, string> = {
  firstName: 'First name',
  lastName: 'Last name',
  email: 'Email',
  phone: 'Phone',
  jobTitle: 'Job title',
  company: 'Company',
  tags: 'Tags',
  notes: 'Notes',
};

function describe(error: ZodError): string {
  const issue = error.issues[0];
  const key = issue?.path[0];
  const label = typeof key === 'string' ? FIELD_LABEL[key] : undefined;
  const message = issue?.message ?? 'This row is not valid';
  return label ? `${label}: ${message}` : message;
}

/** Runs inside the request transaction, using the same import plan for previews and commits. */
export async function importContacts(
  db: WorkspaceDb,
  userId: string,
  { rows, duplicates, dryRun }: SchemaOutput<typeof importContactsSchema>,
): Promise<ImportResult> {
  const contacts = db.records('contacts');
  const companies = db.records('companies');
  const result: ImportResult = {
    dryRun,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    companiesCreated: 0,
    errors: [],
  };

  const existing = await contacts.find({ email: { $ne: null } });
  const byEmail = new Map<string, { id: string; tags: string[] }>();
  for (const c of existing) if (c.emailKey) byEmail.set(c.emailKey, { id: c.id, tags: c.tags });

  const companyRows = await companies.find();
  const companyByName = new Map(companyRows.map((c) => [c.nameKey, c.id]));

  const newCompanies: Company[] = [];
  const newContacts: Contact[] = [];
  const updates: Parameters<typeof contacts.updateBatch>[0] = [];

  for (const [index, raw] of rows.entries()) {
    const parsed = importContactRowSchema.safeParse(raw);
    if (!parsed.success) {
      result.failed++;
      if (result.errors.length < MAX_REPORTED_ERRORS)
        result.errors.push({ row: index, message: describe(parsed.error) });
      continue;
    }
    const { company, email, tags, ...fields } = parsed.data;

    // the same email twice in one file counts as a duplicate too: byEmail grows as rows are created
    const duplicate = email ? byEmail.get(email) : undefined;
    if (duplicate && duplicates === 'skip') {
      result.skipped++;
      continue;
    }

    let companyId: string | null = null;
    if (company) {
      const key = company.toLowerCase();
      companyId = companyByName.get(key) ?? null;
      if (!companyId) {
        const record = newUpdatedRecord();
        companyId = record.id;
        newCompanies.push({
          ...record,
          workspaceId: db.id,
          name: company,
          nameKey: key,
          website: null,
          industry: null,
          notes: null,
        });
        companyByName.set(key, companyId);
        result.companiesCreated++;
      }
    }

    if (duplicate) {
      // update: the file only fills in or changes values; an empty cell never erases existing data
      const mergedTags = tags.length ? [...new Set([...duplicate.tags, ...tags])] : undefined;
      updates.push({
        filter: { id: duplicate.id },
        fields: {
          firstName: fields.firstName,
          ...(fields.lastName ? { lastName: fields.lastName } : {}),
          ...(fields.phone ? { phone: fields.phone } : {}),
          ...(fields.jobTitle ? { jobTitle: fields.jobTitle } : {}),
          ...(fields.notes ? { notes: fields.notes } : {}),
          ...(companyId ? { companyId } : {}),
          ...(mergedTags ? { tags: mergedTags } : {}),
          updatedAt: new Date(),
        },
      });
      if (mergedTags) duplicate.tags = mergedTags;
      result.updated++;
    } else {
      const record = newUpdatedRecord();
      newContacts.push({
        ...record,
        ...fields,
        email,
        emailKey: email?.toLowerCase() ?? null,
        tags,
        companyId,
        workspaceId: db.id,
        createdBy: userId,
      });
      if (email) byEmail.set(email, { id: record.id, tags });
      result.created++;
    }
  }
  if (!dryRun) {
    await companies.insertMany(newCompanies);
    await contacts.insertMany(newContacts);
    // Preserve file order when several rows update the same contact.
    await contacts.updateBatch(updates);
  }
  return result;
}
