// Request handling for send-alert-push, kept free of Deno-only APIs so it can
// be tested under Node. index.ts wires in the real Supabase and Expo calls.

export type Language = 'bn' | 'en';

export type AlertRecord = {
  id: string;
  user_id: string;
  status: string;
  trigger_type: string;
};

export type PushTarget = {
  token: string;
  language: Language;
};

// One message as Expo's push API takes it.
export type PushMessage = {
  to: string;
  title: string;
  body: string;
  data: { type: 'alert'; alertId: string };
  priority: 'high';
  channelId: string;
  sound: 'default';
  // An alert an hour late is no longer useful as a push; Home shows it.
  ttl: number;
};

// Per message, in request order, as Expo's push API returns them.
export type PushTicket =
  { status: 'ok' } | { status: 'error'; message?: string; details?: { error?: string } };

export type Deps = {
  // Whether a bearer token may call this function: only the alert trigger.
  isAuthorized: (token: string) => boolean;
  loadAlert: (alertId: string) => Promise<AlertRecord | null>;
  loadSenderName: (userId: string) => Promise<string | null>;
  // Accepted guardians only; shared with send-alert-email.
  recipientIds: (userId: string) => Promise<string[]>;
  loadTargets: (guardianIds: string[]) => Promise<PushTarget[]>;
  sendPush: (messages: PushMessage[]) => Promise<PushTicket[]>;
  removeTokens: (tokens: string[]) => Promise<void>;
};

export const ALERT_CHANNEL_ID = 'alerts';
// Expo accepts at most 100 messages per request.
export const EXPO_BATCH_SIZE = 100;
const TTL_SECONDS = 60 * 60;

const COPY: Record<Language, Record<'sos' | 'missedCheckin', { title: string; body: string }>> = {
  en: {
    sos: {
      title: '{name} needs help',
      body: 'SOS alert. Open SafePath to see where they are.',
    },
    missedCheckin: {
      title: '{name} missed a check-in',
      body: 'Their journey is overdue. Open SafePath to see their last location.',
    },
  },
  bn: {
    sos: {
      title: '{name}-এর সাহায্য দরকার',
      body: 'SOS অ্যালার্ট। কোথায় আছেন দেখতে SafePath খুলুন।',
    },
    missedCheckin: {
      title: '{name} চেক-ইন মিস করেছেন',
      body: 'যাত্রার নির্ধারিত সময় পেরিয়ে গেছে। শেষ অবস্থান দেখতে SafePath খুলুন।',
    },
  },
};

const FALLBACK_NAME: Record<Language, string> = { en: 'Someone', bn: 'কেউ একজন' };

export function buildMessage(
  alert: AlertRecord,
  senderName: string | null,
  target: PushTarget
): PushMessage {
  const kind = alert.trigger_type === 'journey_overdue' ? 'missedCheckin' : 'sos';
  const copy = COPY[target.language][kind];
  const name = senderName?.trim() || FALLBACK_NAME[target.language];
  return {
    to: target.token,
    title: copy.title.replace('{name}', name),
    body: copy.body,
    data: { type: 'alert', alertId: alert.id },
    priority: 'high',
    channelId: ALERT_CHANNEL_ID,
    sound: 'default',
    ttl: TTL_SECONDS,
  };
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method !== 'POST') return json(405, { success: false, error: 'method_not_allowed' });

    const token = bearerToken(req.headers);
    if (!token || !deps.isAuthorized(token)) {
      return json(401, { success: false, error: 'not_authorized' });
    }

    let alertId: unknown;
    try {
      alertId = ((await req.json()) as { alert_id?: unknown }).alert_id;
    } catch {
      return json(400, { success: false, error: 'invalid_json_body' });
    }
    if (typeof alertId !== 'string' || alertId.length === 0) {
      return json(400, { success: false, error: 'missing_alert_id' });
    }

    try {
      const alert = await deps.loadAlert(alertId);
      if (!alert) return json(404, { success: false, error: 'alert_not_found' });
      // Resolved before the request ran: nobody needs waking up for it.
      if (alert.status !== 'active') {
        return json(200, { success: true, alert_id: alert.id, sent: 0, skipped: 'not_active' });
      }

      const guardianIds = await deps.recipientIds(alert.user_id);
      const targets = guardianIds.length > 0 ? await deps.loadTargets(guardianIds) : [];
      if (targets.length === 0) {
        return json(200, { success: true, alert_id: alert.id, sent: 0, failed: 0 });
      }

      const senderName = await deps.loadSenderName(alert.user_id);
      const messages = targets.map((target) => buildMessage(alert, senderName, target));

      let sent = 0;
      let failed = 0;
      const unregistered: string[] = [];
      for (let i = 0; i < messages.length; i += EXPO_BATCH_SIZE) {
        const batch = messages.slice(i, i + EXPO_BATCH_SIZE);
        let tickets: PushTicket[];
        try {
          tickets = await deps.sendPush(batch);
        } catch (err) {
          console.error('send-alert-push: push request failed', errorMessage(err));
          failed += batch.length;
          continue;
        }
        batch.forEach((message, index) => {
          const ticket = tickets[index];
          if (ticket?.status === 'ok') {
            sent++;
            return;
          }
          failed++;
          if (ticket?.details?.error === 'DeviceNotRegistered') unregistered.push(message.to);
        });
      }

      if (unregistered.length > 0) {
        try {
          await deps.removeTokens(unregistered);
        } catch (err) {
          console.error('send-alert-push: token cleanup failed', errorMessage(err));
        }
      }

      return json(200, { success: true, alert_id: alert.id, sent, failed });
    } catch (err) {
      console.error('send-alert-push: lookup failed', errorMessage(err));
      return json(500, { success: false, error: 'lookup_failed' });
    }
  };
}

// The role claim of a JWT the gateway has already verified. Not a
// signature check on its own: deploy with JWT verification on.
export function jwtRole(token: string): string | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))) as {
      role?: unknown;
    };
    return typeof decoded.role === 'string' ? decoded.role : null;
  } catch {
    return null;
  }
}

function bearerToken(headers: Headers): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(headers.get('Authorization') ?? '');
  return match ? match[1].trim() : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
