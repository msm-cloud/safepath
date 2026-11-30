// Pure pieces of account deletion, kept free of React Native imports so
// they can be tested under plain Node. The request itself is in
// lib/delete-account.ts and the teardown in lib/auth-context.tsx.

// The keyword stays the Latin word in both languages; the server checks it
// too (supabase/functions/delete-account).
export const DELETE_CONFIRMATION_WORD = 'DELETE';

export type DeleteAccountResult = 'deleted' | 'session_expired' | 'failed';

export function isDeleteConfirmation(input: string): boolean {
  return input.trim() === DELETE_CONFIRMATION_WORD;
}

// Maps the delete-account function's HTTP status. Anything but a 200 leaves
// the account as it was, or partly cleaned up and safe to retry.
export function deleteAccountResult(status: number | undefined): DeleteAccountResult {
  if (status === 200) return 'deleted';
  if (status === 401) return 'session_expired';
  return 'failed';
}

// Everything the app stored on this device belonged to the deleted account,
// except state that describes the install itself.
export function keysToClearAfterDeletion(
  keys: readonly string[],
  deviceKeys: readonly string[]
): string[] {
  return keys.filter((key) => !deviceKeys.includes(key));
}

// Set right before signing out so the welcome screen can say the account
// is gone. In memory only: it is read once, on the next welcome screen.
let deletedNoticePending = false;

export function markAccountDeleted(): void {
  deletedNoticePending = true;
}

export function isAccountDeletedNoticePending(): boolean {
  return deletedNoticePending;
}

export function clearAccountDeletedNotice(): void {
  deletedNoticePending = false;
}
