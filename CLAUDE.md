# Protocol (daily_schedule): rules for Claude sessions

Protocol is one file, `index.html`, served by GitHub Pages. The sync server is
`protocol-sync-worker.js`, a Cloudflare Worker that Workers Builds deploys on
every push to main (see `wrangler.jsonc`). The changelog is the `CHANGELOG`
array inside `index.html`; the newest entry is first and its `v` is the build
(`YYYY.MM.DD-letter`, the real date the build is made).

## Check this build (required on every build)

Skyler builds with Claude in short bursts and loses track of what changed, so
every build ends with a short list of things for Skyler to verify in the app.

1. **No build ships without check items.** Every new `CHANGELOG` entry carries
   `check:[...]` with 1 to 3 items:

   ```js
   {v:'2026.12.13-a', note:"...", check:[
     {t:"Plain English: what to look at and what should happen, naming the exact screen or control.",
      go:'home', at:'.ckpill', on:'phone'}
   ]},
   ```

   - `t`: one or two sentences, phone-first, naming the screen and control
     ("Settings › Reminders › Pick a step", "the Done button on Up Next").
   - `go`: where Show me takes Skyler first. One of `home` (Today or the focus
     card, whichever is showing), `today`, `lists`, `focus`, `set` (the Settings
     menu) or `set:<page id>` (a Settings page: `sync`, `about`, `review`,
     `grades`, `alerts`, `plan`, `shelf`, and so on, as in `SETGROUPS`).
   - `at`: a CSS selector for the spot to ring. The first visible match is used.
     Leave it `''` when there is no single spot; Show me is then hidden.
   - `on`: where to try it, shown as a tag above the item: `'phone'` (On your
     phone), `'pc'` (On a PC) or `'any'` (Phone or PC). Always set it.
   - Each item's id is `<build>#<n>` (1-based), so never reorder or reword the
     items of a build that has already shipped.

2. **Before starting new work, read Skyler's latest answers and fix Broken first.**
   Answers live on the sync Worker under the KV key `checks`:

   - `GET <worker>/checks?k=<READ_KEY>&fmt=md` gives a plain list: Broken,
     Works, Skipped, newest first, with Skyler's notes. Drop `&fmt=md` for JSON.
     The Worker URL is in the app under Settings › Sync; READ_KEY is Skyler's
     read-only key (ask for it if you don't have it, never commit it).
   - Or, with the Cloudflare connector: KV namespace
     `d55ef9ec7ec544428a07055c34e5c149`, key `checks`.
   - Anything answered **Broken** is fixed before anything new, and the fixing
     build adds a check item that asks Skyler to look at it again.
   - Items with no answer yet are still waiting on Skyler; mention them, don't
     re-ask in new items.

3. **If you can't reach the answers**, say so in your reply and ask Skyler to
   reply Works / Broken for the open items in chat.

The review mode itself lives in `<style id="buildcheck-css">` and the
`CHECK THIS BUILD` script near the end of `index.html`. It is owner-only: it
shows only on a device with Sync set up.

## Shipping (Skyler's standing rule, 2026-12-14)

- Push builds straight to `main`; no PR and no asking first. Open a PR only for
  risky changes: data migrations (anything that rewrites saved state),
  accounts or auth, or anything touching other people's data.
- Keep each build small: one change, one CHANGELOG entry, one commit.
- Smoke-check before pushing: every inline `<script>` in `index.html` parses,
  and the changed screen is screenshotted at iPhone size with no page errors.
- Mark every build for rollback. Git tags can't be pushed from Claude's cloud
  sessions, so push a branch `build/v<build>` (e.g. `build/v2026.12.14-c`) at
  the build's commit. Roll back with `git revert` or by resetting to it.

## Other conventions

- PR screenshots go on the orphan branch `pr-shots`. The repo is public: use
  made-up data in screenshots and PR text, never Skyler's real grades or keys.
- Several PRs often branch from the same main and each adds a CHANGELOG line
  at the top, so after one merges the others conflict there: rebase and
  re-letter the build.
