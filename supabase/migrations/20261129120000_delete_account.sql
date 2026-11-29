-- Account deletion, for the delete-account Edge Function.
--
-- delete_account_data(p_user_id) removes every row that belongs to one
-- account in a single transaction. The Edge Function removes the profile
-- photo from storage first and deletes the auth user afterwards.
--
-- Most data already goes with the profile through ON DELETE CASCADE
-- (alerts and their locations, journeys, live sharing sessions and points,
-- location history and retention, emergency contacts, push tokens, the
-- user's own guardian links and the guardian's own requests). Two
-- references are ON DELETE SET NULL and would leave rows behind:
--
--   * guardian_links.guardian_id: a deleted guardian's links would stay
--     with no guardian. They are deleted, so the student keeps their
--     account and loses only the link.
--   * guardian_requests.claimed_by: a request the deleted student claimed
--     would stay 'claimed' with nobody to decide it. It is marked declined,
--     which the guardian sees exactly like an unused code.
--
-- Additive only: no existing table, constraint or policy changes. Only
-- service_role can call the function.

create or replace function public.delete_account_data(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Serialize retries for the same account.
  perform pg_advisory_xact_lock(hashtext('delete_account_data'), hashtext(p_user_id::text));

  if not exists (select 1 from public.profiles where id = p_user_id) then
    return jsonb_build_object('success', true, 'already_deleted', true);
  end if;

  -- enforce_alert_update_permissions only lets the owner end their own
  -- alert, so act as the owner for the rest of this transaction.
  perform set_config('request.jwt.claim.sub', p_user_id::text, true);

  -- End anything still running, so it is closed out before the rows go.
  update public.alerts
     set status = 'resolved'
   where user_id = p_user_id
     and status = 'active';

  update public.journeys
     set status = 'cancelled', resolved_at = now()
   where user_id = p_user_id
     and status = 'active';

  update public.live_sharing_sessions
     set is_active = false
   where user_id = p_user_id
     and is_active;

  update public.guardian_requests
     set status = 'declined', decided_at = now()
   where claimed_by = p_user_id
     and status = 'claimed';

  delete from public.guardian_links
   where guardian_id = p_user_id;

  delete from public.profiles
   where id = p_user_id;

  return jsonb_build_object('success', true, 'already_deleted', false);
end;
$$;

comment on function public.delete_account_data(uuid) is
  'Deletes every row belonging to one account. Called only by the delete-account Edge Function, which also removes the profile photo and the auth user.';

revoke all on function public.delete_account_data(uuid) from public, anon, authenticated;
grant execute on function public.delete_account_data(uuid) to service_role;
