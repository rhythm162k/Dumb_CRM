import type { WorkspaceRole } from '@crm/shared';
import { newRecord, type Db } from '../db/client';

export async function listWorkspacesFor(db: Db, userId: string) {
  return db
    .records('workspace_members')
    .aggregate<{ id: string; name: string; role: WorkspaceRole }>({ userId }, [
      {
        $lookup: {
          from: 'workspaces',
          localField: 'workspaceId',
          foreignField: 'id',
          as: 'workspace',
        },
      },
      { $unwind: '$workspace' },
      { $sort: { 'workspace.createdAt': 1, 'workspace.id': 1 } },
      { $project: { _id: 0, id: '$workspace.id', name: '$workspace.name', role: 1 } },
    ]);
}

export function getMember(db: Db, workspaceId: string, userId: string) {
  return db.records('workspace_members').findOne({ workspaceId, userId });
}

export function createWorkspace(db: Db, userId: string, name: string) {
  return db.transaction(async (tx) => {
    const workspace = await tx.records('workspaces').insert({ ...newRecord(), name });
    await tx.records('workspace_members').insert({
      workspaceId: workspace.id,
      userId,
      role: 'owner',
      createdAt: workspace.createdAt,
    });
    return workspace;
  });
}
