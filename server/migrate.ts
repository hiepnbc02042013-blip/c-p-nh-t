import dotenv from 'dotenv';
import { supabaseData } from './dataModules.ts';
import { getMissingSupabaseEnvVars, isSupabaseConfigured } from './supabase.ts';

dotenv.config();

async function run() {
  if (!isSupabaseConfigured()) {
    console.error(
      'Chưa cấu hình đầy đủ biến môi trường Supabase:',
      getMissingSupabaseEnvVars().join(', ')
    );
    process.exit(1);
  }
  const result = await supabaseData.migrateLocalStoreToSupabase();
  console.log('Kết quả chuyển dữ liệu sang Supabase:', result);
}

run().catch((err) => {
  console.error('Lỗi chuyển dữ liệu sang Supabase:', err);
  process.exit(1);
});
