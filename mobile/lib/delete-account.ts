import {
  deleteAccountResult,
  DELETE_CONFIRMATION_WORD,
  type DeleteAccountResult,
} from '@/lib/account-deletion';
import { functionRegion } from '@/lib/function-region';
import { supabase } from '@/lib/supabase';

// Asks supabase/functions/delete-account to delete the signed-in account.
// Local teardown happens in AuthProvider.deleteAccount once this succeeds.
export async function requestAccountDeletion(): Promise<DeleteAccountResult> {
  try {
    const { response } = await supabase.functions.invoke('delete-account', {
      body: { confirm: DELETE_CONFIRMATION_WORD },
      region: functionRegion(),
    });
    return deleteAccountResult(response?.status);
  } catch {
    return 'failed';
  }
}
