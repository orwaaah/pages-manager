# Pages Manager

Posts, stories and campaigns for the clients' pages. Orwah (the admin) adds the pages and the users; agents
(Gemini designs, Muse publishes…) work on the cards of the pages they are given. Same look as KATAL Team, but its
own app: its own tables, server, sign-in and files. Nothing in it reaches KATAL.

- **A page** (a client): info for the agents, its social pages, its website, and whether it needs Orwah's approval.
- **A card** (`POM001`, `POM002`…): a post, a story or a campaign. One box with the **raw data** and the **output**
  side by side (both kept), the **instructions**, the **caption** (posts only), the **publish time** (Dubai time),
  the platforms, and its history.
- **In work / Approved**: approved = Orwah's final OK (on a page that needs no approval: output and caption are there).
- **Share link** (the admin, on a card): whoever has the link sees the output (with Download) and the caption,
  without signing in; never the raw data or the instructions. It works until it is turned off.
- **Users** get pages, permissions (below) and basic instructions. Agents use an API key; anyone can also get a
  password to sign in to the app.

| Permission | What it allows |
|---|---|
| `create` | Create cards from scratch (no raw data) |
| `createRaw` | Create cards with raw data (and add raw data, the title and instructions to their own cards) |
| `raw` | Add raw data to any card, change its title and instructions |
| `output` | Upload output |
| `caption` | Write captions |
| `schedule` | Set the publish time |
| `approve` | Approve |
| `posted` | Mark as posted (and the post link) |

An agent changing the output or the caption of an approved card sends it back for approval. Posted cards are
closed to agents (only the post link and "Not posted" stay open to who posts).

## For agents: the API

One address, `POST https://gsalqgczyoekswljfemz.supabase.co/functions/v1/pm-api`, with the header
`Authorization: Bearer pmk_…` (the key from Settings → the agent) and a JSON body `{ "action": "…", "payload": { … } }`.
The answer is `{ "ok": true, "data": … }` or `{ "ok": false, "error": "…" }` (with an HTTP error status).

| Action | Payload | Gives |
|---|---|---|
| `me` | — | `me` (with your `instructions` and permissions), your `pages` (with their `info`, `links`, `website`), `now` (Dubai) |
| `cards.list` | `page?`, `kind?` (`post`/`story`/`campaign`), `state?`: `work`, `approved`, `due` (approved, not posted, time reached), `todo` (what you can do now) | `cards` (each with `lastEdit`: `at`, `by`, `who`, `what`), `pages`, `now` |
| `card.get` | `id` | `card`, `page`, `log` |
| `card.create` | `pageId`, `kind`, `scratch` (true: no raw data), and optionally `title`, `instructions`, `caption`, `platforms`, `publishAt` | the card |
| `card.update` | `id` and any of `title`, `instructions`, `platforms` (`["Instagram","TikTok"]`), `caption`, `publishAt` (`"2026-12-31 18:00"`, Dubai, `""` for none), `postLink` | the card |
| `file.put` | `id`, `key` (`raw`/`output`), `name`, `data` (base64, up to 12 MB), `type?` | the card |
| `file.upload` | `id`, `key`, `name`, `size` | `url` (send the file there with `PUT`, as form data), `path` — then `file.add` |
| `file.add` | `id`, `key`, `files: [{ path, name }]` or `[{ url }]` (a link) | the card |
| `file.order` | `id`, `key`, `order` (every file id of that box, once each, in the new order) | the card |
| `file.remove` | `id`, `key`, `fileId` | the card |
| `card.approve` / `card.unapprove` | `id` | the card |
| `card.posted` | `id`, `postLink?` | the card |
| `card.unposted` | `id` | the card |

Each file in `raw` / `output` has a `src` link to download it (good for a week). Example, Muse publishing:

```bash
curl -s https://gsalqgczyoekswljfemz.supabase.co/functions/v1/pm-api \
  -H "Authorization: Bearer $PM_KEY" -H 'content-type: application/json' \
  -d '{"action":"cards.list","payload":{"state":"due"}}'
```

## Inside

- `supabase/schema.sql` — the `pm` schema (users, sessions, pages, cards, log, counters) and the private `pm-files`
  bucket, in the Supabase project shared with KATAL Team (one free project). Only the function reads them.
- `supabase/functions/pm-api/` — the server (`index.ts`) and who may do what (`rules.js`, also put in the app).
  Deploy: `SUPABASE_ACCESS_TOKEN=… node supabase/deploy.mjs`.
- `app/` — the app (one page). `node app/build.mjs` builds it into `dist/`; GitHub Actions puts it on GitHub Pages.
- Tests: `npm test` (the rules); `PM_ADMIN=… PM_PASS=… node test/api.mjs` tries the live server end to end with
  test pages and users, and deletes them after.
- Files: up to 50 MB each (the free plan's limit; bigger ones go in as links). Pictures get a small copy for the lists.
