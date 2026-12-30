# Flokey — self-hosted client content suite

Replaces the Google Apps Script + Google Sheet version. It runs as a Node.js app on cPanel at **https://app.arjunkarki1.com.np**.

| Piece | Before | Now |
|---|---|---|
| Frontend | `Index.html` served by Apps Script | React app in `web/`, built into `public/app` |
| Backend | `Code.gs` → `google.script.run.api()` | `server.js` + `lib/handlers.js` → `POST /api/rpc` |
| Startup file for cPanel | — | `app.cjs` |
| Database | Google Sheet tabs | Supabase Postgres (`supabase/schema.sql`) |
| Media and invoice PDFs | Google Drive | Supabase Storage (`assets` bucket). Old Drive files keep working. |
| Email | `MailApp` | A cPanel mailbox over SMTP (nodemailer); Resend also supported |
| Invoice PDF | Drive HTML→PDF conversion | `pdf-lib` (`lib/pdf.js`) |

**Access:**
- **Team:** email and password sign-in with Admin, Account Manager or Designer roles.
- **Clients:** "anyone with the link" portal URLs (`/?t=<64-char token>`), which you can create, rotate or turn off per client.

## Pages

- `/`: landing page (`public/landing.html`) with an animated hero and a light/dark toggle. **Get started** goes to `/app`.
- `/app`: the React app (`public/app`, built from `web/`): team sign-in, workspace, and client portals (`/app?t=<token>`). If `public/app` is missing, the old `public/index.html` is served instead.
- Old portal links (`/?t=<token>`) redirect to `/app?t=<token>`.

## Update 8: MCP server for AI tools (run `supabase/008_api_keys.sql` once)

Claude, ChatGPT, Cursor and other AI tools can read and update a workspace through the MCP server at **`/mcp`** (`lib/mcp.js`).

- **Access keys:** each person creates their own in **Settings → AI access**. A key acts as that person, with their role:
  - a Designer's AI can't see invoices;
  - a guest's AI only sees their projects;
  - every agency's data stays separate.
- **Storage:** keys are stored only as a hash and shown once. They can be revoked any time, and Settings shows when each was last used.
- **Where keys work:** only at `/mcp`. They're ignored by `/api/rpc`, can't create other keys, and can't change passwords or the team.
- **Connecting:**
  - **Bearer header**, for Claude Code, Cursor and similar tools: `Authorization: Bearer flk_…`.
  - **URL-style key**, for tools that only take a URL (Claude and ChatGPT custom connectors): `POST /mcp/flk_…`.
- **Transport:** Streamable HTTP in stateless JSON mode. There's no event stream and no OAuth, and `/.well-known/*` returns 404.
- **19 tools:**

  | Area | Tools |
  |---|---|
  | Overview | `get_overview` |
  | Clients | `list_clients`, `create_client` |
  | Posts | `list_posts`, `get_post`, `create_post`, `update_post`, `delete_post`, `add_comment` |
  | Invoices | `list_invoices`, `create_invoice`, `set_invoice_status`, `send_invoice` |
  | Projects and time | `list_projects`, `list_tasks`, `create_task`, `update_task`, `log_time` |
  | Team | `list_team` |

  Every tool goes through `dispatch()`, so permissions, plan limits and live updates match the app. Delete is marked destructive and sending an invoice is marked open-world, so AI clients ask before using them.
- **No new npm packages:** the protocol is implemented in `lib/mcp.js`. It was tested with the official `@modelcontextprotocol/sdk` client: 56 checks, covering every tool, roles, agency separation, and revoked and invalid keys.

## Update 9: social posting (run `supabase/009_social_posting.sql` once)

Approved posts can go out automatically to **Facebook Pages, Instagram and YouTube**, at the post's date and time or straight away. There is no fee: Flokey talks to each platform directly.

- **Settings → Social accounts:** connect accounts, then choose the client each one belongs to (Admins and Account Managers).
- **Publishing panel** in the post editor: tick accounts, then **Schedule** or **Post now**. Shows Waiting, Sending, Posted (with a link), Failed (with the reason and **Try again**) or On hold.
- **Safety:** only Approved posts can be scheduled. If the copy or media changes afterwards, the post is put on hold until someone schedules it again. Moving the post to another day moves the send time. Clients and project guests can't publish.
- **TikTok, LinkedIn and X** are posted by hand: the panel has the caption, the files and a link to the upload page. TikTok doesn't approve apps made for accounts you manage yourself, and X charges per post.
- Files can be up to 50 MB (Supabase's free limit). Instagram images are turned into JPG automatically. Files added from a Google Drive link must be uploaded to Final design first.
- A failed send emails the agency address from Settings.

### Social posting setup

Menu names at Meta and Google change now and then; look for the closest match.

**1. Secret and scheduler**
1. In cPanel → Setup Node.js App → Environment variables, add `SOCIAL_SECRET`: a long random text of at least 24 characters. Keep a copy. If it changes, every account has to be connected again.
2. Save, restart, then open Flokey → Settings → Social accounts and copy the **Scheduler** command.
3. cPanel → **Cron Jobs** → Common Settings: *Once Per Five Minutes* → paste the command → **Add New Cron Job**.

**2. Facebook and Instagram**
1. Each Instagram account must be a Business or Creator account linked to its Facebook Page, and you need full access to the Page.
2. https://developers.facebook.com → **My Apps** → **Create app**. Choose the use cases for managing a Page and for managing Instagram messages and content, using Facebook Login.
3. Make sure these permissions are added: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish`, `business_management`.
4. Facebook Login → Settings → **Valid OAuth Redirect URIs**: `https://app.arjunkarki1.com.np/api/social/callback`
5. App settings → Basic: copy the App ID and App secret into cPanel as `META_APP_ID` and `META_APP_SECRET`. Restart. If Meta set the app up with *Facebook Login for Business*, also create a configuration with the permissions above and add its ID as `META_LOGIN_CONFIG_ID`.
6. Switch the app to **Live**. While it is in Development mode, posts are only visible to people with a role on the app. Meta may ask for a privacy policy address first.

This covers accounts you own or manage. For other agencies to connect theirs, Meta requires App Review and Business Verification; the Connect buttons stay hidden for them until `SOCIAL_FOR_ALL=true`.

**3. YouTube**
1. https://console.cloud.google.com → your project → APIs & Services → Library → enable **YouTube Data API v3**.
2. OAuth consent screen: publish the app (**In production**). In Testing, Google ends the connection after 7 days.
3. Credentials → OAuth client ID → Web application (the one used for Google sign-in works too) → **Authorised redirect URIs**: `https://app.arjunkarki1.com.np/api/social/callback`
4. Copy the client ID and secret into cPanel as `YOUTUBE_CLIENT_ID` and `YOUTUBE_CLIENT_SECRET`. Restart.
5. When connecting, Google may warn that the app isn't verified. It is your own app: Advanced → continue.

To test without posting anything: `node dev/social-test.mjs`, or `node dev/preview.mjs` for the screens.

## Update 7: projects as their own workspaces (run `supabase/007_project_workspaces.sql` once)

- **Tabs on every project:** Tasks (board, calendar or table), Content (the posts of the project's clients, as calendar, board or table), Clients, Invoices and People. Time appears when time tracking is on.
- **Clients inside a project:** add clients and sub-clients from the project's Clients tab. They stay out of your sidebar until you click **Move to my clients**. After moving, they are in both places, so people in the project keep access.
- **Project guests:** People tab → **Invite someone**. They get an email with a one-time link (valid 7 days) to set a password, or they can use Google sign-in with the same email. Guests see only the projects they're in, and only those projects' clients, posts, tasks and people. They can add and move tasks and posts, comment and upload. They never see your other clients, invoices, budgets, share links or settings, and the server enforces this. Guests don't use a team seat.
- **Project invoices** are kept apart from client invoices, numbered `PRJ-yyyy-nnn` and billed to one of the project's clients. **Invoice hours** on a project adds one line per task.
- A project no longer needs a client from your main list. Deleting a project moves its own clients to your main list.

## Design

The app and homepage use an Apple-style look: the system font (San Francisco on Apple devices, Inter elsewhere), frosted top bars, soft shadows instead of borders, large rounded corners and Apple's blue and grays. Light and dark themes follow the device unless changed with the theme button. All colours are tokens at the top of `web/src/styles.css`.

## Update 6: projects, tasks and time (run `supabase/006_projects_time.sql` once)

- **Projects** (sidebar → Projects): a piece of work for a client or sub-client, with a status, dates, a lead and a budget (budget visible to Admins and Account Managers only).
- **Tasks** on each project's board (To do, In progress, Review, Done). Drag to move, assign people, add due dates and hour estimates.
- **Time tracking is off by default.** Switch it on per client in **Client settings → Time tracking**. Only then do that client's projects show a timer and **Log time** (`1:30`, `1.5` or `90m`), and the **Time** page appears in the sidebar once any client uses it.
- **Time page:** a weekly timesheet for you or anyone on the team.
- **Invoice hours:** turns billable, not-yet-invoiced hours for a main client and its sub-clients into a draft invoice, with one line per project. Those hours are then locked; deleting the invoice unlocks them.
- **Overview** shows *My tasks* and projects due in the next two weeks; client pages list their open projects.

## Update 5: other agencies can sign up (run `supabase/005_workspaces.sql` once)

- **Workspaces:** each agency that signs up gets its own private workspace. Your existing data becomes the first one (`ws_main`) on the unlimited `owner` plan. The server limits every database read and write to the signed-in agency's workspace (`lib/db.js`).
- **Sign-up:** `/app#/signup`, with email and password (confirmed with an emailed code) or **Sign in with Google** (needs `GOOGLE_CLIENT_ID`).
- **Free trial and plans:** new workspaces get a 14-day trial with Growth limits. Plans, prices and limits live in `lib/plans.js`, which feeds the homepage pricing, Settings → Plan, and the limits.
- **When a trial ends**, the workspace becomes read-only (sign-in and viewing still work, nothing is deleted) until a plan is set.
- **Payments are not built yet.** Admins click **Request plan**, which emails `PLATFORM_EMAIL`. To activate a plan: Supabase → **Table Editor** → `workspaces` → set `plan` to `starter`, `growth` or `agency` (or `owner` for unlimited, `paused` to freeze).
- One email address can belong to one workspace.

### Google sign-in setup

1. Go to https://console.cloud.google.com → create a project → **APIs & Services** → **OAuth consent screen**: choose External, fill in the app name and your email, and publish it.
2. **Credentials** → **Create credentials** → **OAuth client ID** → **Web application**.
3. Under **Authorised JavaScript origins**, add `https://app.arjunkarki1.com.np`. No redirect URI is needed.
4. Copy the **Client ID** into cPanel as `GOOGLE_CLIENT_ID`, then restart.

## Update 4: React app (run `supabase/004_board_columns_comment_images.sql` once)

- **Live updates:** changes show up for the team and for open client links without refreshing. This uses a built-in event stream, with Supabase Realtime as an optional extra (set `SUPABASE_ANON_KEY`).
- **Summary panel** on the right of the calendar, board and table, for both the team and clients. Hide or show it with the panel button.
- **Client portal:** main client and sub-clients in a sidebar, a task dashboard, Calendar, Board and Invoices.
- **Invoices in the portal:** **Send** publishes the invoice to the client's portal and emails it if the client has an email address.
- **Custom board columns per sub-client:** **Add column** on the board. Each column sits after one of the core stages.
- **Images in comments**, for clients and the team.
- **Collapsible client list**, icons only (no emoji), and a new design system with light and dark themes.

## Features added in update 2 (run `supabase/002_features.sql` once)

- **Client links with edit access:** each share link is either *View & approve* or *Add & edit*. With edit access, clients can add posts, upload media, and edit posts until they're Scheduled. They can delete only posts they added.
- **Who added / last updated:** shown on every post, in the editor, the board and the table.
- **Reorder & color-code clients:** Admins and Account Managers use **↕ Reorder** in the sidebar and pick a color in client settings.
- **Tag library:** Settings → Tags. Library tags become one-click chips on posts, and renaming a tag updates every post that uses it.
- **Profile settings:** name, job title, phone, photo, password, and "sign out other devices".
- **Email sign-in codes:** the first sign-in on a new browser or phone needs a 6-digit code sent to the user's email. The device is then trusted for 30 days. If email isn't configured, codes are skipped so nobody gets locked out. Set `DISABLE_LOGIN_CODES=true` to turn codes off on purpose.
- **Password eye buttons, mobile layout** (slide-out client list, full-screen editors, swipeable board), **animations** (respect "reduce motion"), and **dark mode** everywhere.

## Files

- On the server: `app.cjs`, `server.js`, `package.json`, `package-lock.json`, `lib/`, `public/`.
- `.github/workflows/deploy.yml` — uploads those to cPanel automatically on every change.
- `supabase/schema.sql` — run once in the Supabase SQL Editor.
- `migration/exportForMigration.gs` + `scripts/import-sheet-export.js` — move data from the old Sheet.
- `env.example` — every setting the app reads.

## Settings (cPanel → Setup Node.js App → Environment variables)

| Name | Example |
|---|---|
| `SUPABASE_URL` | `https://abcd.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role / secret key (server-only) |
| `APP_URL` | `https://app.arjunkarki1.com.np` |
| `APP_TIMEZONE` | `Asia/Kathmandu` |
| `SETUP_CODE` | long random string; only used to create the first Admin |
| `SMTP_HOST` | `mail.arjunkarki1.com.np` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | `noreply@arjunkarki1.com.np` |
| `SMTP_PASS` | that mailbox's password |
| `MAIL_FROM` | `Client Suite <noreply@arjunkarki1.com.np>` |

After changing any setting, click **Restart** on the app in cPanel.

## Checking it works

Open `https://app.arjunkarki1.com.np/api/health`. It shows whether the database and email settings were picked up. It never shows secrets.

## Node version

Use **Node 20 or newer**. `@supabase/supabase-js` is pinned to 2.109.0, the newest release that still supports Node 20.

## Updating the app (automatic deploy)

Every commit to `main` runs **Deploy to cPanel** (`.github/workflows/deploy.yml`). It uploads only the changed app files over FTPS to `/home/dwaarxco/client-suite`, and touches `tmp/restart.txt` so the app restarts.

- **Edit on GitHub:** open a file → ✏️ → paste → **Commit changes**. It goes live in about a minute; watch it in the **Actions** tab.
- **Frontend changes** (`web/src/...`) are rebuilt by the deploy automatically, then show after a page refresh.
- **Server changes** (`server.js`, `lib/`) need the restart. If one doesn't show, click **Restart** in Setup Node.js App.
- **If `package.json` changed**, click **Run NPM Install** and then **Restart** in cPanel.
- **Database changes** (new tables or columns) must be run in Supabase → SQL Editor *before* committing the code that uses them.
- **Undo:** in GitHub, open the commit and revert it, or paste back the old file. The deploy then runs again with the old code.

One-time setup: create a cPanel FTP account whose directory is `client-suite`. Then add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
|---|---|
| `FTP_SERVER` | `ftp.arjunkarki1.com.np` |
| `FTP_USERNAME` | e.g. `deploy@arjunkarki1.com.np` |
| `FTP_PASSWORD` | that FTP account's password |

## Running on your own computer

```bash
cp env.example .env   # fill in values
npm install
npm start              # http://localhost:3000
```

To work on the screens with instant reload: `cd web && npm install && npm run dev` (opens on port 5173 and forwards `/api` to the server on 4321). `npm run build` writes `public/app`.

To try everything without Supabase or email, run `node dev/preview.mjs` and open http://localhost:4321. It uses in-memory data that is lost when it stops.

## Moving data from the old Sheet

1. Paste `migration/exportForMigration.gs` at the bottom of `Code.gs` and run `exportForMigration`. The log links to a JSON file in Drive.
2. Download it, then run `npm run import-sheet -- path/to/export.json` with `.env` filled in.
3. Team passwords keep working; they're upgraded to scrypt on first sign-in. Client link tokens are kept, so only the domain part of each link changes.
4. Delete the export JSON afterwards. It contains password hashes.

## Known limitations

- **Pasted Google Drive links:** the file must be shared as "Anyone with the link".
- **Invoice PDFs** use standard fonts, so non-Latin text (e.g. Devanagari) prints as `?`.
