import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuthUser, UserRole } from '../src/types.ts';
import { supabaseData } from './dataModules.ts';
import { store } from './store.ts';
import { getSupabaseAdmin, isSupabaseConfigured } from './supabase.ts';

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
    ? process.env.SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');

export interface TokenPayload {
  sub: string;
  name: string;
  email: string;
  role: UserRole;
  memberId?: string;
  exp: number;
}

export interface AuthRequest extends Request {
  user?: AuthUser;
  accessToken?: string;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

export function verifyConstantTime(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signToken(user: AuthUser): string {
  const payload: TokenPayload = {
    sub: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    memberId: user.memberId,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyToken(token: string): AuthUser | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  if (!verifyConstantTime(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as TokenPayload;
    if (!parsed.exp || parsed.exp < Date.now()) return null;

    const liveUser = store.getState().users.find((u) => u.id === parsed.sub);
    if (!liveUser) {
      return null;
    }

    return {
      id: liveUser.id,
      name: liveUser.name,
      username: liveUser.username,
      email: liveUser.email,
      role: liveUser.role,
      memberId: liveUser.memberId,
      locked: liveUser.locked,
    };
  } catch {
    return null;
  }
}

export async function verifyTokenAsync(token: string): Promise<AuthUser | null> {
  if (isSupabaseConfigured()) {
    try {
      const admin = getSupabaseAdmin();
      const { data, error } = await admin.auth.getUser(token);
      if (error || !data.user) return null;
      return await supabaseData.getAuthUserById(data.user.id);
    } catch {
      return null;
    }
  }
  return verifyToken(token);
}

export async function optionalAuth(req: AuthRequest, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    const user = await verifyTokenAsync(token);
    if (user && !user.locked) {
      req.user = user;
      req.accessToken = token;
    }
  }
  next();
}

export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Vui lòng đăng nhập để thực hiện thao tác này.' });
  }
  const token = header.slice('Bearer '.length).trim();
  const user = await verifyTokenAsync(token);
  if (!user) {
    return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
  }
  if (user.locked) {
    return res.status(403).json({ error: 'Tài khoản của bạn đã bị khóa bởi Quản trị viên.' });
  }
  req.user = user;
  req.accessToken = token;
  next();
}

export function requireLeaderOrAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  requireAuth(req, res, () => {
    if (req.user?.role !== 'leader' && req.user?.role !== 'admin') {
      return res
        .status(403)
        .json({ error: 'Chức năng này chỉ dành cho Tổ trưởng (LEADER) hoặc Quản trị viên (ADMIN).' });
    }
    next();
  });
}

export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  requireAuth(req, res, () => {
    if (req.user?.role !== 'admin') {
      return res
        .status(403)
        .json({ error: 'Bạn cần quyền Quản trị viên (ADMIN) để thực hiện thao tác này.' });
    }
    next();
  });
}

export function isEnvAdminConfigured(): boolean {
  const passcode = process.env.ADMIN_PASSCODE?.trim();
  return Boolean(passcode && passcode.length > 0);
}

export async function needsAdminSetup(): Promise<boolean> {
  if (isSupabaseConfigured()) {
    const hasAdmin = await supabaseData.hasAdminProfile();
    return !hasAdmin;
  }
  if (isEnvAdminConfigured()) return false;
  return !store.getState().adminCredentialHash;
}
