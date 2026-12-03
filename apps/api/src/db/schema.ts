import type { ActivityType, DealStage, WorkspaceRole } from '@crm/shared';

interface RecordFields {
  id: string;
  createdAt: Date;
}
interface UpdatedRecord extends RecordFields {
  updatedAt: Date;
}
interface WorkspaceRecord extends RecordFields {
  workspaceId: string;
}

export interface User extends UpdatedRecord {
  email: string;
  emailKey: string;
  name: string;
  passwordHash: string | null;
  googleId: string | null;
  emailVerifiedAt: Date | null;
  failedLoginCount: number;
  lockedUntil: Date | null;
}

export interface Workspace extends RecordFields {
  name: string;
  writeVersion?: number;
}

interface WorkspaceMember {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: Date;
}

interface Token extends RecordFields {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
}
interface RefreshToken extends Token {
  revokedAt: Date | null;
  userAgent: string | null;
}
export interface EmailToken extends Token {
  type: 'verify_email' | 'reset_password';
  usedAt: Date | null;
}

export interface Company extends WorkspaceRecord, UpdatedRecord {
  name: string;
  nameKey: string;
  website: string | null;
  industry: string | null;
  notes: string | null;
}

export interface Contact extends WorkspaceRecord, UpdatedRecord {
  firstName: string;
  lastName: string | null;
  email: string | null;
  emailKey: string | null;
  phone: string | null;
  jobTitle: string | null;
  tags: string[];
  notes: string | null;
  companyId: string | null;
  createdBy: string | null;
}

export interface Deal extends WorkspaceRecord, UpdatedRecord {
  title: string;
  value: number; // stored as integer cents
  currency: string;
  stage: DealStage;
  position: number;
  contactId: string | null;
  companyId: string | null;
  ownerId: string | null;
  expectedCloseDate: string | null;
}

export interface Activity extends WorkspaceRecord {
  type: ActivityType;
  content: string;
  dueAt: Date | null;
  completedAt: Date | null;
  contactId: string | null;
  dealId: string | null;
  createdBy: string | null;
}

export interface AuditLog extends WorkspaceRecord {
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  metadata: Record<string, unknown> | null;
}

export interface Collections {
  users: User;
  workspaces: Workspace;
  workspace_members: WorkspaceMember;
  refresh_tokens: RefreshToken;
  email_tokens: EmailToken;
  companies: Company;
  contacts: Contact;
  deals: Deal;
  activities: Activity;
  audit_logs: AuditLog;
}

export type TenantCollection = 'companies' | 'contacts' | 'deals' | 'activities' | 'audit_logs';
