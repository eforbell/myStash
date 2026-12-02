# Plan: MyStash — stash it now, follow through later

Status: draft plan, not built. Revised after Codex review round 1 (see the end). Open questions at the end need
answers before building starts.

## Why

The current habit: while scrolling X, the news or email, something looks worth a proper read. It gets shared from
iOS to an iMessage thread with yourself. That thread is now a second inbox, with no titles, no order, no priority
and no way to say "done". Links stay in it until they scroll out of sight.

MyStash replaces that thread with two halves:

- **Stashing** has to be as quick as sharing to yourself. You share from any iOS app, tap once or twice, and the
  item is gone from your hands. MyStash fetches the title and a short description, sorts the item into a category,
  and suggests a priority if you didn't pick one. It can also ask Remind Me to nag you about it.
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

- **Name and place:** MyStash, repo `eforbell/myStash` (public), Home Base catalog id `my-stash`, mounted at
  `/stash/`, preferred port 3015 (Home Watch has 3014; no other homeApp uses 3015). Suite identity `tailnet`: the
  member is whoever's device made the request.
- **The model is the operator's choice, as in Home Source.** No model is used until the operator configures one.
  Once they do, titles, short excerpts, PDF text and notes may go to whichever model they chose, hosted or local.
- **Nag me extends Remind Me** with a small API for other apps. MyStash doesn't send its own reminders.
- **Its own hostname** (recommended). A stash holds private PDFs and reading history. Home Base gives sensitive
  apps (Pulse, Helm, Home Source) their own hostname with `dedicatedHostname: true`, so their pages and files
  never share an origin with the other apps. MyStash should get one too.
- **One stash per member, private.** Nobody else sees another member's items, including parents (open question
  Q7 on whether that holds for kids).
- **Most stashing comes from the iOS share sheet.**
- **The classifier is shaped like `/v1/decisions`**, and a local, compatible server is preferred.
- **AI stays a silent classifier.** It picks a category, an urgency and a format from fixed lists, with
  probabilities. It never writes summaries or other prose. This follows the familyPulse lesson (members don't use
  verbose AI features) and the Helm lesson: constrain what the model may output, rather than filtering free text
  after the fact. The decisions API returns no explanation field anyway, so this is how it works by design.

## The item

One item is one thing you stashed: a link, a PDF or other file, or a plain note.

| Field | Meaning |
|---|---|
| `id` | Random, URL-safe |
| `kind` | `link`, `file`, `note`. Set from the validated intake payload, never by the model |
| `url`, `canonicalUrl` | The URL exactly as shared (kept, and used to open it), and the dedup key (see below) |
| `file` | For files: stored name, type checked from the bytes, size |
| `sharedText` | Whatever text arrived with the share (often the page title, or a tweet's text) |
| `title`, `site`, `description`, `image`, `author`, `published` | From the page, oEmbed or the PDF (see "Enrichment") |
| `readMinutes` | Estimated from the readable text |
| `format` | The model's pick: article, thread, video, paper, product, recipe, tool, event, other |
| `category` | A category id, plus `categorySource`: `you`, `rule`, `model` or `none` |
| `priority` | `today`, `week`, `someday`, or unset. Plus `prioritySource`: `you`, `accepted` (you took the suggestion) or `none` |
| `suggestion` | The model's latest answers, not yet applied: category, priority, format, has-deadline, with their scores |
| `deadline` | Optional date. Only ever set by you: the model can only say a date might be there |
| `heatEpoch`, `epochHeat` | When the heat clock last restarted, and the heat it restarted at (see "Heat") |
| `capturedAt`, `opens`, `reshares` | History, shown on the item |
| `pinned` | Pinned (see "Heat") |
| `reviewKeptUntil` | "Keep" in the Overboard review hides the item from reviews until this date |
| `reminder` | The linked Remind Me reminder, if any, with a pending-cancel flag |
| `state` | `stashed`, `reading`, `locker` (jettisoned, restorable), plus `jettisonedAt` and `how` |
| `work` | What background work is still owed: `enrich`, `classify`, `cancel-reminder`, with attempts and next try |
| `version` | Goes up on every change. Workers check it before applying a result |

**Dedup:** sharing a URL that is already in the stash does not add a second copy. It counts as a **reshare**:
the existing item warms up, and the page says "You stashed this again." If you share something twice, it
matters to you. If the copy is in the Locker, the reshare **restores** it. That way there is never more than one
item per URL, and a restore never collides with a new capture.

The dedup key is deliberately cautious, because merging two different pages is worse than keeping a duplicate:

- everywhere: drop `utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid`; lower-case the host; drop a default port;
- per site, from a small rules table: `twitter.com`/`x.com`/`mobile.twitter.com` become one form, `youtu.be` and
  `m.youtube.com` become `youtube.com/watch?v=` and drop `si`; `www.` and `m.` are folded only for listed sites;
- fragments are kept, except on listed sites known to use them for tracking.

## Stashing

### Ways in

1. **The share sheet on iOS.** This is the main path, built in two steps:
   - **Step 1, no App Store work:** an iOS Shortcut with "Show in Share Sheet" turned on, accepting URLs, text
     and PDFs (see "The Shortcut" for its exact contract). It gets MyStash into the share sheet as part of the
     first deployed slice, and it tests the whole flow before any native work. A Shortcut menu is clunky, and
     Shortcuts can't queue a share when the phone is off the tailnet.
   - **Step 2, a native share extension:** recommended inside the **Home Base app** (sovereignShell), not a new
     app (open question Q2). The Home Base app already knows the household's address, already pins household
     trust, and is already installed for everyone who has joined. A third TestFlight app would bring a new App
     ID and App Store Connect record without buying anything here. The share sheet would show the Home Base icon
     labeled "MyStash". The extension gives:
     - a compact sheet: the title, three priority chips (Today, This week, Someday), the suggested category (when
       the server answers within about a second), and a "Nag me" switch once Remind Me supports it;
     - an offline queue (see "The native extension");
     - proper file handling for PDFs and images.
2. **The web page:** a paste box at the top of the stash, and drag-and-drop or a file picker for files.
3. **`stash` CLI**, the same shape as Home Drop's `drop`: `stash <url|file> [--today|--week|--someday]`. It uses
   the token route.
4. **A bookmarklet** for desktop browsers, which opens a tiny `/stash/add?url=…` page that confirms in one click.
   The confirm is an ordinary same-origin POST from MyStash's own page, so the suite gate's origin rules hold.
5. **A one-time backlog import from the iMessage-to-self thread** (optional, run on the Mac). It is a local
   script that reads `~/Library/Messages/chat.db` (needs Full Disk Access for the terminal), pulls the URLs sent
   to yourself and stashes them through the token route with their original dates. Message data never leaves the
   Mac except as the URLs stashed. The script and its output are never committed.

### Intake auth

The web page uses tailnet identity like every other suite app. The other ways in can't rely on it:

- a Shortcut or the CLI sends a POST with no `Origin`, which the suite's write guard refuses;
- the CLI may run on a machine that isn't tied to one member.

So `POST /api/intake` is a **token route**, built the way Remind Me's `POST /api/ack` is:

- **Where the exception lives.** Home Base's generated nginx location still does its identity lookup for every
  request, as it does now; the tailnet stays the transport. The origin check is enforced in the app, by the suite
  guard middleware. So the exception is in the app: one exact method and path, `POST /api/intake`, is routed
  ahead of the guard. Nothing else is exempt, not even `GET /api/intake` or `POST /api/intake/…`.
- **Token before body.** The route reads `Authorization: Bearer <token>` and checks it before parsing the body.
  A request without a valid token is refused before any upload is read.
- **The token picks the member.** Each member has one stash token, shown on Settings as a QR code and copyable
  text. The member can replace it. The server stores only a hash.
- **Add-only, and no oracle.** The route can add an item, or reshare an existing one (which only restarts its
  heat clock, or restores it from the Locker). It never returns an item id, a title or whether the URL was
  already there. Every success is the same receipt: `202 {"ok":true,"open":"<stash URL>"}`. A leaked token can at
  worst fill a stash with junk, which the member can see and jettison. Replacing the token stops it.
- **Limits:** per-token rate limit; body cap at the file cap plus a margin, enforced by nginx
  (`clientMaxBodySize`) and again by the app.
- **Idempotency:** the client may send `Idempotency-Key`. A repeat with the same key and the same member within
  24 h returns the same receipt and adds nothing, so a retried upload never stashes twice.

The browser's own adds (paste box, file picker, bookmarklet page) go through the member-authenticated
`POST /api/items`. That route keeps the guard's exact-`Origin` check, and multipart is allowed there explicitly.

A test through the **generated** ingress (as Home Watch did for its probe routes) proves three things: a valid
origin-less token POST works, a tokenless one is refused, and neighboring routes are still gated.

### The Shortcut

The contract the Shortcut and the CLI share, as `multipart/form-data`:

| Shared input | Fields sent |
|---|---|
| A URL (with or without text) | `url`, plus `text` when the app shared a caption |
| Text only | `text`. If it contains exactly one URL, the server treats it as that URL, with the rest as `text` |
| A file (PDF, image) | `file`, plus `name` |
| Any of them | `priority` (`today`, `week`, `someday`, or empty), `idempotency` (a random key) |

- **Setup:** the install page on Settings shows the household's stash URL and the member's token as one QR code
  and text. The Shortcut asks for both on first run (an "Import Question"), so nothing is baked into the shared
  Shortcut.
- **What you see:** on success, a notification, "Stashed." On failure, a notification saying why in plain words:
  "Not on the home network", "Stash token was replaced — set it up again" or "Too big (25 MB max)". Nothing is
  queued, so the original is still in the app you shared from.
- Tested on a phone as part of the first slice, on Wi-Fi at home and on cellular over the tailnet.

### The native extension

Built in phase 2, after the Shortcut has proved the flow.

- **Auth:** the extension uses the token route, with the token stored in the App Group's keychain group by the
  Home Base app when the member sets up MyStash there. The token route's contract stays the same. Spike S1 tests
  whether a separate, member-authenticated native write path (tailnet identity plus the fetch-metadata headers
  the Home Base app already sends) would be better. That would need its own guard exception, so it is a design
  question, not a shortcut.
- **Queued versus saved.** The sheet says "Stashed" only after the server's `202`. If the household can't be
  reached, it writes the share to the App Group container with its idempotency key and says "Saved on this phone
  — will stash when you're home."
- **Who sends the queue:** the extension can't run after it closes. So a large file is handed to a background
  `URLSession` with a shared container identifier, which iOS finishes even after the extension exits. Queued
  shares are sent by the Home Base app the next time it is opened, or when it gets background refresh time. The
  idempotency key makes repeats harmless.
- **Timing:** the 2-second target is for a link or text over the tailnet. File uploads and the optional
  suggestion poll are measured separately.

### What the browser add returns

`POST /api/items` returns `201` with the item once it is committed (see "Storage"). Enrichment and classification
run afterwards. Stashing never waits on a page fetch or a model call. The native extension's suggestion chip uses
`GET /api/items/:id/suggestion` only on the member-authenticated path. On the token path it shows no chip.

## Enrichment

Background workers in the app process. Work is recorded on the item itself (`work`), so after a restart the
workers rebuild their queue from the committed items. There is no separate queue to lose. They take items in
capture order, at most 2 fetches at once across the whole household, and one at a time per member.

### One outbound fetch policy

Every request the server makes goes through one function: the shared URL, every redirect, oEmbed endpoints,
lead images and favicons. That function:

- allows `https` and `http` only, ports 80 and 443 only, and refuses URLs with a username or password;
- resolves DNS, normalizes each address (including IPv4-mapped and NAT64 IPv6 forms) and allows only global
  unicast. Refused: loopback, private, link-local, CGNAT `100.64.0.0/10` (which includes the tailnet), multicast,
  IPv6 ULA, documentation and other special-purpose ranges from the IANA registries. `HOUSEHOLD_FETCH_DENY` lists
  any other internal ranges a deployment has;
- connects to the address it checked, not to a second lookup, while still checking TLS against the hostname;
- repeats all of the above on every redirect, and follows at most 5;
- sends no cookies, a plain User-Agent, no `Referer`;
- caps each response by decoded bytes (2 MB HTML, 25 MB PDF, 2 MB image) and the whole item at 30 s.

HTML and PDF parsers never fetch anything themselves. PDF text extraction runs as a child process with a 15 s
timeout and a memory limit. If the household firewall can stop the app's user from reaching the LAN, that is a
second layer. It is noted for the operator, not relied on.

### Links

- **Read the metadata,** in order of trust: oEmbed where the site has it, then Open Graph and Twitter Card tags,
  JSON-LD (`Article`, `Event`, `Product`), then `<title>` and `<meta name="description">`.
- **Site-specific:**
  - X/Twitter pages need a login, so posts go through the public oEmbed endpoint, which returns the post's text.
    The text that iOS shares along with an X link is often the best title anyway.
  - YouTube uses oEmbed: title, channel, thumbnail.
  - Paywalled pages keep whatever their metadata says.
- **If the URL turns out to be a PDF** (by the response's bytes, after redirects), it is handled as a file, and
  it counts as private for the classifier (see "Privacy").
- **Keep a readable snapshot** using Mozilla Readability on the fetched HTML. It is stored with the item so that
  reading still works after the page changes, moves or disappears. The snapshot is **sanitized** on the server
  with DOMPurify, using an allow-list: text structure, lists, tables, code, quotes, `a href` (http/https only),
  and `img` only for the cached lead image. No scripts, styles, forms, iframes, `srcset`, `base` or event
  handlers. See "Reading" for how it is shown.
- **Estimate reading time** from the snapshot's word count.

### Files

- PDFs: the title from the document info, otherwise the first line of page 1; the first ~2,000 characters of
  text for the classifier; the page count for the reading estimate. This uses `pdftotext`/`pdfinfo` from
  poppler, added as a Home Base system package, the way Home Watch added `iputils-tracepath`.
- Images (PNG, JPEG, HEIC converted to JPEG, WebP) are stored and classified on their filename and shared text
  only. No vision in phase 1.
- Other files are stored as they are and always served as downloads.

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

Members can add, rename, reword, merge (move all items, then remove) and hide categories. There are at most 30,
since each one adds to every decision request and the map gets crowded. "Unsorted" is built in and can't be
removed.

### Precedence

1. **You.** A category or priority set at share time, or changed later, always wins and is never overwritten.
   Clearing a priority on purpose is recorded as `prioritySource: you` with no value, so a late model answer
   can't fill it back in.
2. **Learned site rules.** When you recategorize an item, MyStash learns `site → category` for that member, and
   applies it at once when the same site comes again (trusted after one correction, like familyPulse's learned
   rules). Some sites are too broad to learn from (x.com, youtube.com, medium.com, substack.com, reddit.com, news
   aggregators). For those the rule is never learned and the model decides every time.
3. **The model,** for the **category only**: applied automatically when its answer passes the acceptance rule
   (below). Otherwise the item shows a suggested chip that takes one tap to accept, and sits in "Unsorted" on the
   map until then.
4. **Priority is never auto-applied.** The model's urgency is shown as a suggested chip. Until you set or accept
   one, the item is treated as someday for heat and for reminder times. A low-confidence guess never moves an
   item up the list.
5. **Nothing:** the item goes to "Unsorted" with no priority. Stashing never fails because sorting did.

Before applying any background answer, the worker re-reads the item. If the item's `version` has changed, or the
field it would set was set by you or a rule in the meantime, or the category was removed, the answer is kept
only as a suggestion.

### The decisions client

MyStash speaks the `/v1/decisions` wire format, so changing provider is a configuration change:

```
DECISIONS_BASE_URL    https://api.openai.com/v1   or a local compatible server; the client POSTs to <base>/decisions
DECISIONS_API_KEY     (empty for a local server on the household network)
DECISIONS_MODEL       gpt-6-luna                   or the local server's model name
DECISIONS_PROVIDER    off | hosted | local         default off (see "Privacy")
```

One request per item, with four questions:

| `name` | `type` | Options |
|---|---|---|
| `category` | `choice` | The member's visible categories plus `unsorted` ("None of these fit well"). Each choice's `description` is the category's description |
| `priority` | `choice` | `today`, `week`, `someday`, `none` ("No sign of urgency"). A choice, not a `score`: a score is an expected level index, so a 50/50 split between today and someday would score as "this week", which nobody picked |
| `format` | `choice` | article, thread, video, paper, product, recipe, tool, event, other |
| `has_deadline` | `predicate` | "Does this mention a date by which something must be done or attended?" |

Since `unsorted` is always present, `category` always has at least two options, as a choice question requires.
With no visible categories, the question is left out.

The `input` is one user message whose content is a single `{"type": "input_json", "data": {...}}` part. It holds
the title, the site, the description, the shared text, format hints from oEmbed or JSON-LD, and the first ~1,500
characters of readable text, all limited by the privacy policy below. A fixture of the full request and of a
mixed response lives in `test/fixtures/decisions/`, and both providers are tested against it.

**Reading the answers.** Answers are decoded by `name` and checked against their `type`. A `refusal` is per
question: a refused `priority` can come with a usable `category`. A `choice` gives `choice`, `probabilities` and
`confidence`. A `predicate` gives `probability` only. A timeout (10 s) or a malformed response means no answers
at all.

**The acceptance rule** is per question and per provider, and it is set from data, not assumed. In phase 1, the
category is auto-applied when `confidence ≥ STASH_ACCEPT_CONFIDENCE` (default 0.80) **and** the top choice isn't
`unsorted`. Neither number is assumed to mean "right 80% of the time". For every answer, MyStash records the
provider, the model, the full probabilities, the confidence, whether it was auto-applied, and the label the item
ends with: your correction, or the answer standing for 7 days. A small report shows, for a threshold on a
held-out set, **accuracy among auto-applied items** and **the share of items auto-applied**. The threshold is
tuned from that.

### Privacy: the operator opts in

The default is **`DECISIONS_PROVIDER=off`**: no model, and everything is sorted by you and by learned rules. This
follows Home Source's MagicIndex, where `MAGICINDEX_PROVIDER` is off until the operator sets it.

Configuring a provider is the opt-in. With any provider on, hosted or local, a request carries:

- the title, site, description and format hints;
- the shared text;
- a short excerpt (the first ~1,500 characters) of the readable text, **including a PDF's text and a note's text**;
- the URL as `scheme://host/path`. The query and fragment are dropped, because they add nothing to sorting and
  can carry signatures or tokens;
- your five most recent corrections, as title plus the category picked.

Nothing else goes: no whole documents, no files, no images, and nothing from other members' stashes. A test pins
the payload to exactly these fields and the excerpt cap.

Settings shows members which provider is on, in one line: "Sorting uses <model> at <host>" or "Sorting by model
is off". That way nobody is surprised where their excerpts go.

A local provider's `DECISIONS_BASE_URL` must be `https` (a tailnet name) or a loopback address.

### The local server

There is no local server that speaks `/v1/decisions` today. MyStash shouldn't contain one either: familyPulse's
learned categorization and homeSource's MagicIndex want the same thing. The recommendation is a small, separate
household service (working name **homeDecide**) that implements the subset MyStash uses. Its own plan pins the
details. What MyStash needs from it:

- **Every option is scored.** Each candidate label is scored as a whole sequence at the same answer position
  (summed token log-probabilities, using the tokenizer's real token ids), not read from top-k output, which can
  leave legal options out. Probabilities are those scores normalized across the candidates.
- **One pinned backend, model, tokenizer and prompt format,** recorded in each answer's metadata, so a model
  change shows up in MyStash's accuracy report.
- **A predicate** is a two-option choice ("yes"/"no"). A `score`, if ever used, follows the hosted definition.
- **`confidence`** comes from the normalized distribution (top probability, by default), and is calibrated
  against household labels before anything is auto-applied with it.
- **Answers keep the hosted schema.** A backend that can't score sequences doesn't become a server that sends
  `confidence: null`. MyStash's provider adapter marks those answers "unscored", and an unscored answer is only
  ever a suggestion.

Llama.cpp's server, vLLM and current Ollama all document log-probabilities. Spike S2 checks the installed
version against the full candidate set. homeDecide is its own plan and repo. MyStash works without it, with
`DECISIONS_PROVIDER=off` or `hosted`.

## Heat

Heat is a number from 0 (ice cold) to 1 (on fire), computed from the item's fields and the clock on every page
load. It's deterministic, cheap, and it can say why in one line. **No model is involved.** All times are in the
household timezone (`HOUSEHOLD_TIMEZONE`).

### The curve

The effective priority is the one you set or accepted, otherwise **someday**. It sets a **horizon** `H` and a
**baseline** `b`:

| Priority | `H` | `b` |
|---|---|---|
| today | 1 day | 0.70 |
| week | 7 days | 0.40 |
| someday | 30 days | 0.20 |

Let `t` be the time since `heatEpoch`, and `h0 = epochHeat` (the heat the clock restarted at, normally `b`):

- **Warming,** `0 ≤ t < H`: `heat = h0 + (1 − h0) · t / H`.
- **Hot,** `H ≤ t < 2H`: `heat = 1`.
- **Cooling,** `t ≥ 2H`: `heat = 0.5 ^ ((t − 2H) / H)`.

So a today item that has been ignored for a week is ice cold. A someday item cools over months.

### What restarts the clock

| Event | New `heatEpoch` | New `epochHeat` |
|---|---|---|
| Capture | now | `b` |
| Backlog import | the message's original date | `b` (someday), so old items arrive already cool |
| Reshare | now | `max(current heat, b)` |
| You set or accept a priority | now | `max(current heat, new b)` |
| Restore from the Locker | now | `b` |
| Opening, reading | unchanged | unchanged |

In the first version, opening an item doesn't change its heat at all. It is counted (`opens`) and shown on the
item. Starting to read shows intent, but not urgency. If the counts show otherwise, a later version can add a
nudge.

### Pins and deadlines

Pins and deadlines are combined in this order:

1. **An upcoming deadline** sets a floor: `heat ≥ 0.9` within 48 h of the deadline. A date-only deadline ends at
   23:59 local time on that date.
2. **A pin** sets a floor of 0.5 (Warm). Pinned items never appear in the Overboard review.
3. **A passed deadline:** an unpinned item drops to 0 (Adrift) and is in the **next** Overboard review straight
   away, without waiting 14 days ("The event has passed"). A pinned item keeps its pin floor.

A deadline is only ever set by you. When `has_deadline` comes back likely (probability ≥ 0.7), the item shows
"Has a date? Add it". MyStash never guesses the date itself.

### Bands

Four bands, used for color and for grouping on phones. Ranges include their lower edge:

| Band | Heat | Shown as |
|---|---|---|
| Hot | [0.75, 1] | red-orange |
| Warm | [0.45, 0.75) | amber |
| Cooling | [0.2, 0.45) | slate blue |
| Adrift | [0, 0.2) | grey, faded |

The item stores `adriftSince`, the start of its current unbroken Adrift stretch. It is computed from the curve,
so it doesn't depend on when anyone looked. Every item can say why it has its heat, in one line made from a
template: "Hot — you said *this week*, 9 days ago", "Adrift — *someday*, untouched for 4 months", "Hot — the
event is tomorrow".

The horizons, baselines and band edges are constants in one file, with table-driven tests. They will be tuned
against the backlog import before launch, and against real use after it.

## Follow-through

### Jettison

Leaving the stash is the point, so it's one tap, everywhere:

- **Done:** I've read it or used it.
- **Overboard:** I'm never going to read it. It still counts as finished.

Both move the item to the **Locker** (`state: locker`), in the same single commit described under "Storage". In
the Locker it is hidden from the stash and can be restored for 30 days. After that it is purged: first the item's
record is removed, then its snapshot and files are deleted.

Jettisoning also cancels the item's Remind Me reminder. The cancel is recorded as owed work in the same commit,
and it is retried until Remind Me confirms it, so a crash or a Remind Me restart can't leave a stray nag.

By default nothing is kept after the purge. Q5 asks whether you'd like a **Logbook**: just the title, the link
and the date for items marked Done, so "where was that article…" can be answered months later.

The counts of Done and Overboard per month feed one small line on the page: "This month: 14 done, 22 overboard,
9 new." It is an honest score, not a goal.

### Auto-decay: the Overboard review

Once a week (on a day the member picks, Sunday morning by default), the review collects:

- unpinned items that have been Adrift for 14 days or more,
- items whose deadline has passed,
- except items whose `reviewKeptUntil` is still in the future.

It shows one screen listing them, with "Jettison all" and a "Keep" toggle per item.

- **Keep** sets `reviewKeptUntil` to 30 days from now. It doesn't change the priority or the heat.
- **Jettison all** sends the list of item ids and their versions. The server re-checks each one, and skips any
  item that has warmed up, been pinned or changed since the screen was built. The result says how many were
  skipped and why.

The review is only ever a suggestion (Q6 asks whether you'd like an automatic version). Nothing leaves the stash
unless you confirm it.

An optional weekly push says "8 items are adrift — review?" with a link to the review. It goes through Home
Push, through `PUSH_BASE_URL` like every other app.

### Nag me: Remind Me

"Nag me", set on an item, creates a **Remind Me reminder** for that member:

- the title is "Read: <item title>", and the link opens the item in MyStash;
- the time comes from the effective priority, always in the future:
  - today: 8 pm today, or the next quarter hour plus 1 hour if it's already past 8 pm;
  - week: the next Saturday at 10 am that is at least 12 h away;
  - someday: 9 am on the first of next month.
  All three can be changed;
- optionally "Until acknowledged", so Remind Me's acknowledge and snooze work as usual.

The reminder lives in Remind Me and is handled there, with snooze and Got it. MyStash keeps its id and cancels it
when the item is jettisoned.

Remind Me has no API for other apps today, so this plan **extends Remind Me** (decided) with a small one:

- `POST /api/external/reminders`: create a one-time reminder for a member, from an app, with `ref` (MyStash's item
  id), title, time, link and "Until acknowledged";
- `DELETE /api/external/reminders/:app/:ref`: cancel it. Cancelling one that is already gone counts as success;
- the pair `(app, ref)` is unique, so a retried create returns the existing reminder instead of a second one;
- Remind Me shows these reminders like any other, marked "from MyStash", and the member can edit or delete them
  there. If the member deletes one, MyStash's later cancel is still a success.

That API needs its own Remind Me plan PR. Two things are left to it:

- **How MyStash proves who it is.** The recommendation is a shared secret that Home Base generates once and puts
  in both apps' env (a new catalog feature: one app's entry asks for a link to another). This is an exact token
  route in Remind Me, like `POST /api/ack`. The other choice is a token the member pastes into MyStash once.
- **How MyStash names the member.** By the suite's member id, which both apps get from Home Base.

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
 ▌ example-news.com · 9 min · you said this week, 9 d ago
 ▌ Concert presale          Events
 ▌ example-tickets.com · ends tomorrow
 ─────────────────────────────────
 Warm · 7                          ▾
 Cooling · 12                      ▸
 Adrift · 19      Review overboard ▸
 ─────────────────────────────────
 [All] [Learn] [Money] [Watch] …
```

- Items are grouped by heat band. Category chips filter the list.
- Swipe left to Jettison (Done or Overboard). Swipe right to Pin. Both are also buttons on the item, for anyone
  who doesn't swipe.
- The same bands and colors as the map, so the two layouts read as one.

An iPad in portrait gets the Map at a smaller scale. Both layouts are first tried as a clickable mock-up with
made-up items (decided), and that mock-up settles the design before slice 6 and the Map are built.

### Reading

Opening an item shows the **Reader**. Opening it moves the item to `reading` and counts an open.

- **Links with a snapshot:** the sanitized snapshot, set in readable type, with "Open original" at the top.
- **Links without one** (bot walls, logins, video): a card with the title, description and image, and a big
  "Open original" button. YouTube plays through its privacy-enhanced embed, only after you tap.
- **PDFs:** shown inline by the browser's own PDF viewer, with "Download" always offered. Inline viewing is
  checked in Safari on iOS (in and outside the Home Base app), and in Chrome and Safari on a Mac, before slice
  acceptance.
- **Notes:** the text.

A bar along the bottom has: Done · Overboard · Pin · Nag me · Category · Priority. There's no scroll-depth
progress: a scriptless snapshot frame can't report it (see below), and Done is the signal that matters.

**Snapshots are untrusted HTML.** Even on its own hostname, a snapshot must not run in MyStash's own page:

- The snapshot is never inserted into the app's page. It is shown in an `<iframe sandbox>` (no tokens: no
  scripts, no same-origin, no forms, no top navigation), with `src` = `/stash/api/items/:id/snapshot`.
- That response carries its own policy, which also holds when someone opens the URL directly:
  `Content-Security-Policy: sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri
  'none'; form-action 'none'; frame-ancestors 'self'`, plus `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
- Links inside it get `target="_blank" rel="noopener noreferrer"`. The frame's sandbox lets them open only through
  `allow-popups allow-popups-to-escape-sandbox`, and a new tab is the only way out.
- The only image allowed is the lead image, cached locally at enrichment time and served from `'self'`, so
  reading never tells a site when or where you read it. Q8 asks whether you'd rather see all the images, loaded
  from their sites.

**Files:**

- PDFs are served `inline` with their type taken from the bytes, `nosniff`, `no-store`, and a CSP of
  `default-src 'none'; object-src 'self'; frame-ancestors 'self'`. They don't get the `sandbox` directive,
  because Chrome won't render a PDF inside a sandbox (the reason Home Drop exempts PDFs as well). MyStash's own
  hostname is what keeps a hostile PDF from touching other apps' cookies or pages.
- Images: PNG, JPEG and WebP only, with their type taken from the bytes, served `inline` with the snapshot's
  CSP. SVG is always served as a download.
- Everything else is served as `attachment`.

Every item, snapshot and file route checks that the item belongs to the member asking. A browser test proves that
another member gets a `404` for each of them, and that a snapshot containing a `<script>`, a remote image and a
`<form>` runs and loads none of them.

Inside the Home Base app, all of this is the ordinary web view, so no native reader is needed. Offline reading
on a plane would be the first reason to build one (see "Later").

## Storage

Files, no database, following Home Drop and Home Watch. The access pattern fits: one writer process, a few
hundred to a few thousand items per member, every query is "this member's items", and the whole set fits in
memory.

```
data/
  live/
    members/<memberId>/
      stash.json        everything about the member: items (active and Locker), owed work, categories,
                        learned rules, Logbook (if Q5 says yes), counts, recent idempotency keys, token hash
      blobs/<sha256>    snapshots, files, cached images, named by content hash
      incoming/         uploads in progress
  backup/               published snapshots of live/ (the only backed-up directory)
```

### One commit per change

Each member's state is **one file**, so every change is one atomic commit. That includes a jettison, which moves
an item to the Locker, records owed reminder work and bumps the counts in the same commit. Nothing is split
across files, so a crash can't lose or duplicate an item between them.

A change goes in this order:

1. **Blobs first.** An upload streams into `incoming/`, is hashed, `fsync`ed, renamed to `blobs/<sha256>`, and
   the directory is `fsync`ed. A blob that is already present is reused.
2. **Then the commit.** The new `stash.json` is written to a temp file, `fsync`ed, renamed over the old one, and
   the directory is `fsync`ed. The commit holds the item, its owed work and the idempotency key together.
3. **Then the answer.** Only after the commit does the new state become the in-memory state, and only then does
   the request get its `201` or `202`.

Changes to one member are serialized through a per-member chain. There are no other writers. Workers apply
results through the same chain, and they check the item's `version` first.

**Startup:** load each member's `stash.json` on first use, rebuild the work queue from items' `work`, and remove
blobs that no item (active or Locker) refers to and files left in `incoming/`. **Purges** remove the reference
first and delete the blob afterwards, so a crash in between leaves an unreferenced blob, which the next sweep
removes.

A member with 2,000 items has a file of about 2 MB, so rewriting it on each change costs milliseconds. If that
ever becomes slow, the fix is a journal plus periodic compaction, as Home Watch does. Phase 1 doesn't need it.

### Quota

Each member has a quota: 2 GB by default, configurable, and shown on Settings. It counts every blob the member's
items refer to, whether active or in the Locker: files, snapshots and cached images. An upload **reserves** its
declared size in the member's chain before streaming. The reservation is released when the commit succeeds or
the upload fails. A blob shared by two items counts once.

### Backups

Home Base backs up a directory with `tar`, and a stash can change while that runs. So, as in Home Watch, the app
never asks Home Base to back up `live/`. It **publishes** a point-in-time copy into `backup/`:

- hourly, and before every Home Base backup;
- built in a staging directory and renamed into place, with a `COMPLETE` marker;
- each member's `stash.json` is copied as it stands at one commit, and blobs are hard-linked (they never change).

On restore, the newest complete snapshot becomes `live/`. Restore is tested on Home Base's real backup and
restore path, like Home Watch's.

## API

All routes are under `/stash/`. They are member-scoped through tailnet identity unless marked otherwise.

| Route | Purpose |
|---|---|
| `GET /api/health` | Liveness, owed work, decisions provider status |
| `POST /api/intake` | **Token route.** Add or reshare a link, text or file. Add-only, generic receipt |
| `POST /api/items` | The browser's add (paste box, file picker, bookmarklet page). Gated like any write |
| `GET /api/items?band=&category=` | The member's items with computed heat, band and reason |
| `GET /api/items/:id` | One item |
| `PATCH /api/items/:id` | Category, priority (including a deliberate clear), deadline, pin. Takes `version` |
| `POST /api/items/:id/accept` | Accept the suggested category or priority |
| `POST /api/items/:id/jettison` | `{how: done | overboard}` |
| `POST /api/items/:id/restore` | From the Locker |
| `GET /api/locker` | Locker contents |
| `GET /api/items/:id/suggestion` | Category and priority suggestion, for the native sheet |
| `GET /api/items/:id/snapshot` | Sandboxed reader HTML |
| `GET /api/items/:id/file` | The file, served as described in "Reading" |
| `POST /api/items/:id/nag` · `DELETE …/nag` | Create or cancel the Remind Me reminder |
| `GET /api/review` · `POST /api/review` | The Overboard review: get it, then apply it with ids and versions |
| `GET/PUT /api/categories` | The member's category list |
| `GET /api/settings` · `PUT /api/settings` · `POST /api/token` | Settings, token rotation |

## Home Base

A catalog entry, `my-stash`:

- `runtime.kind: node`, `listen: unix`, `identity: tailnet`;
- `network.dedicatedHostname: true`, `preferredMountPath: '/stash/'`, `clientMaxBodySize: '30M'`;
- `database: { engine: 'none' }`;
- `storage.paths: ['data/backup']`, with the pre-backup publish hook;
- `systemPackages: ['poppler-utils']`;
- env: `DECISIONS_*`, `STASH_ACCEPT_CONFIDENCE`, `HOUSEHOLD_FETCH_DENY`, `PUSH_BASE_URL`, `APP_PUBLIC_URL`,
  `HOUSEHOLD_TIMEZONE`, and the shared secret for the Remind Me link. Settings the operator changes are kept across updates
  (`preserveExistingKeys`).

## Build slices

Each slice is a few-file PR with its own tests, reviewed before merging.

**Phase 0: evaluation set and spikes** (each written up in `docs/spikes/`):

- **E, the evaluation set.** With your yes, export about 100 links from the iMessage backlog to a local file
  outside the repo. Hand-label each one's category and priority. It never leaves the Mac except as later
  described in S2.
- **S3, enrichment yield,** run first, on E. How many get a usable title, description and snapshot? Particularly
  X, YouTube, news paywalls and Substack. Its output is the exact input S2 uses, so both providers see the same
  evidence.
- **S2, the classifier.** S3's output through hosted `gpt-6-luna` and through a local model behind a
  logprob-capable endpoint, with exactly the payload described under "Privacy". It measures agreement with the
  labels, accuracy against auto-applied share across thresholds, and latency. Also: does the installed Ollama
  score the full candidate set?
- **S1, the native write path.** Does a share extension's token POST reach `/stash/api/intake` through the real
  ingress? Would a member-authenticated native write path be worth its own guard exception?

**Phase 1: the stash, usable from week one:**

1. **First deployable slice:** the catalog entry and ingress (own hostname, token route exception), the
   per-member store with one-commit writes, URL and text intake on both routes, a minimal list page, and the
   Shortcut with its install page. Tested on a phone through the real ingress. From here on, sharing works.
2. Background work: `work` on items, the worker loop, restart recovery, the single outbound fetch policy (no
   parsing yet).
3. Metadata: Open Graph, JSON-LD and oEmbed, the dedup key's site rules, reshare.
4. Heat: a pure library with table-driven tests, wired into the items API.
5. Locker: jettison, restore, purge, startup sweep and quota, all as store transitions, with no UI.
6. Page 1: the Heat list, item cards, jettison and restore buttons, the Locker view (phone first).
7. Snapshots: Readability with sanitizing, the cached lead image, and the sandboxed snapshot route and Reader.
8. Files: upload on both routes, PDF extraction in a child process, file serving and the inline PDF check.
9. Categories: editor, manual sorting, learned site rules.
10. Decisions client: wire format and fixtures, the pinned payload, acceptance and suggestion chips, the
    accuracy report. Off until the operator configures a provider.
11. Overboard review and the weekly push.
12. Backups: the published snapshot, then a restore on Home Base's real path.
13. The bookmarklet and the `stash` CLI.
14. Backlog import script (local only).

**Phase 2: native and follow-through:**

1. The share extension in the Home Base app (sovereignShell): capture, with no queue.
2. The extension's offline queue: App Group, background session and draining.
3. The Remind Me API (a remindMe plan, then its PRs) and the Home Base link between the two apps.
4. Nag me in MyStash, then the native sheet's "Nag me" switch.
5. The Map layout for wide screens.
6. homeDecide, the local `/v1/decisions` server (its own plan), if S2 says a local model is good enough.

## How we'll know it works

- **The iMessage thread stops growing.** Two weeks after the Shortcut works, the self-thread gets no new links.
- **Stashing a link takes under 2 s** from tapping share to "Stashed", on cellular over the tailnet.
- **Sorting:** at least 80% of auto-applied categories are right, with most items auto-applied. Measured on the
  evaluation set first, then from real corrections.
- **Things leave.** Over a month, Done plus Overboard roughly keeps up with new items, so the stash doesn't only
  grow.
- **Nothing private leaks:**
  - a test pins the model payload to the fields listed under "Privacy": excerpts capped, no URL query, no whole
    documents, nothing from another member;
  - a browser test proves snapshots run no script and load nothing remote, and that members can't open each
    other's items.
- **Crashes lose nothing acknowledged:** a test kills the process between each step of an intake and of a
  jettison, then checks that every acknowledged item is present exactly once, and that its owed work survives.

## Answered questions

1. **Repo and name:** `eforbell/myStash` exists. Port 3015 is fine, since no homeApp uses it.
3. **Classifier:** titles, short excerpts, PDFs and notes can go to any model. The operator opts in by
   configuring a provider, as in Home Source.
4. **Nag me:** extend Remind Me with an API.
9. **The Map:** a quick clickable mock-up first.

## Open questions

2. **Share sheet.** Shortcut first, then a share extension **inside the Home Base app** (recommended), or a
   separate MyStash app with its own icon?
3b. **Local model host.** Which machine would run the local model for S2: the one Home Source's MagicIndex uses?
10. **Own hostname.** Should MyStash get its own hostname, like Pulse and Helm (recommended, because a stash holds
    private PDFs)?
5. **After jettison.** Delete everything after the 30-day Locker, or keep a Logbook (title, link, date) of the
   items marked Done?
6. **Auto-decay.** Weekly suggestions only (recommended), or should adrift items go overboard automatically after
   a further grace period unless you keep them?
7. **Privacy within the family.** Private from everyone, including parents for kids' stashes (recommended), or
   can parents see kids' stashes?
8. **Images in the reader.** Lead image only, cached locally (recommended), or all images loaded from their
   sites?

## Later (not in this plan)

- **Sharing with family:** "Send to Sam's stash", which arrives as "From Dad" with a note. Shared family
  categories, such as a Trips island that everyone adds to.
- **Offline reading** in a native reader, with snapshots synced to the phone.
- **Search** across titles, sites and snapshot text.
- **Vision for screenshots**, since a lot of what gets shared is a screenshot of a post.
- **A Mac share extension**, if the bookmarklet and the CLI aren't enough.
- **Highlights and notes** on a snapshot, kept in the Logbook.

## Review history

- **Codex round 1** (2026-12-02): 7 high, 12 medium and 1 low finding, all folded in.
  - **High:**
    - classifier privacy (hosted off by default, a field-level policy);
    - where the intake exception lives (exact route in the app's guard; token before body);
    - the reader's isolation (own hostname, an enforced CSP on direct loads, PDF handling);
    - one outbound fetch policy for every request;
    - single-commit durability for intake;
    - jettison and the Locker in one commit, plus point-in-time backups;
    - a deployable first slice that includes the Shortcut.
  - **Medium:**
    - the decisions wire details: four questions, per-question refusals, priority as a choice not a score;
    - a measured acceptance rule;
    - scoring every candidate in the local server, and no `confidence: null` on the wire;
    - the Shortcut contract, with no stash-membership oracle on the token route;
    - the native queue's owner and idempotency;
    - reader progress dropped, inline PDF checks;
    - a cautious dedup key, recapture of a Locker item, a quota that counts everything;
    - the heat curve and epochs;
    - the order of pins and deadlines, deadlines only set by you;
    - suggestions never driving heat, Keep not changing priority, reminder times always in the future;
    - smaller slices.
  - **Low:** `kind` versus `format`.
