// delete-account — Edge Function
//
// Deletes the signed-in caller's own account and everything in it. There
// is no grace period: the data is gone when this returns 200.
//
//   POST { confirm: 'DELETE' }
//     200 { deleted: true }
//     400 { error: 'invalid_request' }          missing or wrong confirm
//     401 { error: 'not_authenticated' }
//     503 { error: 'storage_cleanup_failed' |
//                  'data_cleanup_failed' |
//                  'auth_delete_failed' }       safe to retry
//
// Steps, in order: remove the profile photo folder from the avatars bucket
// (storage has no foreign keys, so nothing cascades there), run
// delete_account_data (supabase/migrations/20261129120000_delete_account.sql)
// to end active sessions and delete every row, then delete the auth user.
// The caller's id only ever comes from their verified access token.
//
// Deployed with JWT verification on; the handler then resolves the
// caller's access token to a user, so the anon key alone gets a 401.
//
// Env vars used:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — provided by the Edge
//     Function runtime.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

import { createHandler } from './handler.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const AVATARS_BUCKET = 'avatars';
const LIST_PAGE_SIZE = 100;
// A user has one photo; the cap only stops a runaway loop.
const MAX_LIST_PAGES = 20;

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function getUserId(accessToken: string): Promise<string | null> {
  const { data, error } = await admin.auth.getUser(accessToken);
  if (error || !data.user) return null;
  return data.user.id;
}

// Errors carry only a status or code, never paths or ids, so they are safe
// to log.
async function removeAvatars(userId: string): Promise<void> {
  const bucket = admin.storage.from(AVATARS_BUCKET);
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const { data, error } = await bucket.list(userId, { limit: LIST_PAGE_SIZE });
    if (error) throw new Error(`list failed: ${error.name}`);
    const paths = (data ?? [])
      .filter((item) => item.id !== null)
      .map((item) => `${userId}/${item.name}`);
    if (paths.length === 0) return;
    const { error: removeError } = await bucket.remove(paths);
    if (removeError) throw new Error(`remove failed: ${removeError.name}`);
  }
  throw new Error('remove failed: too many objects');
}

async function deleteAccountData(userId: string): Promise<void> {
  const { data, error } = await admin.rpc('delete_account_data', { p_user_id: userId });
  if (error) throw new Error(`delete_account_data failed: ${error.code ?? 'unknown'}`);
  if ((data as { success?: boolean } | null)?.success !== true) {
    throw new Error('delete_account_data failed: unexpected result');
  }
}

async function deleteAuthUser(userId: string): Promise<void> {
  const { error } = await admin.auth.admin.deleteUser(userId);
  // Already gone, e.g. a retry after a lost response.
  if (error && error.status !== 404) {
    throw new Error(`deleteUser failed: ${error.status ?? 'unknown'}`);
  }
}

Deno.serve(createHandler({ getUserId, removeAvatars, deleteAccountData, deleteAuthUser }));
