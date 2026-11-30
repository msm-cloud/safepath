// send-alert-push — Edge Function
//
// Triggered by the alerts_notify_guardians_on_insert trigger (see
// supabase/migrations/20261130120000_alert_push_notifications.sql) next to
// send-alert-email, for every new SOS or missed check-in. Sends a
// high-priority push through Expo's push service to every device of each
// accepted guardian, in that guardian's language.
//
//   POST { alert_id }
//     200 { success: true, sent, failed }
//     401 { error: 'not_authorized' }     caller is not the service role
//     404 { error: 'alert_not_found' }
//
// Deploy with: supabase functions deploy send-alert-push
// (JWT verification on; the handler then requires the service_role claim.)
//
// Env vars used:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — provided by the Edge
//     Function runtime.
//   EXPO_ACCESS_TOKEN — optional; only needed if "enhanced push security"
//     is turned on for the Expo project.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

import {
  createHandler,
  jwtRole,
  type AlertRecord,
  type Language,
  type PushMessage,
  type PushTarget,
  type PushTicket,
} from './handler.ts';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const EXPO_ACCESS_TOKEN = Deno.env.get('EXPO_ACCESS_TOKEN')?.trim();

// Bypasses RLS: tokens and recipients are never readable by clients.
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function loadAlert(alertId: string): Promise<AlertRecord | null> {
  const { data, error } = await admin
    .from('alerts')
    .select('id, user_id, status, trigger_type')
    .eq('id', alertId)
    .maybeSingle();
  if (error) throw new Error(`alert lookup failed: ${error.code ?? 'unknown'}`);
  return (data as AlertRecord | null) ?? null;
}

async function loadSenderName(userId: string): Promise<string | null> {
  const { data } = await admin.from('profiles').select('full_name').eq('id', userId).maybeSingle();
  return (data as { full_name: string } | null)?.full_name ?? null;
}

async function recipientIds(userId: string): Promise<string[]> {
  const { data, error } = await admin.rpc('sos_recipient_guardian_ids', { p_user_id: userId });
  if (error) throw new Error(`recipient lookup failed: ${error.code ?? 'unknown'}`);
  return (data ?? []) as string[];
}

async function loadTargets(guardianIds: string[]): Promise<PushTarget[]> {
  const [{ data: tokens, error: tokenError }, { data: profiles, error: profileError }] =
    await Promise.all([
      admin
        .from('push_tokens')
        .select('user_id, token')
        .eq('token_type', 'expo')
        .in('user_id', guardianIds),
      admin.from('profiles').select('id, preferred_language').in('id', guardianIds),
    ]);
  if (tokenError) throw new Error(`token lookup failed: ${tokenError.code ?? 'unknown'}`);
  if (profileError) throw new Error(`language lookup failed: ${profileError.code ?? 'unknown'}`);

  const languageOf = new Map<string, Language>(
    ((profiles ?? []) as { id: string; preferred_language: Language }[]).map((p) => [
      p.id,
      p.preferred_language,
    ])
  );
  return ((tokens ?? []) as { user_id: string; token: string }[]).map((row) => ({
    token: row.token,
    language: languageOf.get(row.user_id) ?? 'bn',
  }));
}

async function sendPush(messages: PushMessage[]): Promise<PushTicket[]> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${EXPO_ACCESS_TOKEN}`;

  const response = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(messages),
  });
  if (!response.ok) {
    throw new Error(`Expo push API returned ${response.status}: ${await response.text()}`);
  }
  const body = (await response.json()) as { data?: PushTicket[] };
  return body.data ?? [];
}

async function removeTokens(tokens: string[]): Promise<void> {
  const { error } = await admin.from('push_tokens').delete().in('token', tokens);
  if (error) throw new Error(`token delete failed: ${error.code ?? 'unknown'}`);
}

Deno.serve(
  createHandler({
    isAuthorized: (token) => jwtRole(token) === 'service_role',
    loadAlert,
    loadSenderName,
    recipientIds,
    loadTargets,
    sendPush,
    removeTokens,
  })
);
