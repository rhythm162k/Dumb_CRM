import { newRecord, type WorkspaceDb } from '../db/client';

/** Records who did what. Keep metadata free of personal data (store field names, not values). */
export async function audit(
  db: WorkspaceDb,
  entry: {
    actorId: string;
    action: string;
    entityType: string;
    entityId: string;
    metadata?: Record<string, unknown>;
  },
) {
  await db
    .auditLogs()
    .insert({ ...newRecord(), ...entry, workspaceId: db.id, metadata: entry.metadata ?? null });
}
