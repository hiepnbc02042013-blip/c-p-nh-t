import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  getRuntimeEnv,
  isServerlessRuntime,
  sha256HexSync,
} from './runtimeEnv.ts';

export { isServerlessRuntime };

let cachedAdminKey = '';
let cachedAdmin: SupabaseClient | null = null;
let cachedPublicKey = '';
let cachedPublic: SupabaseClient | null = null;

export function getSupabaseEnv() {
  const url = (getRuntimeEnv('SUPABASE_URL') || getRuntimeEnv('VITE_SUPABASE_URL') || '').trim();
  const anonKey = (
    getRuntimeEnv('SUPABASE_ANON_KEY') ||
    getRuntimeEnv('VITE_SUPABASE_ANON_KEY') ||
    ''
  ).trim();
  const serviceRoleKey = (getRuntimeEnv('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  return { url, anonKey, serviceRoleKey };
}

export function isSupabaseConfigured(): boolean {
  const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
  return Boolean(url && anonKey && serviceRoleKey);
}

export function getMissingSupabaseEnvVars(): string[] {
  const { url, anonKey, serviceRoleKey } = getSupabaseEnv();
  const missing: string[] = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!anonKey) missing.push('SUPABASE_ANON_KEY');
  if (!serviceRoleKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  return missing;
}

export function getSupabasePublicConfig() {
  const { url, anonKey } = getSupabaseEnv();
  const configured = isSupabaseConfigured();
  return {
    configured,
    supabaseUrl: configured ? url : '',
    supabaseAnonKey: configured ? anonKey : '',
    missingEnvVars: getMissingSupabaseEnvVars(),
  };
}

/**
 * Shared server-side Admin client (service_role). Never expose to browser.
 */
export function getSupabaseAdmin(): SupabaseClient {
  const { url, serviceRoleKey } = getSupabaseEnv();
  if (!url || !serviceRoleKey) {
    throw new Error(
      'Chưa cấu hình đầy đủ SUPABASE_URL và SUPABASE_SERVICE_ROLE_KEY trong biến môi trường.'
    );
  }
  const cacheKey = `${url}|${serviceRoleKey.slice(-12)}`;
  if (!cachedAdmin || cachedAdminKey !== cacheKey) {
    cachedAdminKey = cacheKey;
    cachedAdmin = createClient(url, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return cachedAdmin;
}

/**
 * Shared server-side Public client (anon key) for Supabase Auth signInWithPassword / signUp.
 */
export function getSupabasePublic(): SupabaseClient {
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) {
    throw new Error(
      'Chưa cấu hình đầy đủ SUPABASE_URL và SUPABASE_ANON_KEY trong biến môi trường.'
    );
  }
  const cacheKey = `${url}|${anonKey.slice(-12)}`;
  if (!cachedPublic || cachedPublicKey !== cacheKey) {
    cachedPublicKey = cacheKey;
    cachedPublic = createClient(url, anonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return cachedPublic;
}

/**
 * Creates a request-scoped Supabase client carrying the caller's JWT so RLS executes as that user.
 */
export function createUserSupabaseClient(accessToken: string): SupabaseClient {
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) {
    throw new Error('Supabase chưa được cấu hình.');
  }
  return createClient(url, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

/**
 * Converts a plain username (no email required) or an email into a valid auth email for Supabase Auth.
 */
export function toSupabaseAuthEmail(rawIdentifier: string): {
  authEmail: string;
  publicEmail: string;
  username: string;
} {
  const cleaned = rawIdentifier.trim();
  const lower = cleaned.toLowerCase();
  if (lower.includes('@')) {
    return {
      authEmail: lower,
      publicEmail: lower,
      username: cleaned,
    };
  }
  const asciiSlug =
    lower
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 24) || 'user';
  const hash = sha256HexSync(lower).slice(0, 8);
  return {
    authEmail: `${asciiSlug}.${hash}@users.to3-8c.local`,
    publicEmail: '',
    username: cleaned,
  };
}
