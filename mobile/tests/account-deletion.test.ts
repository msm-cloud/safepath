// Tests for the account deletion helpers (typed confirmation, response
// mapping, which stored keys are cleared and the welcome-screen notice).
// Run with `pnpm test:mobile`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  clearAccountDeletedNotice,
  deleteAccountResult,
  isAccountDeletedNoticePending,
  isDeleteConfirmation,
  keysToClearAfterDeletion,
  markAccountDeleted,
} from '../lib/account-deletion.ts';

describe('isDeleteConfirmation', () => {
  it('accepts the Latin word DELETE', () => {
    assert.equal(isDeleteConfirmation('DELETE'), true);
  });

  it('ignores surrounding spaces from the keyboard', () => {
    assert.equal(isDeleteConfirmation('  DELETE '), true);
  });

  it('rejects anything else', () => {
    for (const input of ['', 'delete', 'Delete', 'DELET', 'DELETE ME', 'মুছুন', 'D E L E T E']) {
      assert.equal(isDeleteConfirmation(input), false, input);
    }
  });
});

describe('deleteAccountResult', () => {
  it('maps 200 to deleted', () => {
    assert.equal(deleteAccountResult(200), 'deleted');
  });

  it('maps 401 to session_expired', () => {
    assert.equal(deleteAccountResult(401), 'session_expired');
  });

  it('maps every other status, or none, to failed', () => {
    for (const status of [undefined, 400, 404, 500, 503]) {
      assert.equal(deleteAccountResult(status), 'failed', String(status));
    }
  });
});

describe('keysToClearAfterDeletion', () => {
  it('clears everything except the device keys', () => {
    const keys = [
      'sb-project-auth-token',
      'profile-role:user-1',
      'safepath.liveSharing.sessionId',
      'safepath:whatsNew:lastSeenId',
    ];
    assert.deepEqual(keysToClearAfterDeletion(keys, ['safepath:whatsNew:lastSeenId']), [
      'sb-project-auth-token',
      'profile-role:user-1',
      'safepath.liveSharing.sessionId',
    ]);
  });

  it('returns nothing for an empty store', () => {
    assert.deepEqual(keysToClearAfterDeletion([], ['safepath:whatsNew:lastSeenId']), []);
  });
});

describe('account deleted notice', () => {
  it('is pending only between marking and clearing', () => {
    assert.equal(isAccountDeletedNoticePending(), false);
    markAccountDeleted();
    assert.equal(isAccountDeletedNoticePending(), true);
    assert.equal(isAccountDeletedNoticePending(), true);
    clearAccountDeletedNotice();
    assert.equal(isAccountDeletedNoticePending(), false);
  });
});
