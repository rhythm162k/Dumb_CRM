import bcrypt from 'bcryptjs';
import type { Config } from '../config';
import { newRecord, newUpdatedRecord, type Db } from '../db/client';
import type { EmailToken, User } from '../db/schema';
import { isUniqueViolation } from '../lib/db';
import { randomToken, sha256, signAccessToken } from '../lib/tokens';
import { AppError } from '../middleware/errors';
import type { EmailService } from './email';
import { resetPasswordMessage, verifyEmailMessage } from './email';
import type { GoogleProfile } from './google';
import { createWorkspace } from './workspaces';

const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

export const toPublicUser = (u: User) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  emailVerified: u.emailVerifiedAt !== null,
});

const unauthorized = (message = 'Sign in required') => new AppError(401, message, 'unauthorized');

export function createAuthService(deps: { db: Db; config: Config; email: EmailService }) {
  const { db, config, email } = deps;
  const hash = (password: string) => bcrypt.hash(password, config.BCRYPT_COST);
  // compared against when the account does not exist, so timing doesn't reveal it
  const dummyHash = bcrypt.hashSync('not-a-real-password', config.BCRYPT_COST);

  async function createAccount(input: {
    email: string;
    name: string;
    passwordHash?: string;
    googleId?: string;
    emailVerified?: boolean;
    workspaceName?: string;
  }) {
    try {
      return await db.transaction(async (tx) => {
        const user = await tx.records('users').insert({
          ...newUpdatedRecord(),
          email: input.email,
          emailKey: input.email.toLowerCase(),
          name: input.name,
          passwordHash: input.passwordHash ?? null,
          googleId: input.googleId ?? null,
          emailVerifiedAt: input.emailVerified ? new Date() : null,
          failedLoginCount: 0,
          lockedUntil: null,
        });
        const workspace = await createWorkspace(
          tx,
          user.id,
          input.workspaceName ?? input.name + "'s workspace",
        );
        return { user, workspace };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError(409, 'An account with this email already exists', 'email_taken');
      }
      throw err;
    }
  }

  async function startSession(userId: string, userAgent?: string, tx = db) {
    const refreshToken = randomToken();
    await tx.records('refresh_tokens').insert({
      ...newRecord(),
      revokedAt: null,
      userId,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * DAY_MS),
      userAgent: userAgent?.slice(0, 255) ?? null,
    });
    return { accessToken: signAccessToken(config, userId), refreshToken };
  }

  async function revokeAllSessions(tx: Db, userId: string) {
    await tx
      .records('refresh_tokens')
      .updateMany({ userId, revokedAt: null }, { revokedAt: new Date() });
  }

  async function issueEmailToken(
    userId: string,
    type: 'verify_email' | 'reset_password',
    ttlMs: number,
  ) {
    const token = randomToken();
    await db.records('email_tokens').insert({
      ...newRecord(),
      usedAt: null,
      userId,
      type,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + ttlMs),
    });
    return token;
  }

  /** Atomically marks a token as used, so every link works exactly once. */
  async function consumeEmailToken(tx: Db, type: EmailToken['type'], rawToken: string) {
    const tokens = tx.records('email_tokens');
    const match = {
      tokenHash: sha256(rawToken),
      type,
      usedAt: null,
      expiresAt: { $gt: new Date() },
    };
    const row = await tokens.findOne(match);
    const result = row && (await tokens.update(match, { usedAt: new Date() }));
    if (!row || !result?.matchedCount) {
      throw new AppError(400, 'This link is invalid or has expired', 'invalid_token');
    }
    return row.userId;
  }

  async function sendVerificationEmail(user: User) {
    try {
      const token = await issueEmailToken(user.id, 'verify_email', DAY_MS);
      await email.send({
        to: user.email,
        ...verifyEmailMessage(`${config.WEB_ORIGIN}/verify-email?token=${token}`),
      });
    } catch (err) {
      // a mail outage must not block sign-up
      console.error('Failed to send verification email', err);
    }
  }

  return {
    startSession,

    async register(input: {
      name: string;
      email: string;
      password: string;
      workspaceName?: string;
    }) {
      const passwordHash = await hash(input.password);
      const { user, workspace } = await createAccount({
        email: input.email,
        name: input.name,
        passwordHash,
        workspaceName: input.workspaceName,
      });
      await sendVerificationEmail(user);
      return { user, workspace };
    },

    async login(emailAddress: string, password: string) {
      const user = await db.records('users').findOne({ emailKey: emailAddress.toLowerCase() });

      const now = new Date();
      if (user?.lockedUntil && user.lockedUntil > now) {
        throw new AppError(429, 'Too many failed attempts. Try again in a few minutes.', 'locked');
      }

      const ok = await bcrypt.compare(password, user?.passwordHash ?? dummyHash);
      if (!user || !user.passwordHash || !ok) {
        if (user) {
          await db.transaction(async (tx) => {
            const users = tx.records('users');
            const current = await users.findOne({ id: user.id, passwordHash: user.passwordHash });
            if (!current || (current.lockedUntil && current.lockedUntil > now)) return;
            const failedLoginCount = (current.lockedUntil ? 0 : current.failedLoginCount) + 1;
            await users.update(
              { id: user.id },
              {
                failedLoginCount,
                lockedUntil:
                  failedLoginCount >= MAX_FAILED_LOGINS ? new Date(now.getTime() + LOCK_MS) : null,
              },
            );
          });
        }
        throw new AppError(401, 'Invalid email or password', 'invalid_credentials');
      }

      if (config.REQUIRE_EMAIL_VERIFICATION && !user.emailVerifiedAt) {
        throw new AppError(
          403,
          'Confirm your email address before signing in',
          'email_not_verified',
        );
      }
      if (user.failedLoginCount > 0 || user.lockedUntil) {
        await db.records('users').update(
          {
            id: user.id,
            passwordHash: user.passwordHash,
            failedLoginCount: user.failedLoginCount,
            lockedUntil: user.lockedUntil,
          },
          { failedLoginCount: 0, lockedUntil: null },
        );
      }
      return user;
    },

    /** Rotates the refresh token. Reusing an already-rotated token revokes every session. */
    async refresh(rawToken: string, userAgent?: string) {
      const next = await db.transaction(async (tx) => {
        const tokens = tx.records('refresh_tokens');
        const row = await tokens.findOne({ tokenHash: sha256(rawToken) });
        if (!row) return null;
        if (row.revokedAt) {
          await revokeAllSessions(tx, row.userId);
          return null;
        }
        if (row.expiresAt <= new Date()) return null;
        await tokens.update({ id: row.id }, { revokedAt: new Date() });
        return startSession(row.userId, userAgent, tx);
      });
      if (!next) throw unauthorized('Session expired');
      return next;
    },

    async logout(rawToken: string | undefined) {
      if (!rawToken) return;
      await db
        .records('refresh_tokens')
        .update({ tokenHash: sha256(rawToken), revokedAt: null }, { revokedAt: new Date() });
    },

    async getUser(userId: string) {
      return db.records('users').findOne({ id: userId });
    },

    async verifyEmail(token: string) {
      await db.transaction(async (tx) => {
        const userId = await consumeEmailToken(tx, 'verify_email', token);
        await tx
          .records('users')
          .update({ id: userId, emailVerifiedAt: null }, { emailVerifiedAt: new Date() });
      });
    },

    async resendVerification(userId: string) {
      const user = await this.getUser(userId);
      if (user && !user.emailVerifiedAt) await sendVerificationEmail(user);
    },

    /** Always resolves, so the response never reveals whether an account exists. */
    async requestPasswordReset(emailAddress: string) {
      const user = await db.records('users').findOne({ emailKey: emailAddress.toLowerCase() });
      if (!user) return;
      try {
        const token = await issueEmailToken(user.id, 'reset_password', 60 * 60_000);
        await email.send({
          to: user.email,
          ...resetPasswordMessage(`${config.WEB_ORIGIN}/reset-password?token=${token}`),
        });
      } catch (err) {
        console.error('Failed to send reset email', err);
      }
    },

    async resetPassword(token: string, newPassword: string) {
      const passwordHash = await hash(newPassword);
      await db.transaction(async (tx) => {
        const userId = await consumeEmailToken(tx, 'reset_password', token);
        const users = tx.records('users');
        const user = await users.findOne({ id: userId });
        if (!user) throw new AppError(400, 'This link is invalid or has expired', 'invalid_token');
        await users.update(
          { id: userId },
          {
            passwordHash,
            failedLoginCount: 0,
            lockedUntil: null,
            updatedAt: new Date(),
            emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
          },
        );
        await revokeAllSessions(tx, userId);
      });
    },

    async loginWithGoogle(profile: GoogleProfile) {
      if (!profile.emailVerified) {
        throw new AppError(403, 'Your Google email is not verified', 'email_not_verified');
      }
      const linkedUser = await db.transaction(async (tx) => {
        const users = tx.records('users');
        const byGoogleId = await users.findOne({ googleId: profile.sub });
        if (byGoogleId) return byGoogleId;
        const byEmail = await users.findOne({ emailKey: profile.email.toLowerCase() });
        if (!byEmail) return null;
        const fields = {
          googleId: profile.sub,
          emailVerifiedAt: byEmail.emailVerifiedAt ?? new Date(),
          updatedAt: new Date(),
        };
        await users.update({ id: byEmail.id }, fields);
        return { ...byEmail, ...fields };
      });
      if (linkedUser) return linkedUser;

      const { user } = await createAccount({
        email: profile.email,
        name: profile.name,
        googleId: profile.sub,
        emailVerified: true,
      });
      return user;
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
