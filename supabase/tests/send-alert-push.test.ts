// Tests for the send-alert-push edge function's request handling. Supabase
// and Expo calls are replaced with in-memory fakes. Run with
// `pnpm test:send-alert-push`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildMessage,
  createHandler,
  EXPO_BATCH_SIZE,
  jwtRole,
  type AlertRecord,
  type Deps,
  type PushMessage,
  type PushTicket,
} from '../functions/send-alert-push/handler.ts';

const SERVICE_TOKEN = 'service-token';
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';
const GUARDIAN_ID = '22222222-2222-4222-8222-222222222222';

const ACTIVE_SOS: AlertRecord = {
  id: 'alert-1',
  user_id: STUDENT_ID,
  status: 'active',
  trigger_type: 'manual',
};

function setup(overrides: Partial<Deps> = {}) {
  const sent: PushMessage[][] = [];
  const removed: string[][] = [];
  const deps: Deps = {
    isAuthorized: (token) => token === SERVICE_TOKEN,
    loadAlert: async (id) => (id === ACTIVE_SOS.id ? ACTIVE_SOS : null),
    loadSenderName: async () => 'Rina',
    recipientIds: async () => [GUARDIAN_ID],
    loadTargets: async () => [{ token: 'ExponentPushToken[g1]', language: 'en' }],
    sendPush: async (messages) => {
      sent.push(messages);
      return messages.map((): PushTicket => ({ status: 'ok' }));
    },
    removeTokens: async (tokens) => {
      removed.push(tokens);
    },
    ...overrides,
  };
  return { handler: createHandler(deps), sent, removed };
}

function post(body: unknown, token: string | null = SERVICE_TOKEN): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request('http://localhost/send-alert-push', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function fakeJwt(payload: object): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode(payload)}.signature`;
}

describe('send-alert-push handler', () => {
  it('rejects callers that are not the service role', async () => {
    const { handler, sent } = setup();
    assert.equal((await handler(post({ alert_id: 'alert-1' }, null))).status, 401);
    assert.equal((await handler(post({ alert_id: 'alert-1' }, 'user-token'))).status, 401);
    assert.equal(sent.length, 0);
  });

  it('rejects a bad body', async () => {
    const { handler } = setup();
    assert.equal((await handler(post('{nope'))).status, 400);
    assert.equal((await handler(post({}))).status, 400);
  });

  it('returns 404 for an unknown alert', async () => {
    const { handler } = setup();
    assert.equal((await handler(post({ alert_id: 'missing' }))).status, 404);
  });

  it('sends a high-priority push on the alerts channel to each guardian device', async () => {
    const { handler, sent } = setup();
    const res = await handler(post({ alert_id: 'alert-1' }));
    assert.equal(res.status, 200);
    assert.deepEqual(await bodyOf(res), {
      success: true,
      alert_id: 'alert-1',
      sent: 1,
      failed: 0,
    });
    assert.equal(sent.length, 1);
    const [message] = sent[0];
    assert.equal(message.to, 'ExponentPushToken[g1]');
    assert.equal(message.priority, 'high');
    assert.equal(message.channelId, 'alerts');
    assert.equal(message.title, 'Rina needs help');
    assert.deepEqual(message.data, { type: 'alert', alertId: 'alert-1' });
  });

  it('skips an alert that was already resolved', async () => {
    const { handler, sent } = setup({
      loadAlert: async () => ({ ...ACTIVE_SOS, status: 'resolved' }),
    });
    const res = await handler(post({ alert_id: 'alert-1' }));
    assert.equal(res.status, 200);
    assert.equal((await bodyOf(res)).skipped, 'not_active');
    assert.equal(sent.length, 0);
  });

  it('sends nothing when no guardian has a device registered', async () => {
    const { handler, sent } = setup({ loadTargets: async () => [] });
    const res = await handler(post({ alert_id: 'alert-1' }));
    assert.equal((await bodyOf(res)).sent, 0);
    assert.equal(sent.length, 0);
  });

  it('batches by Expo limit and removes unregistered devices', async () => {
    const targets = Array.from({ length: EXPO_BATCH_SIZE + 1 }, (_, i) => ({
      token: `ExponentPushToken[${i}]`,
      language: 'bn' as const,
    }));
    const { handler, sent, removed } = setup({
      loadTargets: async () => targets,
      sendPush: async (messages) => {
        sent.push(messages);
        return messages.map((m): PushTicket =>
          m.to === 'ExponentPushToken[3]'
            ? { status: 'error', details: { error: 'DeviceNotRegistered' } }
            : { status: 'ok' }
        );
      },
    });
    const body = await bodyOf(await handler(post({ alert_id: 'alert-1' })));
    assert.deepEqual(
      sent.map((batch) => batch.length),
      [EXPO_BATCH_SIZE, 1]
    );
    assert.equal(body.sent, EXPO_BATCH_SIZE);
    assert.equal(body.failed, 1);
    assert.deepEqual(removed, [['ExponentPushToken[3]']]);
  });

  it('counts a failed Expo request as failed, not a crash', async () => {
    const { handler } = setup({
      sendPush: async () => {
        throw new Error('network down');
      },
    });
    const res = await handler(post({ alert_id: 'alert-1' }));
    assert.equal(res.status, 200);
    assert.equal((await bodyOf(res)).failed, 1);
  });
});

describe('buildMessage', () => {
  it('uses the guardian language and the alert kind', () => {
    const message = buildMessage({ ...ACTIVE_SOS, trigger_type: 'journey_overdue' }, 'Rina', {
      token: 't',
      language: 'bn',
    });
    assert.equal(message.title, 'Rina চেক-ইন মিস করেছেন');
  });

  it('falls back to a generic name', () => {
    const message = buildMessage(ACTIVE_SOS, '  ', { token: 't', language: 'en' });
    assert.equal(message.title, 'Someone needs help');
  });
});

describe('jwtRole', () => {
  it('reads the role claim', () => {
    assert.equal(jwtRole(fakeJwt({ role: 'service_role' })), 'service_role');
    assert.equal(jwtRole(fakeJwt({ role: 'anon' })), 'anon');
  });

  it('returns null for anything that is not a JWT', () => {
    assert.equal(jwtRole('sb_secret_abc'), null);
    assert.equal(jwtRole('a.!!!.c'), null);
    assert.equal(jwtRole(fakeJwt({})), null);
  });
});
