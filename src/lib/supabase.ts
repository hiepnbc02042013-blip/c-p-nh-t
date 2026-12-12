import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { apiUrl } from './api';

export interface PublicSupabaseConfig {
  configured: boolean;
  supabaseUrl: string;
  supabaseAnonKey: string;
  missingEnvVars: string[];
}

let cachedClient: SupabaseClient | null = null;
let cachedConfigPromise: Promise<PublicSupabaseConfig> | null = null;

export async function fetchPublicSupabaseConfig(): Promise<PublicSupabaseConfig> {
  if (cachedConfigPromise) return cachedConfigPromise;

  cachedConfigPromise = (async () => {
    const envUrl =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env.VITE_SUPABASE_URL || '').trim()
        : '';
    const envAnon =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim()
        : '';
    if (envUrl && envAnon) {
      return {
        configured: true,
        supabaseUrl: envUrl,
        supabaseAnonKey: envAnon,
        missingEnvVars: [],
      };
    }

    try {
      const res = await fetch(apiUrl('/api/config/public'));
      if (res.ok) {
        return (await res.json()) as PublicSupabaseConfig;
      }
    } catch {
      // ignore network fetch failure during initial boot
    }

    return {
      configured: false,
      supabaseUrl: '',
      supabaseAnonKey: '',
      missingEnvVars: ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
    };
  })();

  return cachedConfigPromise;
}

/**
 * Single shared browser Supabase client for Authentication and Realtime.
 */
export async function getSupabaseClient(): Promise<SupabaseClient | null> {
  if (cachedClient) return cachedClient;
  const cfg = await fetchPublicSupabaseConfig();
  if (!cfg.configured || !cfg.supabaseUrl || !cfg.supabaseAnonKey) {
    return null;
  }
  cachedClient = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
  return cachedClient;
}
