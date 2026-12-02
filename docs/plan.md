# Plan: MyStash — stash it now, follow through later

Status: draft plan, not built. Open questions at the end need answers before building starts.

## Why

The current habit: while scrolling X, the news or email, something looks worth a proper read. It gets shared from
iOS to an iMessage thread with yourself. That thread is now a second inbox, with no titles, no order, no priority
and no way to say "done". Links stay in it until they scroll out of sight.

MyStash replaces that thread with two halves:

- **Stashing** has to be as quick as sharing to yourself. You share from any iOS app, tap once or twice, and the
  item is gone from your hands. MyStash fetches the title and a short description, sorts the item into a category,
  and gives it a priority if you didn't pick one. It can also ask Remind Me to nag you about it.
- **Follow-through** is a page you visit on purpose. It shows your stash as a map of categories. Items are
  colored by **heat**: hot means it needs you now, cold means it has gone stale. Each item opens in a clean
  reader view. When you're finished with an item, or you admit you'll never read it, you **jettison** it.
  **Auto-decay** suggests which cold items to throw overboard.

This is not a bookmark bin. Every item has a reason to be there (its priority), a clock (its heat) and an end
(jettison).

MyStash is a Home Base app. Every household member gets their own private stash. Sharing between family members
comes later (see "Later").

## Decisions so far

These come from the brief. The rest are recommendations and are marked as such.

- **Name and place:** MyStash, Home Base catalog id `my-stash`, mounted at `/stash/`, preferred port 3015 (Home
  Watch has 3014). Suite identity `tailnet`: the member is whoever's device made the request.
- **One stash per member, private.** Nobody else sees another member's items, including parents (open question
  Q7 on whether that holds for kids).
- **Most stashing comes from the iOS share sheet.**
- **The classifier is shaped like `/v1/decisions`**, and a local, compatible server is preferred.
- **AI stays a silent classifier.** It picks a category, an urgency and a kind from fixed lists, with
  probabilities. It never writes summaries or other prose. This follows the familyPulse lesson (members don't use
  verbose AI features) and the Helm lesson: constrain what the model may output, rather than filtering free text
  after the fact. The decisions API returns no explanation field anyway, so this is how it works by design.

## The item

One item is one thing you stashed: a link, a PDF or other file, or a plain note.

| Field | Meaning |
|---|---|
| `id` | Random, URL-safe |
| `kind` | `link`, `file`, `note` |
| `url`, `canonicalUrl` | The URL as shared, and the URL with tracking parameters removed (dedup key) |
| `file` | For files: stored name, type, size |
| `sharedText` | Whatever text arrived with the share (often the page title, or a tweet's text) |
| `title`, `site`, `description`, `image`, `author`, `published` | From the page, oEmbed or the PDF (see "Enrichment") |
| `readMinutes` | Estimated from the readable text |
| `format` | The model's pick: article, thread, video, paper, product, recipe, tool, event, other |
| `category` | A category id, plus `categorySource`: `you`, `rule`, `model` or `none` |
| `priority` | `now` (today), `soon` (this week), `someday`, or unset. Plus `prioritySource` (`you` or `model`) |
| `deadline` | Optional date, set by you or picked up from the page (an event, a sale's end) |
| `capturedAt`, `lastTouchedAt`, `opens`, `reshares`, `readProgress` | Inputs to heat |
| `pinned` | A pinned item never cools |
| `reminder` | The linked Remind Me reminder, if any |
| `state` | `stashed`, `reading`, or gone (see "Jettison") |

**Dedup:** sharing a URL that is already in the stash does not add a second copy. It counts as a **reshare**:
the existing item warms up, and the page says "You stashed this again." If you share something twice, it
matters to you.

Canonical URLs drop `utm_*`, `fbclid`, `gclid`, `si`, `ref` and similar parameters, the fragment (except where a
site needs it), and `www.`. They also turn `mobile.`/`m.` hosts and `twitter.com`/`x.com` into one form.

## Stashing

### Ways in

1. **The share sheet on iOS.** This is the main path, built in two steps:
   - **Step 1, no App Store work:** an iOS Shortcut with "Show in Share Sheet" turned on, accepting URLs, text
     and PDFs. It POSTs to `/stash/api/intake` with the member's stash token (see "Intake auth") and an optional
     priority picked from a menu. This gets MyStash into the share sheet in week one and tests the whole flow
     before any native work. A Shortcut menu is clunky, and Shortcuts can't queue a share when the phone is
     off the tailnet.
   - **Step 2, a native share extension:** recommended inside the **Home Base app** (sovereignShell), not a new
     app (open question Q2). The Home Base app already knows the household's address, already pins household
     trust, and is already installed for everyone who has joined. A third TestFlight app would bring a new App
     ID and App Store Connect record without buying anything here. The share sheet would show the Home Base icon
     labeled "MyStash". The extension gives:
     - a compact sheet: the title, three priority chips (Today, This week, Someday), the suggested category (when
       the server answers within about a second), and a "Nag me" switch;
     - an offline queue in the App Group container, sent when the tailnet is back;
     - proper file handling for PDFs and images.
2. **The web page:** a paste box at the top of the stash, and drag-and-drop for files on a desktop.
3. **`stash` CLI**, the same shape as Home Drop's `drop`: `stash <url|file> [--now|--soon|--someday]`.
4. **A bookmarklet** for desktop browsers, which opens a tiny `/stash/add?url=…` page that confirms in one click.
   It is not a cross-site POST, so the suite gate's origin rules hold.
5. **A one-time backlog import from the iMessage-to-self thread** (optional, run on the Mac). It is a local
   script that reads `~/Library/Messages/chat.db` (needs Full Disk Access for the terminal), pulls the URLs sent
   to yourself and stashes them with their original dates. Those old items start cool, so the import doesn't
   flood the hot end. Message data never leaves the Mac except as the URLs stashed. The script and its output
   are never committed.

The backlog also doubles as the **evaluation set** for the classifier and enrichment spikes (see "Phase 0").

### Intake auth

The web page uses tailnet identity like every other suite app. The other ways in can't rely on it:

- a Shortcut or the CLI sends a POST with no browser origin, which the suite gate refuses;
- the CLI may run on a machine that isn't tied to one member.

So `POST /api/intake` is a **token route**, like Remind Me's `POST /api/ack` and Home Watch's probe routes. It
bypasses the suite gate, and the token picks the member:

- each member has **one stash token**, shown on their Settings page as a QR code and copyable text, and can
  replace it;
- the server stores only a hash of the token;
- the route can only **add** items. It never reads, lists or changes them. A leaked token can at worst fill a
  stash with junk, which the member can see and jettison. Replacing the token stops it;
- request size is capped (the file cap plus a margin), and intake is rate-limited per token.

The native extension could instead reuse the Home Base app's native request path (tailnet identity plus fetch
metadata headers) and need no token at all. That is spike S1.

### What the intake returns

`202` with the item id and a link to it, as soon as the item is written. Enrichment and classification run
afterwards. The share sheet must never wait on a page fetch or a model call. The native extension can ask
`GET /api/items/:id/suggestion` for about a second to show the category chip, then give up quietly.

## Enrichment

A background worker inside the app process. It takes items in capture order and runs one at a time per member.

### Links

- **Fetch safely.** The server fetches URLs a member pasted, so it must not become a way into the household
  network:
  - resolve DNS first, and refuse loopback, private, link-local, CGNAT (`100.64.0.0/10`, which includes the
    tailnet), multicast and IPv6 ULA addresses;
  - connect to the address that was checked, not to a second lookup;
  - repeat the check on every redirect, and follow at most 5;
  - `https` and `http` only;
  - no cookies, a plain User-Agent, 10 s timeout, 2 MB of HTML, 25 MB for a PDF.
- **Read the metadata,** in order of trust: oEmbed where the site has it, then Open Graph and Twitter Card tags,
  JSON-LD (`Article`, `Event`, `Product`), then `<title>` and `<meta name="description">`.
- **Site-specific:**
  - X/Twitter pages need a login, so posts go through the public oEmbed endpoint, which returns the post's text.
    The text that iOS shares along with an X link is often the best title anyway.
  - YouTube uses oEmbed: title, channel, thumbnail.
  - Paywalled pages keep whatever their metadata says.
- **Keep a readable snapshot** using Mozilla Readability on the fetched HTML. It is stored with the item so that
  reading still works after the page changes, moves or disappears. The snapshot is **sanitized** with DOMPurify
  on the server: no scripts, no event handlers, no forms, no iframes, no styles beyond a short allow-list. See
  "Reading" for how it is shown.
- **Estimate reading time** from the snapshot's word count.

### Files

- PDFs: the title from the document info, otherwise the largest text on page 1; the first ~2,000 characters of
  text for the classifier; the page count for the reading estimate. This uses `pdftotext` from poppler, added as
  a Home Base system package, the way Home Watch added `iputils-tracepath`.
- Images are stored and classified on their filename and shared text only (no vision in phase 1).
- Other files are stored as they are.

### Failure is normal

Plenty of links will give nothing useful: logins, bot walls, dead links. That is fine. The item keeps whatever
arrived with the share (the URL, the shared text) and is marked `enrichment: partial`. The UI shows the domain
and the shared text. Retries happen twice, 1 min and then 1 h later, then stop.

## Sorting: categories, rules, then the model

### Categories

Each member has their own list, starting from this default. Each category has a name and a one-line
description. The description is what the model reads, so it matters.

| Category | Description fed to the model |
|---|---|
| Read later | Articles and essays to read in full |
| Watch | Videos, talks, podcasts |
| Learn | Tutorials, courses, papers, documentation, how-tos |
| Tech & tools | Software, gadgets, apps, services worth trying |
| Money | Investing, markets, personal finance, taxes |
| Health | Health, fitness, food science, medicine |
| Home & family | House, kids, school, family logistics |
| Food | Recipes and restaurants |
| Shopping | Things to buy or gift, deals |
| Travel | Places, trips, things to do somewhere |
| Events | Things with a date: shows, sign-ups, deadlines |
| Ideas | Inspiration, design, things to think about |
| Fun | Humor, games, entertainment |

Members can add, rename, reword, merge (move all items, then remove) and hide categories. At most 30 categories,
since each one adds to every decision request and the map gets crowded.

### Precedence

1. **You.** A category or priority set at share time, or changed later, always wins and is never overwritten.
2. **Learned site rules.** When you recategorize an item, MyStash learns `site → category` for that member, and
   applies it at once when the same site comes again (trusted after one correction, like familyPulse's learned
   rules). Some sites are too broad to learn from (x.com, youtube.com, medium.com, substack.com, reddit.com, news
   aggregators). For those the rule is never learned and the model decides every time.
3. **The model,** through the decisions client (next section). It is applied automatically when its confidence
   is at least `STASH_AUTO_APPLY` (default 0.80). Below that, the item shows a suggested chip that takes one tap
   to accept, and sits in "Unsorted" on the map until then.
4. **Nothing:** the item goes to "Unsorted". Stashing never fails because sorting did.

### The decisions client

MyStash speaks the `/v1/decisions` wire format only, so changing provider is a configuration change:

```
DECISIONS_BASE_URL   https://api.openai.com/v1   or a local compatible server
DECISIONS_API_KEY    (empty for a local server on the household network)
DECISIONS_MODEL      gpt-6-luna                   or the local server's model name
DECISIONS_MODE       off | on
```

One request per item, with three questions:

- `category`: a **choice** among the member's categories, with each category's description as the choice
  `description`;
- `urgency`: a **score** over three levels: someday, this week, today. It is used only when you didn't pick a
  priority;
- `format`: a **choice** among the item formats.

A predicate `has_deadline` ("Does this mention a date by which something must be done or attended?") lets the
UI offer the deadline field. MyStash never guesses the date itself.

The `input` is JSON (`input_json`): title, site, description, the shared text, the format hints from oEmbed or
JSON-LD, and the first ~1,500 characters of readable text. It also carries the member's **five most recent
manual corrections** as examples. No images in phase 1.

The response gives a `choice` with `probabilities` and `confidence`, or a `score`. A `refusal` answer, a timeout
(10 s) or a malformed answer all mean "no suggestion". MyStash stores each answer's top-two probabilities with
the item, so the auto-apply threshold can be tuned later from real data.

**Privacy:** what goes out is a page's title, its description and some of its text. For public links that's
small. A shared PDF can be private (a statement, a medical form). With the hosted provider, **PDFs and notes are
not sent** unless `DECISIONS_SEND_PRIVATE=yes`. With a local server they always are.

### The local server

There is no local server that speaks `/v1/decisions` today. MyStash shouldn't contain one either: familyPulse's
learned categorization and homeSource's MagicIndex want the same thing. The recommendation is a small, separate
household service (working name **homeDecide**) that implements the subset MyStash uses:

- `choice` and `predicate` read the model's **log-probabilities** for each option label, through an
  OpenAI-compatible chat endpoint that returns `logprobs`, with the output limited to the option labels by a
  grammar or JSON schema. That gives real `probabilities` and a `confidence`, not a model's guess about its own
  certainty. llama.cpp's server and vLLM both return logprobs. Whether the household's Ollama version does is
  part of spike S2.
- A `score` is a choice over its levels, with `score` computed as the probability-weighted level index, which is
  how the hosted API defines it.
- If the backend gives no logprobs, the answer still comes back, with `confidence: null`. MyStash then treats it
  as a suggestion only and never applies it on its own.

homeDecide is its own plan and repo. MyStash works without it, with `DECISIONS_MODE=off` or the hosted
provider (open question Q3).

## Heat

Heat is a number from 0 (ice cold) to 1 (on fire), computed from the item's fields and the clock. It's
deterministic, cheap to recompute on every page load, and it can say why in one line. **No model is involved.**

Each priority sets a **horizon**: today is 1 day, this week is 7, someday is 30. An unset priority uses the
model's urgency, and with no urgency either, it's treated as someday.

- **Warming:** from capture to the horizon, heat climbs from a priority's starting value (today 0.7, this week
  0.4, someday 0.2) towards 1.
- **Hot:** at the horizon and for one more horizon after it. This is the "you said this week, it's been 9 days"
  zone.
- **Cooling:** after that, heat halves every horizon. A someday item that has been ignored for months ends up
  ice cold.
- **Re-warming:** a reshare jumps heat back to at least its priority's starting value and restarts the clock. So
  does opening the item, but only partway: starting to read something shows intent, it doesn't make the item
  more urgent.
- **Deadlines** override all of this: heat is at least 0.9 within 48 h of a deadline. An item whose deadline has
  passed drops straight to cold and is suggested for jettison ("The event has passed").
- **Pinned** items stay at their warm value and never cool.

There are four bands, used for color and for grouping on phones:

| Band | Heat | Shown as |
|---|---|---|
| Hot | ≥ 0.75 | red-orange |
| Warm | 0.45–0.75 | amber |
| Cooling | 0.2–0.45 | slate blue |
| Adrift | < 0.2 | grey, faded |

Every item can say why it has its heat, in one line made from a template: "Hot — you said *this week*, 9 days
ago", "Adrift — *someday*, untouched for 4 months", "Hot — the event is tomorrow".

The horizons, starting values and band edges are constants in one file. They will be tuned against the backlog
import before launch, and against real use after it.

## Follow-through

### Jettison

Leaving the stash is the point, so it's one tap, everywhere:

- **Done:** I've read it or used it.
- **Overboard:** I'm never going to read it. It still counts as finished.

Both remove the item from the stash. Its snapshot and file are deleted after **30 days in the Locker**, where it
can still be restored. Jettisoning also cancels the item's Remind Me reminder.

By default nothing is kept afterwards. Q5 asks whether you'd like a **Logbook**: just the title, the link and the
date for items marked Done, so "where was that article…" can be answered months later.

The counts of Done and Overboard per month feed one small line on the page: "This month: 14 done, 22 overboard,
9 new." It is an honest score, not a goal.

### Auto-decay: the Overboard review

Once a week (on a day the member picks, Sunday morning by default), items that have been **Adrift for 14 days or
more** are collected into an **Overboard review**: one screen listing those items, with "Jettison all" and a
"Keep" toggle per item. Keeping an item restarts its clock as someday.

The review is only ever a suggestion (Q6 asks whether you'd like an automatic version). Nothing leaves the stash
unless you confirm it.

An optional weekly push says "8 items are adrift — review?" with a link to the review. It goes through Home
Push, through `PUSH_BASE_URL` like every other app.

### Nag me: Remind Me

"Nag me" at share time, or later from the item, creates a **Remind Me reminder** for that member:

- the title is "Read: <item title>", and the link opens the item in MyStash;
- the time comes from the priority: today means 8 pm today (the next quarter hour if that has passed), this week
  means Saturday 10 am, someday means 9 am on the first of next month. All three can be changed;
- optionally "Until acknowledged", so Remind Me's acknowledge and snooze work as usual.

The reminder lives in Remind Me and is handled there, with snooze and Got it. MyStash keeps its id and cancels it
when the item is jettisoned.

Remind Me has no API for other apps today. It would need a small one: create a one-time reminder for a member,
cancel it, and both refer to MyStash's item through an external reference so a retry doesn't create a duplicate.
How MyStash proves who it is depends on Home Base: either a secret that both apps' configuration gets from Home
Base, or a token the member pastes once. That is Q4, which also asks whether MyStash should just send its own
pushes instead.

### The map

The brief asks for a mind map with a heat map on top. That works on a desktop or an iPad. It doesn't work at
390 px, where a force-directed map of 200 dots can't be read or tapped. So the page has **one model and two
layouts**, switched by CSS media queries (no separate mobile code):

**Wide screens: the Map.**

```
                ┌─────────┐
     ┌──────┐   │  Learn  │     ┌────────┐
     │Money │───│ ● ● ○ · │─────│ Watch  │
     │ ●● · │   └────┬────┘     │ ○ · ·  │
     └──────┘        │          └────────┘
          ┌──────────┴──────────┐
          │         Me          │   ● hot  ● warm
          │  3 hot · 41 stashed │   ○ cooling  · adrift
          └──────────┬──────────┘
     ┌───────────┐   │   ┌──────────┐
     │ Read later│───┴───│  Events  │
     │ ● ○ ○ · · │       │ ●        │
     └───────────┘       └──────────┘
```

- Categories are islands around you, sized by item count and tinted by their **hottest** item. Hotter islands are
  placed nearer the middle, so the eye goes to them first.
- Inside an island, items are dots ordered hot to cold. Hovering or focusing a dot shows its card. Clicking opens
  it.
- Unsorted is an island too, with its suggested chips ready to accept.
- The layout is computed, not physics: islands go on fixed rings in order of heat, so the map doesn't move each
  time you look at it.

**Phones: the Heat list.**

```
 MyStash                      [+]
 ─────────────────────────────────
 Hot · 3
 ▌ Why every city needs…   Read later
 ▌ nytimes.com · 9 min · you said this week, 9 d ago
 ▌ Concert presale          Events
 ▌ ticketmaster.com · ends tomorrow
 ─────────────────────────────────
 Warm · 7                          ▾
 Cooling · 12                      ▸
 Adrift · 19      Review overboard ▸
 ─────────────────────────────────
 [All] [Learn] [Money] [Watch] …
```

- Items are grouped by heat band. Category chips filter the list.
- Swipe left to Jettison (Done or Overboard). Swipe right to Pin.
- The same bands and colors as the map, so the two layouts read as one.

An iPad in portrait gets the Map at a smaller scale. Q9 asks whether the Map should be tried as a clickable
mock-up before it is built.

### Reading

Opening an item shows the **Reader**:

- **Links with a snapshot:** the sanitized snapshot, set in readable type, with "Open original" at the top.
  Reading progress (scroll depth) is saved, and the item moves to `reading` once you're 10% in.
- **Links without one** (bot walls, logins, video): a card with the title, description and image, and a big
  "Open original" button. YouTube can play inline.
- **PDFs:** shown inline by the browser's own PDF viewer (Safari on iOS does this well), with "Download".
- **Notes:** the text.

A bar along the bottom has: Done · Overboard · Pin · Nag me · Category · Priority.

**Snapshots are untrusted HTML.** `/stash/` shares an origin with `/pulse/`, `/helm/` and the other apps. So the
snapshot is never inserted into the app's own page. It is shown in an `iframe` served from
`/stash/api/items/:id/snapshot`, with a `Content-Security-Policy: sandbox` header (no scripts, no same-origin)
and `default-src 'none'; img-src …; style-src 'unsafe-inline'`. This is the same defense Home Drop uses for
shares, on top of the DOMPurify pass. PDFs and other files are served with a CSP sandbox and
`X-Content-Type-Options: nosniff`, and anything other than PDFs and images is served as a download.

Remote images in snapshots are a privacy choice: loading them tells the site when you read, and from where. Q8
asks which you'd like. The recommendation is to keep only the lead image, cached locally at enrichment time, and
drop the rest.

Inside the Home Base app, all of this is the ordinary web view, so no native reader is needed. Offline reading
on a plane would be the first reason to build one (see "Later").

## Storage

Files, no database, following Home Drop and Home Watch. The access pattern fits: one writer process, a few
hundred to a few thousand items per member, every query is "this member's items", and the whole set fits in
memory.

```
data/
  members/<memberId>/
    stash.json        items, categories, learned rules, token hash, settings
    locker.json       jettisoned items for 30 days
    logbook.json      only if Q5 says yes
    snapshots/<id>.html
    files/<id>.<ext>
  queue/              enrichment and classification work items
```

- One member's `stash.json` is loaded into memory when first used. Every change rewrites it: write a temp file,
  `fsync`, rename, then `fsync` the directory. A member with 2,000 items has a file of about 2 MB, so rewriting
  it costs milliseconds.
- Changes to one member's stash are serialized through a per-member promise chain. There are no other writers.
- Snapshots and files are written before the item that names them, so a crash leaves an orphan file at worst. A
  sweep at startup removes orphans.
- Each member has a quota: 2 GB of files by default, configurable, and shown on Settings.
- Home Base backs up `data/`, as it does Home Drop's share directory, so it gets the usual backup, verify and
  restore.

## API

All routes are under `/stash/`. They are member-scoped through tailnet identity unless marked otherwise.

| Route | Purpose |
|---|---|
| `GET /api/health` | Liveness, queue depth, decisions provider status |
| `POST /api/intake` | **Token route.** Add a link, text or file (multipart). Add-only |
| `GET /api/items?band=&category=` | The member's items with computed heat, band and reason |
| `GET /api/items/:id` | One item |
| `PATCH /api/items/:id` | Category, priority, deadline, pin, progress |
| `POST /api/items/:id/jettison` | `{how: done | overboard}` |
| `POST /api/items/:id/restore` | From the Locker |
| `GET /api/items/:id/suggestion` | Category and priority suggestion, for the share sheet |
| `GET /api/items/:id/snapshot` | Sandboxed reader HTML |
| `GET /api/items/:id/file` | Sandboxed file |
| `POST /api/items/:id/nag` · `DELETE …/nag` | Create or cancel the Remind Me reminder |
| `GET /api/review` · `POST /api/review` | The Overboard review: get it, then apply it |
| `GET/PUT /api/categories` | The member's category list |
| `GET /api/settings` · `PUT /api/settings` · `POST /api/token` | Settings, token rotation |
| `POST /api/items` | The web page's own add (paste box, bookmarklet page). Gated like any write |

## Home Base

A catalog entry, `my-stash`:

- `runtime.kind: node`, `listen: unix`, `identity: tailnet`;
- `database: { engine: 'none' }`;
- `storage.paths: ['data']`;
- `systemPackages: ['poppler-utils']`;
- the token route `POST /api/intake` declared the way Remind Me's `POST /api/ack` is;
- an intake body limit large enough for a 25 MB PDF at the nginx location;
- env: `DECISIONS_*`, `STASH_AUTO_APPLY`, `PUSH_BASE_URL`, `APP_PUBLIC_URL`, `HOUSEHOLD_TIMEZONE`, and the Remind
  Me link from Q4.

## Build slices

Each slice is a few-file PR with its own tests, reviewed before merging.

**Phase 0: spikes** (each written up in `docs/spikes/`):

- **S1, the native route in.** Can a share extension in the Home Base app POST to `/stash/api/intake` through the
  real ingress with tailnet identity and fetch metadata, with no token? Does a Shortcut POST with a token get
  through nginx and the suite gate? Tested on the real household host from a phone.
- **S2, the classifier.** Run 100 real stashed links from the iMessage backlog through hosted `gpt-6-luna` and
  through a local model behind an OpenAI-compatible logprobs endpoint. Compare the agreement with hand labels,
  how well confidence is calibrated (is 0.8 right 80% of the time?), and latency. Also: does the household's
  Ollama return logprobs?
- **S3, enrichment yield.** For the same 100 links, how many get a usable title, description and snapshot?
  Particularly X, YouTube, news paywalls and Substack.

**Phase 1: the stash on the web, plus the Shortcut:**

1. Scaffold: server, health, suite identity, the per-member file store with atomic writes, items API (no
   enrichment).
2. Intake: canonical URLs and dedup/reshare, the token route, multipart files, quotas.
3. Enrichment: safe fetch, metadata, oEmbed, Readability with sanitizing, PDFs.
4. Heat: a pure library with table-driven tests, wired into the items API.
5. Page 1: Heat list, item card, jettison/Locker/restore (phone first).
6. Page 2: Reader with the sandboxed snapshot and file views.
7. Categories: editor, manual sorting, learned site rules.
8. Decisions client: wire format, auto-apply threshold, suggestion chips, privacy switch.
9. Overboard review and the weekly push.
10. The Shortcut, with an install page that shows the token's QR code, plus the bookmarklet and the `stash` CLI.
11. Backlog import script (local only).
12. Home Base catalog PR.

**Phase 2: native and follow-through:**

1. The share extension in the Home Base app (sovereignShell): App Group, extension target, compact sheet,
   offline queue.
2. Remind Me intake API (remindMe PR), then Nag me in MyStash, plus any Home Base wiring Q4 needs.
3. The Map layout for wide screens.
4. homeDecide, the local `/v1/decisions` server (its own plan), if S2 says a local model is good enough.

## How we'll know it works

- **The iMessage thread stops growing.** Two weeks after the share sheet works, the self-thread gets no new links.
- **Stashing takes under 2 s** from tapping share to the sheet closing, on cellular over the tailnet.
- **Sorting:** at least 80% of items land in the right category without a tap, measured on the backlog import and
  then on real corrections.
- **Things leave.** Over a month, Done plus Overboard roughly keeps up with new items, so the stash doesn't only
  grow.
- **Nothing private leaks:** a test proves the hosted provider never receives PDF or note text with
  `DECISIONS_SEND_PRIVATE=no`, and that a snapshot containing a `<script>` can't run it, checked in a real
  browser.

## Open questions

1. **Repo and name.** Will you create a public, empty `eforbell/myStash`? Is "MyStash" the name on the launcher,
   at `/stash/`, port 3015?
2. **Share sheet.** Shortcut first, then a share extension **inside the Home Base app** (recommended), or a
   separate MyStash app with its own icon?
3. **Classifier provider for phase 1.** Hosted `gpt-6-luna` for public links (PDFs and notes not sent), or no
   model until a local one is ready? Which machine would run the local model: the one homeSource's MagicIndex
   uses?
4. **Nag me.** A small new Remind Me API so the reminder lives in Remind Me (recommended: you get snooze, Got it
   and one list of reminders), or MyStash sends its own pushes and owns its nagging?
5. **After jettison.** Delete everything after the 30-day Locker, or keep a Logbook (title, link, date) of the
   items marked Done?
6. **Auto-decay.** Weekly suggestions only (recommended), or should adrift items go overboard automatically after
   a further grace period unless you keep them?
7. **Privacy within the family.** Private from everyone, including parents for kids' stashes (recommended), or
   can parents see kids' stashes?
8. **Images in the reader.** Lead image only, cached locally (recommended), or remote images as they are?
9. **The Map.** Mock it up as a clickable page to react to before building it, or build it straight away in
   phase 2?

## Later (not in this plan)

- **Sharing with family:** "Send to Sam's stash", which arrives as "From Dad" with a note. Shared family
  categories, such as a Trips island that everyone adds to.
- **Offline reading** in a native reader, with snapshots synced to the phone.
- **Search** across titles, sites and snapshot text.
- **Vision for screenshots**, since a lot of what gets shared is a screenshot of a post.
- **A Mac share extension**, if the bookmarklet and the CLI aren't enough.
- **Highlights and notes** on a snapshot, kept in the Logbook.

## Review history

(None yet.)
