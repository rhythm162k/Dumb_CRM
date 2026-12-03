import type { RequestHandler } from 'express';
import { can, recordIdSchema, type Permission } from '@crm/shared';
import type { Config } from '../config';
import type { Db } from '../db/client';
import { wrap } from '../lib/async';
import { ACCESS_COOKIE } from '../lib/cookies';
import { verifyAccessToken } from '../lib/tokens';
import { getMember } from '../services/workspaces';
import { AppError } from './errors';

export const authenticate =
  (config: Config): RequestHandler =>
  (req, _res, next) => {
    const token: unknown = req.cookies?.[ACCESS_COOKIE];
    const userId = typeof token === 'string' ? verifyAccessToken(config, token) : null;
    if (!userId) throw new AppError(401, 'Sign in required', 'unauthorized');
    req.userId = userId;
    next();
  };

/**
 * Tenant gate for /workspaces/:workspaceId/*. Non-members get a 404, so a workspace id
 * never reveals whether it exists.
 */
export const requireMember = (db: Db): RequestHandler =>
  wrap(async (req, _res, next) => {
    const parsed = recordIdSchema.safeParse(req.params['workspaceId']);
    if (!parsed.success) {
      throw new AppError(404, 'Workspace not found', 'not_found');
    }
    const workspaceId = parsed.data;
    const membership = await getMember(db, workspaceId, req.userId ?? '');
    if (!membership) throw new AppError(404, 'Workspace not found', 'not_found');
    req.workspace = { id: workspaceId, role: membership.role };
    next();
  });

export const requirePermission =
  (permission: Permission): RequestHandler =>
  (req, _res, next) => {
    if (!req.workspace || !can(req.workspace.role, permission)) {
      throw new AppError(403, 'You do not have permission to do this', 'forbidden');
    }
    next();
  };
