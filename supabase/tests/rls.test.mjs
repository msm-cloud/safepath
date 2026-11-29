// Applies every migration in supabase/migrations/ to an in-process WASM
// Postgres (no Docker/local Supabase stack required) and exercises RLS as
// real, distinct authenticated users would see it — not as the superuser
// role that owns the tables. Run with `pnpm test:rls`.
//
// This is a smoke test for schema/policy correctness, not a substitute for
// testing against a real Supabase project.

import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

const db = new PGlite({ extensions: { pgcrypto } });

// Minimal stand-in for what a real Supabase project already has set up
// (auth schema, roles) before any of our migrations run.
const bootstrap = `
create schema if not exists extensions;
create schema if not exists auth;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role;
  end if;
end
$$;

create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb
);

-- Reads a per-session GUC so tests can simulate "logged in as X" (or nobody).
create or replace function auth.uid() returns uuid
  language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

-- Minimal stand-in for the storage schema a real Supabase project
-- already has (buckets + objects tables, objects RLS pre-enabled, and
-- the storage.foldername() path helper) -- enough for the avatars-bucket
-- migration (20260830001400) and its policies to apply and be exercised
-- here, the same way the auth stubs above let the profiles policies run.
create schema if not exists storage;

create table storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz not null default now()
);

create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text,
  owner uuid,
  created_at timestamptz not null default now()
);

alter table storage.objects enable row level security;

-- Byte-for-byte the same implementation Supabase ships: split the path
-- on '/' and return every segment except the last (the filename), so
-- storage.foldername('<uid>/avatar.jpg') = '{<uid>}'.
create or replace function storage.foldername(name text)
returns text[]
language plpgsql
immutable
as $$
declare
  _parts text[];
begin
  select string_to_array(name, '/') into _parts;
  return _parts[1:array_length(_parts, 1) - 1];
end
$$;
`;

await db.exec(bootstrap);

const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
for (const file of files) {
  await db.exec(await readFile(path.join(MIGRATIONS_DIR, file), 'utf8'));
}
console.log(`applied ${files.length} migrations.\n`);

// Let the `authenticated`/`anon` roles actually use the tables/functions
// (mirrors the grants in the migrations, which is what makes RLS
// meaningful instead of erroring out on privilege checks first). A real
// Supabase project grants schema usage to both roles by default; pglite
// starts from a blank slate, so this test harness has to do it itself.
await db.exec(`grant usage on schema public to authenticated;`);
await db.exec(`grant usage on schema public to anon;`);
await db.exec(`grant usage on schema public to service_role;`);

// Same idea for the storage stubs: a real Supabase project grants the
// authenticated role table-level DML on storage.objects (RLS then does
// the actual filtering) and read access to the bucket list.
await db.exec(`grant usage on schema storage to authenticated, anon;`);
await db.exec(`grant select, insert, update, delete on storage.objects to authenticated;`);
await db.exec(`grant select on storage.buckets to authenticated, anon;`);

let passed = 0;
let failed = 0;

function check(label, condition) {
  if (condition) {
    console.log(`  PASS: ${label}`);
    passed++;
  } else {
    console.log(`  FAIL: ${label}`);
    failed++;
  }
}

// Runs `fn` as `userId` (or as an unauthenticated session if userId is
// falsy), in its own transaction. Each call gets a fresh transaction so an
// expected error inside `fn` never poisons a later, unrelated call.
async function asUser(userId, fn) {
  await db.exec('begin;');
  await db.exec(`set local role authenticated;`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, true);`, [userId ?? '']);
  try {
    return await fn();
  } finally {
    await db.exec('commit;');
  }
}

// Runs `fn` as the actual `anon` Postgres role (not just `authenticated`
// with no jwt.sub) — needed to confirm resolve_login_identifier's grant
// really does let a pre-auth caller invoke it, not just that the function
// behaves correctly when called some other way.
async function asAnon(fn) {
  await db.exec('begin;');
  await db.exec(`set local role anon;`);
  try {
    return await fn();
  } finally {
    await db.exec('commit;');
  }
}

// The role the auth-identifier edge function connects as.
async function asServiceRole(fn) {
  await db.exec('begin;');
  await db.exec(`set local role service_role;`);
  try {
    return await fn();
  } finally {
    await db.exec('commit;');
  }
}

async function redeem(db_, inviteCode) {
  const r = await db_.query(`select public.redeem_guardian_invite($1) as result`, [inviteCode]);
  const raw = r.rows[0].result;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

// --- Set up users: A (at-risk user), G/G2 (guardians), X (unrelated) ---
// email is deterministic (name lowercased) so resolve_login_identifier
// tests below can assert on the exact expected value, not just "some
// string".
const mkUser = async (name, role) => {
  const email = `${name.toLowerCase()}@example.com`;
  const r = await db.query(
    `insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning id`,
    [email, JSON.stringify({ role, full_name: name })]
  );
  return r.rows[0].id;
};
const userA = await mkUser('A', 'user');
const userG = await mkUser('G', 'guardian');
const userG2 = await mkUser('G2', 'guardian');
const userX = await mkUser('X', 'user');
console.log(`userA=${userA}\nuserG=${userG}\nuserG2=${userG2}\nuserX=${userX}\n`);

console.log('--- profiles RLS ---');
await asUser(userA, async () => {
  const own = await db.query(`select id from public.profiles where id = '${userA}'`);
  check('A can select own profile', own.rows.length === 1);

  const others = await db.query(`select id from public.profiles where id = '${userX}'`);
  check('A cannot select unrelated profile', others.rows.length === 0);
});

// profiles_update_own had no direct test coverage before the shake-SOS /
// fake-call settings columns were added — confirming here (not just
// inferring from reading the migration) that it's a plain row-level
// policy with no column restrictions, so the three new columns are
// already covered by the existing "id = auth.uid()" check with no RLS
// changes needed.
console.log('\n--- profiles RLS: update (including new safety-feature settings columns) ---');
await asUser(userA, async () => {
  const updated = await db.query(
    `update public.profiles
       set shake_sos_enabled = true,
           fake_call_enabled = false,
           fake_call_caller_name = 'Apu'
     where id = '${userA}'
     returning shake_sos_enabled, fake_call_enabled, fake_call_caller_name`
  );
  check(
    'A can update their own shake_sos_enabled/fake_call_enabled/fake_call_caller_name',
    updated.rows.length === 1 &&
      updated.rows[0].shake_sos_enabled === true &&
      updated.rows[0].fake_call_enabled === false &&
      updated.rows[0].fake_call_caller_name === 'Apu'
  );
});

await asUser(userX, async () => {
  const updated = await db.query(
    `update public.profiles set shake_sos_enabled = true where id = '${userA}' returning id`
  );
  check(
    "X cannot update A's profile (zero rows affected, not an error)",
    updated.rows.length === 0
  );
});

// avatar_url (20260830001300_profiles_avatar_url.sql): same story as the
// safety-feature columns above — profiles_update_own has no column
// restrictions, so the new column needs no RLS change. Covered here
// rather than assumed.
console.log('\n--- profiles RLS: update (avatar_url column) ---');
await asUser(userA, async () => {
  const updated = await db.query(
    `update public.profiles set avatar_url = '${userA}/avatar.jpg' where id = '${userA}' returning avatar_url`
  );
  check(
    'A can set their own avatar_url',
    updated.rows.length === 1 && updated.rows[0].avatar_url === `${userA}/avatar.jpg`
  );
});
await asUser(userX, async () => {
  const updated = await db.query(
    `update public.profiles set avatar_url = 'x/hijack.jpg' where id = '${userA}' returning id`
  );
  check(
    "X cannot set A's avatar_url (zero rows affected, not an error)",
    updated.rows.length === 0
  );
});

// alarm_sound_enabled (20260905120000_alarm_sound_setting.sql): same story
// again — profiles_update_own has no column restrictions, so this new
// column needs no RLS change either. Covered here rather than assumed, same
// as every other profiles column added since.
console.log('\n--- profiles RLS: update (alarm_sound_enabled column) ---');
await asUser(userA, async () => {
  const updated = await db.query(
    `update public.profiles set alarm_sound_enabled = false where id = '${userA}' returning alarm_sound_enabled`
  );
  check(
    'A can update their own alarm_sound_enabled',
    updated.rows.length === 1 && updated.rows[0].alarm_sound_enabled === false
  );
});
await asUser(userX, async () => {
  const updated = await db.query(
    `update public.profiles set alarm_sound_enabled = false where id = '${userA}' returning id`
  );
  check(
    "X cannot update A's alarm_sound_enabled (zero rows affected, not an error)",
    updated.rows.length === 0
  );
});

console.log('\n--- guardian_links: invite creation ---');
let inviteCode;
await asUser(userA, async () => {
  const ins = await db.query(
    `insert into public.guardian_links (user_id) values ('${userA}') returning invite_code`
  );
  inviteCode = ins.rows[0].invite_code;
  check('A can create an invite for themselves', !!inviteCode && inviteCode.length === 8);
});

await asUser(userX, async () => {
  try {
    await db.query(`insert into public.guardian_links (user_id) values ('${userA}')`);
    check('X cannot create an invite for A (should have thrown)', false);
  } catch {
    check('X cannot create an invite for A', true);
  }
});

console.log(
  '\n--- guardian_links: pending invites are NOT visible via SELECT to non-parties, in any shape ---'
);
await asUser(userX, async () => {
  const noFilter = await db.query(`select * from public.guardian_links`);
  check('X: select * returns nothing', noFilter.rows.length === 0);

  const byStatus = await db.query(`select * from public.guardian_links where status = 'pending'`);
  check('X: select where status=pending returns nothing', byStatus.rows.length === 0);

  const byCode = await db.query(
    `select * from public.guardian_links where invite_code = '${inviteCode}'`
  );
  check('X: select by exact invite_code returns nothing', byCode.rows.length === 0);

  const count = await db.query(`select count(*) as n from public.guardian_links`);
  check('X: count(*) is 0', Number(count.rows[0].n) === 0);
});

await asUser(userG, async () => {
  // G is not yet a party to this link, so — same as X above — RLS hides it,
  // even though G knows the exact invite_code. This is the actual fix:
  // knowing the code no longer grants raw SELECT access to the row.
  const byCode = await db.query(
    `select * from public.guardian_links where invite_code = '${inviteCode}'`
  );
  check('G (pre-redemption) cannot see the pending row by code either', byCode.rows.length === 0);
});

console.log('\n--- guardian_links: direct UPDATE is gone entirely ---');
// The UPDATE grant itself was revoked (not just the policy), so Postgres
// rejects these before RLS is even consulted — a hard "permission denied",
// not a silent zero-row update.
await asUser(userG, async () => {
  try {
    await db.query(
      `update public.guardian_links set guardian_id = '${userG}', status = 'accepted' where invite_code = '${inviteCode}'`
    );
    check('G cannot redeem via direct UPDATE anymore (should have thrown)', false);
  } catch (err) {
    check(
      'G cannot redeem via direct UPDATE anymore (permission denied)',
      /permission denied/.test(err.message)
    );
  }
});

await asUser(userA, async () => {
  // Even the owning user has no UPDATE grant on this table at all anymore.
  try {
    await db.query(
      `update public.guardian_links set status = 'revoked' where invite_code = '${inviteCode}'`
    );
    check('A (the owner) also cannot UPDATE guardian_links directly (should have thrown)', false);
  } catch (err) {
    check(
      'A (the owner) also cannot UPDATE guardian_links directly (permission denied)',
      /permission denied/.test(err.message)
    );
  }
});

console.log('\n--- redeem_guardian_invite() ---');
await asUser(null, async () => {
  const result = await redeem(db, inviteCode);
  check(
    'unauthenticated call is rejected',
    result.success === false && result.error === 'not_authenticated'
  );
});

await asUser(userX, async () => {
  const result = await redeem(db, 'NOTAREAL');
  check(
    'garbage invite code fails with invalid_or_used_code',
    result.success === false && result.error === 'invalid_or_used_code'
  );
});

await asUser(userG, async () => {
  const result = await redeem(db, inviteCode);
  check(
    'first redemption succeeds and returns the inviter user_id + user_name',
    result.success === true && result.user_id === userA && result.user_name === 'A'
  );
});

await asUser(userG, async () => {
  const row = await db.query(
    `select status, guardian_id, accepted_at from public.guardian_links where invite_code = '${inviteCode}'`
  );
  check(
    'redemption actually persisted guardian_id/status/accepted_at',
    row.rows.length === 1 &&
      row.rows[0].status === 'accepted' &&
      row.rows[0].guardian_id === userG &&
      row.rows[0].accepted_at !== null
  );

  // G is now a party, so plain SELECT works via guardian_links_select_parties_only.
  check('G can now SELECT the link directly (they are a party)', row.rows.length === 1);
});

await asUser(userG2, async () => {
  const result = await redeem(db, inviteCode);
  check(
    'second redemption attempt (same code, different guardian) fails',
    result.success === false && result.error === 'invalid_or_used_code'
  );
});

await asUser(userG, async () => {
  const result = await redeem(db, inviteCode);
  check(
    're-redeeming by the same guardian also fails (already accepted)',
    result.success === false && result.error === 'invalid_or_used_code'
  );
});

console.log('\n--- profiles visibility after acceptance ---');
await asUser(userG, async () => {
  const profileOfA = await db.query(`select id from public.profiles where id = '${userA}'`);
  check('accepted guardian G can select A profile', profileOfA.rows.length === 1);
});

await asUser(userX, async () => {
  const profileOfA = await db.query(`select id from public.profiles where id = '${userA}'`);
  check('unrelated X still cannot select A profile', profileOfA.rows.length === 0);
});

// profiles_select_by_own_guardian (added alongside the auth/guardian-invite
// feature): the reverse direction of the check above — the at-risk user
// needs to see their own accepted guardian's profile (for full_name) too.
await asUser(userA, async () => {
  const profileOfG = await db.query(`select id from public.profiles where id = '${userG}'`);
  check('A can select their own accepted guardian G profile', profileOfG.rows.length === 1);

  const profileOfG2 = await db.query(`select id from public.profiles where id = '${userG2}'`);
  check(
    'A cannot select G2 profile — G2 only attempted redemption, never accepted',
    profileOfG2.rows.length === 0
  );
});

await asUser(userX, async () => {
  const profileOfG = await db.query(`select id from public.profiles where id = '${userG}'`);
  check(
    "unrelated X cannot select G's profile via this policy either",
    profileOfG.rows.length === 0
  );
});

console.log('\n--- storage.objects RLS: avatars bucket (20260830001400) ---');
// The bucket row itself is created by the migration, not the app.
const avatarsBucket = await db.query(
  `select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'avatars'`
);
check(
  'avatars bucket exists, is private, and caps size + mime types',
  avatarsBucket.rows.length === 1 &&
    avatarsBucket.rows[0].public === false &&
    Number(avatarsBucket.rows[0].file_size_limit) === 2097152 &&
    Array.isArray(avatarsBucket.rows[0].allowed_mime_types) &&
    avatarsBucket.rows[0].allowed_mime_types.join(',') === 'image/jpeg,image/png,image/webp'
);

// --- writes are confined to the caller's own '<uid>/...' prefix ---
await asUser(userA, async () => {
  const ins = await db.query(
    `insert into storage.objects (bucket_id, name, owner) values ('avatars', '${userA}/avatar.jpg', '${userA}') returning id`
  );
  check("A can upload under their own '<uid>/' prefix", ins.rows.length === 1);
});

await asUser(userX, async () => {
  try {
    await db.query(
      `insert into storage.objects (bucket_id, name, owner) values ('avatars', '${userA}/hijack.jpg', '${userX}')`
    );
    check("X cannot upload into A's avatar folder (should have thrown)", false);
  } catch (err) {
    check(
      "X cannot upload into A's avatar folder",
      /row-level security|violates/i.test(String(err.message ?? err))
    );
  }
});

// --- reads: owner, plus either side of an ACCEPTED guardian link ---
await asUser(userA, async () => {
  const own = await db.query(`select name from storage.objects where name = '${userA}/avatar.jpg'`);
  check('A can read their own avatar object', own.rows.length === 1);
});

await asUser(userG, async () => {
  const seen = await db.query(
    `select name from storage.objects where name = '${userA}/avatar.jpg'`
  );
  check(
    "accepted guardian G can read A's avatar object (mirrors profiles_select_by_accepted_guardian)",
    seen.rows.length === 1
  );

  // Reverse direction: G uploads their own avatar, A (their student) can read it.
  await db.query(
    `insert into storage.objects (bucket_id, name, owner) values ('avatars', '${userG}/avatar.jpg', '${userG}')`
  );
});

await asUser(userA, async () => {
  const seen = await db.query(
    `select name from storage.objects where name = '${userG}/avatar.jpg'`
  );
  check(
    "A can read their accepted guardian G's avatar object (mirrors profiles_select_by_own_guardian)",
    seen.rows.length === 1
  );
});

await asUser(userX, async () => {
  const seen = await db.query(
    `select name from storage.objects where name = '${userA}/avatar.jpg'`
  );
  check('unrelated X cannot read A avatar object', seen.rows.length === 0);
});

await asUser(userG2, async () => {
  const seen = await db.query(
    `select name from storage.objects where name = '${userG}/avatar.jpg'`
  );
  check(
    'G2 (only ever attempted redemption, never accepted) cannot read G avatar object',
    seen.rows.length === 0
  );
});

// --- delete is owner-only too ---
await asUser(userX, async () => {
  const del = await db.query(
    `delete from storage.objects where name = '${userA}/avatar.jpg' returning id`
  );
  check("X cannot delete A's avatar (zero rows affected, not an error)", del.rows.length === 0);
});

await asUser(userA, async () => {
  const del = await db.query(
    `delete from storage.objects where name = '${userA}/avatar.jpg' returning id`
  );
  check('A can delete their own avatar', del.rows.length === 1);
});

console.log(
  '\n--- alerts: owner + guardian column-restricted update (unchanged by this patch) ---'
);
let alertId;
await asUser(userA, async () => {
  const ins = await db.query(
    `insert into public.alerts (user_id, last_lat, last_lng) values ('${userA}', 23.8, 90.4) returning id`
  );
  alertId = ins.rows[0].id;
  check('A can create their own alert', !!alertId);
});

await asUser(userG, async () => {
  const seen = await db.query(`select id from public.alerts where id = '${alertId}'`);
  check('accepted guardian G can see A alert', seen.rows.length === 1);

  try {
    await db.query(`update public.alerts set last_lat = 0, last_lng = 0 where id = '${alertId}'`);
    check('guardian cannot change alert location fields (should have thrown)', false);
  } catch {
    check('guardian cannot change alert location fields', true);
  }
});

// Separate transaction: the previous one is aborted at the Postgres level
// after the expected error above, so a fresh transaction is needed here.
await asUser(userG, async () => {
  const updated = await db.query(
    `update public.alerts set status = 'resolved' where id = '${alertId}' returning status, resolved_at`
  );
  check(
    'guardian CAN update alert status only, and resolved_at auto-stamps',
    updated.rows.length === 1 &&
      updated.rows[0].status === 'resolved' &&
      updated.rows[0].resolved_at !== null
  );
});

console.log('\n--- alerts: resolved alerts remain visible (dashboard Past Alerts feature) ---');
// alerts_select_own_or_accepted_guardian's USING clause has no `status`
// filter at all — it was never scoped to 'active' only. Confirming that
// directly here (rather than just reading the migration) is what lets the
// dashboard's Past Alerts section query resolved alerts without any new
// migration.
await asUser(userA, async () => {
  const seen = await db.query(
    `select id, status from public.alerts where id = '${alertId}' and status = 'resolved'`
  );
  check('owner A can still select their own resolved alert', seen.rows.length === 1);
});

await asUser(userG, async () => {
  const seen = await db.query(
    `select id, status from public.alerts where id = '${alertId}' and status = 'resolved'`
  );
  check('accepted guardian G can still select the resolved alert', seen.rows.length === 1);
});

await asUser(userX, async () => {
  const seen = await db.query(
    `select id from public.alerts where id = '${alertId}' and status = 'resolved'`
  );
  check('unrelated X still cannot select the resolved alert', seen.rows.length === 0);
});

console.log('\n--- alerts_notify_guardians_on_insert trigger (SOS notification backend) ---');
// What this DOES prove locally: the trigger + function exist, are wired to
// the right table/event, and firing them on a real INSERT never blocks or
// errors the alert row from being created — even though pg_net and Vault
// are both unavailable in this pglite environment. That's not an accident:
// the migration's extension-creation is wrapped in a DO block with an
// exception handler, and the trigger function itself wraps its Vault
// lookup + net.http_post call in its own exception handler (see
// supabase/migrations/20260822153852_alert_guardian_notification_trigger.sql)
// specifically so a missing pg_net/vault schema — or any other notification
// plumbing failure — degrades to a warning instead of ever blocking an SOS
// alert from being recorded.
//
// What this does NOT and CANNOT prove locally: that net.http_post actually
// reaches the deployed send-alert-email Edge Function, that the
// Authorization header built from the Vault secret is correct, or that the
// Edge Function successfully emails guardians. pglite doesn't bundle
// pg_net (it needs real background workers + real networking, which a
// single-process WASM Postgres can't provide) or Supabase Vault (a
// Supabase-platform feature, not a core/contrib Postgres extension).
// Verifying that end-to-end needs a real Supabase project with this
// migration applied, the `edge_function_auth` Vault secret actually set,
// the Function deployed, and a real alert row inserted.

const triggerCatalog = await db.query(`
  select
    (select count(*) from pg_proc where proname = 'notify_guardians_on_alert') as fn_count,
    (select count(*) from pg_trigger where tgname = 'alerts_notify_guardians_on_insert' and not tgisinternal) as trigger_count
`);
check(
  'notify_guardians_on_alert() function and its trigger both exist',
  Number(triggerCatalog.rows[0].fn_count) === 1 &&
    Number(triggerCatalog.rows[0].trigger_count) === 1
);

await asUser(userA, async () => {
  // This INSERT fires alerts_notify_guardians_on_insert for real. If the
  // trigger's exception handling around the missing pg_net/vault schemas
  // were broken, this insert would throw instead of returning a row.
  const ins = await db.query(
    `insert into public.alerts (user_id, last_lat, last_lng) values ('${userA}', 23.7, 90.5) returning id`
  );
  check(
    'inserting an alert with the notification trigger attached does not error',
    ins.rows.length === 1 && !!ins.rows[0].id
  );
});

console.log('\n--- enable_realtime_on_alerts migration (Realtime publication) ---');
// What this proves locally: the migration applies without erroring even
// though pglite has no logical replication support at all — confirmed
// below by checking that no `supabase_realtime` publication exists here,
// which means the ALTER PUBLICATION statement itself could not have
// succeeded. The migration completing anyway is direct evidence its DO
// block's exception handler is what actually ran, degrading to a notice
// exactly like the pg_net setup above — not a false pass from the happy
// path silently no-op'ing.
//
// What this does NOT and CANNOT prove locally: that Realtime actually
// delivers postgres_changes events to a subscribed client, or that
// delivery is correctly scoped by RLS. A database-only test can't exercise
// that at all — it needs a real Supabase project's Realtime service and an
// actual subscribed client. The RLS policy this relies on
// (alerts_select_own_or_accepted_guardian) is already thoroughly covered
// above via direct SELECT, and Realtime is documented to reuse those same
// policies — strong indirect evidence, but not a substitute for a live
// end-to-end check.
const publicationExists = await db.query(`
  select count(*) as n from pg_publication where pubname = 'supabase_realtime'
`);
check(
  'confirms the graceful-degradation path ran: no supabase_realtime publication exists in pglite, yet the migration completed without error',
  Number(publicationExists.rows[0].n) === 0
);

console.log('\n--- journeys RLS ---');
let journeyId;
await asUser(userA, async () => {
  const ins = await db.query(
    `insert into public.journeys (user_id, destination_note, expected_arrival_at) values ('${userA}', 'walking home', now() + interval '30 minutes') returning id`
  );
  journeyId = ins.rows[0].id;
  check('A can create their own journey', !!journeyId);
});

await asUser(userX, async () => {
  try {
    await db.query(
      `insert into public.journeys (user_id, expected_arrival_at) values ('${userA}', now() + interval '30 minutes')`
    );
    check('X cannot create a journey on behalf of A (should have thrown)', false);
  } catch {
    check('X cannot create a journey on behalf of A', true);
  }
});

await asUser(userG, async () => {
  const seen = await db.query(`select id from public.journeys where id = '${journeyId}'`);
  check('accepted guardian G can see A journey', seen.rows.length === 1);
});

await asUser(userX, async () => {
  const seen = await db.query(`select id from public.journeys where id = '${journeyId}'`);
  check('unrelated X cannot see A journey', seen.rows.length === 0);
});

await asUser(userG, async () => {
  // journeys_update_own's USING clause (user_id = auth.uid()) simply
  // excludes this row from G's UPDATE scan — no exception, just zero rows
  // affected, unlike the alerts table where a guardian is allowed to
  // update status directly.
  const result = await db.query(
    `update public.journeys set status = 'cancelled' where id = '${journeyId}' returning id`
  );
  check(
    'guardian cannot update A journey at all — journeys_update_own is owner-only, unlike alerts',
    result.rows.length === 0
  );
});

await asUser(userA, async () => {
  const updated = await db.query(
    `update public.journeys set expected_arrival_at = now() + interval '45 minutes' where id = '${journeyId}' returning expected_arrival_at`
  );
  check('A (the owner) can update their own journey (e.g. "add time")', updated.rows.length === 1);
});

console.log('\n--- check_overdue_journeys() (journey_overdue -> alerts pipeline) ---');
// What this proves locally: the function correctly identifies overdue,
// not-yet-notified journeys, raises a real alert reusing the existing
// alerts table/pipeline with trigger_type = 'journey_overdue' (proving the
// alert_trigger_type enum extension above actually took effect), carries
// over the journey's last known location, and atomically flips the journey
// to alert_triggered + stamps notified_at so it can never fire twice — all
// exercised via direct invocation, not by waiting on a real schedule.
//
// What this does NOT and CANNOT prove locally: that pg_cron actually
// invokes this function every 2 minutes on a live Supabase project — pglite
// has no pg_cron (confirmed below, same graceful-degradation shape as
// pg_net/Realtime above), so cron.schedule() in the migration silently
// skipped there. Verifying the schedule itself fires needs a real Supabase
// project with pg_cron enabled and a live wait-and-check.
let overdueJourneyId;
let notOverdueJourneyId;
await asUser(userA, async () => {
  const overdue = await db.query(
    `insert into public.journeys (user_id, expected_arrival_at, grace_period_minutes, last_lat, last_lng)
     values ('${userA}', now() - interval '20 minutes', 10, 23.75, 90.39) returning id`
  );
  overdueJourneyId = overdue.rows[0].id;

  const notOverdue = await db.query(
    `insert into public.journeys (user_id, expected_arrival_at, grace_period_minutes)
     values ('${userA}', now() + interval '30 minutes', 10) returning id`
  );
  notOverdueJourneyId = notOverdue.rows[0].id;
});

const alertsBefore = await db.query(
  `select count(*) as n from public.alerts where user_id = '${userA}' and trigger_type = 'journey_overdue'`
);

await db.query(`select public.check_overdue_journeys();`);

const overdueJourneyAfter = await db.query(
  `select status, notified_at from public.journeys where id = '${overdueJourneyId}'`
);
check(
  'overdue journey flipped to alert_triggered with notified_at stamped',
  overdueJourneyAfter.rows[0].status === 'alert_triggered' &&
    overdueJourneyAfter.rows[0].notified_at !== null
);

const notOverdueJourneyAfter = await db.query(
  `select status, notified_at from public.journeys where id = '${notOverdueJourneyId}'`
);
check(
  'not-yet-overdue journey is untouched (still active, notified_at still null)',
  notOverdueJourneyAfter.rows[0].status === 'active' &&
    notOverdueJourneyAfter.rows[0].notified_at === null
);

const journeyAlert = await db.query(
  `select user_id, status, trigger_type, last_lat, last_lng from public.alerts
   where user_id = '${userA}' and trigger_type = 'journey_overdue'
   order by created_at desc limit 1`
);
check(
  "a journey_overdue alert was raised via the existing alerts table, carrying the journey's last known location",
  journeyAlert.rows.length === 1 &&
    journeyAlert.rows[0].status === 'active' &&
    Number(journeyAlert.rows[0].last_lat) === 23.75 &&
    Number(journeyAlert.rows[0].last_lng) === 90.39
);

const alertsAfterFirstRun = await db.query(
  `select count(*) as n from public.alerts where user_id = '${userA}' and trigger_type = 'journey_overdue'`
);
check(
  'exactly one journey_overdue alert exists for the overdue journey after the first run',
  Number(alertsAfterFirstRun.rows[0].n) === Number(alertsBefore.rows[0].n) + 1
);

// Re-running immediately must be a no-op for the journey it already
// claimed — this is the "can never fire twice" guarantee.
await db.query(`select public.check_overdue_journeys();`);

const alertsAfterSecondRun = await db.query(
  `select count(*) as n from public.alerts where user_id = '${userA}' and trigger_type = 'journey_overdue'`
);
check(
  're-running check_overdue_journeys() does not raise a duplicate alert for the same journey',
  Number(alertsAfterSecondRun.rows[0].n) === Number(alertsAfterFirstRun.rows[0].n)
);

console.log('\n--- pg_cron scheduling (journeys.sql) ---');
// Same graceful-degradation shape as the pg_net and Realtime checks above:
// confirms the DO block's exception handler is what actually ran (no
// pg_cron extension present in pglite) rather than the happy path silently
// no-op'ing, and that this never blocked the rest of the migration from
// applying (the journeys table, RLS, and check_overdue_journeys() above all
// exist and work despite pg_cron being unavailable here).
const cronExtensionExists = await db.query(`
  select count(*) as n from pg_extension where extname = 'pg_cron'
`);
check(
  'confirms the graceful-degradation path ran: no pg_cron extension exists in pglite, yet the migration completed and check_overdue_journeys() above works',
  Number(cronExtensionExists.rows[0].n) === 0
);

console.log('\n--- live location sharing: live_sharing_sessions + live_locations RLS ---');
// Structurally the same shape as alerts/alert_locations above: a parent
// session owned by an at-risk user, a child ping table, INSERT gated by
// session ownership (+ the session still being active), SELECT gated by
// "session owner OR accepted guardian".
let liveSessionId;
let liveSessionStartedAt;
await asUser(userA, async () => {
  const ins = await db.query(
    `insert into public.live_sharing_sessions (user_id, is_active) values ('${userA}', true)
     returning id, started_at, stopped_at`
  );
  liveSessionId = ins.rows[0].id;
  liveSessionStartedAt = ins.rows[0].started_at;
  check(
    'A can start their own live sharing session, and the trigger stamps started_at',
    ins.rows.length === 1 && ins.rows[0].started_at !== null && ins.rows[0].stopped_at === null
  );
});

await asUser(userX, async () => {
  try {
    await db.query(
      `insert into public.live_sharing_sessions (user_id, is_active) values ('${userA}', true)`
    );
    check('X cannot start a live sharing session on behalf of A (should have thrown)', false);
  } catch {
    check('X cannot start a live sharing session on behalf of A', true);
  }
});

await asUser(userA, async () => {
  // Partial unique index live_sharing_sessions_one_active_per_user: a user
  // can't have two active sessions at once (covers the double-tap race).
  try {
    await db.query(
      `insert into public.live_sharing_sessions (user_id, is_active) values ('${userA}', true)`
    );
    check('A cannot open a second concurrent active session (should have thrown)', false);
  } catch (err) {
    check(
      'A cannot open a second concurrent active session',
      /duplicate key|unique constraint/i.test(String(err.message ?? err))
    );
  }
});

await asUser(userA, async () => {
  const ins = await db.query(
    `insert into public.live_locations (session_id, lat, lng) values
       ('${liveSessionId}', 23.81, 90.41),
       ('${liveSessionId}', 23.82, 90.42)
     returning id`
  );
  check('A can push location points to their own active session', ins.rows.length === 2);
});

await asUser(userG, async () => {
  const session = await db.query(
    `select id from public.live_sharing_sessions where id = '${liveSessionId}'`
  );
  check('accepted guardian G can see A live sharing session', session.rows.length === 1);

  const points = await db.query(
    `select id from public.live_locations where session_id = '${liveSessionId}'`
  );
  check('accepted guardian G can read A live location points', points.rows.length === 2);
});

await asUser(userG2, async () => {
  const session = await db.query(
    `select id from public.live_sharing_sessions where id = '${liveSessionId}'`
  );
  check(
    'G2 (only ever attempted redemption, never accepted) cannot see A live sharing session',
    session.rows.length === 0
  );

  const points = await db.query(
    `select id from public.live_locations where session_id = '${liveSessionId}'`
  );
  check('G2 cannot read A live location points', points.rows.length === 0);
});

await asUser(userX, async () => {
  const session = await db.query(
    `select id from public.live_sharing_sessions where id = '${liveSessionId}'`
  );
  check('unrelated X cannot see A live sharing session', session.rows.length === 0);

  const points = await db.query(
    `select id from public.live_locations where session_id = '${liveSessionId}'`
  );
  check('unrelated X cannot read A live location points', points.rows.length === 0);
});

await asUser(userX, async () => {
  try {
    await db.query(
      `insert into public.live_locations (session_id, lat, lng) values ('${liveSessionId}', 0, 0)`
    );
    check("X cannot push points into A's session (should have thrown)", false);
  } catch (err) {
    check(
      "X cannot push points into A's session",
      /row-level security|violates/i.test(String(err.message ?? err))
    );
  }
});

await asUser(userA, async () => {
  const updated = await db.query(
    `update public.live_sharing_sessions set is_active = false where id = '${liveSessionId}'
     returning started_at, stopped_at`
  );
  check(
    'A toggling their session off stamps stopped_at and leaves started_at intact',
    updated.rows.length === 1 &&
      updated.rows[0].stopped_at !== null &&
      updated.rows[0].started_at !== null &&
      new Date(updated.rows[0].started_at).getTime() === new Date(liveSessionStartedAt).getTime()
  );
});

await asUser(userG, async () => {
  // is_active gate on live_locations_select_...: the moment the owner
  // toggles off, a guardian's direct read access to that session's points
  // is revoked (not just hidden by the app) — this is what actually backs
  // the "no location history for guardians" guarantee.
  const points = await db.query(
    `select id from public.live_locations where session_id = '${liveSessionId}'`
  );
  check(
    'accepted guardian G can no longer read points once the session is stopped',
    points.rows.length === 0
  );

  // The session row itself stays visible to the guardian — that's what
  // lets the Realtime UPDATE (is_active -> false) reach them and clear the
  // card. Only the points table has the is_active SELECT gate.
  const session = await db.query(
    `select is_active from public.live_sharing_sessions where id = '${liveSessionId}'`
  );
  check(
    'accepted guardian G can still see the now-inactive session row (for the Realtime stop event)',
    session.rows.length === 1 && session.rows[0].is_active === false
  );
});

await asUser(userA, async () => {
  // The owner branch has no is_active gate — A can still read their own
  // stopped session's points, within the retention window.
  const points = await db.query(
    `select id from public.live_locations where session_id = '${liveSessionId}'`
  );
  check(
    'owner A can still read their own stopped session points within the retention window',
    points.rows.length === 2
  );
});

await asUser(userA, async () => {
  // The is_active gate in live_locations_insert_own_active_session: once
  // the session is stopped it stops accepting pings, even from the owner.
  try {
    await db.query(
      `insert into public.live_locations (session_id, lat, lng) values ('${liveSessionId}', 23.9, 90.5)`
    );
    check('A cannot push points to a stopped session (should have thrown)', false);
  } catch (err) {
    check(
      'A cannot push points to a stopped session',
      /row-level security|violates/i.test(String(err.message ?? err))
    );
  }
});

await asUser(userA, async () => {
  try {
    await db.query(
      `update public.live_sharing_sessions set user_id = '${userX}' where id = '${liveSessionId}'`
    );
    check('A cannot reassign a session to another user (should have thrown)', false);
  } catch (err) {
    check(
      'A cannot reassign a session to another user',
      /user_id cannot be changed/i.test(String(err.message ?? err))
    );
  }
});

let liveSession2Id;
await asUser(userA, async () => {
  // The partial unique index only blocked a *second active* session — with
  // the first one now stopped, starting a fresh one is fine (append-style,
  // one row per toggle-on).
  const ins = await db.query(
    `insert into public.live_sharing_sessions (user_id, is_active) values ('${userA}', true)
     returning id`
  );
  liveSession2Id = ins.rows[0].id;
  check('A can start a new session once the previous one is stopped', ins.rows.length === 1);
});

await asUser(userA, async () => {
  // Regression: a device that kept a stale session id after a rapid
  // toggle-off/on (old session `liveSessionId` stopped, new one
  // `liveSession2Id` active) was firing writes at the OLD id and getting a
  // stream of RLS violations. The insert policy keys on the *target row's*
  // is_active, not "does this user have any active session" — so the stale
  // write must still fail even though A is sharing again on another row.
  // (The happy path — writing to the active session — is covered above.)
  try {
    await db.query(
      `insert into public.live_locations (session_id, lat, lng) values ('${liveSessionId}', 23.8, 90.4)`
    );
    check('A cannot push points to a stale stopped session while a newer one is active', false);
  } catch (err) {
    check(
      'A cannot push points to a stale stopped session while a newer one is active',
      /row-level security|violates/i.test(String(err.message ?? err))
    );
  }
});

await asUser(userA, async () => {
  // live_locations has no client DELETE grant at all — only
  // purge_old_live_locations() (SECURITY DEFINER) deletes from it.
  try {
    await db.query(`delete from public.live_locations where session_id = '${liveSessionId}'`);
    check('A cannot DELETE live location points directly (should have thrown)', false);
  } catch (err) {
    check(
      'A cannot DELETE live location points directly',
      /permission denied/i.test(String(err.message ?? err))
    );
  }
});

console.log('\n--- purge_old_live_locations() (pg_cron cleanup job) ---');
// What this proves locally: the function deletes points older than 2h and
// leaves fresher ones alone, invoked directly. What it can't prove (same as
// check_overdue_journeys above): that pg_cron actually runs it every 30 min
// — pglite has no pg_cron, so cron.schedule() in the migration silently
// skipped, confirmed by the pg_extension check below.
await asUser(userA, async () => {
  await db.query(
    `insert into public.live_locations (session_id, lat, lng, recorded_at) values
       ('${liveSession2Id}', 23.7, 90.3, now() - interval '3 hours'),
       ('${liveSession2Id}', 23.7, 90.3, now() - interval '20 minutes')`
  );
});

await db.query(`select public.purge_old_live_locations();`);

const remainingPoints = await db.query(
  `select recorded_at from public.live_locations where session_id = '${liveSession2Id}' order by recorded_at`
);
check(
  'purge_old_live_locations() deleted the 3h-old point and kept the 20min-old one',
  remainingPoints.rows.length === 1 &&
    Date.now() - new Date(remainingPoints.rows[0].recorded_at).getTime() < 60 * 60 * 1000
);

const livePurgeCatalog = await db.query(`
  select
    (select count(*) from pg_proc where proname = 'purge_old_live_locations') as fn_count,
    (select count(*) from pg_extension where extname = 'pg_cron') as cron_count
`);
check(
  'purge_old_live_locations() exists and (as with journeys) pg_cron itself is absent in pglite — schedule degraded gracefully',
  Number(livePurgeCatalog.rows[0].fn_count) === 1 &&
    Number(livePurgeCatalog.rows[0].cron_count) === 0
);

console.log('\n--- profiles.phone: normalized unique constraint ---');
await asUser(userA, async () => {
  const set = await db.query(
    `update public.profiles set phone = '+1 555-123-4567' where id = '${userA}' returning phone`
  );
  check(
    'A can set their own phone number, stored without formatting',
    set.rows[0].phone === '+15551234567'
  );
});
await asUser(userG, async () => {
  try {
    // Same digits as A's "+1 555-123-4567", different formatting (a space
    // instead of the dashes) — normalize_phone only strips whitespace and
    // dashes, not the leading "+", so this has to keep the "+" to
    // actually normalize to the same string as what A has stored. Must
    // still collide with A's, proving the unique index is on the
    // normalized value, not the raw column (see the migration's own
    // comment on why a raw-value constraint wouldn't actually prevent
    // this).
    await db.query(`update public.profiles set phone = '+1 5551234567' where id = '${userG}'`);
    check("G cannot reuse A's phone number even with different formatting", false);
  } catch (err) {
    check(
      "G cannot reuse A's phone number even with different formatting",
      /duplicate key|unique constraint/i.test(String(err.message ?? err))
    );
  }
});

console.log('\n--- handle_new_user(): phone survives email-confirmation-required signups ---');
// Raw insert into auth.users (same pattern as mkUser above) — this is
// exactly what supabase.auth.signUp() does server-side, firing
// on_auth_user_created for real rather than calling handle_new_user()
// directly.
const phoneMetaOk = await db.query(
  `insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning id`,
  [
    'phonemeta1@example.com',
    JSON.stringify({ role: 'user', full_name: 'PhoneMeta1', phone: '+1 222-333-4444' }),
  ]
);
const phoneMetaOkProfile = await db.query(`select phone from public.profiles where id = $1`, [
  phoneMetaOk.rows[0].id,
]);
check(
  'handle_new_user() sets phone from signup metadata (no session needed, unlike the app-side profiles UPDATE)',
  phoneMetaOkProfile.rows[0].phone === '+12223334444'
);

// userA already has '+1 555-123-4567' set above (a different formatting
// of the same number) — proves the trigger's own UPDATE normalizes the
// same way the direct-UPDATE path already does.
const phoneMetaConflict = await db.query(
  `insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning id`,
  [
    'phonemeta2@example.com',
    JSON.stringify({ role: 'user', full_name: 'PhoneMeta2', phone: '+1 5551234567' }),
  ]
);
const phoneMetaConflictProfile = await db.query(
  `select full_name, phone from public.profiles where id = $1`,
  [phoneMetaConflict.rows[0].id]
);
check(
  'a duplicate phone in signup metadata does NOT fail account creation — the profile row still exists',
  phoneMetaConflictProfile.rows.length === 1 &&
    phoneMetaConflictProfile.rows[0].full_name === 'PhoneMeta2'
);
check(
  '...but phone itself is left NULL rather than silently colliding with the existing owner',
  phoneMetaConflictProfile.rows[0].phone === null
);

console.log('\n--- profiles.phone: one format for Bangladesh numbers ---');
const bdForms = await db.query(
  `select array_agg(public.normalize_phone(p) order by p) as v
     from unnest(array['01711000555', '8801711000555', '+8801711000555',
                       '008801711000555', '+880 1711-000555', '(01711) 000 555']) as p`
);
check(
  'normalize_phone() maps local, 880, +880 and 00880 forms (with any formatting) to +8801XXXXXXXXX',
  bdForms.rows[0].v.every((v) => v === '+8801711000555')
);
const otherForms = await db.query(
  `select public.normalize_phone('+1 (555) 123-4567') as intl,
          public.normalize_phone('01211000555') as not_mobile`
);
check(
  'normalize_phone() leaves non-Bangladesh and non-mobile numbers alone apart from formatting',
  otherForms.rows[0].intl === '+15551234567' && otherForms.rows[0].not_mobile === '01211000555'
);

await asUser(userX, async () => {
  const set = await db.query(
    `update public.profiles set phone = '01711-000555' where id = '${userX}' returning phone`
  );
  check('a local-format phone is stored as +8801XXXXXXXXX', set.rows[0].phone === '+8801711000555');
});

const bdConflict = await db.query(
  `insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning id`,
  [
    'phonemeta3@example.com',
    JSON.stringify({ role: 'user', full_name: 'PhoneMeta3', phone: '+8801711000555' }),
  ]
);
const bdConflictProfile = await db.query(`select phone from public.profiles where id = $1`, [
  bdConflict.rows[0].id,
]);
check(
  "signing up with the +880 form of X's local-format number is treated as a duplicate (phone left NULL)",
  bdConflictProfile.rows[0].phone === null
);

await asAnon(async () => {
  const byLocal = await db.query(`select public.resolve_login_identifier('01711000555') as v`);
  const byIntl = await db.query(`select public.resolve_login_identifier('+8801711000555') as v`);
  check(
    'resolve_login_identifier() finds the same account from the local and +880 forms',
    byLocal.rows[0].v === 'x@example.com' && byIntl.rows[0].v === 'x@example.com'
  );
});

await asUser(userX, async () => {
  const cleared = await db.query(
    `update public.profiles set phone = ' - ' where id = '${userX}' returning phone`
  );
  check(
    'a phone that normalizes to an empty string is stored as NULL',
    cleared.rows[0].phone === null
  );
});

console.log('\n--- resolve_login_identifier() ---');
await asAnon(async () => {
  const email = await db.query(`select public.resolve_login_identifier('A@EXAMPLE.COM') as v`);
  // Deliberately mixed-case in the input above: an identifier containing
  // "@" is returned completely unchanged (no normalization at all) — this
  // also confirms the anon grant actually works, not just that the
  // function behaves correctly when called some other way.
  check(
    'resolving an email passes through unchanged (no lookup, no case-folding)',
    email.rows[0].v === 'A@EXAMPLE.COM'
  );

  // A set '+1 555-123-4567' (stored as '+15551234567'); this uses spaces
  // instead, to prove the lookup normalizes its input rather than
  // requiring an exact match.
  const byPhone = await db.query(`select public.resolve_login_identifier('+1 555 123 4567') as v`);
  check(
    "resolving a real phone (different formatting than what's stored) returns the right email",
    byPhone.rows[0].v === 'a@example.com'
  );

  const missing = await db.query(`select public.resolve_login_identifier('+19998887777') as v`);
  check('resolving a non-existent phone returns NULL', missing.rows[0].v === null);
});

// Confirm the function reveals nothing else about the profile: the only
// thing a caller can ever learn is the single email string (or NULL) it
// returns — never full_name, role, or any other column, regardless of
// how many columns the underlying SELECT inside the function touches.
await asAnon(async () => {
  const result = await db.query(
    `select public.resolve_login_identifier('+1 555 123 4567') as resolve_login_identifier`
  );
  check(
    'resolve_login_identifier returns exactly one column (the email) and nothing else',
    Object.keys(result.rows[0]).length === 1 &&
      Object.keys(result.rows[0])[0] === 'resolve_login_identifier'
  );

  // anon has no direct SELECT grant on profiles/auth.users at all — the
  // only reason the lookup above works is resolve_login_identifier's own
  // SECURITY DEFINER privilege. Confirms there's no separate, broader
  // grant sitting underneath it that anon could exploit directly.
  try {
    await db.query(`select phone from public.profiles where id = '${userA}'`);
    check('anon has no direct SELECT access to profiles (only via the function)', false);
  } catch (err) {
    check(
      'anon has no direct SELECT access to profiles (only via the function)',
      /permission denied/i.test(String(err.message ?? err))
    );
  }
});

console.log(
  '\n--- recorded live location: location_history_points + location_history_retention RLS ---'
);
// The A–G link is already accepted (redeemed above); G2 only ever
// attempted redemption, X is unrelated — same cast as the live-sharing
// block.

// profiles.location_history_enabled: the student flips it; an accepted
// guardian (read-only on profiles) cannot.
await asUser(userA, async () => {
  const updated = await db.query(
    `update public.profiles set location_history_enabled = true where id = '${userA}'
     returning location_history_enabled`
  );
  check(
    'A can turn on their own location_history_enabled',
    updated.rows.length === 1 && updated.rows[0].location_history_enabled === true
  );
});
await asUser(userG, async () => {
  const updated = await db.query(
    `update public.profiles set location_history_enabled = false where id = '${userA}' returning id`
  );
  check(
    "accepted guardian G cannot flip A's location_history_enabled (zero rows, not an error)",
    updated.rows.length === 0
  );
});

// Points: the owner records their own; nobody else can.
await asUser(userA, async () => {
  const ins = await db.query(
    `insert into public.location_history_points (user_id, lat, lng) values
       ('${userA}', 23.75, 90.39),
       ('${userA}', 23.76, 90.40)
     returning id`
  );
  check('A can record their own location history points', ins.rows.length === 2);
});
await asUser(userX, async () => {
  try {
    await db.query(
      `insert into public.location_history_points (user_id, lat, lng) values ('${userA}', 0, 0)`
    );
    check('X cannot record points on behalf of A (should have thrown)', false);
  } catch (err) {
    check(
      'X cannot record points on behalf of A',
      /row-level security|violates/i.test(String(err.message ?? err))
    );
  }
});

// No client DELETE grant at all — only purge_expired_location_history().
await asUser(userA, async () => {
  try {
    await db.query(`delete from public.location_history_points where user_id = '${userA}'`);
    check('A cannot DELETE location history points directly (should have thrown)', false);
  } catch (err) {
    check(
      'A cannot DELETE location history points directly',
      /permission denied/i.test(String(err.message ?? err))
    );
  }
});

// Two more points with explicit ages — one just outside the default
// window, one well outside it — to exercise the per-link retention gate.
await asUser(userA, async () => {
  await db.query(
    `insert into public.location_history_points (user_id, lat, lng, recorded_at) values
       ('${userA}', 23.70, 90.30, now() - interval '50 hours'),
       ('${userA}', 23.71, 90.31, now() - interval '2 hours')`
  );
});

// No retention row yet -> the guardian window defaults to 24h.
await asUser(userG, async () => {
  const pts = await db.query(
    `select recorded_at from public.location_history_points where user_id = '${userA}'`
  );
  check(
    'accepted guardian G sees A history points within the default 24h window, not the 50h-old one',
    pts.rows.length === 3
  );
});

// Either party may set the retention. Guardian first.
await asUser(userG, async () => {
  const up = await db.query(
    `insert into public.location_history_retention (user_id, guardian_id, retention_hours, recorded_by_role)
     values ('${userA}', '${userG}', 72, 'user')
     on conflict (user_id, guardian_id, recorded_by_role) do update set retention_hours = excluded.retention_hours
     returning retention_hours, updated_by`
  );
  check(
    'guardian G can set the A–G link retention; the trigger stamps updated_by = G',
    up.rows.length === 1 && up.rows[0].retention_hours === 72 && up.rows[0].updated_by === userG
  );
});
await asUser(userG, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userA}'`
  );
  check(
    'widening the retention to 72h lets guardian G see the 50h-old point too',
    pts.rows.length === 4
  );
});

// The student can edit the same row.
await asUser(userA, async () => {
  const up = await db.query(
    `insert into public.location_history_retention (user_id, guardian_id, retention_hours, recorded_by_role)
     values ('${userA}', '${userG}', 1, 'user')
     on conflict (user_id, guardian_id, recorded_by_role) do update set retention_hours = excluded.retention_hours
     returning retention_hours, updated_by`
  );
  check(
    "student A can edit the same link's retention; updated_by flips to A",
    up.rows.length === 1 && up.rows[0].retention_hours === 1 && up.rows[0].updated_by === userA
  );
});
await asUser(userG, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userA}'`
  );
  check(
    'narrowing the retention to 1h hides even the 2h-old point from guardian G',
    pts.rows.length === 2
  );
});
await asUser(userA, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userA}'`
  );
  check(
    'owner A still sees all four of their own points regardless of retention',
    pts.rows.length === 4
  );
});

// A 'guardian'-role row can coexist with the existing 'user'-role row for
// the same (user_id, guardian_id) pair — the widened PK from #55 holds one
// retention setting per direction, and upserting one must not touch the
// other.
await asUser(userA, async () => {
  const up = await db.query(
    `insert into public.location_history_retention (user_id, guardian_id, retention_hours, recorded_by_role)
     values ('${userA}', '${userG}', 48, 'guardian')
     on conflict (user_id, guardian_id, recorded_by_role) do update set retention_hours = excluded.retention_hours
     returning retention_hours`
  );
  check(
    "a 'guardian'-role row for the same A-G pair can be created alongside the existing 'user'-role row",
    up.rows.length === 1 && up.rows[0].retention_hours === 48
  );
});
await asUser(userA, async () => {
  const all = await db.query(
    `select recorded_by_role, retention_hours from public.location_history_retention
     where user_id = '${userA}' and guardian_id = '${userG}'`
  );
  const userRow = all.rows.find((r) => r.recorded_by_role === 'user');
  const guardianRow = all.rows.find((r) => r.recorded_by_role === 'guardian');
  check(
    "both directions coexist as separate rows under the widened PK: 'user' role still at 1h (from the earlier edit), 'guardian' role at 48h",
    all.rows.length === 2 && userRow?.retention_hours === 1 && guardianRow?.retention_hours === 48
  );
});
await asUser(userA, async () => {
  await db.query(
    `insert into public.location_history_retention (user_id, guardian_id, retention_hours, recorded_by_role)
     values ('${userA}', '${userG}', 5, 'user')
     on conflict (user_id, guardian_id, recorded_by_role) do update set retention_hours = excluded.retention_hours`
  );
  const guardianRow = await db.query(
    `select retention_hours from public.location_history_retention
     where user_id = '${userA}' and guardian_id = '${userG}' and recorded_by_role = 'guardian'`
  );
  check(
    "upserting the 'user'-role row leaves the 'guardian'-role row untouched (still 48h, not overwritten)",
    guardianRow.rows.length === 1 && guardianRow.rows[0].retention_hours === 48
  );
});

// With both directions' rows present for the A-G pair, the guardian's read
// of A's points must still resolve to the single 'user'-role retention
// (5h) instead of failing with "more than one row returned by a subquery".
await asUser(userG, async () => {
  try {
    const pts = await db.query(
      `select id from public.location_history_points where user_id = '${userA}'`
    );
    check(
      "guardian G still reads A's points within the 'user'-role 5h window while a 'guardian'-role row exists for the same pair",
      pts.rows.length === 3
    );
  } catch (err) {
    check(
      `guardian G still reads A's points while both retention rows exist (threw: ${err.message ?? err})`,
      false
    );
  }
});

// retention_hours is bounded (1..168) and the pair columns are immutable.
await asUser(userA, async () => {
  try {
    await db.query(
      `update public.location_history_retention set retention_hours = 1000
       where user_id = '${userA}' and guardian_id = '${userG}'`
    );
    check('retention_hours above 168 is rejected (should have thrown)', false);
  } catch (err) {
    check(
      'retention_hours above 168 is rejected',
      /check constraint|violates/i.test(String(err.message ?? err))
    );
  }
});
await asUser(userA, async () => {
  try {
    await db.query(
      `update public.location_history_retention set user_id = '${userX}'
       where user_id = '${userA}' and guardian_id = '${userG}'`
    );
    check('a retention row cannot be reassigned to another user (should have thrown)', false);
  } catch (err) {
    check(
      'a retention row cannot be reassigned to another user',
      /cannot be changed/i.test(String(err.message ?? err))
    );
  }
});

// A third party — G2 (never accepted) — can neither see nor write the
// A–G retention row, nor read any of A's points. Each expected-throw goes
// in its own asUser call (a failed statement aborts the surrounding
// transaction for the rest of that block).
await asUser(userG2, async () => {
  const r = await db.query(
    `select retention_hours from public.location_history_retention where user_id = '${userA}'`
  );
  check('G2 cannot see the A–G retention row', r.rows.length === 0);

  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userA}'`
  );
  check('G2 cannot read any of A history points', pts.rows.length === 0);
});
await asUser(userG2, async () => {
  try {
    await db.query(
      `insert into public.location_history_retention (user_id, guardian_id, retention_hours)
       values ('${userA}', '${userG2}', 48)`
    );
    check(
      "G2 cannot create a retention row for a link they don't have (should have thrown)",
      false
    );
  } catch (err) {
    check(
      "G2 cannot create a retention row for a link they don't have",
      /row-level security|violates/i.test(String(err.message ?? err))
    );
  }
});
await asUser(userX, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userA}'`
  );
  check('unrelated X cannot read any of A history points', pts.rows.length === 0);
});

console.log('\n--- purge_expired_location_history() (pg_cron cleanup job) ---');
// Keeps points within the per-user MAXIMUM retention across all links
// (default 24h with no rows) — the tighter per-guardian window is the
// SELECT policy's job, not the purge's. pglite has no pg_cron, so
// cron.schedule() in the migration silently skipped (confirmed below);
// this invokes the worker directly.
await asUser(userA, async () => {
  await db.query(
    `insert into public.location_history_retention (user_id, guardian_id, retention_hours, recorded_by_role)
     values ('${userA}', '${userG}', 24, 'user')
     on conflict (user_id, guardian_id, recorded_by_role) do update set retention_hours = excluded.retention_hours`
  );
});

await db.query(`select public.purge_expired_location_history();`);

const remainingHistory = await db.query(
  `select recorded_at from public.location_history_points where user_id = '${userA}' order by recorded_at`
);
check(
  'purge_expired_location_history() deleted the 50h-old point and kept the three within 24h',
  remainingHistory.rows.length === 3
);

const historyPurgeCatalog = await db.query(`
  select
    (select count(*) from pg_proc where proname = 'purge_expired_location_history') as fn_count,
    (select count(*) from pg_extension where extname = 'pg_cron') as cron_count
`);
check(
  'purge_expired_location_history() exists and (as with journeys / live sharing) pg_cron is absent in pglite — schedule degraded gracefully',
  Number(historyPurgeCatalog.rows[0].fn_count) === 1 &&
    Number(historyPurgeCatalog.rows[0].cron_count) === 0
);

console.log(
  '\n--- reciprocal location history: guardian-originated points (reverse direction) ---'
);
// Same A–G accepted link as above, reversed: G records their own points,
// and A (the student side of the link) reads them back via the new
// location_history_points_select_user_reads_guardian_in_window policy.
// The pre-existing forward policy is untouched and not exercised here.

await asUser(userG, async () => {
  const ins = await db.query(
    `insert into public.location_history_points (user_id, lat, lng) values
       ('${userG}', 23.80, 90.41)
     returning id`
  );
  check('guardian G can record their own location history points', ins.rows.length === 1);
});

// 23h55m and 24h05m bracket the 24h default closely, so the window check
// below fails if the default is off by more than a few minutes either way.
await asUser(userG, async () => {
  await db.query(
    `insert into public.location_history_points (user_id, lat, lng, recorded_at) values
       ('${userG}', 23.81, 90.42, now() - interval '50 hours'),
       ('${userG}', 23.82, 90.43, now() - interval '2 hours'),
       ('${userG}', 23.83, 90.44, now() - interval '23 hours 55 minutes'),
       ('${userG}', 23.84, 90.45, now() - interval '24 hours 5 minutes')`
  );
});

// The coexistence test above leaves a 48h 'guardian'-direction row for
// this A–G pair. Remove it (as superuser — there is no delete policy on
// location_history_retention) so the next check exercises the 24h
// default rather than that explicit row.
await db.query(
  `delete from public.location_history_retention
    where user_id = '${userA}' and guardian_id = '${userG}' and recorded_by_role = 'guardian'`
);
await asUser(userA, async () => {
  const rows = await db.query(
    `select 1 from public.location_history_retention
      where user_id = '${userA}' and guardian_id = '${userG}' and recorded_by_role = 'guardian'`
  );
  check("no 'guardian'-direction retention row remains for A–G", rows.rows.length === 0);
});

await asUser(userA, async () => {
  const pts = await db.query(
    `select lat from public.location_history_points where user_id = '${userG}' order by lat`
  );
  const lats = pts.rows.map((r) => r.lat).join(',');
  check(
    'student A sees guardian G history points within the default 24h window (23h55m-old visible; 24h05m- and 50h-old hidden)',
    lats === '23.8,23.82,23.83'
  );
});

await asUser(userG2, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userG}'`
  );
  check('G2 (never accepted with G) cannot read any of G history points', pts.rows.length === 0);
});
await asUser(userX, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userG}'`
  );
  check('unrelated X cannot read any of G history points', pts.rows.length === 0);
});

// The forward-direction ('user') retention row for this same A–G pair
// must be a separate row from anything written above, not silently
// reused — confirm it still holds the value the earlier forward-direction
// block left it at (24h, from the purge setup step).
await asUser(userG, async () => {
  const forward = await db.query(
    `select retention_hours from public.location_history_retention
      where user_id = '${userA}' and guardian_id = '${userG}' and recorded_by_role = 'user'`
  );
  check(
    "the pre-existing forward-direction ('user') retention row for A–G is untouched",
    forward.rows.length === 1 && forward.rows[0].retention_hours === 24
  );
});

// Widen the 'guardian'-direction retention for this pair; either party may
// set it, same as forward. This is a distinct row from the ('user') one
// above — the widened PK is (user_id, guardian_id, recorded_by_role).
await asUser(userA, async () => {
  const up = await db.query(
    `insert into public.location_history_retention
       (user_id, guardian_id, recorded_by_role, retention_hours)
     values ('${userA}', '${userG}', 'guardian', 72)
     on conflict (user_id, guardian_id, recorded_by_role)
       do update set retention_hours = excluded.retention_hours
     returning retention_hours, updated_by`
  );
  check(
    "student A can set the 'guardian'-direction retention for the A–G link",
    up.rows.length === 1 && up.rows[0].retention_hours === 72 && up.rows[0].updated_by === userA
  );
});
await asUser(userA, async () => {
  const pts = await db.query(
    `select id from public.location_history_points where user_id = '${userG}'`
  );
  check(
    "widening the 'guardian'-direction retention to 72h lets A see the 24h05m- and 50h-old points too",
    pts.rows.length === 5
  );
});

console.log('\n--- purge_expired_location_history() also purges guardian-owned points ---');
// Narrow it back down so the purge below actually removes the 24h05m- and
// 50h-old points instead of keeping them.
await asUser(userA, async () => {
  await db.query(
    `insert into public.location_history_retention
       (user_id, guardian_id, recorded_by_role, retention_hours)
     values ('${userA}', '${userG}', 'guardian', 24)
     on conflict (user_id, guardian_id, recorded_by_role)
       do update set retention_hours = excluded.retention_hours`
  );
});

await db.query(`select public.purge_expired_location_history();`);

const remainingGuardianHistory = await db.query(
  `select recorded_at from public.location_history_points where user_id = '${userG}' order by recorded_at`
);
check(
  "purge_expired_location_history() also deletes an expired guardian-owned point using the 'guardian'-direction retention, not just the 24h fallback",
  remainingGuardianHistory.rows.length === 3
);

// Security hardening (20260929200021). Fresh users so the redeem checks
// don't depend on the A–G link state built up above.
console.log('\n--- security hardening: guardian_links INSERT is pending-only ---');
const userS = await mkUser('S', 'user');
const userS2 = await mkUser('S2', 'user');
const userG3 = await mkUser('G3', 'guardian');

async function expectError(label, sql, pattern) {
  try {
    await db.query(sql);
    check(`${label} (should have thrown)`, false);
  } catch (err) {
    check(label, pattern.test(String(err.message ?? err)));
  }
}

await asUser(userS, async () => {
  await expectError(
    'S cannot insert a link that is already accepted by G3',
    `insert into public.guardian_links (user_id, guardian_id, status)
     values ('${userS}', '${userG3}', 'accepted')`,
    /permission denied/
  );
});
await asUser(userS, async () => {
  await expectError(
    "S cannot insert status 'accepted' even without a guardian_id",
    `insert into public.guardian_links (user_id, status) values ('${userS}', 'accepted')`,
    /row-level security/
  );
});
await asUser(userS, async () => {
  await expectError(
    'S cannot supply their own invite_code',
    `insert into public.guardian_links (user_id, status, invite_code)
     values ('${userS}', 'pending', 'AAAAAAAA')`,
    /permission denied/
  );
});
await asUser(userS, async () => {
  await expectError(
    'S cannot supply accepted_at',
    `insert into public.guardian_links (user_id, status, accepted_at)
     values ('${userS}', 'pending', now())`,
    /permission denied/
  );
});

let hardenedCode;
await asUser(userS, async () => {
  const ins = await db.query(
    `insert into public.guardian_links (user_id, status) values ('${userS}', 'pending') returning invite_code`
  );
  hardenedCode = ins.rows[0]?.invite_code;
  check(
    'plain {user_id, status: pending} insert passes and returns an 8-char code from the alphabet',
    /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(hardenedCode ?? '')
  );
});

console.log('\n--- security hardening: redeem_guardian_invite() self-redeem and role checks ---');
await asUser(userS, async () => {
  const result = await redeem(db, hardenedCode);
  check(
    'S cannot redeem their own invite (generic invalid_or_used_code)',
    result.success === false && result.error === 'invalid_or_used_code'
  );
});
await asUser(userS2, async () => {
  const result = await redeem(db, hardenedCode);
  check(
    'a user-role account cannot redeem (generic invalid_or_used_code)',
    result.success === false && result.error === 'invalid_or_used_code'
  );
});
await asUser(userG3, async () => {
  const result = await redeem(db, hardenedCode);
  check(
    'a real guardian can still redeem after the failed attempts',
    result.success === true && result.user_id === userS && result.user_name === 'S'
  );
});

console.log('\n--- security hardening: profiles.role is locked ---');
await asUser(userS, async () => {
  try {
    await db.query(`update public.profiles set role = 'guardian' where id = '${userS}'`);
    check('owner updating their own role fails with 42501 (should have thrown)', false);
  } catch (err) {
    check('owner updating their own role fails with 42501', err.code === '42501');
  }
});
await asUser(userS, async () => {
  const updated = await db.query(
    `update public.profiles set role = 'user', full_name = 'S renamed', phone = '+1 777-000-1111'
     where id = '${userS}' returning role, full_name, phone`
  );
  check(
    'a same-value role update (as the sign-up flows send) passes along with other columns',
    updated.rows.length === 1 &&
      updated.rows[0].role === 'user' &&
      updated.rows[0].full_name === 'S renamed' &&
      updated.rows[0].phone === '+17770001111'
  );
});
await asUser(userS, async () => {
  const updated = await db.query(
    `update public.profiles set preferred_language = 'en' where id = '${userS}' returning preferred_language`
  );
  check(
    'other profile columns still update without touching role',
    updated.rows.length === 1 && updated.rows[0].preferred_language === 'en'
  );
});
{
  const roles = await db.query(
    `select (select role from public.profiles where id = $1) as s_role,
            (select role from public.profiles where id = $2) as g3_role`,
    [userS, userG3]
  );
  check(
    'handle_new_user() still sets role from signup metadata',
    roles.rows[0].s_role === 'user' && roles.rows[0].g3_role === 'guardian'
  );
}

console.log('\n--- security hardening: cron workers and trigger functions are not callable ---');
for (const fn of [
  'check_overdue_journeys',
  'purge_old_live_locations',
  'purge_expired_location_history',
]) {
  await asAnon(async () => {
    await expectError(`anon cannot execute ${fn}()`, `select public.${fn}()`, /permission denied/);
  });
  await asUser(userS, async () => {
    await expectError(
      `authenticated cannot execute ${fn}()`,
      `select public.${fn}()`,
      /permission denied/
    );
  });
}

{
  const privileges = await db.query(`
    select has_function_privilege('anon', p.oid, 'execute') as anon_exec,
           has_function_privilege('authenticated', p.oid, 'execute') as auth_exec
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in (
         'handle_new_user', 'enforce_guardian_link_update', 'enforce_alert_update_permissions',
         'notify_guardians_on_alert', 'enforce_live_sharing_session_write',
         'enforce_location_history_retention_write', 'prevent_profile_role_change'
       )
  `);
  check(
    'none of the 7 trigger functions is executable by anon or authenticated',
    privileges.rows.length === 7 && privileges.rows.every((r) => !r.anon_exec && !r.auth_exec)
  );
}

// Postgres checks EXECUTE when a trigger is created, not when it fires.
// Each write below has an outcome only its trigger function can produce.
console.log('\n--- security hardening: triggers still fire for authenticated callers ---');
await asUser(userS, async () => {
  const ins = await db.query(
    `insert into public.alerts (user_id, last_lat, last_lng) values ('${userS}', 23.7, 90.5) returning id`
  );
  check(
    'alert insert with notify_guardians_on_alert attached still succeeds',
    ins.rows.length === 1
  );

  const upd = await db.query(
    `update public.alerts set status = 'resolved' where id = '${ins.rows[0].id}' returning resolved_at`
  );
  check(
    'enforce_alert_update_permissions still fires (resolved_at stamped)',
    upd.rows.length === 1 && upd.rows[0].resolved_at !== null
  );
});
await asUser(userS, async () => {
  const ins = await db.query(
    `insert into public.live_sharing_sessions (user_id, is_active) values ('${userS}', true) returning started_at`
  );
  check(
    'enforce_live_sharing_session_write still fires (started_at stamped)',
    ins.rows.length === 1 && ins.rows[0].started_at !== null
  );
});
await asUser(userS, async () => {
  const ins = await db.query(
    `insert into public.location_history_retention (user_id, guardian_id, retention_hours, recorded_by_role)
     values ('${userS}', '${userG3}', 48, 'user') returning updated_by`
  );
  check(
    'enforce_location_history_retention_write still fires (updated_by stamped)',
    ins.rows.length === 1 && ins.rows[0].updated_by === userS
  );
});
{
  const link = await db.query(
    `select accepted_at from public.guardian_links where invite_code = $1`,
    [hardenedCode]
  );
  check(
    'enforce_guardian_link_update still fires on redeem (accepted_at stamped)',
    link.rows.length === 1 && link.rows[0].accepted_at !== null
  );
}

console.log('\n--- security hardening: anon has no access to guardian_links or redeem ---');
await asAnon(async () => {
  await expectError(
    'anon cannot execute redeem_guardian_invite()',
    `select public.redeem_guardian_invite('${hardenedCode}')`,
    /permission denied/
  );
});
await asAnon(async () => {
  await expectError(
    'anon cannot select from guardian_links',
    `select * from public.guardian_links`,
    /permission denied/
  );
});
await asAnon(async () => {
  await expectError(
    'anon cannot insert into guardian_links',
    `insert into public.guardian_links (user_id, status) values ('${userS}', 'pending')`,
    /permission denied/
  );
});
{
  const privileges = await db.query(`
    select has_table_privilege('anon', 'public.guardian_links',
             'select, insert, update, delete, truncate, references, trigger') as table_any,
           has_function_privilege('anon', 'public.redeem_guardian_invite(text)', 'execute') as redeem_exec,
           has_function_privilege('authenticated', 'public.redeem_guardian_invite(text)', 'execute') as auth_redeem_exec
  `);
  check(
    'anon holds no privilege on guardian_links or redeem_guardian_invite; authenticated can still redeem',
    privileges.rows[0].table_any === false &&
      privileges.rows[0].redeem_exec === false &&
      privileges.rows[0].auth_redeem_exec === true
  );
}

console.log('\n--- security hardening: normalize_phone search_path ---');
{
  const cfg = await db.query(`
    select p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'normalize_phone'
  `);
  check(
    'normalize_phone has a fixed, empty search_path',
    Array.isArray(cfg.rows[0].proconfig) &&
      cfg.rows[0].proconfig.some((c) => /^search_path=("")?$/.test(c))
  );
  const normalized = await db.query(`select public.normalize_phone('+1 555-000 1234') as v`);
  check('normalize_phone still normalizes', normalized.rows[0].v === '+15550001234');
}

console.log('\n--- auth rate limit: no access for anon/authenticated ---');
{
  const privileges = await db.query(`
    select r.role,
           has_table_privilege(r.role, 'public.auth_rate_limit_events',
             'select, insert, update, delete, truncate, references, trigger') as table_any,
           has_function_privilege(r.role, 'public.auth_rate_limit_hit(text, text, integer, integer)', 'execute') as hit_exec,
           has_function_privilege(r.role, 'public.auth_identifier_email_for_phone(text)', 'execute') as lookup_exec,
           has_function_privilege(r.role, 'public.purge_auth_rate_limit_events()', 'execute') as purge_exec
      from (values ('anon'), ('authenticated'), ('service_role')) as r(role)
  `);
  const byRole = Object.fromEntries(privileges.rows.map((r) => [r.role, r]));
  check(
    'anon and authenticated hold no privilege on the table or any of the three functions',
    ['anon', 'authenticated'].every(
      (role) =>
        !byRole[role].table_any &&
        !byRole[role].hit_exec &&
        !byRole[role].lookup_exec &&
        !byRole[role].purge_exec
    )
  );
  check(
    'service_role can execute the limiter and the lookup, but not the purge',
    byRole.service_role.hit_exec &&
      byRole.service_role.lookup_exec &&
      !byRole.service_role.purge_exec
  );

  const rls = await db.query(
    `select relrowsecurity from pg_class where oid = 'public.auth_rate_limit_events'::regclass`
  );
  check('auth_rate_limit_events has RLS enabled', rls.rows[0].relrowsecurity === true);
}
await asAnon(async () => {
  await expectError(
    'anon cannot select from auth_rate_limit_events',
    `select * from public.auth_rate_limit_events`,
    /permission denied/
  );
});
await asAnon(async () => {
  await expectError(
    'anon cannot execute auth_rate_limit_hit()',
    `select public.auth_rate_limit_hit('ip', 'x', 60, 5)`,
    /permission denied/
  );
});
await asAnon(async () => {
  await expectError(
    'anon cannot execute auth_identifier_email_for_phone()',
    `select public.auth_identifier_email_for_phone('+8801711000999')`,
    /permission denied/
  );
});
await asUser(userA, async () => {
  await expectError(
    'authenticated cannot insert into auth_rate_limit_events',
    `insert into public.auth_rate_limit_events (bucket, key_hash) values ('ip', 'x')`,
    /permission denied/
  );
});
await asUser(userA, async () => {
  await expectError(
    'authenticated cannot execute auth_rate_limit_hit()',
    `select public.auth_rate_limit_hit('ip', 'x', 60, 5)`,
    /permission denied/
  );
});

console.log('\n--- auth rate limit: auth_rate_limit_hit() ---');
{
  const hit = async (bucket, key, windowSecs, max) =>
    asServiceRole(async () => {
      const r = await db.query(`select public.auth_rate_limit_hit($1, $2, $3, $4) as wait`, [
        bucket,
        key,
        windowSecs,
        max,
      ]);
      return r.rows[0].wait;
    });

  // PGlite has a single connection, so these calls can't overlap here; the
  // advisory lock is what serializes them on a real database.
  const results = [];
  for (let i = 0; i < 6; i++) results.push(await hit('signin', 'phone-a', 900, 5));
  check(
    'N+1 attempts on one key: first N allowed, exactly one blocked',
    results.slice(0, 5).every((w) => w === 0) && results.filter((w) => w > 0).length === 1
  );
  check(
    'blocked attempt returns a Retry-After within the window',
    results[5] > 0 && results[5] <= 900
  );

  const stored = await db.query(
    `select count(*)::int as n from public.auth_rate_limit_events where bucket = 'signin' and key_hash = 'phone-a'`
  );
  check('blocked attempts are not recorded', stored.rows[0].n === 5);

  check(
    'another key in the same bucket is unaffected',
    (await hit('signin', 'phone-b', 900, 5)) === 0
  );
  check(
    'the same key in another bucket is unaffected',
    (await hit('reset', 'phone-a', 3600, 3)) === 0
  );

  await db.query(
    `insert into public.auth_rate_limit_events (bucket, key_hash, created_at)
     select 'ip', 'ip-old', now() - interval '20 minutes' from generate_series(1, 30)`
  );
  check(
    'attempts older than the window are not counted',
    (await hit('ip', 'ip-old', 900, 30)) === 0
  );

  await asServiceRole(async () => {
    await expectError(
      'an unknown bucket is rejected',
      `select public.auth_rate_limit_hit('other', 'x', 60, 5)`,
      /auth_rate_limit_events_bucket_check/
    );
  });
}

console.log('\n--- auth rate limit: auth_identifier_email_for_phone() ---');
{
  const userR = await mkUser('R', 'guardian');
  await db.query(`update public.profiles set phone = '+880 1711-000999' where id = $1`, [userR]);
  const lookup = async (phone) =>
    asServiceRole(async () => {
      const r = await db.query(`select public.auth_identifier_email_for_phone($1) as email`, [
        phone,
      ]);
      return r.rows[0].email;
    });
  check(
    'a formatted variant of a stored phone resolves to its email',
    (await lookup('+8801711000999')) === 'r@example.com'
  );
  check('an unknown phone resolves to null', (await lookup('+8801711000000')) === null);
  check(
    'an email-shaped identifier is not passed through',
    (await lookup('r@example.com')) === null
  );
}

console.log('\n--- auth rate limit: purge_auth_rate_limit_events() ---');
{
  await db.query(`delete from public.auth_rate_limit_events`);
  await db.query(
    `insert into public.auth_rate_limit_events (bucket, key_hash, created_at) values
       ('ip', 'purge-old', now() - interval '25 hours'),
       ('ip', 'purge-new', now() - interval '1 hour')`
  );
  await db.query(`select public.purge_auth_rate_limit_events()`);
  const left = await db.query(`select key_hash from public.auth_rate_limit_events`);
  check(
    'purge deletes rows older than 24 h and keeps newer ones',
    left.rows.length === 1 && left.rows[0].key_hash === 'purge-new'
  );
}

console.log('\n--- revoke_guardian_link ---');
{
  // A fresh student (RS) and guardian (RG) so earlier sections' links
  // don't affect what's visible here.
  const userRS = await mkUser('RS', 'user');
  const userRG = await mkUser('RG', 'guardian');
  const userRG2 = await mkUser('RG2', 'guardian');

  let code;
  let linkId;
  await asUser(userRS, async () => {
    const ins = await db.query(
      `insert into public.guardian_links (user_id) values ('${userRS}') returning id, invite_code`
    );
    code = ins.rows[0].invite_code;
    linkId = ins.rows[0].id;
  });
  await asUser(userRG, async () => {
    check('RG redeems RS invite', (await redeem(db, code)).success === true);
  });

  let alertId;
  let sessionId;
  await asUser(userRS, async () => {
    alertId = (
      await db.query(
        `insert into public.alerts (user_id, last_lat, last_lng) values ('${userRS}', 23.8, 90.4) returning id`
      )
    ).rows[0].id;
    await db.query(
      `insert into public.alert_locations (alert_id, lat, lng) values ('${alertId}', 23.8, 90.4)`
    );
    await db.query(
      `insert into public.journeys (user_id, expected_arrival_at) values ('${userRS}', now() + interval '30 minutes')`
    );
    sessionId = (
      await db.query(
        `insert into public.live_sharing_sessions (user_id, is_active) values ('${userRS}', true) returning id`
      )
    ).rows[0].id;
    await db.query(
      `insert into public.live_locations (session_id, lat, lng) values ('${sessionId}', 23.8, 90.4)`
    );
    await db.query(
      `insert into public.location_history_points (user_id, lat, lng) values ('${userRS}', 23.8, 90.4)`
    );
  });

  // Everything a guardian can read about the student, one count per table.
  const guardianView = () =>
    asUser(userRG, async () => {
      const count = async (sql) => (await db.query(sql)).rows.length;
      return {
        profile: await count(`select id from public.profiles where id = '${userRS}'`),
        alerts: await count(`select id from public.alerts where user_id = '${userRS}'`),
        alertLocations: await count(
          `select id from public.alert_locations where alert_id = '${alertId}'`
        ),
        journeys: await count(`select id from public.journeys where user_id = '${userRS}'`),
        liveSessions: await count(
          `select id from public.live_sharing_sessions where user_id = '${userRS}'`
        ),
        liveLocations: await count(
          `select id from public.live_locations where session_id = '${sessionId}'`
        ),
        history: await count(
          `select id from public.location_history_points where user_id = '${userRS}'`
        ),
      };
    });
  const recipients = () =>
    asServiceRole(async () =>
      (await db.query(`select public.sos_recipient_guardian_ids($1) as id`, [userRS])).rows.map(
        (r) => r.id
      )
    );
  const revoke = async (id) => {
    const r = await db.query(`select public.revoke_guardian_link($1) as result`, [id]);
    const raw = r.rows[0].result;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };

  const before = await guardianView();
  check(
    'before revoking, RG can read every kind of RS data',
    Object.values(before).every((n) => n > 0)
  );
  check('before revoking, RG is an SOS recipient for RS', (await recipients()).includes(userRG));

  await asUser(userRG, async () => {
    check('the guardian cannot revoke the link', (await revoke(linkId)).success === false);
  });
  await asUser(userRG2, async () => {
    check('an unrelated user cannot revoke the link', (await revoke(linkId)).success === false);
  });
  {
    const privileges = await db.query(`
      select has_function_privilege('anon', 'public.revoke_guardian_link(uuid)', 'execute') as anon_revoke,
             has_function_privilege('authenticated', 'public.sos_recipient_guardian_ids(uuid)', 'execute') as auth_recipients,
             has_function_privilege('anon', 'public.sos_recipient_guardian_ids(uuid)', 'execute') as anon_recipients
    `);
    const row = privileges.rows[0];
    check('anon cannot call revoke_guardian_link', row.anon_revoke === false);
    check(
      'only the server can call sos_recipient_guardian_ids',
      row.auth_recipients === false && row.anon_recipients === false
    );
  }

  await asUser(userRS, async () => {
    check('RS revokes their own guardian link', (await revoke(linkId)).success === true);
    check(
      'revoking the same link again reports not_found',
      (await revoke(linkId)).error === 'not_found'
    );
  });

  const after = await guardianView();
  check(
    'after revoking, RG can read none of RS data',
    Object.values(after).every((n) => n === 0)
  );
  check(
    'after revoking, RG is no longer an SOS recipient (no SOS email or push)',
    !(await recipients()).includes(userRG)
  );
  await asUser(userRG, async () => {
    const link = await db.query(`select status from public.guardian_links where id = '${linkId}'`);
    check(
      'RG still sees the link row as revoked (drives the live update in the app)',
      link.rows.length === 1 && link.rows[0].status === 'revoked'
    );
  });
  await asUser(userRS, async () => {
    const alert = await db.query(
      `insert into public.alerts (user_id, last_lat, last_lng) values ('${userRS}', 23.8, 90.4) returning id`
    );
    check('RS can still raise an SOS after revoking', alert.rows.length === 1);
  });
  await asUser(userRG, async () => {
    const alerts = await db.query(`select id from public.alerts where user_id = '${userRS}'`);
    check('RG cannot read an SOS raised after the revoke', alerts.rows.length === 0);
  });

  await expectError(
    'a revoked link cannot be reactivated, even by the table owner',
    `update public.guardian_links set status = 'accepted' where id = '${linkId}'`,
    /cannot be reactivated/
  );
  await asUser(userRG2, async () => {
    check(
      'the revoked code cannot be redeemed again',
      (await redeem(db, code)).error === 'invalid_or_used_code'
    );
  });

  // Cancelling a code nobody has redeemed yet.
  let pendingCode;
  await asUser(userRS, async () => {
    const ins = await db.query(
      `insert into public.guardian_links (user_id) values ('${userRS}') returning id, invite_code`
    );
    pendingCode = ins.rows[0].invite_code;
    check('RS can cancel an unused invite code', (await revoke(ins.rows[0].id)).success === true);
  });
  await asUser(userRG2, async () => {
    check(
      'a cancelled code cannot be redeemed',
      (await redeem(db, pendingCode)).error === 'invalid_or_used_code'
    );
  });
}

console.log('\n--- invite codes expire after 24 hours ---');
{
  const userES = await mkUser('ES', 'user');
  const userEG = await mkUser('EG', 'guardian');
  const userEG2 = await mkUser('EG2', 'guardian');

  // Inserted as the table owner: clients can't set created_at.
  const seedCode = async (age, status = 'pending', guardianId = null) =>
    (
      await db.query(
        `insert into public.guardian_links (user_id, guardian_id, status, created_at, accepted_at)
         values ($1, $2, $3::public.guardian_link_status, now() - $4::interval,
                 case when $3::public.guardian_link_status = 'accepted' then now() end)
         returning id, invite_code`,
        [userES, guardianId, status, age]
      )
    ).rows[0];
  const statusOf = async (id) =>
    (await db.query(`select status from public.guardian_links where id = $1`, [id])).rows[0].status;

  const expired = await seedCode('25 hours');
  const fresh = await seedCode('23 hours');
  const oldLink = await seedCode('30 days', 'accepted', userEG);

  await asUser(userEG2, async () => {
    check(
      'a code older than 24 hours gives the same error as an unknown code',
      (await redeem(db, expired.invite_code)).error === 'invalid_or_used_code' &&
        (await redeem(db, 'ZZZZZZZZ')).error === 'invalid_or_used_code'
    );
  });
  check(
    'a failed redeem of an expired code leaves it untouched',
    (await statusOf(expired.id)) === 'pending'
  );

  const privs = await db.query(
    `select has_function_privilege('authenticated', 'public.expire_guardian_invites()', 'execute') as auth_exec,
            has_function_privilege('anon', 'public.expire_guardian_invites()', 'execute') as anon_exec`
  );
  check(
    'neither authenticated nor anon can run expire_guardian_invites()',
    !privs.rows[0].auth_exec && !privs.rows[0].anon_exec
  );

  await db.query(`select public.expire_guardian_invites()`);
  check('the expiry job revokes the expired code', (await statusOf(expired.id)) === 'revoked');
  check('the expiry job leaves a fresh code pending', (await statusOf(fresh.id)) === 'pending');
  check(
    'the expiry job leaves an old accepted link alone',
    (await statusOf(oldLink.id)) === 'accepted'
  );

  await asUser(userEG2, async () => {
    check(
      'a code younger than 24 hours can still be redeemed',
      (await redeem(db, fresh.invite_code)).success === true
    );
  });

  const userEG3 = await mkUser('EG3', 'guardian');
  await asUser(userEG3, async () => {
    check(
      'a code redeemed within 24 hours cannot be redeemed again',
      (await redeem(db, fresh.invite_code)).error === 'invalid_or_used_code'
    );
  });
}

console.log('\n--- invite code format ---');
{
  // generate_invite_code() takes each character from gen_random_bytes; 32
  // symbols divide 256 evenly, so there is no modulo bias to test for.
  const codes = (
    await db.query(`select public.generate_invite_code() as code from generate_series(1, 200)`)
  ).rows.map((r) => r.code);
  check(
    'generated codes are 8 characters from the 32-symbol alphabet',
    codes.every((code) => /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(code))
  );
  check('200 generated codes are all different', new Set(codes).size === codes.length);
}

console.log('\n--- one accepted link per user and guardian ---');
{
  const userDS = await mkUser('DS', 'user');
  const userDG = await mkUser('DG', 'guardian');
  const userDG2 = await mkUser('DG2', 'guardian');

  const newCode = () =>
    asUser(userDS, async () => {
      const ins = await db.query(
        `insert into public.guardian_links (user_id) values ('${userDS}') returning id, invite_code`
      );
      return ins.rows[0];
    });
  const acceptedLinks = async () =>
    (
      await db.query(
        `select id from public.guardian_links
          where user_id = '${userDS}' and guardian_id = '${userDG}' and status = 'accepted'`
      )
    ).rows;

  const first = await newCode();
  await asUser(userDG, async () => {
    check('DG redeems the first DS code', (await redeem(db, first.invite_code)).success === true);
  });

  const second = await newCode();
  await asUser(userDG, async () => {
    const result = await redeem(db, second.invite_code);
    check(
      'redeeming a second code for an already-linked pair returns already_linked',
      result.success === false && result.error === 'already_linked'
    );
  });
  check('the pair still has exactly one accepted link', (await acceptedLinks()).length === 1);
  {
    const row = await db.query(
      `select status, guardian_id from public.guardian_links where id = '${second.id}'`
    );
    check(
      'the rejected code stays pending and unclaimed',
      row.rows[0].status === 'pending' && row.rows[0].guardian_id === null
    );
  }
  await asUser(userDG2, async () => {
    check(
      'a different guardian can still redeem that code',
      (await redeem(db, second.invite_code)).success === true
    );
  });

  await expectError(
    'the database refuses a second accepted link for the same pair',
    `insert into public.guardian_links (user_id, guardian_id, status, accepted_at)
     values ('${userDS}', '${userDG}', 'accepted', now())`,
    /guardian_links_one_accepted_per_pair/
  );

  await asUser(userDS, async () => {
    const r = await db.query(`select public.revoke_guardian_link($1) as result`, [first.id]);
    const raw = r.rows[0].result;
    const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    check('DS removes DG', result.success === true);
  });
  const third = await newCode();
  await asUser(userDG, async () => {
    check(
      'DG can link again with a new code after being removed',
      (await redeem(db, third.invite_code)).success === true
    );
  });
  check(
    'after relinking the pair has exactly one accepted link',
    (await acceptedLinks()).length === 1
  );

  // Re-run the migration over a duplicate created the way the old redeem
  // allowed: the oldest accepted link stays, the newer one is revoked.
  const migrationSql = await readFile(
    path.join(MIGRATIONS_DIR, '20261002060000_unique_accepted_guardian_link.sql'),
    'utf8'
  );
  const userMS = await mkUser('MS', 'user');
  const userMG = await mkUser('MG', 'guardian');
  await db.exec(`drop index public.guardian_links_one_accepted_per_pair`);
  const seeded = await db.query(
    `insert into public.guardian_links (user_id, guardian_id, status, accepted_at)
     values ('${userMS}', '${userMG}', 'accepted', now() - interval '30 days'),
            ('${userMS}', '${userMG}', 'accepted', now() - interval '1 day')
     returning id, accepted_at`
  );
  const [older, newer] = [...seeded.rows].sort((a, b) => a.accepted_at - b.accepted_at);
  await db.exec(migrationSql);
  const statuses = Object.fromEntries(
    (
      await db.query(`select id, status from public.guardian_links where user_id = '${userMS}'`)
    ).rows.map((r) => [r.id, r.status])
  );
  check(
    'the migration keeps the oldest duplicate accepted and revokes the newer one',
    statuses[older.id] === 'accepted' && statuses[newer.id] === 'revoked'
  );
  const index = await db.query(
    `select 1 from pg_indexes where indexname = 'guardian_links_one_accepted_per_pair'`
  );
  check('the migration recreates the unique index after cleaning up', index.rows.length === 1);
}

// Guardian invite requests (20261010120000). Every scenario gets fresh
// guardians so the 3-at-once and 10-per-day caps never leak between them.
{
  const json = (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw);
  const keysOf = (obj) => Object.keys(obj).sort().join(',');

  const createReq = (guardianId) =>
    asUser(guardianId, async () =>
      json((await db.query(`select public.create_guardian_request() as r`)).rows[0].r)
    );
  const listReqs = (guardianId) =>
    asUser(
      guardianId,
      async () => (await db.query(`select * from public.list_guardian_requests()`)).rows
    );
  const stateOf = async (guardianId, requestId) =>
    (await listReqs(guardianId)).find((r) => r.id === requestId)?.state;
  const cancelReq = (guardianId, requestId) =>
    asUser(guardianId, async () =>
      json(
        (await db.query(`select public.cancel_guardian_request($1) as r`, [requestId])).rows[0].r
      )
    );
  const claimReq = (studentId, code) =>
    asServiceRole(async () =>
      json(
        (await db.query(`select public.claim_guardian_request($1, $2) as r`, [studentId, code]))
          .rows[0].r
      )
    );
  const getClaimed = (studentId, requestId) =>
    asServiceRole(async () =>
      json(
        (
          await db.query(`select public.get_claimed_guardian_request($1, $2) as r`, [
            studentId,
            requestId,
          ])
        ).rows[0].r
      )
    );
  const decide = (studentId, fn, requestId) =>
    asUser(studentId, async () =>
      json((await db.query(`select public.${fn}($1) as r`, [requestId])).rows[0].r)
    );
  const listMine = (studentId) =>
    asUser(
      studentId,
      async () => (await db.query(`select * from public.list_my_guardian_requests()`)).rows
    );
  const statusOf = async (requestId) =>
    (await db.query(`select status from public.guardian_requests where id = $1`, [requestId]))
      .rows[0]?.status;
  // Moves a request back in time as the table owner, as if it had been
  // created that long ago.
  const age = (requestId, interval) =>
    db.query(
      `update public.guardian_requests
          set created_at = created_at - $2::interval,
              expires_at = expires_at - $2::interval,
              claimed_at = claimed_at - $2::interval
        where id = $1`,
      [requestId, interval]
    );
  const lookupKey = async (studentId) =>
    (
      await db.query(
        `select encode(extensions.digest('invite_lookup:' || $1::text, 'sha256'), 'hex') as k`,
        [studentId]
      )
    ).rows[0].k;
  const lookupEvents = async (studentId) =>
    (
      await db.query(
        `select count(*)::int as n from public.auth_rate_limit_events
          where bucket = 'invite_lookup' and key_hash = $1`,
        [await lookupKey(studentId)]
      )
    ).rows[0].n;
  const clearLookups = () =>
    db.query(`delete from public.auth_rate_limit_events where bucket = 'invite_lookup'`);
  const acceptedLinks = async (studentId, guardianId) =>
    (
      await db.query(
        `select id from public.guardian_links
          where user_id = $1 and guardian_id = $2 and status = 'accepted'`,
        [studentId, guardianId]
      )
    ).rows;
  // The whole error response, so a test fails if a code's state leaks
  // through any extra field.
  const isOnly = (result, error) =>
    keysOf(result) === 'error,success' && result.success === false && result.error === error;

  console.log('\n--- guardian requests: privileges ---');
  {
    const privs = await db.query(
      `select r.role,
              has_function_privilege(r.role, 'public.claim_guardian_request(uuid, text)', 'execute') as claim_fn,
              has_function_privilege(r.role, 'public.get_claimed_guardian_request(uuid, uuid)', 'execute') as get_claimed_fn,
              has_function_privilege(r.role, 'public.create_guardian_request()', 'execute') as create_fn,
              has_function_privilege(r.role, 'public.list_guardian_requests()', 'execute') as list_fn,
              has_function_privilege(r.role, 'public.cancel_guardian_request(uuid)', 'execute') as cancel_fn,
              has_function_privilege(r.role, 'public.list_my_guardian_requests()', 'execute') as list_my_fn,
              has_function_privilege(r.role, 'public.accept_guardian_request(uuid)', 'execute') as accept_fn,
              has_function_privilege(r.role, 'public.decline_guardian_request(uuid)', 'execute') as decline_fn,
              has_function_privilege(r.role, 'public.expire_guardian_requests()', 'execute') as expire_fn,
              has_function_privilege(r.role, 'public.generate_guardian_request_code()', 'execute') as gen_fn,
              has_function_privilege(r.role, 'public.guardian_request_details(uuid)', 'execute') as details_fn,
              has_function_privilege(r.role, 'public.auth_rate_limit_wait(text, text, integer, integer)', 'execute') as wait_fn,
              has_function_privilege(r.role, 'public.auth_rate_limit_record(text, text)', 'execute') as record_fn
         from (values ('anon'), ('authenticated'), ('service_role')) as r(role)`
    );
    const by = Object.fromEntries(privs.rows.map((r) => [r.role, r]));
    check(
      'only service_role can execute claim_guardian_request and get_claimed_guardian_request',
      ['claim_fn', 'get_claimed_fn'].every(
        (k) => !by.anon[k] && !by.authenticated[k] && by.service_role[k]
      )
    );
    check(
      'authenticated can execute the guardian and student functions; anon cannot',
      ['create_fn', 'list_fn', 'cancel_fn', 'list_my_fn', 'accept_fn', 'decline_fn'].every(
        (k) => by.authenticated[k] && !by.anon[k]
      )
    );
    check(
      'neither anon nor authenticated can run the expiry job or the internal helpers',
      ['expire_fn', 'gen_fn', 'details_fn', 'wait_fn', 'record_fn'].every(
        (k) => !by.anon[k] && !by.authenticated[k]
      )
    );

    const rls = await db.query(
      `select relrowsecurity from pg_class where oid = 'public.guardian_requests'::regclass`
    );
    check('guardian_requests has RLS enabled', rls.rows[0].relrowsecurity === true);
    const policies = await db.query(
      `select cmd, qual from pg_policies where tablename = 'guardian_requests'`
    );
    check(
      'guardian_requests has exactly one policy, a SELECT on claimed_by',
      policies.rows.length === 1 &&
        policies.rows[0].cmd === 'SELECT' &&
        /claimed_by = auth\.uid\(\)/.test(policies.rows[0].qual)
    );
  }

  console.log('\n--- guardian requests: create ---');
  {
    const g = await mkUser('QG1', 'guardian');
    const s = await mkUser('QS1', 'user');

    check('a user (student) cannot create a code', isOnly(await createReq(s), 'not_allowed'));
    check(
      'an unauthenticated caller cannot create a code',
      isOnly(await createReq(null), 'not_authenticated')
    );

    const first = await createReq(g);
    check(
      'a guardian creates a code of 8 characters from the 32-symbol alphabet',
      first.success === true && /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(first.code)
    );
    check(
      'create returns only success, id, code and created_at',
      keysOf(first) === 'code,created_at,id,success'
    );

    const rows = await listReqs(g);
    check(
      'list_guardian_requests returns only id, code, created_at and state',
      rows.length === 1 && keysOf(rows[0]) === 'code,created_at,id,state'
    );
    check('a new code is waiting', rows[0].state === 'waiting');

    await asUser(g, async () => {
      const direct = await db.query(`select * from public.guardian_requests`);
      check('a raw select by the guardian returns no rows', direct.rows.length === 0);
    });
    await asUser(g, async () => {
      await expectError(
        'the guardian cannot insert into guardian_requests',
        `insert into public.guardian_requests (guardian_id, code) values ('${g}', 'AAAAAAAA')`,
        /permission denied/
      );
    });
    await asUser(g, async () => {
      await expectError(
        'the guardian cannot update guardian_requests',
        `update public.guardian_requests set status = 'cancelled'`,
        /permission denied/
      );
    });
    await asUser(g, async () => {
      await expectError(
        'the guardian cannot delete from guardian_requests',
        `delete from public.guardian_requests`,
        /permission denied/
      );
    });
    await asUser(s, async () => {
      await expectError(
        'authenticated cannot call claim_guardian_request directly',
        `select public.claim_guardian_request('${s}', '${first.code}')`,
        /permission denied/
      );
    });

    await createReq(g);
    await createReq(g);
    check('a fourth waiting code is refused', isOnly(await createReq(g), 'too_many_waiting'));

    const other = await mkUser('QG1b', 'guardian');
    check('the cap is per guardian', (await createReq(other)).success === true);
    check(
      "list_guardian_requests returns only the caller's own requests",
      (await listReqs(other)).length === 1 && (await listReqs(g)).length === 3
    );

    // Counted from created_at: cancelling frees a slot under the 3-code cap
    // but not under the daily limit.
    const daily = await mkUser('QG1c', 'guardian');
    let created = 0;
    for (let i = 0; i < 10; i++) {
      const r = await createReq(daily);
      if (r.success) created++;
      await cancelReq(daily, r.id);
    }
    check('ten codes can be created in a day', created === 10);
    check('the eleventh code in a day is refused', isOnly(await createReq(daily), 'daily_limit'));
    const oldest = (await listReqs(daily)).at(-1);
    await age(oldest.id, '25 hours');
    check(
      'a code created more than 24 hours ago no longer counts toward the daily limit',
      (await createReq(daily)).success === true
    );
    await age(oldest.id, '7 days');
    check(
      'list_guardian_requests leaves out requests older than 7 days',
      !(await listReqs(daily)).some((r) => r.id === oldest.id)
    );

    const codes = (
      await db.query(
        `select public.generate_guardian_request_code() as code from generate_series(1, 200)`
      )
    ).rows.map((r) => r.code);
    check(
      '200 generated request codes are valid and all different',
      codes.every((c) => /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(c)) &&
        new Set(codes).size === codes.length
    );
  }

  console.log('\n--- guardian requests: claim ---');
  {
    const g = await mkUser('QG2', 'guardian');
    const gNoPhone = await mkUser('QG2b', 'guardian');
    const s = await mkUser('QS2', 'user');
    const s2 = await mkUser('QS2b', 'user');
    await db.query(
      `update public.profiles set phone = '+8801711000542', avatar_url = $2 where id = $1`,
      [g, `${g}/avatar.jpg`]
    );
    await clearLookups();

    const req = await createReq(g);
    const typed = `${req.code.slice(0, 4).toLowerCase()} -${req.code.slice(4)}`;
    const claimed = await claimReq(s, typed);
    check(
      'a student claims a valid code typed in lower case with a space and a dash',
      claimed.success === true && claimed.request_id === req.id
    );
    check(
      'claim returns the request id, code, expiry, guardian name, avatar path and phone ending',
      keysOf(claimed) ===
        'avatar_path,code,expires_at,guardian_name,phone_last2,request_id,success' &&
        claimed.guardian_name === 'QG2' &&
        claimed.avatar_path === `${g}/avatar.jpg` &&
        claimed.phone_last2 === '42' &&
        claimed.code === req.code
    );
    check(
      'a claimed code still shows as waiting to the guardian',
      (await stateOf(g, req.id)) === 'waiting'
    );
    check('a successful claim is not counted as a failed lookup', (await lookupEvents(s)) === 0);

    const noPhone = await createReq(gNoPhone);
    const claimedNoPhone = await claimReq(s, noPhone.code);
    check(
      'with no phone or photo on file, phone_last2 and avatar_path are null',
      claimedNoPhone.success === true &&
        claimedNoPhone.phone_last2 === null &&
        claimedNoPhone.avatar_path === null
    );

    const ownReq = await createReq(g);
    const otherGuardianReq = await createReq(gNoPhone);
    const expiredReq = await createReq(gNoPhone);
    await age(expiredReq.id, '25 hours');
    const cancelledReq = await createReq(gNoPhone);
    await cancelReq(gNoPhone, cancelledReq.id);

    check(
      'a code another student already claimed cannot be claimed again',
      isOnly(await claimReq(s2, req.code), 'invalid_code')
    );
    check(
      'the claiming student cannot look the same code up again',
      isOnly(await claimReq(s, req.code), 'invalid_code')
    );
    check(
      'an unknown code gives the generic error',
      isOnly(await claimReq(s2, 'ZZZZZZZZ'), 'invalid_code')
    );
    check(
      'a guardian cannot claim their own code',
      isOnly(await claimReq(g, ownReq.code), 'invalid_code')
    );
    check(
      "a guardian cannot claim another guardian's code (students only)",
      isOnly(await claimReq(g, otherGuardianReq.code), 'invalid_code')
    );
    check(
      'an expired code gives the generic error',
      isOnly(await claimReq(s2, expiredReq.code), 'invalid_code')
    );
    check(
      'a cancelled code gives the generic error',
      isOnly(await claimReq(s2, cancelledReq.code), 'invalid_code')
    );
    check(
      'failed claims leave the requests untouched',
      (await statusOf(ownReq.id)) === 'waiting' &&
        (await statusOf(otherGuardianReq.id)) === 'waiting' &&
        (await statusOf(expiredReq.id)) === 'waiting' &&
        (await statusOf(cancelledReq.id)) === 'cancelled'
    );
    await clearLookups();
  }

  console.log('\n--- guardian requests: lookup rate limit ---');
  {
    const g = await mkUser('QG3', 'guardian');
    const s = await mkUser('QS3', 'user');
    await clearLookups();

    const valid = await createReq(g);
    for (let i = 0; i < 5; i++) await claimReq(s, 'ZZZZZZZZ');
    check('five failed lookups are recorded', (await lookupEvents(s)) === 5);
    const blocked = await claimReq(s, valid.code);
    check(
      'the 6th lookup in 15 minutes is refused, even for a valid code',
      blocked.success === false && blocked.error === 'rate_limited' && blocked.retry_after_secs > 0
    );
    check('a blocked lookup claims nothing', (await statusOf(valid.id)) === 'waiting');
    check('a blocked lookup is not recorded', (await lookupEvents(s)) === 5);

    await clearLookups();
    for (let i = 0; i < 4; i++) await claimReq(s, 'ZZZZZZZZ');
    check('a lookup after 4 failures succeeds', (await claimReq(s, valid.code)).success === true);
    check('the successful lookup was not recorded', (await lookupEvents(s)) === 4);
    check('a 5th failure is still allowed', isOnly(await claimReq(s, 'ZZZZZZZZ'), 'invalid_code'));
    check(
      'the lookup after that is refused',
      (await claimReq(s, 'ZZZZZZZZ')).error === 'rate_limited'
    );

    // 20 a day, even when spread out past the 15-minute window.
    await clearLookups();
    await db.query(
      `insert into public.auth_rate_limit_events (bucket, key_hash, created_at)
       select 'invite_lookup', $1, now() - interval '1 hour' from generate_series(1, 19)`,
      [await lookupKey(s)]
    );
    check(
      'the 20th failure in a day is still allowed',
      isOnly(await claimReq(s, 'ZZZZZZZZ'), 'invalid_code')
    );
    check(
      'after 20 failures in a day lookups are refused',
      (await claimReq(s, (await createReq(g)).code)).error === 'rate_limited'
    );
    check(
      "another student's failures don't count against this one",
      isOnly(await claimReq(await mkUser('QS3b', 'user'), 'ZZZZZZZZ'), 'invalid_code')
    );

    // PGlite has a single connection, so parallel lookups can't be raced
    // here. Check that the claim takes the per-key lock before it counts.
    const src = (
      await db.query(`select prosrc from pg_proc where proname = 'claim_guardian_request'`)
    ).rows[0].prosrc;
    check(
      'claim_guardian_request takes the per-key advisory lock before counting',
      src.includes('pg_advisory_xact_lock') &&
        src.indexOf('pg_advisory_xact_lock') < src.indexOf('auth_rate_limit_wait')
    );
    await expectError(
      'the rate-limit table still rejects unknown buckets',
      `insert into public.auth_rate_limit_events (bucket, key_hash) values ('other', 'x')`,
      /auth_rate_limit_events_bucket_check/
    );
    await clearLookups();
  }

  console.log('\n--- guardian requests: re-open a claimed request ---');
  {
    const g = await mkUser('QG4', 'guardian');
    const s = await mkUser('QS4', 'user');
    const s2 = await mkUser('QS4b', 'user');
    await clearLookups();

    const req = await createReq(g);
    const claimed = await claimReq(s, req.code);
    const again = await getClaimed(s, req.id);
    check(
      'the claiming student gets the same details again by request id',
      again.success === true && JSON.stringify(again) === JSON.stringify(claimed)
    );
    check(
      "another student cannot open someone else's request",
      isOnly(await getClaimed(s2, req.id), 'not_found')
    );
    check(
      'the guardian cannot open it as a student',
      isOnly(await getClaimed(g, req.id), 'not_found')
    );

    const expiredReq = await createReq(g);
    await claimReq(s, expiredReq.code);
    await age(expiredReq.id, '25 hours');
    check(
      'an expired request cannot be re-opened',
      isOnly(await getClaimed(s, expiredReq.id), 'not_found')
    );

    const cancelledReq = await createReq(g);
    await claimReq(s, cancelledReq.code);
    await cancelReq(g, cancelledReq.id);
    check(
      'a cancelled request cannot be re-opened',
      isOnly(await getClaimed(s, cancelledReq.id), 'not_found')
    );

    check(
      're-opening never counts as a failed lookup',
      (await lookupEvents(s)) === 0 && (await lookupEvents(s2)) === 0
    );
  }

  console.log('\n--- guardian requests: what the student can see ---');
  {
    const g = await mkUser('QG5', 'guardian');
    const s = await mkUser('QS5', 'user');
    const s2 = await mkUser('QS5b', 'user');
    await clearLookups();

    const mine = await createReq(g);
    const theirs = await createReq(g);
    const unclaimed = await createReq(g);
    await claimReq(s, mine.code);
    await claimReq(s2, theirs.code);

    await asUser(s, async () => {
      const rows = (await db.query(`select id, claimed_by from public.guardian_requests`)).rows;
      check(
        'a student sees only the requests they claimed',
        rows.length === 1 && rows[0].id === mine.id && rows[0].claimed_by === s
      );
      const others = await db.query(
        `select id from public.guardian_requests where id = any($1::uuid[])`,
        [[theirs.id, unclaimed.id]]
      );
      check(
        "a student cannot see another student's request or an unclaimed one",
        others.rows.length === 0
      );
    });

    const cards = await listMine(s);
    check(
      'list_my_guardian_requests returns the open request with only id, guardian_name, created_at and expires_at',
      cards.length === 1 &&
        cards[0].id === mine.id &&
        cards[0].guardian_name === 'QG5' &&
        keysOf(cards[0]) === 'created_at,expires_at,guardian_name,id'
    );

    await cancelReq(g, mine.id);
    check("a cancelled request leaves the student's list", (await listMine(s)).length === 0);
    await asUser(s, async () => {
      const row = await db.query(`select status from public.guardian_requests where id = $1`, [
        mine.id,
      ]);
      check(
        'the student can still read the cancelled row, so Realtime delivers the change',
        row.rows[0]?.status === 'cancelled'
      );
    });

    const lapsing = await createReq(g);
    await claimReq(s, lapsing.code);
    await age(lapsing.id, '25 hours');
    check(
      "a claimed request leaves the student's list at expires_at, before the cron runs",
      (await listMine(s)).length === 0 && (await statusOf(lapsing.id)) === 'claimed'
    );
  }

  console.log('\n--- guardian requests: accept and decline ---');
  {
    const g = await mkUser('QG6', 'guardian');
    const s = await mkUser('QS6', 'user');
    const s2 = await mkUser('QS6b', 'user');
    await clearLookups();

    const req = await createReq(g);
    await claimReq(s, req.code);
    check(
      'another student cannot accept it',
      isOnly(await decide(s2, 'accept_guardian_request', req.id), 'not_found')
    );
    check(
      'the guardian cannot accept it',
      isOnly(await decide(g, 'accept_guardian_request', req.id), 'not_found')
    );
    check(
      'another student cannot decline it',
      isOnly(await decide(s2, 'decline_guardian_request', req.id), 'not_found')
    );
    check(
      'an unauthenticated caller cannot accept it',
      isOnly(await decide(null, 'accept_guardian_request', req.id), 'not_authenticated')
    );

    check(
      'the claiming student accepts',
      (await decide(s, 'accept_guardian_request', req.id)).success === true
    );
    check('accept creates one accepted link', (await acceptedLinks(s, g)).length === 1);
    check('the request is marked accepted', (await statusOf(req.id)) === 'accepted');
    check(
      'an accepted code turns inactive for the guardian',
      (await stateOf(g, req.id)) === 'inactive'
    );
    check(
      'accepting the same request again does nothing',
      isOnly(await decide(s, 'accept_guardian_request', req.id), 'not_found') &&
        (await acceptedLinks(s, g)).length === 1
    );
    await asUser(g, async () => {
      const link = await db.query(
        `select status from public.guardian_links where user_id = $1 and guardian_id = $2`,
        [s, g]
      );
      check('the guardian can see the new accepted link', link.rows[0]?.status === 'accepted');
    });

    const second = await createReq(g);
    await claimReq(s, second.code);
    check(
      'accepting while already linked reports success',
      (await decide(s, 'accept_guardian_request', second.id)).success === true
    );
    check('and does not create a second link', (await acceptedLinks(s, g)).length === 1);

    const [link] = await acceptedLinks(s, g);
    await asUser(s, async () => {
      await db.query(`select public.revoke_guardian_link($1)`, [link.id]);
    });
    const third = await createReq(g);
    await claimReq(s, third.code);
    check(
      'accepting after a removal succeeds',
      (await decide(s, 'accept_guardian_request', third.id)).success === true
    );
    const rows = (
      await db.query(
        `select id, status from public.guardian_links where user_id = $1 and guardian_id = $2`,
        [s, g]
      )
    ).rows;
    check(
      'the revoked link stays revoked and a new accepted link is added',
      rows.length === 2 &&
        rows.find((r) => r.id === link.id)?.status === 'revoked' &&
        rows.filter((r) => r.status === 'accepted').length === 1
    );

    const late = await createReq(await mkUser('QG6b', 'guardian'));
    await claimReq(s2, late.code);
    await age(late.id, '25 hours');
    check(
      'a request cannot be accepted after expires_at',
      isOnly(await decide(s2, 'accept_guardian_request', late.id), 'not_found')
    );
    check(
      'a request cannot be declined after expires_at',
      isOnly(await decide(s2, 'decline_guardian_request', late.id), 'not_found')
    );
  }

  console.log('\n--- guardian requests: a decline looks like an unused code ---');
  {
    const g = await mkUser('QG7', 'guardian');
    const s = await mkUser('QS7', 'user');
    await clearLookups();

    const declined = await createReq(g);
    const unused = await createReq(g);
    await claimReq(s, declined.code);
    check(
      'the student declines',
      (await decide(s, 'decline_guardian_request', declined.id)).success === true
    );
    check('a decline creates no link', (await acceptedLinks(s, g)).length === 0);
    check("the declined request leaves the student's list", (await listMine(s)).length === 0);

    const view = async () => {
      const rows = await listReqs(g);
      return {
        declined: rows.find((r) => r.id === declined.id),
        unused: rows.find((r) => r.id === unused.id),
      };
    };
    let rows = await view();
    check(
      'before expires_at the guardian sees the declined request as waiting, like the unused one',
      rows.declined.state === 'waiting' && rows.unused.state === 'waiting'
    );
    check(
      'the declined and unused rows carry exactly the same fields',
      keysOf(rows.declined) === keysOf(rows.unused)
    );
    await createReq(g);
    check(
      'the declined request still counts toward the 3-code cap',
      isOnly(await createReq(g), 'too_many_waiting')
    );

    await age(declined.id, '24 hours 1 minute');
    await age(unused.id, '24 hours 1 minute');
    rows = await view();
    check(
      'after expires_at both turn inactive at the same moment',
      rows.declined.state === 'inactive' && rows.unused.state === 'inactive'
    );
    check('the freed slots can be used again', (await createReq(g)).success === true);
  }

  console.log('\n--- guardian requests: cancel ---');
  {
    const g = await mkUser('QG8', 'guardian');
    const g2 = await mkUser('QG8b', 'guardian');
    const s = await mkUser('QS8', 'user');
    await clearLookups();

    const waiting = await createReq(g);
    const claimed = await createReq(g);
    const declined = await createReq(g);
    await claimReq(s, claimed.code);
    await claimReq(s, declined.code);
    await decide(s, 'decline_guardian_request', declined.id);

    check(
      "another guardian cannot cancel someone else's code",
      isOnly(await cancelReq(g2, waiting.id), 'not_found')
    );
    const results = [
      await cancelReq(g, waiting.id),
      await cancelReq(g, claimed.id),
      await cancelReq(g, declined.id),
    ];
    check(
      'cancel returns the same result for waiting, claimed and declined requests',
      results.every((r) => JSON.stringify(r) === JSON.stringify({ success: true }))
    );
    check(
      'all three are now inactive',
      (await listReqs(g)).every((r) => r.state === 'inactive')
    );
    check(
      'cancelling an inactive request gives the generic error',
      isOnly(await cancelReq(g, waiting.id), 'not_found')
    );
    check(
      "cancelling a claimed request clears it from the student's list",
      (await listMine(s)).length === 0
    );
  }

  console.log('\n--- guardian requests: expire and purge ---');
  {
    const g = await mkUser('QG9', 'guardian');
    const s = await mkUser('QS9', 'user');
    await clearLookups();

    const waiting = await createReq(g);
    const claimed = await createReq(g);
    const declined = await createReq(g);
    await claimReq(s, claimed.code);
    await claimReq(s, declined.code);
    await decide(s, 'decline_guardian_request', declined.id);
    for (const r of [waiting, claimed, declined]) await age(r.id, '25 hours');
    const fresh = await createReq(g);
    const ancient = await createReq(g);
    await age(ancient.id, '31 days');

    await db.query(`select public.expire_guardian_requests()`);
    check('the job expires a waiting code', (await statusOf(waiting.id)) === 'expired');
    check(
      'the job expires an undecided claimed request',
      (await statusOf(claimed.id)) === 'expired'
    );
    check(
      'the job leaves a declined request declined',
      (await statusOf(declined.id)) === 'declined'
    );
    check('the job leaves a fresh code waiting', (await statusOf(fresh.id)) === 'waiting');
    check(
      'the job deletes requests older than 30 days',
      (await statusOf(ancient.id)) === undefined
    );
  }

  console.log('\n--- guardian requests: the old invite flow still works ---');
  {
    const s = await mkUser('QS10', 'user');
    const g = await mkUser('QG10', 'guardian');
    const code = await asUser(s, async () => {
      const ins = await db.query(
        `insert into public.guardian_links (user_id) values ('${s}') returning invite_code`
      );
      return ins.rows[0].invite_code;
    });
    await asUser(g, async () => {
      check(
        'a code created the old way can still be redeemed by a guardian',
        (await redeem(db, code)).success === true
      );
    });
    check('the old flow creates one accepted link', (await acceptedLinks(s, g)).length === 1);
  }
}

console.log('\n--- delete_account_data ---');
{
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const count = async (sql, params) => Number((await one(sql, params)).n);
  const deleteAccount = (userId) =>
    asServiceRole(async () => {
      const raw = (await one(`select public.delete_account_data($1) as r`, [userId])).r;
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    });
  // Every row anywhere that still points at the user.
  const leftovers = (userId) =>
    count(
      `select
         (select count(*) from public.profiles where id = $1)
       + (select count(*) from public.guardian_links where user_id = $1 or guardian_id = $1)
       + (select count(*) from public.guardian_requests where guardian_id = $1 or claimed_by = $1)
       + (select count(*) from public.emergency_contacts where user_id = $1)
       + (select count(*) from public.alerts where user_id = $1)
       + (select count(*) from public.journeys where user_id = $1)
       + (select count(*) from public.live_sharing_sessions where user_id = $1)
       + (select count(*) from public.location_history_points where user_id = $1)
       + (select count(*) from public.location_history_retention
           where user_id = $1 or guardian_id = $1)
       + (select count(*) from public.push_tokens where user_id = $1) as n`,
      [userId]
    );
  const link = async (studentId, guardianId) =>
    (
      await one(
        `insert into public.guardian_links (user_id, guardian_id, status, accepted_at)
         values ($1, $2, 'accepted', now()) returning id`,
        [studentId, guardianId]
      )
    ).id;
  const seed = async (userId, partnerId, role) => {
    await db.query(
      `insert into public.emergency_contacts (user_id, name, phone)
       values ($1, 'Ammu', '01700000000')`,
      [userId]
    );
    const alert = await one(
      `insert into public.alerts (user_id, last_lat, last_lng) values ($1, 23.8, 90.4) returning id`,
      [userId]
    );
    await db.query(
      `insert into public.alert_locations (alert_id, lat, lng) values ($1, 23.8, 90.4)`,
      [alert.id]
    );
    await db.query(
      `insert into public.journeys (user_id, expected_arrival_at)
       values ($1, now() + interval '1 hour')`,
      [userId]
    );
    const session = await one(
      `insert into public.live_sharing_sessions (user_id, is_active) values ($1, true) returning id`,
      [userId]
    );
    await db.query(
      `insert into public.live_locations (session_id, lat, lng) values ($1, 23.8, 90.4)`,
      [session.id]
    );
    await db.query(
      `insert into public.location_history_points (user_id, lat, lng) values ($1, 23.8, 90.4)`,
      [userId]
    );
    const [studentId, guardianId] = role === 'user' ? [userId, partnerId] : [partnerId, userId];
    await db.query(
      `insert into public.location_history_retention (user_id, guardian_id, recorded_by_role)
       values ($1, $2, 'user'), ($1, $2, 'guardian')`,
      [studentId, guardianId]
    );
    await db.query(
      `insert into public.push_tokens (user_id, token, platform, device_id)
       values ($1, $2, 'android', 'device-1')`,
      [userId, `token-${userId}`]
    );
    return { alertId: alert.id, sessionId: session.id };
  };

  // A student with a guardian, and a second guardian whose request they claimed.
  const s = await mkUser('DS1', 'user');
  const g = await mkUser('DG1', 'guardian');
  const g2 = await mkUser('DG2', 'guardian');
  await link(s, g);
  const { alertId, sessionId } = await seed(s, g, 'user');
  const req = await one(
    `insert into public.guardian_requests (guardian_id, code, status, claimed_by, claimed_at)
     values ($1, 'DLTQ2345', 'claimed', $2, now()) returning id`,
    [g2, s]
  );

  await asUser(s, async () => {
    let denied = false;
    try {
      await db.query(`select public.delete_account_data($1)`, [s]);
    } catch (err) {
      denied = /permission denied/i.test(String(err.message ?? err));
    }
    check('a signed-in user cannot call delete_account_data', denied);
  });

  // Records each row's state as it is deleted, to see it was ended first.
  await db.exec(`
    create table public.test_deleted_rows (what text, state text);
    create function public.test_record_delete() returns trigger language plpgsql as $$
    begin
      insert into public.test_deleted_rows values (
        tg_table_name,
        case when tg_table_name = 'live_sharing_sessions'
          then (to_jsonb(old) ->> 'is_active') else (to_jsonb(old) ->> 'status') end
      );
      return old;
    end $$;
    create trigger test_seen before delete on public.alerts
      for each row execute function public.test_record_delete();
    create trigger test_seen before delete on public.journeys
      for each row execute function public.test_record_delete();
    create trigger test_seen before delete on public.live_sharing_sessions
      for each row execute function public.test_record_delete();
  `);

  const first = await deleteAccount(s);
  const seen = (await db.query(`select what, state from public.test_deleted_rows order by what`))
    .rows;
  await db.exec(`
    drop trigger test_seen on public.alerts;
    drop trigger test_seen on public.journeys;
    drop trigger test_seen on public.live_sharing_sessions;
    drop function public.test_record_delete();
    drop table public.test_deleted_rows;
  `);

  check('deleting a student succeeds', first.success === true && first.already_deleted === false);
  check('no row is left for the deleted student', (await leftovers(s)) === 0);
  check(
    'alert locations and live points go with their parents',
    (await count(
      `select (select count(*) from public.alert_locations where alert_id = $1)
            + (select count(*) from public.live_locations where session_id = $2) as n`,
      [alertId, sessionId]
    )) === 0
  );
  check(
    'the active SOS, journey and live sharing are ended before deletion',
    JSON.stringify(seen) ===
      JSON.stringify([
        { what: 'alerts', state: 'resolved' },
        { what: 'journeys', state: 'cancelled' },
        { what: 'live_sharing_sessions', state: 'false' },
      ])
  );
  check(
    'the guardian keeps their account',
    (await count(`select count(*) as n from public.profiles where id = $1`, [g])) === 1
  );
  check(
    'a request the student claimed is declined, not left claimed',
    (await one(`select status from public.guardian_requests where id = $1`, [req.id])).status ===
      'declined'
  );
  const again = await deleteAccount(s);
  check(
    'a retry succeeds and reports the account already gone',
    again.success === true && again.already_deleted === true
  );

  // A guardian linked to a student who also has a second guardian.
  const s2 = await mkUser('DS2', 'user');
  const g3 = await mkUser('DG3', 'guardian');
  const g4 = await mkUser('DG4', 'guardian');
  await link(s2, g3);
  const keptLink = await link(s2, g4);
  await seed(g3, s2, 'guardian');
  await db.query(
    `insert into public.guardian_requests (guardian_id, code) values ($1, 'DLTW2345')`,
    [g3]
  );

  const guardianResult = await deleteAccount(g3);
  check('deleting a guardian succeeds', guardianResult.success === true);
  check('no row is left for the deleted guardian', (await leftovers(g3)) === 0);
  const remaining = (
    await db.query(`select id from public.guardian_links where user_id = $1`, [s2])
  ).rows;
  check(
    "the student keeps their account and their other guardian's link",
    (await count(`select count(*) as n from public.profiles where id = $1`, [s2])) === 1 &&
      remaining.length === 1 &&
      remaining[0].id === keptLink
  );
}

console.log('\n--- register_push_token ---');
{
  const p1 = await mkUser('P1', 'guardian');
  const p2 = await mkUser('P2', 'guardian');
  const register = (token, platform = 'android', deviceId = 'phone-1') =>
    db.query(`select public.register_push_token($1, $2, $3)`, [token, platform, deviceId]);
  const tokensOf = async (userId) =>
    (
      await db.query(
        `select token, platform, token_type from public.push_tokens where user_id = $1`,
        [userId]
      )
    ).rows;

  await asUser(p1, async () => {
    await register('ExponentPushToken[aaa]');
    await register('ExponentPushToken[bbb]');
  });
  const p1Rows = await tokensOf(p1);
  check(
    'registering again on the same device replaces the token instead of adding a row',
    p1Rows.length === 1 &&
      p1Rows[0].token === 'ExponentPushToken[bbb]' &&
      p1Rows[0].platform === 'android' &&
      p1Rows[0].token_type === 'expo'
  );

  await asUser(p2, async () => {
    await register('ExponentPushToken[bbb]', 'android', 'phone-1');
  });
  check(
    "a device's token moves to the account now signed in on it",
    (await tokensOf(p1)).length === 0 && (await tokensOf(p2)).length === 1
  );

  await asUser(p1, async () => {
    const visible = (await db.query(`select user_id from public.push_tokens`)).rows;
    check(
      "a user cannot read another user's push tokens",
      visible.every((row) => row.user_id === p1)
    );
    const deleted = await db.query(`delete from public.push_tokens where user_id = $1`, [p2]);
    check("a user cannot delete another user's push tokens", deleted.affectedRows === 0);
  });

  await asUser(p1, async () => {
    let rejected = false;
    try {
      await db.query(`savepoint s`);
      await register('ExponentPushToken[ccc]', 'windows');
    } catch {
      rejected = true;
      await db.query(`rollback to savepoint s`);
    }
    check('an unknown platform is rejected', rejected);
  });

  await asUser(null, async () => {
    let rejected = false;
    try {
      await db.query(`savepoint s`);
      await register('ExponentPushToken[ddd]');
    } catch {
      rejected = true;
      await db.query(`rollback to savepoint s`);
    }
    check('registering without signing in is rejected', rejected);
  });

  await asAnon(async () => {
    let denied = false;
    try {
      await db.query(`savepoint s`);
      await register('ExponentPushToken[eee]');
    } catch (err) {
      denied = /permission denied/i.test(String(err.message ?? err));
      await db.query(`rollback to savepoint s`);
    }
    check('the anon role cannot call register_push_token', denied);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
