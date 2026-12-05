# Plan: MyStash — stash it now, follow through later

Status: approved plan, not built. Revised through Codex review round 2 (see the end).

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
- **One stash per member, private.** Nobody else sees another member's items, including parents.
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
     app. The Home Base app already knows the household's address, already pins household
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
- **Token before the app parses anything.** The route reads `Authorization: Bearer <token>` and checks it before
  the app parses the body. A request without a valid token is refused without the app reading the upload. nginx
  may already have buffered the body by then (up to `clientMaxBodySize`), which is acceptable, since nginx caps
  it.
- **The token picks the member.** Each member has one stash token. The server stores only its hash, so the token
  is shown **once**, as a QR code and copyable text, when it is issued or replaced. Settings can replace it but
  can never show it again.
- **Add-only, and no oracle.** The route can add an item, or reshare an existing one (which only restarts its
  heat clock, or restores it from the Locker). It never returns an item id, a title or whether the URL was
  already there. Every success is the same receipt: `202 {"ok":true,"open":"<stash URL>"}`. A leaked token can at
  worst fill a stash with junk, which the member can see and jettison. Replacing the token stops it.
- **Limits:** per-token rate limit; body cap at the file cap plus a margin, enforced by nginx
  (`clientMaxBodySize`) and again by the app.
- **Idempotency:** every client sends an `Idempotency-Key` header (the Shortcut, the CLI, the native queue and
  the browser page alike). The client generates one key per capture before the first send, and reuses it for
  every retry of that capture. The server checks the key **inside the same member commit** that adds the item.
  It keeps each key for 30 days, whatever happens to the token in that time. That is longer than any client
  retries: the native queue gives up after 14 days and tells you so. A repeat returns the same receipt and adds
  nothing. Two retries that arrive at once are serialized by the member chain. Tests cover a lost receipt
  followed by a late retry, and two concurrent retries.
- **A share with no key** (the iOS Shortcut sends none: random keys are hard to build in the Shortcuts editor)
  gets a key made from what was shared, valid for **10 minutes**. The same share again within that window is the
  same capture; the same link later is a reshare. A remembered item that has since gone to the Locker is never
  treated as a retry, so sharing it again restores it. The `content-` prefix is the server's: a client key may not
  use it.

The browser's own adds (paste box, file picker, bookmarklet page) go through the member-authenticated
`POST /api/items`. That route keeps the guard's exact-`Origin` check, and multipart is allowed there explicitly.

A test through the **generated** ingress (as Home Watch did for its probe routes) proves four things:

- a valid origin-less token POST works;
- a tokenless one is refused;
- a token POST from a tagged tailnet device with no member identity works, and gets nothing else;
- neighboring routes are still gated.

### The Shortcut

The contract the Shortcut and the CLI share, as a form (`application/x-www-form-urlencoded` or
`multipart/form-data`) or JSON:

| Shared input | Fields sent |
|---|---|
| A URL (with or without text) | `url`, plus `text` when the app shared a caption |
| Text only | `text`. If it contains exactly one URL, the server treats it as that URL, with the rest as `text` |
| A file (PDF, image) | `file`, plus `name`. **From slice 9**; until then the Shortcut accepts URLs and text only |
| Any of them | `priority`: `today`, `week`, `someday`, or empty. The menu's words work too: "This week" is `week`, "No rush" is none. An `Idempotency-Key` header is optional (see "Idempotency") |

- **Setup (as built):** nobody builds the Shortcut in the editor. `scripts/make-shortcut.js`, run on a Mac, writes
  it with the stash address and the member's token already in it, and signs it with macOS's `shortcuts sign`. The
  member AirDrops the file to their iPhone and taps Add Shortcut. The file holds the token, so it goes only to the
  member's own phone and is deleted afterwards (`*.shortcut` is git-ignored). The page shows the command with the
  address filled in, and the three actions for building it by hand as a fallback.
- **Later, for members without a Mac:** a Shortcut whose Import Questions ask for the address and token holds no
  secret, so it could be signed once and offered from the page. The native extension (below) replaces both.
- **What you see:** every answer on the token route carries `message`, and the Shortcut shows it as a notification:
  "Stashed.", or the problem in plain words ("Not stashed: …", "That stash token is not valid. Set up the Shortcut
  again…"). Nothing is queued, so the original is still in the app you shared from.
- **Tested on a phone on 2026-12-02:** the made Shortcut imported and stashed from the share sheet. Its workflow
  format is now pinned by a test; change it only with a new phone test.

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
run afterwards. Stashing never waits on a page fetch or a model call.

The native sheet's suggested-category chip needs an item id, and the token route deliberately returns none. So
the chip exists only if spike S1 adopts a member-authenticated native write path. Otherwise the sheet shows no
chip, and the suggestion waits in the stash.

## Enrichment

Background workers in the app process. Work is recorded on the item itself (`work`). At startup the app loads
**every** member's store and rebuilds the queue from the committed items, so no work waits until someone opens
their stash. There is no separate queue to lose. Workers take items in capture order, at most 2 fetches at once
across the whole household, and one at a time per member.

### One outbound fetch policy

Every request **derived from content** goes through one function: the shared URL, every redirect, oEmbed
endpoints, lead images and favicons. That function:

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

**Operator-configured services are separate.** The decisions endpoint, Remind Me and Home Push are on the tailnet
or loopback, which the content policy refuses. They go through a second client that only reaches the exact
origins set in env, never follows a redirect, and is never given a URL taken from content.

Everything enrichment stores counts against the member's quota (see "Quota"), by actual bytes written.

### Links

- **Read the metadata,** in order of trust: oEmbed where the site has it, then Open Graph and Twitter Card tags,
  JSON-LD (`Article`, `Event`, `Product`), then `<title>` and `<meta name="description">`.
- **Site-specific:**
  - X/Twitter pages need a login, so posts go through the public oEmbed endpoint, which returns the post's text.
    The text that iOS shares along with an X link is often the best title anyway.
  - YouTube uses oEmbed: title, channel, thumbnail.
  - Paywalled pages keep whatever their metadata says.
- **If the URL turns out to be a PDF** (by the response's bytes, after redirects), the item stays `kind: link`, so
  URL dedup still works. The PDF is attached to it as the reader's document, and its text is extracted as for
  files (from slice 9).
- **Keep a readable snapshot** using Mozilla Readability on the fetched HTML. It is stored with the item so that
  reading still works after the page changes, moves or disappears. The snapshot is **sanitized** on the server
  with DOMPurify, using an allow-list: text structure, lists, tables, code, quotes, and `img` only for the cached
  lead image. No scripts, styles, forms, iframes, `srcset`, `base` or event handlers.
- **Links inside the snapshot** are taken out of it. Their text stays, marked with a number, and each `http`/`https`
  target goes to a list the Reader shows in its own trusted chrome, as "Links in this article". The sandboxed
  frame therefore contains nothing clickable. See "Reading".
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
   can't fill it back in. "On purpose" means in the app: choosing **No rush** on the page or in the ⋯ sheet.
   **No rush** in the Shortcut's menu is the quick "sort it later" answer (Eric, 2026-12-04). It saves no priority
   and leaves `prioritySource: none`, so the item waits in **To sort** at the top of the Heat list until you say
   when there in one tap (Today, This week, Someday, No rush). The menu word may become "Sort later" the next time
   the Shortcut is regenerated.
2. **Learned site rules.** When you recategorize an item, MyStash learns `site → category` for that member, and
   applies it at once when the same site comes again (trusted after one correction, like familyPulse's learned
   rules). Some sites are too broad to learn from (x.com, youtube.com, medium.com, substack.com, reddit.com, news
   aggregators). For those the rule is never learned and the model decides every time.
   As built (slice 10a, `lib/categories.js`): the site is the host without `www.`/`m.`; a listed broad site
   covers its subdomains, except Medium and Substack, where a subdomain is one publication and can have a rule.
   Learning also sorts the site's other active items that you didn't sort yourself (unsorted, or sorted by an
   older rule or the model), and the page says how many. Choosing Unsorted for a link forgets its site's rule.
   Rules for a hidden category sort nothing new. The list and the rules live in the member's `settings`; nothing
   is stored until the member changes something.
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
With no visible categories, the `category` question is left out and the request has three questions. Choice
values are stable ids (`cat_7`, `week`), never display names, so renaming a category doesn't change what the model
is choosing between. Each question has fixed `instructions`, kept in one file.

Category names and descriptions are written by members, and they travel in `questions`, outside `input_json`. So
they go through the same sanitizer: at most 40 characters for a name and 200 for a description, with the URL
rule applied. The payload limit (below) is measured on the **whole serialized request body**, questions
included, and the tests check the serialized request.

The `input` is one user message whose content is a single `{"type": "input_json", "data": {...}}` part, built by
the one payload builder described under "Privacy". Fixtures of a four-question and a three-question request, and
of mixed responses, live in `test/fixtures/decisions/`. Both providers are tested against them.

**Reading the answers.** Each answer is checked against the request:

- there is **at most one answer per question** `name`, and only for names that were asked. A duplicate drops
  both;
- its `type` matches the question's;
- a `choice` is one of that question's values, and `probabilities` holds each requested value exactly once, with
  nothing else. Each probability is in [0, 1], and together they sum to 1 ± 0.01;
- `confidence` and a predicate's `probability` are finite numbers in [0, 1].

- An answer that fails a check, or is a `refusal`, is dropped **on its own**: a refused `priority` can come with a
  usable `category`.
- An HTTP error, a timeout (10 s), or a body that isn't a decisions response drops **all** answers. The item gets
  one retry 10 min later, then stays unsorted.
- A `choice` gives `choice`, `probabilities` and `confidence`. A `predicate` gives `probability` only.

**The acceptance rule** is set from data, not assumed. **Every provider and model starts suggestion-only:**
nothing is auto-applied until it has passed on the hand-labeled evaluation set (see "Phase 0"). Passing means at
least 90% accuracy among the items it would auto-apply, while auto-applying at least 60% of them, at a chosen
`confidence` threshold. The approval records exactly what was evaluated: the provider, the exact
`DECISIONS_BASE_URL`, the model, the model revision when the server reports one (homeDecide does), and the
threshold. Auto-apply runs only while the configuration matches all of them. Each auto-applied answer must also
identify the approved model **immutably**: either a dated or pinned model id (not a moving alias), or the approved
revision reported by the server. An answer whose model identity can't be checked that way is only ever a
suggestion. Changing any of them, the endpoint or the threshold included, puts it back to
suggestion-only until the new setup is evaluated. Even then, only the **category** is auto-applied, and only when the top choice isn't `unsorted`.

For every answer, MyStash records the provider, the model, the full probabilities, the confidence and whether it
was auto-applied. An item's final category counts as a **label** only if you touched it: you corrected it,
accepted it, or confirmed it with the "Looks right" check on the item. Opening an item says nothing about its
category, so it doesn't count. An answer that nobody looked at isn't evidence,
so silence never counts as agreement. A small report shows, from those labels, accuracy among auto-applied items
and the share auto-applied.

Before applying an answer, the worker re-checks it against the item's current `version` and the current category
list (see "Precedence"). Accepting a suggestion from the UI sends the item's `version` the same way.

### Privacy: the operator opts in

The default is **`DECISIONS_PROVIDER=off`**: no model, and everything is sorted by you and by learned rules. This
follows Home Source's MagicIndex, where `MAGICINDEX_PROVIDER` is off until the operator sets it.

Configuring a provider is the opt-in. With any provider on, hosted or local, **one payload builder** makes every
request. Each field has its own cap, and the whole payload is capped at 4,000 characters:

| Field | Cap |
|---|---|
| Title, site | 300 characters each |
| Description, format hints | 500 |
| Shared text (only for links: a caption that came with the URL) | 500 |
| Excerpt: the readable text of a page, **a PDF's text or a note's text**. Notes and PDFs reach the model only through this field | 1,500 |
| URL, as `scheme://host/path` | 300 |
| Your five most recent corrections, as title plus the category picked | 5 × 120 |

- **When the whole request would be over 4,000 characters**, the required structure always stays: question names
  and types, choice ids, and the fixed instructions. Optional text is trimmed in this fixed order until it fits:
  1. the corrections;
  2. the excerpt, down to 500 characters;
  3. category descriptions, down to 80 characters each, then dropped;
  4. the description;
  5. the shared text.
  After the last trim the serialized body is measured again. If it is still over the limit (long titles, URLs or
  category names can do that), or if the required structure alone is over it, the item isn't classified and gets
  no suggestion.
- **One URL rule everywhere.** The query and fragment are dropped from the URL field **and from any URL found in
  another field's text**. They add nothing to sorting and can carry signatures or tokens.
- **The opt-in is checked when each request is sent,** not when work is queued. So turning the provider off
  stops requests at once, including during spike S2.
- Nothing else goes: no whole documents, no files, no images, nothing from other members' stashes.
- Tests pin both cases:
  - a full request fixture, with every cap and the URL rule exercised;
  - **zero** calls to a provider while it is off.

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
- **Score or refuse.** Answers keep the hosted schema, numeric `confidence` included. A backend that can't score
  a question's candidates answers that question with a `refusal`. It never invents a `confidence`, and never
  sends `null`. MyStash treats the refusal like any other: no suggestion.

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
| week | 7 days | 0.50 |
| someday | 30 days | 0.45 |

Let `t` be the time since `heatEpoch`, and `h0 = epochHeat` (the heat the clock restarted at, normally `b`):

- **Warming,** `0 ≤ t < H`: `heat = h0 + (1 − h0) · t / H`.
- **Hot,** `H ≤ t < 2H`: `heat = 1`.
- **Cooling,** `t ≥ 2H`: `heat = 0.5 ^ ((t − 2H) / H)`.

So a today item that has been ignored for a week is ice cold. A someday item cools over months.

### What restarts the clock

| Event | New `heatEpoch` | New `epochHeat` |
|---|---|---|
| Capture | now | `b` |
| Backlog import | the message's original date | `b` (someday). Their age cools them: items older than about 95 days arrive already Cooling |
| Reshare of an active item | now | `max(curve heat, b)` |
| Any change of the effective priority: set, accept, or clear (which falls back to someday) | now | `max(curve heat, new b)` |
| Restore from the Locker, including by resharing a Locker item | now | `b` |
| Pin, unpin, deadline edits, opening, reading | unchanged | unchanged |

"Curve heat" is the heat from the curve alone, **without** the pin and deadline floors. That way a temporary
floor is never baked into the next epoch. A URL has at most one item, whether active or in the Locker. So a
reshare matches one item, and if that item is in the Locker the reshare is a restore.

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

**`adriftSince`** is the start of the current unbroken Adrift stretch. It is computed, not stored, from the item's
**current** fields, so it doesn't depend on when anyone looked:

- From the curve alone, heat is exactly 0.2 (still Cooling) at `t = 2H + H·log₂5` after its epoch, and Adrift
  just after. That crossing is when the stretch starts, but `adriftSince` exists only once heat is strictly below
  0.2: 4.3 days for today, 30 days
  for week, 130 days for someday.
- **While an upcoming deadline's floor applies** (the 48 h before it), the item isn't Adrift and has no
  `adriftSince`, so it can't be in a review while it's Hot.
- **Once the deadline passes,** an unpinned item starts a **new** stretch at the deadline. An older crossing of
  the curve, from before the floor interrupted it, never counts.
- A pin means it isn't Adrift at all.
- After an edit (pin removed, deadline changed), the stretch is recomputed from the new fields as if they had
  always held.

Every item can say why it has its heat, in one line made from a template: "Hot — you said *this week*, 9 days ago", "Adrift — *someday*, untouched for 4 months", "Hot — the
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

Jettisoning also cancels the item's Remind Me reminder, as described under "Nag me". The cancel is recorded in the
same commit, and it outlives the item's purge until Remind Me confirms it.

Nothing is kept after the purge. A **Logbook** (just the title, the link and the date of items marked Done) is a
possible later addition.

The counts of Done and Overboard per month feed one small line on the page: "This month: 14 done, 22 overboard,
9 new." It is an honest score, not a goal.

### Auto-decay: the Overboard review

Once a week (on a day the member picks, Sunday morning by default), the review collects items that pass **one
eligibility check**. Building the screen and applying it both use the same function:

- the item is active (not in the Locker), **and**
- it is not pinned, **and**
- its `reviewKeptUntil` is unset or past, **and**
- either its deadline has passed, or `adriftSince` is 14 days ago or more.

It shows one screen listing them, with "Jettison all" and a "Keep" toggle per item.

- **Keep** sets `reviewKeptUntil` to 30 days from now. It doesn't change the priority or the heat.
- **Jettison all** sends the item ids and their versions. The server runs the same eligibility check on each one,
  in the member chain, and also requires the version to be unchanged. Items that fail are skipped, and the result
  says how many and why.

The review is only ever a suggestion. Nothing leaves the stash
unless you confirm it.

An optional weekly push says "8 items are adrift — review?" with a link to the review. It goes through Home
Push, through `PUSH_BASE_URL` like every other app.

### Nag me: Remind Me

"Nag me", set on an item, creates a **Remind Me reminder** for that member:

- the title is "Read: <item title>", and the link opens the item in MyStash;
- the time comes from the effective priority, always in the future:
  - today: 8 pm today if that is still ahead; at or after 8 pm, the next quarter hour plus 1 hour;
  - week: the next Saturday at 10 am that is at least 12 h away;
  - someday: 9 am on the first of next month.
  All three can be changed. The server checks a custom time: in the future, on a quarter hour (Remind Me's rule),
  and within a year;
- optionally "Until acknowledged", so Remind Me's acknowledge and snooze work as usual.

The reminder lives in Remind Me and is handled there, with snooze and Got it. MyStash cancels it when the item is
jettisoned.

**Intent first, calls after.** MyStash never calls Remind Me from a request handler. It records what it wants,
then a worker makes it so:

- The item holds `reminder: {gen, want, time, state}`, where `want` is `on` or `off`. Turning Nag me on increments
  `gen`. Every change is committed **before** any call to Remind Me.
- Each reminder is named by `ref = <namespace>:<memberId>:<itemId>:<gen>`. `namespace` is one random id for the
  whole of MyStash, kept in `live/app.json` and replaced after every restore (below). So a restored, older `gen` can
  never reuse a ref that Remind Me has already used or tombstoned. A new generation is a new reminder. Re-nagging after a restore
  or a change of time cancels the old generation and creates the new one.
- The worker reconciles each item's generations in order: it cancels every old generation that isn't confirmed
  cancelled, then creates the current one if `want` is `on`.
- **Cancels outlive items.** A pending cancel is kept in a member-level `pendingCancels` list, which is not
  part of the item. So purging the item can't drop it. It is removed only once Remind Me confirms.
- **After a restore,** MyStash's records are older than Remind Me's. Remind Me may hold reminders MyStash no
  longer knows about, including some for members missing from the restored copy. So, before any create:
  1. MyStash writes a new `namespace`, an incremented `resetGen` and "reset owed" to `live/app.json`, durably.
  2. It calls Remind Me's **reset** (below), which in **one transaction** does two things. It makes the new
     namespace the only one Remind Me accepts from MyStash. And it cancels, with tombstones, every active MyStash
     reminder for **every** member. A create from before the reset that commits afterwards is refused, because its
     ref is in the old namespace. So no stale reminder can slip in after the sweep.
  3. Once the reset is confirmed, MyStash clears "reset owed" and creates the wanted reminders afresh, under the
     new namespace.
  Creates stay paused while "reset owed" is set, and that mark survives a crash.
- **Resets are ordered.** Remind Me stores the last applied `resetGen` for each app, and a reset is applied only
  in a compare-and-set:
  - a higher generation is applied;
  - a repeat of the applied generation with the same namespace succeeds and sweeps nothing;
  - a lower generation is refused as `stale`.
  So a delayed reset can never switch back to an older namespace or cancel a newer namespace's reminders.

Remind Me has no API for other apps today, so this plan **extends Remind Me** (decided) with a small one:

- `POST /api/external/reminders`: create a one-time reminder for a member, from an app, with `ref`, title, time,
  link and "Until acknowledged";
- `DELETE /api/external/reminders/:app/:ref`: cancel it. Cancelling one that is already gone, or was never
  created, counts as success **and leaves a tombstone**. A later create with a tombstoned `ref` is refused as
  `gone`. So a create that arrives after its own cancel (a slow network, a retry) can never bring the nag back;
- the pair `(app, ref)` is unique, so a retried create returns the existing reminder instead of a second one;
- `POST /api/external/reset {app, namespace, resetGen}`: in one transaction, and only if `resetGen` is newer
  than the last one applied, accept only `namespace` from that app from now on, and cancel every active reminder
  from that app, for every member, leaving tombstones. A create is checked against the accepted namespace when it
  commits;
- Remind Me shows these reminders like any other, marked "from MyStash", and the member can edit or delete them
  there. A delete by the member counts as cancelled for MyStash too.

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
- **Links without one** (bot walls, logins, video): a card with the title, the description, and the cached lead
  image or a plain placeholder (never a remote image), and a big "Open original" button. YouTube plays through its
  privacy-enhanced embed, only after you tap.
- **PDFs:** shown inline by the browser's own PDF viewer, with "Download" always offered. Inline viewing is
  checked in Safari on iOS (in and outside the Home Base app), and in Chrome and Safari on a Mac, before slice
  acceptance.

"Open original" and "Links in this article" are drawn by the Reader itself, outside the snapshot frame, and only
for `http`/`https` URLs. They open in a new tab with `rel="noopener noreferrer"`.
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
- The snapshot has nothing clickable (see "Links"), so neither sandbox layer needs any permission at all. Both
  stay fully closed.
- The only image allowed is the lead image, cached locally at enrichment time and served from `'self'`, so
  reading never tells a site when or where you read it.

**Files:**

There are two routes, and both check ownership:

| Route | Serves |
|---|---|
| `GET /api/items/:id/view` | PDFs and images only, `inline` |
| `GET /api/items/:id/download` | Any file, always `Content-Disposition: attachment` |

Both routes send an explicit MIME type taken from the bytes, `nosniff` and `no-store`, on every response,
including range responses.

- PDFs on `view` get a CSP of `default-src 'none'; object-src 'self'; frame-ancestors 'self'`. They don't get the
  `sandbox` directive, because Chrome won't render a PDF inside a sandbox (the reason Home Drop exempts PDFs as
  well).
- **Inline PDFs require MyStash's own hostname.** That hostname is what keeps a hostile PDF away from other apps'
  cookies and pages. If an install runs without one, `view` refuses PDFs and the Reader offers only Download.
- Images on `view`: PNG, JPEG and WebP only, with the snapshot's CSP. SVG and everything else only ever go through
  `download`.
- The exact headers are tested on direct loads and embedded views in the browsers listed above.

Every item, snapshot and file route checks that the item belongs to the member asking. A browser test proves that
another member gets a `404` for each of them, and that a snapshot containing a `<script>`, a remote image and a
`<form>` runs and loads none of them.

Inside the Home Base app, all of this is the ordinary web view, so no native reader is needed. Offline reading
on a plane would be the first reason to build one (see "Later").

## Storage

Files, no database, following Home Drop and Home Watch. The access pattern fits: one writer process, a few
hundred to a few thousand items per member, every query is "this member's items", and the whole set fits in
memory.

Two top-level directories in the checkout, both git-ignored. Home Base storage paths must be single names, so
these sit at the top level:

```
live/
  members/<memberId>/
    stash.json        everything about the member: items (active and Locker), owed work, pending reminder
                      cancels, categories, learned rules, counts, idempotency keys
                      (30 days), token hash
    blobs/<sha256>    snapshots, files, cached images, named by content hash
    incoming/         uploads in progress
  publish.json        the last published snapshot's id and fingerprint
history/              published snapshots (storage.paths: ['history'], the only backed-up directory)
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
results, sweeps run and snapshots are published through the same chain, and workers check the item's `version`
first.

**If a write fails after the rename** (the directory `fsync` fails), the in-memory state may no longer match the
disk. That member's store is taken out of service (`503`), and it is reloaded from disk before any other write.

**Startup:**

- load **every** member's `stash.json`, and rebuild the work queue from items' `work` and the
  `pendingCancels` lists;
- in each member's chain, remove files left in `incoming/` and blobs that no item, active or Locker, refers to.

Blobs are per member, so a blob is deleted only when the last reference to it in that member's committed state is
gone. **Purges** remove the reference first and delete the blob afterwards. A crash in between leaves an
unreferenced blob, which the next sweep removes.

A member with 2,000 items has a file of about 2 MB, so rewriting it on each change costs milliseconds. If that
ever becomes slow, the fix is a journal plus periodic compaction, as Home Watch does. Phase 1 doesn't need it.

### Quota

Each member has a quota: 2 GB by default, configurable, and shown on Settings. It counts every blob the member's
items refer to, whether active or in the Locker: files, snapshots and cached images. The key lookup and the reservation are **one step** in the member chain:

- a capture whose key is already committed gets its receipt again, even when the stash is now full;
- a capture whose key is **in flight** (being uploaded by an earlier request) waits for that request and shares
  its result, through an in-memory map from key to pending result;
- otherwise the upload **reserves** its declared size, in the same step.

The check inside the final commit stays as the last guard. An upload reserves its declared size before streaming, and the stream is cut off if it goes past that size.
Enrichment counts the actual bytes it writes. A reservation is released when the commit succeeds or the upload
fails. A blob shared by two items counts once.

### Backups: a published snapshot, as in Home Watch

Home Base backs up each storage path with `tar` while the app runs, and has no pre-backup hook. If anything changes
during the read, `tar` fails and Home Base writes no completion marker, so that backup fails cleanly. MyStash
therefore uses **Home Watch's published-snapshot design** (homeWatch `docs/plan-phase-1.md`, "Backups") as it
stands:

- **The app never writes `history/` in place.** A publish goes in this order:
  1. Build `live/.staging-<id>/` outside `history/`, including a marker file `IDENTITY`, and `fsync` it.
  2. Hard-link that marker to `live/markers/<id>`, and `fsync` `live/markers/`. If that directory was just
     created, `fsync` its parent too. This happens before the intent, so a recorded inode always has a durable
     link holding it.
  3. Write an intent record naming the id and the marker's device and inode. `fsync` the record **and its
     directory**, so the intent can't vanish in a power loss.
  4. Rename the staging directory to `history/snap-<id>` in one step, and `fsync` `history/`.
  5. Record the id and identity in `publish.json`, durably.
  6. Remove snapshots older than the previous one, along with their links in `live/markers/`.
- **A snapshot's identity** is the device and inode of its `IDENTITY` marker. A rename keeps the inode, and a
  permissions or ownership repair doesn't change it. The hard link in `live/markers/` keeps the inode in use, so
  the filesystem can never hand that number to another file while it is tracked. Re-extracting from a backup
  always creates a new file, and therefore a new inode: the archive holds `history/` only, never `live/markers/`.
  This works on any filesystem. The ctime used by Home Watch is not used, because a `chmod` changes it.
- **Each member is copied inside that member's chain:** its `stash.json` as of one commit, plus hard links to the
  blobs it refers to. A purge can't run in between, so a snapshot never names a blob it lacks. Before the rename,
  a manifest lists every member and blob, and `COMPLETE` is written last.
- **When:** 15 minutes after the first change since the last publish, then hourly. Token replacement and any
  change to the members' settings publish at once. Publishing rarely keeps collisions with `tar` rare. A backup
  that does collide fails cleanly, and the next one succeeds.
- **A restore is detected by identity,** not by comparing ages. At startup, the newest valid snapshot in
  `history/` is one of three cases:
  - its name and identity match `publish.json`: nothing happened;
  - it is the snapshot named by an unfinished intent, **and** its identity matches the identity in that intent:
    the app's own publish was interrupted. Finish recording it;
  - anything else, including a snapshot with the intended name but a different identity, which is a restore of
    that same snapshot: treat it as a restore.
  An ordinary restart therefore keeps `live/` as it is, including captures newer than the last backup. Tests
  cover five cases: a plain restart, a publish interrupted before and after the rename, a restore of the intended
  snapshot, and a `chmod` of `history/`.
- **After a restore,** the newest valid snapshot replaces `live/`. Captures made after it are lost: the one honest
  limit, which the page states. Two things are deliberately **not** trusted from the old snapshot:
  - **Stash tokens:** every token is marked "replace before use", so a token replaced after the backup can't come
    back to life.
  - **Model sorting** is paused until the operator confirms on Settings, because Home Base restores the env file
    too.
  - **Nag me:** the reset with Remind Me runs before any new reminder is created (see "Nag me").
- **Before the household uses it:** one backup and one restore on Home Base's real path, during the operator's
  trial (see "Build slices").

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
| `GET /api/items/:id/view` | A PDF or image, inline, as described in "Reading" |
| `GET /api/items/:id/download` | Any file, as an attachment |
| `POST /api/items/:id/nag` · `DELETE …/nag` | Create or cancel the Remind Me reminder |
| `GET /api/review` · `POST /api/review` | The Overboard review: get it, then apply it with ids and versions |
| `POST /api/items/:id/category` | `{category}`: you sort it. Answers with the item, the site it taught, and how many others followed |
| `POST /api/categories` | Add `{name, description}`. The list itself comes with `GET /api/items` |
| `POST /api/categories/:id/edit` · `…/merge` | Rename, reword, hide or show; merge `{into}` (into `unsorted` removes it) |
| `GET /api/settings` · `PUT /api/settings` · `POST /api/token` | Settings, token rotation |

## Home Base

A catalog entry, `my-stash`:

- `runtime.kind: node`, `listen: unix`, `identity: tailnet`;
- `network.dedicatedHostname: true`, `preferredMountPath: '/stash/'`, `clientMaxBodySize: '30M'`;
- `database: { engine: 'none' }`;
- `storage.paths: ['history']`. The app publishes snapshots there itself; no Home Base change is needed;
- `systemPackages: ['poppler-utils']`;
- env: `DECISIONS_*`, `STASH_ACCEPT_CONFIDENCE`, `HOUSEHOLD_FETCH_DENY`, `PUSH_BASE_URL`, `APP_PUBLIC_URL`,
  `HOUSEHOLD_TIMEZONE`, and the shared secret for the Remind Me link. Settings the operator changes are kept across updates
  (`preserveExistingKeys`).

## Build slices

Each slice is a few-file PR with its own tests, reviewed before merging.

**Deliverable 0, done: the clickable mock-up** of the Heat list, Map, both share sheets, Reader and Overboard
review, using made-up items and the heat formulas above. Eric reviewed it on 2026-12-02 ("hit all the notes and
it's clean"). Pages are built to match it.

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

1. **First deployable slice, for the operator's trial:**
   - the server, `/api/health` and suite identity;
   - the per-member store with one-commit writes and the `work` and `version` fields;
   - URL and text intake on both routes, with idempotency, the generic receipt and the token route exception;
   - the basic dedup key (the global tracking parameters only);
   - a minimal list page;
   - the URL-and-text Shortcut with its install page.
   Tested on a phone through the real ingress. From here on, the operator can share.
2. **Backups:** the published snapshot, restore detection, then one backup and restore on Home Base's real path.
   Only after this does the rest of the household get access.
3. Background work: the worker loop, startup recovery of all members, the content fetch policy and the
   operator-services client (no parsing yet).
4. Metadata: Open Graph, JSON-LD and oEmbed, the dedup key's site rules, reshare.
5. Heat: a pure library with table-driven tests, wired into the items API.
6. Locker: jettison, restore, purge, startup sweep and quota, all as store transitions, with no UI.
7. Page 1: the Heat list, item cards, jettison and restore buttons, the Locker view, built to the mock-up.
8. Snapshots: Readability with sanitizing and link extraction, the cached lead image, the sandboxed snapshot
   route and the Reader.
9. Files: upload on both routes (the Shortcut gains PDFs), PDF extraction in a child process, `view` and
   `download`, fetched PDFs attached to their links, and the inline PDF check.
10. Categories: editor, manual sorting, learned site rules.
11. Decisions client: wire format and fixtures, the payload builder, suggestion-only by default, acceptance
    after evaluation, the accuracy report. Off until the operator configures a provider.
12. Overboard review and the weekly push.
13. The bookmarklet and the `stash` CLI.
14. Backlog import script (local only).

The catalog entry is a separate homeBase PR, alongside slice 1.

**Phase 2: native and follow-through:**

1. The share extension in the Home Base app (sovereignShell): capture, with no queue.
2. The extension's offline queue: App Group, background session and draining.
3. The Remind Me API (a remindMe plan, then its PRs) and the Home Base link between the two apps.
4. Nag me in MyStash (intent, generations, pending cancels), then the native sheet's "Nag me" switch.
5. The Map layout for wide screens.
6. homeDecide, the local `/v1/decisions` server (its own plan), if S2 says a local model is good enough.

## How we'll know it works

- **The iMessage thread stops growing.** Two weeks after the Shortcut works, the self-thread gets no new links.
- **Stashing a link takes under 2 s** from tapping share to "Stashed", on cellular over the tailnet.
- **Sorting:** at least 90% of auto-applied categories are right, with at least 60% of items auto-applied.
  Measured on the evaluation set first, then from items you have touched.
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

## Defaults taken when the plan was approved

On 2026-12-02 Eric approved the plan after seeing the mock-up ("let's ship it"). The questions still open then
are settled by the plan's recommendations. Any of them can be revisited, and none blocks phase 1:

2. **Share sheet:** Shortcut first, then a share extension inside the Home Base app.
5. **After jettison:** no Logbook in phase 1. Items are deleted after the 30-day Locker. A Logbook can be added
   later without migration trouble, but only for items jettisoned from then on.
6. **Auto-decay:** weekly suggestions only.
7. **Privacy within the family:** private from everyone, including parents.
8. **Images in the reader:** the lead image only, cached locally.
10. **Own hostname:** yes, `dedicatedHostname: true`.

## Still to learn (not blocking)

- **Local model host** for spike S2: the machine Home Source's MagicIndex uses, or another.
- **Someday's curve.** Settled for now on 2026-12-04, after real use showed every No-rush item in Cooling: week
  starts at 0.50 and someday at 0.45, so a fresh choice reads as Warm. As a result, an untouched someday item
  turns Hot about 16 days after it was stashed (it was 21), stays Hot until about day 72 (its heat starts falling from 1 at day 60), then cools: Cooling from
  about day 95, Adrift from about day 130. Week turns Hot after 3.5 days (it was 4.1). Still constants, to tune
  against real use.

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
- **Codex round 2** (2026-12-02): 5 high and 8 medium findings, all folded in.
  - **High:**
    - Home Base storage paths must be single names, and Home Base has no pre-backup hook: so a top-level
      `history/`, with Home Watch's published snapshots and restore detection, and backups proven before the
      household gets access;
    - publishing inside each member's chain, so a snapshot never names a missing blob; a restore never trusts old
      tokens or the model opt-in;
    - one `Idempotency-Key` per capture for every client, checked inside the commit, kept 30 days;
    - one payload builder with per-field and total caps; the URL rule applies inside any text; the opt-in is
      checked when each request is sent;
    - Nag me as intent plus generations, a worker that reconciles them, pending cancels that outlive purges, and
      Remind Me tombstones.
  - **Medium:**
    - all members loaded at startup; a store taken out of service after a failed `fsync`; quota by actual bytes;
    - the token shown once; the generated-ingress test includes a tagged device;
    - epochs seeded from the curve alone; clearing a priority restarts the clock; `adriftSince` defined; one
      review eligibility check; reminder time edge cases;
    - answers validated against the request; three- and four-question fixtures; a local server scores or
      refuses;
    - suggestion-only until evaluated; silence never counts as a label;
    - a separate client for operator services; no remote images in the Reader card;
    - links moved out of the snapshot into the Reader's chrome; `view` and `download` routes; inline PDFs need
      the own hostname;
    - the mock-up as deliverable 0; a URL-and-text Shortcut first; PDFs in slice 9; fetched PDFs stay links.
- **Codex round 3** (2026-12-02): 2 high, 4 medium and 1 low finding, all folded in.
  - **High:**
    - restore detection by directory identity (device, inode, birth time), recorded in the intent **before** the
      rename, so neither an interrupted publish nor a `chmod` can be mistaken;
    - Nag me after a restore: a fresh ref namespace, and a reconcile against Remind Me's list before any create.
  - **Medium:**
    - look up the idempotency key before reserving quota;
    - category names and descriptions capped and sanitized, with the limit measured on the whole request;
    - no `adriftSince` while a deadline's floor applies, and a new stretch starts when the deadline passes;
    - one answer per question, and distributions keyed exactly to the requested choices;
    - approval bound to the provider, model and threshold together, and only explicit confirmations count as
      labels.
  - **Low:** slice numbers for PDFs.
- **Codex round 4** (2026-12-02): it confirmed answer validation and the slice numbers. It found 2 high, 3 medium
  and 1 low finding in the rest, all folded in:
  - **High:**
    - the intent's directory is `fsync`ed before the rename;
    - identity is a marker file's inode, held by a hard link outside `history/`, so it works without birth time;
    - Remind Me's atomic reset: it switches the namespace, sweeps every member, and refuses stale creates when
      they commit.
  - **Medium:**
    - the key lookup and the reservation in one step, with in-flight keys shared;
    - an overflow rule for the whole-request limit;
    - approval bound to the exact endpoint, the model revision and each answer's reported model.
  - **Low:** `adriftSince` exists only strictly below 0.2.
- **Codex round 5** (2026-12-02): it confirmed the single-step key lookup and `adriftSince`. It found 2 high and
  2 medium findings, folded in:
  - **High:** `live/markers/` is `fsync`ed before the intent; resets carry a `resetGen` applied by
    compare-and-set.
  - **Medium:** the serialized size is rechecked after trimming; auto-apply needs an immutable model identity.
  - These last fixes were not re-reviewed before merging. The Remind Me plan and backup slice 2 review them again
    in code.
