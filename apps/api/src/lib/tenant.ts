import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, RequestHandler, Response } from 'express';
import { WorkspaceDb, type Db } from '../db/client';
import { AppError } from '../middleware/errors';

const current = new AsyncLocalStorage<WorkspaceDb>();

export function tenantDb(): WorkspaceDb {
  const db = current.getStore();
  if (!db) throw new Error('Tenant data was used outside a workspace scope');
  return db;
}

export function workspaceTransaction<T>(
  db: Db,
  workspaceId: string,
  write: boolean,
  run: (scope: WorkspaceDb) => Promise<T>,
): Promise<T> {
  return db.client.withSession((session) =>
    session.withTransaction(
      async () => {
        if (write) {
          // Serialize writes before checking links, uniqueness, or deal order.
          const lock = await db.mongo
            .collection('workspaces')
            .updateOne({ id: workspaceId }, { $inc: { writeVersion: 1 } }, { session });
          if (!lock.matchedCount) throw new AppError(404, 'Workspace not found', 'not_found');
        }
        const scope = new WorkspaceDb(db.mongo, workspaceId, session);
        return current.run(scope, () => run(scope));
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    ),
  );
}

class PreviewRollback extends Error {}

/**
 * Routes return a single JSON or CSV response. Buffer its end until MongoDB commits. If MongoDB
 * retries a transient transaction, rerun the handler with its original headers and status.
 */
export function tenantHandler(db: Db) {
  return (handle: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      const workspaceId = req.workspace?.id;
      if (!workspaceId) {
        next(new AppError(401, 'Sign in required', 'unauthorized'));
        return;
      }
      const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      const write = !readOnly || /\/export\.csv\/?$/i.test(req.path);
      const originalEnd = res.end;
      const end = originalEnd.bind(res) as (...args: unknown[]) => Response;
      const headers = res.getHeaders();
      const status = res.statusCode;
      const statusMessage = res.statusMessage;
      let body: unknown[] | undefined;

      function resetResponse() {
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        for (const [name, value] of Object.entries(headers)) {
          if (value !== undefined) res.setHeader(name, value);
        }
        res.statusCode = status;
        res.statusMessage = statusMessage;
        res.locals.rollbackWorkspace = false;
        body = undefined;
      }

      res.end = ((...args: unknown[]) => {
        body = args;
        return res;
      }) as typeof res.end;

      workspaceTransaction(db, workspaceId, write, async () => {
        if (res.destroyed) throw new Error('Client disconnected');
        resetResponse();
        await handle(req, res);
        if (res.destroyed) throw new Error('Client disconnected');
        if (!body) throw new Error('Workspace handler did not send a response');
        if (res.locals.rollbackWorkspace) throw new PreviewRollback();
      })
        .catch((error: unknown) => {
          if (!(error instanceof PreviewRollback)) throw error;
        })
        .then(
          () => {
            res.end = originalEnd;
            if (!res.destroyed && body) end(...body);
          },
          (error: unknown) => {
            res.end = originalEnd;
            if (res.destroyed) return;
            resetResponse();
            next(error);
          },
        );
    };
}
