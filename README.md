# SafePath

SafePath is a safety alert app connecting at-risk users (students, women
commuting late) with their guardians.

The repository has two things in it so far: the app scaffolding (mobile +
dashboard, no screens wired to real data) and the database schema (tables +
RLS policies, no application code reading/writing them yet). Auth flow, SOS
logic, and UI are still to come.

## Folder structure

```
safepath/
├── mobile/              # Expo app (React Native + TypeScript, Expo Router)
├── dashboard/            # Next.js 14+ app (TypeScript + Tailwind CSS, App Router)
├── packages/
│   └── shared-types/     # Shared TypeScript types (@safepath/shared-types)
├── supabase/
│   ├── config.toml        # local Supabase CLI project config
│   └── migrations/        # schema + RLS, applied in filename order
├── scripts/
│   ├── gen-types.mjs      # regenerates packages/shared-types/src/database.ts
│   └── check-contrast.ts  # WCAG contrast check for the mobile theme colours
├── docs/
│   ├── ARCHITECTURE.md    # how the mobile theme and UI components fit together
│   └── design/            # exported design boards (reference only)
├── package.json          # root workspace config
├── pnpm-workspace.yaml    # pnpm workspace definition
├── eslint.config.mjs      # shared base ESLint config, extended by both apps
├── .prettierrc.json       # shared Prettier config (auto-discovered by both apps)
└── README.md
```

- **`mobile/`** — Expo (React Native + TypeScript) app using Expo Router.
  Tab shell with placeholder screens: Home, SOS, Contacts, Settings.
  [`lib/supabase.ts`](mobile/lib/supabase.ts) sets up a Supabase client from
  env vars (no calls made yet).
- **`dashboard/`** — Next.js (App Router, TypeScript, Tailwind CSS) app for
  guardians. Placeholder pages: `/login`, `/dashboard`, `/dashboard/[userId]`.
  [`lib/supabase/client.ts`](dashboard/lib/supabase/client.ts) and
  [`lib/supabase/server.ts`](dashboard/lib/supabase/server.ts) follow
  Supabase's official Next.js App Router SSR pattern (no calls made yet, no
  auth flow wired up).
- **`packages/shared-types/`** — TypeScript types shared between both apps as
  `@safepath/shared-types`. [`src/database.ts`](packages/shared-types/src/database.ts)
  is a hand-written stand-in, structurally matching the migrations below,
  for the real output of `supabase gen types typescript`; `pnpm gen:types`
  overwrites it once a real project exists. `Profile`, `Alert`,
  `GuardianLink`, and `EmergencyContact` are re-exported from it under those
  same names so app code never changes when it's regenerated.
- **`supabase/migrations/`** — the database schema: `profiles`,
  `guardian_links`, `emergency_contacts`, `alerts`, `alert_locations`, and
  `push_tokens`, each with Row-Level Security enabled and policies scoped to
  the owning user and their accepted guardians. See the comments in each
  migration file for the reasoning behind each policy. No table is read or
  written by any application code yet.

## Prerequisites

- Node.js 20+
- [pnpm](https://pnpm.io/) 9+ (`corepack enable` will pick up the pinned
  version from `package.json#packageManager`)

## Getting started

Install all workspace dependencies from the repo root:

```bash
pnpm install
```

Copy each app's `.env.example` to a real env file and fill in your Supabase
project values (a Supabase project isn't set up yet — this is just wiring):

```bash
cp mobile/.env.example mobile/.env
cp dashboard/.env.example dashboard/.env.local
```

`EXPO_PUBLIC_SUPPORT_EMAIL` in `mobile/.env` is the address the app shows
when an account has no profile row and can't be fixed from the app. EAS
builds and updates read it from an EAS environment variable of the same
name; without it the message is shown with no address.

`EXPO_PUBLIC_PRIVACY_POLICY_URL` is the public address of the privacy
policy, linked from the sign-up screen and the background location
disclosure. Like the support address, EAS builds need it as an EAS
environment variable; while it is empty both links are left out.

### Run the mobile app (Expo)

```bash
pnpm --filter mobile dev
```

Then press `i` (iOS simulator), `a` (Android emulator), or `w` (web) in the
Expo CLI, or scan the QR code with Expo Go.

### Testing on a device

Before trusting any result from a phone, confirm it is running the code you
just changed:

1. Start Metro with file watching on: `pnpm --filter mobile dev`, never with
   `CI=1` or `CI=true`. In CI mode Metro prints "reloads are disabled" and keeps
   serving the bundle it built at startup, so later edits never reach the
   phone, even after a force-stop and relaunch.
2. Launch the app only after Metro shows `Waiting on http://localhost:8081`;
   an app started earlier stays on the splash screen or loads an old bundle.
3. Check that the phone loaded the current bundle: Metro logs a new
   `Android Bundled ...` line after the launch, and the change is visible.
   When a fix is not visible, confirm it is in the served bundle:

   ```bash
   curl -s "http://localhost:8081/mobile/index.bundle?platform=android&dev=true" | grep -c "<identifier from your change>"
   ```

   If it is missing, restart Metro with `-c` to clear its cache.

### Run the dashboard (Next.js)

```bash
pnpm --filter dashboard dev
```

Opens at [http://localhost:3000](http://localhost:3000).

### Other useful commands

Run from the repo root, across every workspace package:

```bash
pnpm lint          # lint mobile, dashboard, and shared-types
pnpm typecheck      # tsc --noEmit across every package
pnpm format         # format the whole repo with Prettier
pnpm format:check   # check formatting without writing
pnpm check:contrast # WCAG contrast table for every theme colour pair
```

Or scope any script to a single package with `--filter`, e.g.
`pnpm --filter dashboard lint`.

## Database

The schema lives in [`supabase/migrations/`](supabase/migrations/) as
Supabase CLI migrations (`<timestamp>_<name>.sql`, applied in filename
order). The Supabase CLI is a root devDependency, so it's always available
via `pnpm exec supabase` — no global install needed.

```bash
pnpm exec supabase start        # start the local stack (requires Docker)
pnpm exec supabase db reset     # (re)apply every migration to the local db
pnpm exec supabase link         # link this repo to a real Supabase project
pnpm exec supabase db push      # apply migrations to the linked project
```

Before any of that, [`supabase/tests/rls.test.mjs`](supabase/tests/rls.test.mjs)
applies every migration to an in-process Postgres (no Docker needed) and
exercises RLS as distinct authenticated users would actually see it —
useful for catching a policy mistake without a local stack:

```bash
pnpm test:rls
```

Once you have a local or linked project, regenerate the shared TypeScript
types from the real schema:

```bash
pnpm gen:types                              # against the local stack (supabase start)
SUPABASE_PROJECT_ID=<ref> pnpm gen:types    # against a specific remote project
pnpm gen:types -- --linked                  # against the project linked via `supabase link`
```

This overwrites [`packages/shared-types/src/database.ts`](packages/shared-types/src/database.ts)
in place, keeping the same `Profile` / `Alert` / `GuardianLink` /
`EmergencyContact` exports.

### Phone numbers

`profiles.phone` is a sign-in identifier and unique per account. A trigger
stores it through `public.normalize_phone()`
([`20260930163050_normalize_bd_phone.sql`](supabase/migrations/20260930163050_normalize_bd_phone.sql)):
Bangladesh mobile numbers typed as `01…`, `880…`, `+880…` or `00880…` are
stored as `+8801XXXXXXXXX`; other numbers only lose spaces, dashes and
parentheses. Lookups normalize their input the same way, so any of those
forms finds the account. Emergency contact numbers are not normalized.

### CI: migrations

Two GitHub Actions workflows keep `supabase/migrations/` in sync with the
live project. Both need these repo secrets set under
**Settings → Secrets and variables → Actions**:

| Secret                  | Used for                                              |
| ----------------------- | ----------------------------------------------------- |
| `SUPABASE_ACCESS_TOKEN` | authenticating the CLI with the Supabase platform API |
| `SUPABASE_PROJECT_REF`  | which project to link (`supabase link --project-ref`) |
| `SUPABASE_DB_PASSWORD`  | the direct Postgres connection `db push` needs        |

- **[`validate-migrations.yml`](.github/workflows/validate-migrations.yml)**
  — runs on pull requests that touch `supabase/migrations/**`. Links the PR
  branch to the live project and runs `supabase db push --dry-run`: it
  reports whether the new migrations would apply cleanly, without touching
  any database. A safety check before merge, not a deploy.
- **[`deploy-migrations.yml`](.github/workflows/deploy-migrations.yml)** —
  runs on push to `main`, only when `supabase/migrations/**` changed. Links
  to the live project and runs a real `supabase db push`, applying any
  migration not yet on the production database. Fails loudly (a red
  `::error::` annotation, not just a buried CLI log) if the push fails, so a
  broken migration can't merge silently.

### Edge functions

Functions live in [`supabase/functions/`](supabase/functions/). There's no
deploy workflow; each one is deployed by hand after its PR merges.

- **`send-alert-email`** — emails guardians when an alert is raised
  (called by a database trigger). Recipients come from
  `sos_recipient_guardian_ids`, so revoked links are never emailed. Secrets:

  | Secret                | Used for                                                                                                                                                                      |
  | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `RESEND_API_KEY`      | Resend API key; the function returns 500 until it's set                                                                                                                       |
  | `RESEND_FROM_ADDRESS` | sender on a Resend-verified domain, e.g. `SafePath Alerts <alerts@example.com>`. Unset falls back to `onboarding@resend.dev`, which Resend only delivers to the account owner |

  Set the sender with
  `supabase secrets set RESEND_FROM_ADDRESS="SafePath Alerts <alerts@example.com>" --project-ref <project-ref>`.

- **`send-alert-push`** — sends a high-priority push to every registered
  device of each accepted guardian when an alert is raised, through Expo's
  push service. Called by the same trigger as `send-alert-email`, with its
  own `pg_net` request. It only accepts a `service_role` token, skips an
  alert that is already resolved, writes the title in each guardian's
  `preferred_language`, and deletes tokens Expo reports as
  `DeviceNotRegistered`. Deploy with
  `supabase functions deploy send-alert-push --project-ref <project-ref>`
  (JWT verification on). Secrets:

  | Secret              | Used for                                                                          |
  | ------------------- | --------------------------------------------------------------------------------- |
  | `EXPO_ACCESS_TOKEN` | optional; needed only if "Enhanced push security" is enabled for the Expo project |

  Android delivery also needs FCM V1 credentials uploaded to EAS; see
  [Push notifications](#push-notifications-mobile).

- **`auth-identifier`** — phone-number sign-in and password reset that
  never returns the account's email, with per-IP and per-phone rate limits
  (`auth_rate_limit_events`, see
  [`20260929204605_auth_rate_limit.sql`](supabase/migrations/20260929204605_auth_rate_limit.sql)).
  Email sign-in stays a direct `signInWithPassword` call. Deployed with JWT
  verification on, which relies on clients sending the legacy anon key.
  Its `normalizePhone()` must match `public.normalize_phone()` (see
  [Phone numbers](#phone-numbers)); redeploy it whenever that rule changes.
  Secrets, set under **Edge Functions → Secrets** in the Supabase dashboard:

  | Secret                     | Used for                                                                          |
  | -------------------------- | --------------------------------------------------------------------------------- |
  | `AUTH_RATE_LIMIT_SALT`     | HMAC key for the stored phone/IP hashes; the function returns 503 until it's set  |
  | `DASHBOARD_FORWARD_SECRET` | lets the dashboard server pass the end user's IP; same value in the dashboard env |

  Callers pin it to the database's region with the `x-region` header;
  otherwise it runs in the region nearest the caller and every database
  round trip crosses regions. The dashboard reads the region from
  `SUPABASE_FUNCTION_REGION` in `dashboard/.env.local` (and from the hosting
  environment's variables if the dashboard is deployed). The mobile app
  reads `EXPO_PUBLIC_SUPABASE_FUNCTION_REGION` from `mobile/.env` locally
  and from `mobile/eas.json` for EAS builds.

  `public.resolve_login_identifier()` is the older phone lookup, still
  anon-callable because app 1.1.0 uses it for sign-in, reset and the
  sign-up phone check. Later app versions and the dashboard no longer call
  it, so any remaining calls to `/rest/v1/rpc/resolve_login_identifier`
  come from old installs (or scripts); revoke anonymous access once those
  are negligible.

  Its request handling is tested under Node with the Supabase calls faked:

  ```bash
  pnpm test:auth-identifier
  ```

- **`claim-guardian-request`** — the student's side of a guardian invite
  request: claims a guardian's code, or re-opens a request the student
  already claimed, and returns the review details with a 10-minute signed
  avatar URL (the storage path never reaches the app). Roles, expiry and the
  failed-lookup limits are enforced by `claim_guardian_request` and
  `get_claimed_guardian_request`, which only the service role can call (see
  [`20261010120000_guardian_requests.sql`](supabase/migrations/20261010120000_guardian_requests.sql)
  and [Guardian invite requests](docs/ARCHITECTURE.md#guardian-invite-requests)).
  Deployed with JWT verification on; needs no secrets beyond the runtime
  defaults. Tested the same way:

  ```bash
  pnpm test:claim-guardian-request
  ```

- **`delete-account`** — deletes the caller's own account immediately, with
  no grace period (Settings → Delete account in the app). Removes the
  caller's folder in the `avatars` bucket, runs the service-role-only
  `delete_account_data` (see
  [`20261129120000_delete_account.sql`](supabase/migrations/20261129120000_delete_account.sql)
  and [Account deletion](docs/ARCHITECTURE.md#account-deletion)), then
  deletes the auth user. Every step is safe to retry. Deployed with JWT
  verification on; needs no secrets beyond the runtime defaults. Tested the
  same way:

  ```bash
  pnpm test:delete-account
  ```

## Design system (mobile)

Colours, spacing, radius, type and shadows live in
[`mobile/theme/`](mobile/theme/) and are read through `useTheme()`. Base
components (`Text`, `Button`, `Input`, `PasswordInput`, `Card`, `Screen`,
`Banner`, `SegmentedControl`, `IconTile`) live in
[`mobile/components/ui/`](mobile/components/ui/). New and reworked screens
use these instead of inline colours and styles.

- **Fonts**: Sora (headings), Figtree (body) and Hind Siliguri (Bangla), all
  under the SIL Open Font License 1.1, loaded at startup from the
  `@expo-google-fonts/*` packages.
- **Contrast**: after changing a colour, run `pnpm check:contrast`; it fails
  if any text/background pair drops below WCAG AA in either theme.
- **Background photos**: only on welcome, auth (sign-in, sign-up, forgot
  password, reset password) and onboarding. Never on any screen after sign-in,
  including empty states. Each file must be listed in
  [`mobile/assets/backgrounds/CREDITS.md`](mobile/assets/backgrounds/CREDITS.md),
  and `pnpm check:contrast` measures it under its overlay (it uses `sharp`,
  a root dev dependency).
- **Component gallery**: in a development build, open
  `safepath://dev/ui-gallery` to see every component in the current theme and
  language. Other builds redirect away from it.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the details.

## Releases and over-the-air updates (mobile)

`runtimeVersion` follows `version` in `mobile/app.json`, so an OTA update only
reaches builds of the same app version. JS-only changes ship with
`eas update`; anything that adds or upgrades a native module needs a new
`eas build`.

```bash
cd mobile
eas build --platform android --profile preview   # installable APK, channel "preview"
eas update --channel preview --message "..."     # OTA to preview builds
```

The app checks for an update on launch and when it returns to the
foreground, downloads it in the background, and offers "Restart now" /
"Later". The prompt never appears while an SOS, journey or live location
sharing is active. Before an update users will notice, edit
[`mobile/constants/WhatsNew.ts`](mobile/constants/WhatsNew.ts): a new `id`
shows its bullets once per device; an empty `id` shows nothing.

### Android permissions

`android.blockedPermissions` in `mobile/app.json` strips permissions that
the Expo template or a library adds but the app never uses (microphone,
overlay, storage, activity recognition, media-playback foreground service),
so they never reach the Play Store manifest. Check the merged list with
`npx expo config --type introspect` after adding a native module.

Live location sharing and location history need "Allow all the time"
location. Before either asks for it, the app shows an in-app disclosure
(`components/BackgroundLocationDisclosure.tsx`) saying what is collected in
the background and why, as Google Play requires; "Not now" leaves the
feature off.

### Push notifications (mobile)

Guardians register for alert pushes after signing in
(`components/GuardianPushNotifications.tsx`); students are not asked. The
app stores its Expo push token with `register_push_token()`, which keeps one
row per device and moves a device's token to whoever is signed in on it.
Signing out deletes the row. On Android, pushes use the high-importance
`alerts` channel (sound, vibration, lock-screen visible), and tapping one
opens the guardian's Home. Push does not work in Expo Go; use a development
or preview build.

One-time setup for Android delivery:

1. Firebase console → the SafePath Android app (`com.msmcloud.safepath`) →
   download `google-services.json` into `mobile/` (git-ignored).
2. Firebase console → Project settings → Service accounts → generate a new
   private key (JSON). Keep it out of the repo.
3. `cd mobile && eas credentials --platform android` → the build profile →
   Google Service Account → "Manage your Google Service Account Key for
   Push Notifications (FCM V1)" → upload that JSON.
4. Make a new native build (`eas build`); an OTA update cannot add push.

Even when a push is missed, Home refetches alerts every time the app comes
to the foreground and shows any alert resolved in the last hour as a
dismissible banner.

## Tooling

- **pnpm workspaces** link `mobile`, `dashboard`, and `packages/shared-types`
  together, so both apps import shared types as `@safepath/shared-types`.
- **ESLint**: a shared base config lives at the repo root
  ([`eslint.config.mjs`](eslint.config.mjs)) and is extended by
  [`mobile/eslint.config.mjs`](mobile/eslint.config.mjs) (adds
  `eslint-config-expo`) and
  [`dashboard/eslint.config.mjs`](dashboard/eslint.config.mjs) (adds
  `eslint-config-next`).
- **Prettier**: a single [`.prettierrc.json`](.prettierrc.json) at the repo
  root is picked up automatically by both apps (Prettier searches parent
  directories for config).
- **PR checks**: [`.github/workflows/pr-checks.yml`](.github/workflows/pr-checks.yml)
  runs `pnpm lint`, `pnpm typecheck`, `pnpm format:check`, `pnpm test:rls`,
  `pnpm test:auth-identifier` and `pnpm test:mobile` on every pull request.
  It needs no secrets; none of the test suites touch the live project.
- **Mobile unit tests**: plain Node suites (`node:test`) in
  [`mobile/tests/`](mobile/tests/) for logic kept free of React Native
  imports, such as the offline SOS contacts and profile caches. They're
  excluded from the mobile typecheck and run with `pnpm test:mobile`.

## What's intentionally not here yet

- Auth flow (login, session handling, guardian-user linking)
- SOS trigger and alert delivery logic
- Any application code — mobile/dashboard screens or API routes — that
  actually reads or writes `profiles`, `guardian_links`,
  `emergency_contacts`, `alerts`, `alert_locations`, or `push_tokens`
- Any real network calls from either app's Supabase client

These land in follow-up steps.
