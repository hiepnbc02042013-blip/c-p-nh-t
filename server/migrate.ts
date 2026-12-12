import dotenv from 'dotenv';
import { migrateNodeLocalStoreToSupabase } from './nodeLocalBackend.ts';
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
  const result = await migrateNodeLocalStoreToSupabase();
  console.log('Kết quả chuyển dữ liệu sang Supabase:', result);
}

run().catch((err) => {
  console.error('Lỗi chuyển dữ liệu sang Supabase:', err);
  process.exit(1);
});
