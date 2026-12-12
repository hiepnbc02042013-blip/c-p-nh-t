import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { createClient } from '@supabase/supabase-js';
import { migrateNodeLocalStoreToSupabase } from '../server/nodeLocalBackend.ts';
import { getSupabaseEnv, isSupabaseConfigured } from '../server/supabase.ts';

function parseArgs(argv) {
  return {
    dryRun: argv.includes('--dry-run'),
    includeSampleMembers: argv.includes('--include-sample-members'),
  };
}

async function fetchSupabaseCounts(supabase) {
  const tables = [
    'profiles',
    'members',
    'announcements',
    'posts',
    'post_comments',
    'documents',
    'gallery',
    'direct_messages',
    'dm_streaks',
    'form_drafts',
    'audit_logs',
  ];
  const counts = {};
  for (const t of tables) {
    const { count, error } = await supabase.from(t).select('*', { count: 'exact', head: true });
    counts[t] = error ? -1 : Number(count || 0);
  }
  return counts;
}

function summarizeLocalStore(storePath, uploadsDir) {
  if (!fs.existsSync(storePath)) {
    return { exists: false, counts: {}, uploadFiles: 0 };
  }
  const raw = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
  const postComments = Array.isArray(raw.posts)
    ? raw.posts.reduce(
        (acc, p) =>
          acc +
          (Array.isArray(p.comments)
            ? p.comments.length +
              p.comments.reduce((rAcc, c) => rAcc + (Array.isArray(c.replies) ? c.replies.length : 0), 0)
            : 0),
        0
      )
    : 0;
  const uploadFiles = fs.existsSync(uploadsDir)
    ? fs.readdirSync(uploadsDir).filter((f) => fs.statSync(path.join(uploadsDir, f)).isFile()).length
    : 0;

  return {
    exists: true,
    counts: {
      users: Array.isArray(raw.users) ? raw.users.length : 0,
      members: Array.isArray(raw.members) ? raw.members.length : 0,
      announcements: Array.isArray(raw.announcements) ? raw.announcements.length : 0,
      posts: Array.isArray(raw.posts) ? raw.posts.length : 0,
      post_comments: postComments,
      documents: Array.isArray(raw.documents) ? raw.documents.length : 0,
      gallery: Array.isArray(raw.gallery) ? raw.gallery.length : 0,
      direct_messages: Array.isArray(raw.directMessages) ? raw.directMessages.length : 0,
      dm_streaks: Array.isArray(raw.dmStreaks) ? raw.dmStreaks.length : 0,
      audit_logs: Array.isArray(raw.auditLogs) ? raw.auditLogs.length : 0,
    },
    uploadFiles,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = process.env.TO3_DATA_DIR
    ? path.resolve(process.env.TO3_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
  const storePath = path.join(dataDir, 'store.json');
  const uploadsDir = path.join(dataDir, 'uploads');

  const localSummary = summarizeLocalStore(storePath, uploadsDir);
  if (!localSummary.exists) {
    console.log(
      JSON.stringify(
        {
          status: 'skipped',
          reason: `Không tìm thấy tệp dữ liệu cục bộ tại ${storePath}.`,
        },
        null,
        2
      )
    );
    return;
  }

  if (!isSupabaseConfigured()) {
    console.error(
      'LỖI: Thiếu SUPABASE_URL, SUPABASE_ANON_KEY hoặc SUPABASE_SERVICE_ROLE_KEY để đồng bộ dữ liệu lên Supabase.'
    );
    process.exit(1);
  }

  const { url, serviceRoleKey } = getSupabaseEnv();
  const supabase = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const beforeCloudCounts = await fetchSupabaseCounts(supabase);

  if (args.dryRun) {
    console.log(
      JSON.stringify(
        {
          status: 'dry-run',
          localSummary,
          beforeCloudCounts,
        },
        null,
        2
      )
    );
    return;
  }

  const migrated = await migrateNodeLocalStoreToSupabase(undefined, {
    skipSampleMembers: !args.includeSampleMembers,
  });
  const afterCloudCounts = await fetchSupabaseCounts(supabase);

  for (const [table, before] of Object.entries(beforeCloudCounts)) {
    const after = afterCloudCounts[table];
    if (before >= 0 && after >= 0 && after < before) {
      throw new Error(`Kiểm tra thất bại: số bản ghi "${table}" giảm sau đồng bộ (${before} -> ${after}).`);
    }
  }

  console.log(
    JSON.stringify(
      {
        status: 'migrated',
        localSummary,
        beforeCloudCounts,
        migrated,
        afterCloudCounts,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(`ĐỒNG BỘ LOCAL -> SUPABASE THẤT BẠI: ${err?.message || err}`);
  process.exit(1);
});
