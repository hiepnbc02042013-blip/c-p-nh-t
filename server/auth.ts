import type { AuthUser, UserRole } from '../src/types.ts';
import { supabaseData } from './dataModules.ts';
import { getLocalFallbackBackend } from './localFallback.ts';
import {
  constantTimeEqualString,
  decodeBase64UrlToString,
  encodeBase64Url,
  getRuntimeEnv,
  hmacSha256Base64Url,
  randomHex,
  verifyHmacSha256Base64Url,
} from './runtimeEnv.ts';
import { getSupabaseAdmin, isSupabaseConfigured } from './supabase.ts';

let ephemeralRuntimeSecret: string | null = null;

function resolveSessionSecret(): string {
  const envSecret = getRuntimeEnv('SESSION_SECRET').trim();
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }

  const localBackend = getLocalFallbackBackend();
  if (localBackend) {
    return localBackend.getSessionSecret();
  }

  if (!ephemeralRuntimeSecret) {
    ephemeralRuntimeSecret = randomHex(32);
  }
  return ephemeralRuntimeSecret;
}

export interface TokenPayload {
  sub: string;
  name: string;
  email: string;
  role: UserRole;
  memberId?: string;
  exp: number;
}

export function hashPassword(password: string): string {
  const localBackend = getLocalFallbackBackend();
  if (!localBackend) {
    throw new Error('Mật khẩu cục bộ không khả dụng trên môi trường Cloudflare Workers (sử dụng Supabase Auth).');
  }
  return localBackend.hashPassword(password);
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const localBackend = getLocalFallbackBackend();
  if (!localBackend) return false;
  return localBackend.verifyPassword(password, storedHash);
}

export function verifyConstantTime(a: string, b: string): boolean {
  return constantTimeEqualString(a, b);
}

export async function signTokenAsync(user: AuthUser): Promise<string> {
  const payload: TokenPayload = {
    sub: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    memberId: user.memberId,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
  const encoded = encodeBase64Url(JSON.stringify(payload));
  const sig = await hmacSha256Base64Url(resolveSessionSecret(), encoded);
  return `${encoded}.${sig}`;
}

export async function verifyLocalTokenAsync(token: string): Promise<AuthUser | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const ok = await verifyHmacSha256Base64Url(resolveSessionSecret(), encoded, sig);
  if (!ok) return null;

  const localBackend = getLocalFallbackBackend();
  if (!localBackend) return null;

  try {
    const parsed = JSON.parse(decodeBase64UrlToString(encoded)) as TokenPayload;
    if (!parsed.exp || parsed.exp < Date.now()) return null;

    const liveUser = localBackend.getState().users.find((u) => u.id === parsed.sub);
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
  return verifyLocalTokenAsync(token);
}

export function isEnvAdminConfigured(): boolean {
  const passcode = getRuntimeEnv('ADMIN_PASSCODE').trim();
  return Boolean(passcode && passcode.length > 0);
}

export async function needsAdminSetup(): Promise<boolean> {
  if (isSupabaseConfigured()) {
    const hasAdmin = await supabaseData.hasAdminProfile();
    return !hasAdmin;
  }
  if (isEnvAdminConfigured()) return false;
  const localBackend = getLocalFallbackBackend();
  if (!localBackend) return true;
  return !localBackend.getState().adminCredentialHash;
}
