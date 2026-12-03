import { z } from 'zod';
import { recordIdSchema } from './schemas';
import { AUDIT_ENTITY_TYPES } from './constants';

export const listAuditQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  entityType: z.enum(AUDIT_ENTITY_TYPES).optional(),
  actorId: recordIdSchema.optional(),
});
