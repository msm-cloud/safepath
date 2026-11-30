// Tests for the delete-account edge function's request handling. Supabase
// calls are replaced with in-memory fakes. Run with `pnpm test:delete-account`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createHandler, type Deps } from '../functions/delete-account/handler.ts';

const USER_TOKEN = 'user-access-token';
const USER_ID = '11111111-1111-4111-8111-111111111111';

function setup(overrides: Partial<Deps> = {}) {
  const calls: Array<[string, string]> = [];
  const record =
    (name: string) =>
    async (userId: string): Promise<void> => {
      calls.push([name, userId]);
    };
  const deps: Deps = {
    getUserId: async (token) => (token === USER_TOKEN ? USER_ID : null),
    removeAvatars: record('removeAvatars'),
    deleteAccountData: record('deleteAccountData'),
    deleteAuthUser: record('deleteAuthUser'),
    ...overrides,
  };
  return { handler: createHandler(deps), calls };
}

function post(body: unknown, token: string | null = USER_TOKEN): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request('http://localhost/delete-account', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function errorOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

describe('delete-account', () => {
  it('runs storage, data and auth deletion in order for the caller', async () => {
    const { handler, calls } = setup();
    const res = await handler(post({ confirm: 'DELETE' }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { deleted: true });
    assert.deepEqual(calls, [
      ['removeAvatars', USER_ID],
      ['deleteAccountData', USER_ID],
      ['deleteAuthUser', USER_ID],
    ]);
  });

  it('ignores any user id in the body', async () => {
    const { handler, calls } = setup();
    const res = await handler(
      post({ confirm: 'DELETE', userId: '99999999-9999-4999-8999-999999999999' })
    );
    assert.equal(res.status, 200);
    assert.ok(calls.every(([, id]) => id === USER_ID));
  });

  it('rejects other methods', async () => {
    const { handler, calls } = setup();
    const res = await handler(new Request('http://localhost/delete-account'));
    assert.equal(res.status, 405);
    assert.equal(calls.length, 0);
  });

  it('rejects a missing or unknown token', async () => {
    for (const token of [null, 'anon-key']) {
      const { handler, calls } = setup();
      const res = await handler(post({ confirm: 'DELETE' }, token));
      assert.equal(res.status, 401);
      assert.equal(await errorOf(res), 'not_authenticated');
      assert.equal(calls.length, 0);
    }
  });

  it('treats a failing token check as not authenticated', async () => {
    const { handler } = setup({
      getUserId: async () => {
        throw new Error('auth down');
      },
    });
    const res = await handler(post({ confirm: 'DELETE' }));
    assert.equal(res.status, 401);
  });

  it('requires the exact confirmation word', async () => {
    for (const body of [{}, { confirm: 'delete' }, { confirm: ' DELETE' }, 'not json', null]) {
      const { handler, calls } = setup();
      const res = await handler(post(body));
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(await errorOf(res), 'invalid_request');
      assert.equal(calls.length, 0);
    }
  });

  it('stops at the first failing step with its error code', async () => {
    const cases: Array<[keyof Deps, string, number]> = [
      ['removeAvatars', 'storage_cleanup_failed', 0],
      ['deleteAccountData', 'data_cleanup_failed', 1],
      ['deleteAuthUser', 'auth_delete_failed', 2],
    ];
    for (const [step, code, before] of cases) {
      const { handler, calls } = setup({
        [step]: async () => {
          throw new Error('boom');
        },
      });
      const res = await handler(post({ confirm: 'DELETE' }));
      assert.equal(res.status, 503);
      assert.equal(await errorOf(res), code);
      assert.equal(calls.length, before);
    }
  });

  it('succeeds again on a retry', async () => {
    const { handler } = setup();
    assert.equal((await handler(post({ confirm: 'DELETE' }))).status, 200);
    assert.equal((await handler(post({ confirm: 'DELETE' }))).status, 200);
  });
});
