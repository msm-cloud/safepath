// Request handling for delete-account, kept free of Deno-only APIs so it can
// be tested under Node. index.ts wires in the real Supabase calls.

// The app sends the word the person typed, so a stray call can't delete an
// account.
export const CONFIRMATION_WORD = 'DELETE';

export type DeleteAccountError =
  | 'method_not_allowed'
  | 'invalid_request'
  | 'not_authenticated'
  | 'storage_cleanup_failed'
  | 'data_cleanup_failed'
  | 'auth_delete_failed';

export type Deps = {
  // The user id behind an access token, or null when it isn't a signed-in user.
  getUserId: (accessToken: string) => Promise<string | null>;
  // Removes every object under the user's folder in the avatars bucket.
  removeAvatars: (userId: string) => Promise<void>;
  // delete_account_data: ends active sessions and deletes the user's rows.
  deleteAccountData: (userId: string) => Promise<void>;
  // Resolves when the auth user is gone, including when it already was.
  deleteAuthUser: (userId: string) => Promise<void>;
};

// Each step is safe to repeat, so a failed request can simply be retried.
// Storage goes first: a failure there leaves the account fully usable.
export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method !== 'POST') return failure(405, 'method_not_allowed');

    const token = bearerToken(req.headers);
    if (!token) return failure(401, 'not_authenticated');

    if (!isConfirmed(await req.text())) return failure(400, 'invalid_request');

    let userId: string | null;
    try {
      userId = await deps.getUserId(token);
    } catch (err) {
      console.error('delete-account: token check failed', errorMessage(err));
      return failure(401, 'not_authenticated');
    }
    if (!userId) return failure(401, 'not_authenticated');

    const steps: Array<[DeleteAccountError, (id: string) => Promise<void>]> = [
      ['storage_cleanup_failed', deps.removeAvatars],
      ['data_cleanup_failed', deps.deleteAccountData],
      ['auth_delete_failed', deps.deleteAuthUser],
    ];
    for (const [code, step] of steps) {
      try {
        await step(userId);
      } catch (err) {
        console.error(`delete-account: ${code}`, errorMessage(err));
        return failure(503, code);
      }
    }

    return json(200, { deleted: true });
  };
}

function isConfirmed(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<string, unknown>).confirm === CONFIRMATION_WORD
    );
  } catch {
    return false;
  }
}

function bearerToken(headers: Headers): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(headers.get('Authorization') ?? '');
  return match ? match[1] : null;
}

function failure(status: number, error: DeleteAccountError): Response {
  return json(status, { error });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
