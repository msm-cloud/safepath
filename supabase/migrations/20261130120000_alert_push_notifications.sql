-- Push notifications for guardians, so an SOS or a missed check-in reaches
-- them while the app is closed.
--
-- 1. push_tokens now stores Expo push tokens (Expo's push service relays
--    to FCM/APNs), with the device platform. The table has had no writer
--    until now, so the earlier FCM-only shape is adjusted in place.
-- 2. register_push_token(): the app's only write path. One physical device
--    has one Expo token, so registering it for a new account removes it
--    from whoever used the device before (RLS alone can't, since that row
--    belongs to someone else). Otherwise a guardian who signed out offline
--    would keep receiving another account's alerts on that phone.
-- 3. notify_guardians_on_alert() also queues send-alert-push. The email
--    request is unchanged; each request has its own exception block so one
--    failing never stops the other or the alert insert.

-- 1. Expo tokens with platform
alter table public.push_tokens alter column token_type set default 'expo';

alter table public.push_tokens
  add column platform text not null default 'android'
  check (platform in ('android', 'ios'));
alter table public.push_tokens alter column platform drop default;

create index push_tokens_token_idx on public.push_tokens (token);

comment on table public.push_tokens is
  'Push delivery targets, one row per (user_id, device_id). token is an Expo push token (token_type = ''expo''). Written through register_push_token(); removed by the client on sign-out and by send-alert-push (service role) when Expo reports the device unregistered.';

-- 2. Registration
create or replace function public.register_push_token(
  p_token text,
  p_platform text,
  p_device_id text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if p_token is null or length(p_token) = 0 or length(p_token) > 512
    or p_device_id is null or length(p_device_id) = 0 or length(p_device_id) > 128
  then
    raise exception 'invalid push token' using errcode = '22023';
  end if;

  if p_platform not in ('android', 'ios') then
    raise exception 'invalid platform' using errcode = '22023';
  end if;

  delete from public.push_tokens
   where token = p_token
     and user_id <> v_user_id;

  insert into public.push_tokens (user_id, token, token_type, platform, device_id, updated_at)
  values (v_user_id, p_token, 'expo', p_platform, p_device_id, now())
  on conflict (user_id, device_id) do update
    set token = excluded.token,
        token_type = excluded.token_type,
        platform = excluded.platform,
        updated_at = now();
end;
$$;

revoke all on function public.register_push_token(text, text, text) from public, anon;
grant execute on function public.register_push_token(text, text, text) to authenticated;

-- 3. Trigger: email (unchanged) + push
create or replace function public.notify_guardians_on_alert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_service_role_key text;
  -- pg_net has no way to ask Postgres its own external HTTPS project URL —
  -- that's platform-level, not stored in the database — so this has to be
  -- hardcoded per project. If this project is ever relinked to a different
  -- Supabase project, update this. (The project ref itself isn't secret;
  -- it's already public in every client request this app makes.)
  v_project_url constant text := 'https://njeqiynkyjftlfhodqce.supabase.co';
begin
  begin
    select decrypted_secret
      into v_service_role_key
      from vault.decrypted_secrets
      where name = 'edge_function_auth'
      limit 1;
  exception
    when others then
      raise warning
        'notify_guardians_on_alert: could not read Vault secret for alert % — %',
        new.id, sqlerrm;
  end;

  if v_service_role_key is null then
    raise warning
      'notify_guardians_on_alert: Vault secret "edge_function_auth" not set — guardians were NOT notified for alert %. See the setup note in supabase/migrations/20260822153852_alert_guardian_notification_trigger.sql.',
      new.id;
    return new;
  end if;

  begin
    perform net.http_post(
      url := v_project_url || '/functions/v1/send-alert-email',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_service_role_key
      ),
      body := jsonb_build_object('alert_id', new.id)
    );
  exception
    when others then
      raise warning
        'notify_guardians_on_alert: failed to queue guardian email for alert % — %',
        new.id, sqlerrm;
  end;

  begin
    perform net.http_post(
      url := v_project_url || '/functions/v1/send-alert-push',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_service_role_key
      ),
      body := jsonb_build_object('alert_id', new.id)
    );
  exception
    when others then
      raise warning
        'notify_guardians_on_alert: failed to queue guardian push for alert % — %',
        new.id, sqlerrm;
  end;

  return new;
end;
$$;

-- create or replace keeps grants, but restate the hardening from
-- 20260929200021_security_db_hardening.sql so it can't silently regress.
revoke execute on function public.notify_guardians_on_alert() from public, anon, authenticated;
