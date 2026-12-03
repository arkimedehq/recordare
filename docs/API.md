# API contracts v1

> Since D50 (2026-10-09) Recordare has no consent flag: every memory stores what its client sends; the on/off switch
> belongs to the client platform (WORK_PLAN 8.1).

Status: **M1 contracts, revision 3** (2026-10-03): consistency + security reviews applied, then split
into deployment profiles (§0) so v1 stays focused on the twin.
**Built (2026-10-08)**: §2 ingest (with `…/end`), §3 MCP tools (as noted per tool) and the pre-turn memory context
(`POST api/v1/context`, with `ingest`), the §4 rows the host diary needs (WORK_PLAN 4.7), `GET / PATCH api/v1/me`, §5
client library, the admin API and console, live telemetry and the atlas snapshot; `GET api/v1/health` (no auth:
liveness and database reachability). **Built (2026-10-10, WORK_PLAN 8.9, D49)**: learned sources — §2 source ingest,
§3 `search_knowledge` / `learn_source`, the §4 source rows. Sections or rows marked **not built yet (v1 plan)** are the contract still to
build (the public-profile cross-client link codes, `Idempotency-Key`; the rest of §4 built 2026-10-12; OpenAPI built 2026-10-18).
**Built (2026-10-14, D51)**: the holder's channel identities by one-time code (`me/link-codes`, `me/identities`, §4).
Client-neutral: nothing here is specific to Arkimede. Data model: `DATA_MODEL.md`. Two integration
levels (vision → Architecture): **basic** = MCP tools only; **full** = REST ingest + MCP + read API
+ SDK.

Conventions: JSON over HTTPS; controllers hard-code `api/v1/…` (no global prefix); ISO 8601 with
offset; uuids; errors as RFC 9457 problem details (`{type, title, status, detail, code}`); zod
schemas are the single source of truth and generate `GET /api/v1/openapi.json` (**built 2026-10-18**: OpenAPI 3.1, no
authentication; paths, scopes, path / query parameters and request bodies from the routes and their zod schemas, the JSON
answers from each route's response schema (`@Returns`: checked against every response in the tests, and by the compiler
against the handler and the client library's types; admin and Atlas answers are loose objects), RFC 9457 errors); pagination
`?cursor&limit` → `{items, nextCursor}` (as built only `GET api/v1/episodes` pages; the other §4 lists return plain
arrays); every non-idempotent POST accepts an `Idempotency-Key`
header (24 h replay window, same response returned — **not built yet**; ingest is idempotent on message ids).
Request bodies: JSON up to `MAX_REQUEST_BYTES` (default 16 MB, `KNOBS.md`); a bigger body → `413` `payload_too_large`,
malformed JSON → `400` `invalid_json` (both problem details, never a 500). A learned source bigger than that arrives in
parts (§2).

## 0. Deployment profiles (D33)

| Profile | For | Contents |
|---|---|---|
| **v1 — home / research** (built now) | One installation run by its operator(s) and their own clients (Arkimede, Claude Code, the research simulator) | Memories and identities created by the **admin API**; client API keys; **personal access tokens** for MCP-only clients (created via admin API); hashed credentials and simple scopes; per-memory isolation; conversation resolved by Recordare (the viewer filter on answers is gone with D50: privacy and disclosure come later); `author_role` provenance; forgetting that sticks |
| **Public** (deferred — M7 / public release) | Recordare as a service for people the operator does not know | Holder login (email magic link, verified email, holder pages), OAuth 2.1 for MCP connectors, holder-driven link codes + revocation UI, `read_audit`, persistent idempotency table, backup-retention policy and provider-retention notice, export restricted to holder sessions; network-level protection (firewall / WAF / rate limits) in front |

Items marked **(public profile)** below are specified so the design stays coherent, but are not
built in v1. Nothing in the public profile changes memory rows, so enabling it later needs no data
migration.

## 1. Identity, authentication, conversation context (tasks 1.1, 1.5 → D24)

### Model
- **Memory** (the `memories` row, D50): the memory of one client account — an agent's. Its own person row carries
  the account's name (in a personal memory, the name of "I"). **Contacts**: the people a memory knows, persons scoped to
  that memory only (the same human in two memories is two unrelated contacts).
- **Client**: a platform integration (Arkimede installation, Claude Desktop setup, import tool).
- **External identity** (WORK_PLAN 8.3): `account` (`clientId + externalUserId` → the memory that client account opens)
  or `participant` (a client's participant id `clientId + externalId`, or a channel id `telegram:…`, `phone:+39…`,
  `email:…` → the self or a contact **of one memory**); only verified participant bindings identify interlocutors, and
  a participant identity never opens a memory.

### Holder authentication (public profile)
**v1**: memories are created by the admin (`POST api/v1/admin/memories`), or auto-provisioned at a client's first
request when that client allows it (`autoProvision`, named after the client's user id until the client renames them;
editing, deleting or ending a conversation never provisions: 404 for a user without a memory, like an unknown conversation);
personal tokens and identity bindings are managed through the admin API (and its console,
§6) — as built no route lets a personal token change them; there are no holder pages. Nightly consolidation runs on its own (`CONSOLIDATION_HOUR`, the memory's timezone); `POST api/v1/admin/memories/:id/consolidate` runs it now (honours `X-Recordare-Now` where allowed); `POST api/v1/admin/memories/:id/review-facts` runs the facts review alone now (WORK_PLAN 5.6, same lock as the consolidation); `POST api/v1/admin/memories/:id/patterns` runs the recurring-pattern pass alone now, whatever the profile (WORK_PLAN 5.4, same lock; → `{calls, written, retired, failed}`). Quality profile (D35): `qualityProfile` `economy | balanced | full` on memory create /
`PATCH api/v1/admin/memories/:id` (`null` = the installation default `QUALITY_PROFILE`, `balanced` unless set). The same
routes take `mode` `personal | entity` (D50: `personal` — the account holder is "I", undeclared input is the memory's
own; `entity` — a memory shared by everyone using the account, a home device, a robot, a place: undeclared input is
"someone"'s) and `gender` `masculine | feminine | neutral` (the first person in gendered languages, default
`masculine`), and `PATCH` takes `displayName` (a client's later sync of its user's name overwrites it: the name follows the platform).

**Public profile**: holders log in to Recordare's own pages with an **email magic link** (no passwords; passkeys and
OIDC later). The holder session is needed for: creating link
codes, revoking clients, authorising OAuth MCP clients, creating personal tokens, exports, the
self-service diary.
- The holder's email is set **only** through a verification mail the holder opens (claim flow); it is
  never taken from client or ingest payloads, and changing it requires the current holder session
  plus verification of the new address.
- Magic links: single use, ≤ 15 min, rate-limited per address and IP, bound to the browser that
  requested them; new-login notifications by email.
- An auto-provisioned memory (created by a client) has no email until claimed: until then its
  memory is exactly as protected as that client's key, and it has no holder pages. Host toggles
  (e.g. Arkimede's "enable diary") **open Recordare's holder page**; they never change memory settings
  with the client key.

### Credentials (D24)
| Level | Credential | Acts as |
|---|---|---|
| Full | **Client API key** `Authorization: Bearer rk_…` | Memories mapped to that client, selected per request with `X-Recordare-User: <externalUserId>` |
| Basic | **Personal access token** `rp_…`, bound to one memory + one client, created by the holder (holder session; v1: by the admin, `POST api/v1/admin/memories/:id/tokens {clientId, scopes, expiresAt?}`) — for header-capable MCP clients (Claude Code, Cursor, SDKs); with `ingest` and `read` too it also serves full-level connectors for one person (`connectors/`). Disabling its client stops it | That memory |
| Basic (OAuth) — public profile | **OAuth 2.1** per the MCP authorization spec (code + PKCE, dynamic client registration, protected-resource metadata); the holder logs in (magic link) and consents — for clients that require it (Claude Desktop / claude.ai connectors). Scheduled for M6; personal tokens cover M3–M5 | That memory |
| Admin | API key with scope `admin` (v1: the installation's single `ADMIN_API_KEY`, set in its environment) | Installation management |

### Scopes
| Scope | Allows |
|---|---|
| `ingest` | §2 ingest, edits, deletions, `…/end` of the client's own conversations; §2 learned sources (`api/v1/ingest/sources…`); §4d procedures, their variants and runs (`POST api/v1/procedures…`); `ingest` inside `POST api/v1/context`; `PATCH api/v1/me`; D51 link codes and the holder's identities (`POST api/v1/me/link-codes`, confirm / reject / unlink) |
| `mcp` | §3 tools (reads + `log_episode`, `remember`, `learn_source`, `learn_procedure`, `report_procedure_run`, `correct_episode`, `forget_episode`) |
| `read` | §4 GET endpoints (`GET api/v1/sources` and §4d `GET api/v1/procedures` included), `GET api/v1/me`, `GET api/v1/me/identities`, `POST api/v1/context`, `GET api/v1/charter` |
| `write` | §4 manual entries, corrections, forgetting (a learned source and a §4d procedure included), fact / note edits |
| `memory_settings` | `PATCH settings` (locale, timezone, quality profile) — never client API keys. v1: the memory's personal token (the admin uses `PATCH api/v1/admin/memories/:id`); public profile: holder sessions / holder-created tokens |
| `export` | §4 export jobs — v1: the memory's personal token; public profile: holder sessions only, expiring download |
| `erase` | `DELETE api/v1/me` — erase the whole memory (WORK_PLAN 8.13); given only when asked for, to a client key (a platform deleting its users' accounts) or a personal token |
| `admin` | `api/v1/admin/…` (as built: only the `ADMIN_API_KEY` credential; a key or token listing `admin` gets no admin route) |

Client keys are created with `ingest`, `mcp`, `read`, `write`, `erase` only (`POST api/v1/admin/clients/:id/keys {scopes}`);
`admin`, `memory_settings` and `export` are never given to a client key.

Keys and tokens: argon2id hashes, shown once, visible prefix, rotation by create + revoke. A
client can never mint tokens for another client. `Idempotency-Key` replays are scoped to
`(credential, memory, method + path)`; v1 keeps them in Redis for 24 h (persistent table in the
public profile).

### Conversation context — no viewer filter, private memories apart (D50, WORK_PLAN 8.2; D52)
**Behaviour now (2026-10-09)**: every answer — MCP recall, the memory context — uses the **whole memory**, in every
conversation: one only the holder takes part in, a shared or group conversation, a conversation Recordare has not stored,
or no conversation at all. Who may be told what (privacy, disclosure) comes later (WORK_PLAN 8.12); the `audience` /
`disclosure` columns are still written, so that work starts from recorded data. **Per-memory isolation stays**: a
request only ever opens the memory its credential and `X-Recordare-User` name.

**Private memories (D52, 2026-10-27)**: a message declared private (§2) is told only to whoever it belongs to and, in a
personal memory, to the holder; the admin reads everything. **Who reads** is the author of the conversation's latest
person's turn (`user` / `other`, as of the request's time): the holder of a personal memory (an undeclared `user` turn,
the self, `own` content) reads everything, an identified contact the public and their own, anyone unidentified ("someone",
and in an entity memory every undeclared speaker) the public only. Without a conversation (§4, a personal token) the
reader is the account: the holder of a personal memory; in an entity memory nobody but the agent knows private things, so
the public only. Episodes, facts and notes follow the messages they rest on (their evidence, directly or through an
episode): one is hidden when any message behind it is private to someone else (it fails closed: a public "I won't say a
word" next to the secret must not make it public); an item with no message behind it is public. A correction keeps the privacy of what it
corrects. This applies to every read: MCP recall (`search_episodes` with its chat excerpts and my replies,
`search_memory`, `search_knowledge`'s episodes), the memory context and its self card, the read API (§4, details and
their evidence, cards, the notes feed: a note the reader may not see comes as `note: null`), exports; `correct_episode` /
`forget_episode` see only what their reader may see (404 otherwise). A memory with no private message is read as before.

The conversation is still **resolved by Recordare, never asserted by the client or the LLM**, from
`X-Recordare-Conversation: <externalConversationId>` (MCP calls may carry it as `_meta.recordare.conversation` instead),
against the conversations this client has ingested for the memory. It is used for:
- **MCP writes** (`log_episode`, `remember`, `correct_episode`, `forget_episode`): they need a resolvable context — an
  ingested conversation (its recent messages are the evidence of the write), or a personal token (memory-direct; without
  a stored conversation the holder's recent messages from this client count). A client key without one gets
  `"cannot write here"`.
- leaving the current turn out of the chat excerpts (`fromChats`), and the `recall_log` row.

`X-Recordare-Viewers` and `_meta.recordare.viewers` are **gone** (they could only narrow what the viewer filter
returned): Recordare ignores them. The `"nothing to show here"` notice is gone too.

*Superseded (phase-1 rule, D24 / D33 → D50)*: memories — and raw data derived from chats — were returned only when the
viewers were exactly the holder (client keys needed a resolvable conversation whose participants were only the holder;
extra viewers could only narrow); otherwise an empty answer with `"nothing to show here"`. Kept here as the starting
point of the later privacy work (`RESEARCH_NOTES.md` H2).

### Linking the same person across clients
**v1**: the admin binds identities (`POST api/v1/admin/identities`, §1 admin routes): an `account` to a memory, a
`participant` to the self or a contact of one memory; binding an id already bound, an account to a person that is not a
memory, or a participant to a person outside that memory fails with a generic `400 cannot_link`. Ingest also creates
participant identities (§2).

**The holder's channel identities (D51, built 2026-10-14)**: in a personal memory a channel sender (a Telegram account
writing to the agent…) speaks as "I" only once the holder has linked it — by a one-time code sent from that channel and
the holder's confirmation (§2 link codes, §4 `me/link-codes`, `me/identities`; admin: `POST memories/:id/link-codes`,
`POST memories/:id/link-claims/:claim/confirm`, `DELETE memories/:id/link-claims/:claim`). The holder is never inferred
from names or content; connectors' explicit lists of the holder's senders stay valid.

**Public profile** (the paths below are not built; `me/link-codes` and `me/identities` are now D51's — this
cross-client link will need its own):
1. In a **holder session**, the holder picks the target client and creates a link code
   (`POST api/v1/me/link-codes {clientId}` → `{code, expiresAt}`, single use, 10 min), seeing what
   that client will get: episodes and facts of all clients; raw chats only of its own conversations
   (`clients.raw_log_scope = own`, widenable by the holder).
2. That client submits it: `POST api/v1/identities/link {code, externalUserId}`; redemption by any
   other client is rejected. The holder receives a notification.
3. If the `externalUserId` is already bound to another memory, the link fails with a generic
   `400 cannot_link` (no hint that the id exists) — a holder link never merges memories (two contacts of one memory can be
   merged by the admin: "Admin console" below).
4. The holder can list and revoke connected clients and identities at any time:
   `GET api/v1/me/identities`, `DELETE api/v1/me/identities/{id}` (holder session).

Admin (`api/v1/admin/…`), built: `POST clients {name, kind: platform | mcp_client | import, autoProvision?,
rawLogScope?}`, `GET clients`, `PATCH clients/:id`, `POST clients/:id/keys {scopes}` (→ `{id, key, prefix}`, the key
shown once), `DELETE keys/:id`, `POST memories {displayName, mode? (personal | entity), gender? (masculine | feminine |
neutral), locale? (BCP 47, e.g. it, en, pt-BR), timezone?, qualityProfile?}`, `PATCH memories/:id` (same fields; the admin may change the
mode of a memory that is not empty), `GET persons`, `POST identities {kind: account, personId (a memory), clientId,
externalId} | {kind: participant, memoryId (the memory), personId (its self or one of its contacts), clientId |
channel (exactly one), externalId, verified?}`, `DELETE identities/:id`,
`POST memories/:id/tokens` (→ `{id, token, prefix}`), `DELETE tokens/:id`, `POST memories/:id/link-codes` (D51 → `{code,
expiresAt}`; 409 `memory_not_personal`), `POST memories/:id/link-claims/:claim/confirm` / `DELETE
memories/:id/link-claims/:claim` (→ 204), `POST memories/:id/consolidate`,
`POST memories/:id/review-facts`, `POST memories/:id/patterns`, `POST memories/:id/thoughts` (the thought pass alone, D53), `POST memories/:id/initiatives` (the initiative sweep alone, 8.12c), `POST / GET clients/:id/webhooks`, `DELETE webhooks/:id` (§4b), `GET memories` (memories with their size, for the atlas), `GET memories/:id/atlas`,
`GET telemetry/stream` (§6; the console routes are described there). Revocations take effect at once (the credential
cache is cleared). `DELETE memories/:id?confirm=<the same id>` erases the whole memory (WORK_PLAN 8.13) → `200 {erased:
{conversations, messages, episodes, facts, notes, digests, sources, contacts}}`; 400 `confirm_mismatch` without the
matching id, 404 when there is no such memory (`DATA_MODEL.md` → forgetting and deletion).

## 2. REST ingest (task 1.2) — full integration

### `POST api/v1/ingest/messages` (scope `ingest`)
A client key names the person with `X-Recordare-User`; a personal token with `ingest` ingests for its memory (the
connectors for one person). The admin credential cannot ingest (403).
```ts
{
  conversation: {
    externalId: string;
    source?: "chat" | "voice" | "import_chat" | "import_social" | "import_email"
           | "import_notes" | "interview"
           | "document" | "perception" | "ambient";       // default "chat"
                                                   // "ambient": speech a device heard in the room (WORK_PLAN 6.5) —
                                                   // its facts and notes stay pending until their person says them
                                                   // again elsewhere; a link code heard there is never a claim
    channel?: string; title?: string;              // title: a group chat's name, given to the extraction
    direct?: boolean;                              // a one-to-one chat (true) or a group (false); unknown when
                                                   // missing (D51: a link code is never accepted in a group)
    private?: boolean;                             // a private chat (D52): every message of the request is private
    participants?: Array<{
      ref: string; role: "holder" | "assistant" | "other"; displayName?: string;
      identity?: { channel: string; externalId: string } | { externalUserId: string };
      // resolved inside this memory only: its participant identity, or the account's own
      // user id (the self); seen for the first time → a new contact of this memory
      // (named after displayName); an unverified binding identifies nobody
    }>;
  };
  messages: Array<{                       // max 500, any order
    externalId: string;
    role: "user" | "assistant" | "tool" | "other";        // "system" is rejected (may carry secrets)
    toolName?: string;                    // role "tool": agent tool calls / results (D30)
    authorRef?: string;
    content: string;                      // verbatim, ≤ 64 KB
    sentAt: string;                       // reference time for date resolution
    upsert?: boolean;                     // true: same externalId with new content = edit
    own?: boolean;                        // the agent's own content (knowledge given to it, its
                                          // perceptions, a document); role user | other only
    private?: boolean;                    // D52: told only to whoever said it (and to a personal
                                          // memory's holder); replies after it follow (see below)
  }>;
  hints?: { conversationEnded?: boolean };
}
```
Response **`200`** after the raw rows are written synchronously (extraction is always async):
`{conversationId, accepted, duplicates, conflicts: [externalId…]}`.
- Same `externalId` and same content → duplicate (ignored). Same `externalId`, different content →
  listed in `conflicts` (`409`-style per item) unless `upsert: true`, which records an edit.
- **No consent flag** (D50): every accepted message is stored, extracted and consolidated. Whether a memory is on is
  the client platform's switch: when it is off, the client does not send. Existing memories stay until they are
  deleted.
- Each accepted batch (re)schedules the conversation's idle job (D1, D5, global delay); messages
  are extracted when pending, by `sentAt`, so late or out-of-order messages are never skipped.
- **Attribution** (D50, WORK_PLAN 8.3): every message records who said it, as knowledge — `author_kind` `self` (personal
  memory: a `user` turn without another author, the `holder` participant, the account's own user id; method `account`),
  `contact` (a participant with an identity; method `client_assertion` for a client's user id, `declared` for a channel
  id), `someone` (anyone unidentified, and in an entity memory the account's speaker; method `none`), `agent`
  (`assistant`), `tool`, `own` (`own: true`) — with a confidence (1, or none when nothing was established). Not exposed
  by the read API yet. The extraction prompts show it (8.4, 8.5): `own` content and the assistant's turns are the
  agent's own ("me") in both modes.
- **Private messages** (D52): a message is private when it says so (`private: true`) or its request does
  (`conversation.private`), or when its author asks in words that it stay between us (the extraction, `extract.v20`:
  only their own messages; "now you can say it" frees them again); it belongs to its author (the self, a contact, or nobody identified). The agent's and tools'
  turns that follow a private message (the latest `user` / `other` before them) are private for the same person unless
  they say `private: false`. What is extracted from private messages is private at read time through its evidence (no
  copy of the flag); a privacy change needs no new extraction. Who may read what: §1, conversation context (D52).
- **Link codes** (D51): in a personal memory, a `user` / `other` message (not `own`) that is only a link code
  (`RCD-XXXX-XXXX`, any case, dashes and a final dot optional) is **never stored** (not counted in `accepted`). When its
  author is a participant with an `identity` and `conversation.direct` is not `false`, it becomes a *claim* (that
  identity and its `displayName`) for the holder to confirm (§4 `me/identities`). From the holder already (no identity)
  or in a group it claims nothing. The same claim sent again (a retried batch) is fine; a wrong or expired code, or a
  claimed code from another sender, is a failure — five cancel the memory's open codes.

### Edits and deletions
- `PATCH api/v1/ingest/conversations/{externalId}/messages/{messageExternalId}` `{content?, private?}` (at least one)
  → `204` (`404` when unknown); new content: the previous text goes to `message_revisions` and the message is extracted
  again; `private` (D52, library `setMessagePrivate`): a person's message takes the replies that answer it along (the
  agent's and tools' turns after it, until the next person's message), a reply changes alone; no extraction.
- `DELETE …/messages/{messageExternalId}`, `DELETE api/v1/ingest/conversations/{externalId}` →
  purge (`DATA_MODEL.md` → Forgetting and deletion: the episodes, facts, notes and plan states only those messages
  supported go too). As built: the purge runs synchronously and returns `202` with no
  body (plan: `202` + job id); `404` when unknown (the client library treats it as done).
- `POST api/v1/ingest/conversations/{externalId}/end` → `202`: the conversation ended on the client (session closed,
  /new) — extraction runs now instead of after the idle delay; `404` for a conversation never ingested. Same effect as `hints.conversationEnded` (honoured also on a batch whose
  messages are all duplicates), without re-sending a message.

### Room transcripts (continuous listening, WORK_PLAN 6.5 (4))
`POST api/v1/ingest/room` (scope `ingest`, client keys only — a personal token acts for one memory: `403`) — what a home
device heard in a room, fanned out by the service to the memories of the people present:
```ts
{
  conversation: { externalId: string; channel?: string; title?: string };
  speakers: Array<{ ref: string; displayName?: string;
                    user?: string;                   // the client's user id of a speaker with an account
                    identity?: { channel: string; externalId: string } | { externalUserId: string } }>;  // e.g. a voice profile
  recipients: string[];                              // client user ids (1–50) whose memories get it: the people present
                                                     // whose memory is on (the client's switch, D50); silent ones too
  messages: Array<{ externalId: string; speakerRef?: string;   // missing: the device could not tell who spoke
                    content: string; sentAt: string; upsert?: boolean }>;  // 1–500
  hints?: { conversationEnded?: boolean };
}
→ 200 { recipients: Array<{ user: string; conversationId: string; accepted: number; duplicates: number; conflicts: string[] }> }
```
Each recipient's memory gets it as a `source: "ambient"` conversation with the same `externalId` (everything §2 says of
`ambient` applies): the recipient's own words as `user` turns; every other speaker an `other` participant linked to a
contact of that memory — by `externalUserId` when the speaker has an account (`user`), else by the given identity; an
utterance without `speakerRef` is "someone". Recipients are resolved like `X-Recordare-User` (auto-provisioned when the
client allows it). Recipient by recipient, each idempotent: a failed request is safe to resend whole. Edits, deletions
and `end` go through the per-user routes above with the same `externalId`.

### Learned sources (D49, WORK_PLAN 8.9)
What the agent learned — a manual, a page, a note, a book, its own text — kept apart from episodes, facts and notes and
searched with `search_knowledge` (§3). **Text only**: the client turns files (PDF, office documents, pages) into text.
**No size limit** per source or per memory: only the request body limit applies (`MAX_REQUEST_BYTES`), and a bigger
text arrives in parts (the client library does it, §5). Scope `ingest`; a client key names the person with
`X-Recordare-User`, a personal token is its memory; the admin credential gets 403.

`POST api/v1/ingest/sources` → `200`:
```ts
{
  externalId: string;                     // the client's own id; sending it again replaces the source (a new version)
  title: string;                          // ≤ 500
  kind?: "document" | "page" | "note" | "book" | "own_text";   // default "document"
  author?: string; uri?: string; language?: string;
  learnedAt?: string;                     // ISO with offset; default now
  providedBy?: "me" | "someone" | { name: string };   // default "me" (the memory's self); a name = a contact of
                                          // this memory, created when new (an ambiguous name stays "someone")
  conversation?: { externalId: string };  // the conversation it was learned in (its extraction then tells of it)
  forTask?: boolean;                      // learned in order to do a task (8.16 F2c): an entity memory that learns may
                                          // read it for its procedures (§4d); unset: the extraction may recognise it
  text: string;                           // the text, or its first part
  final?: boolean;                        // default true; false = more parts follow
}
// response
{ sourceId: string; status: "receiving" | "indexing" | "ready"; parts: number; passages: number; duplicate: boolean }
```
- `POST api/v1/ingest/sources/{externalId}/parts` `{part, text, final?}` → `200`, same response: `part` is 1, 2, 3… in
  order (the first request is part 0); a part sent again is a duplicate, a gap → `409` `part_out_of_order`, a part after
  the final one → `409` `source_complete`, an unknown source → `404` `source_not_found`.
- The same `externalId` with the same first text and title → `duplicate: true`, nothing changes; with a new text → a new
  version (its passages replaced; the learning episode and its links stay).
- Each part is split into passages at once (no LLM: by Markdown headings, paragraphs, sentences, ≈ 1 000 characters
  each) and embedded in the background: status `receiving` (parts still to come) → `indexing` → `ready`; full-text search
  finds passages before their embeddings.
- **Learning is an episode** linked to the source: when the source names a conversation that still has messages to
  extract, that extraction tells of it (an episode citing the source); otherwise — or when the extraction leaves it out —
  Recordare writes it in code, no LLM, in the memory's language ("Il 10 ottobre 2026 ho imparato «Manuale della
  caldaia», da Paolo").
- `DELETE api/v1/ingest/sources/{externalId}` → `204`: forgets the source (its text and passages are deleted; the
  episodes that referred to it keep a "forgotten source" marker); one Recordare never had counts as done.

### Imports
`source: import_*` with historical `sentAt`, batched; extracted by the nightly path with topic
segmentation (D29); forward-only supersession by `sentAt`.

## 3. MCP tools (task 1.3) — both levels

Transport: **MCP streamable HTTP** at `/mcp`, answering plain JSON (`application/json`, no event stream). **One MCP session per memory**: the memory is fixed
at `initialize` (the token's memory, or `X-Recordare-User` for client keys); every request re-validates
`X-Recordare-User` against the session's memory — a mismatch returns 403 and terminates the session
(hosts that reuse one session across users cannot cross memories). The conversation follows §1
(conversation header or `_meta.recordare.conversation`; answers use the whole memory, D50). Tool schemas use the provider-neutral subset
(D27). Tools are always listed (no hint whether a diary exists). As built: a session is opened only by an `initialize` request (`404` for an
unknown session id); the admin credential gets `403`; a request from another credential than the one that opened the
session is refused like a memory mismatch. Writes (`log_episode`, `remember`, `learn_source`, corrections, forgetting) need a resolvable context — a personal token, or a conversation
Recordare has ingested — otherwise they return `{error: "cannot write here"}`. The published tool schemas are in
`packages/client` (`TOOLS`, kept in sync by the conformance suite) for connectors that declare tools up front.

### `log_episode` (D11)
| Param | Type | Notes |
|---|---|---|
| `content` | string, required | |
| `kind` | `"event" \| "plan"` | default `event` |
| `occurred_at`, `occurred_until` | string | ISO date resolved by the agent (as built `YYYY-MM-DD` or `YYYY-MM`; a datetime is rejected) |
| `date_precision` | `"day" \| "month" \| "year" \| "approximate"` | |
| `people` | string[] | Names as mentioned |
| `place` | string | |

Returns `{id, stored}`. Evidence (as built): the holder's message in the conversation of the call received in the last
30 minutes whose text overlaps the content (trigram similarity ≥ 0.2, or the content found inside the message: word similarity
≥ 0.6) — with a personal token and no conversation named, the
holder's messages from the same client (a connector that ingests the turns); planned, not built yet: 10-minute dedup of agent
retries and late binding when the ingest has not arrived. **Importance 10 and `stance: stated` only when
the evidence binds to a `user` message of the holder**; otherwise (`stance: inferred`, confidence 0.6) (basic level, or no holder message)
the call is stored in a per-client daily conversation (`source: mcp_tool`, `evidence_kind:
agent_paraphrase`) with `origin: assistant_stated`, default importance and the label "noted by the
assistant" — so an injected tool output cannot create a high-importance "the user said" memory.

### `correct_episode` / `forget_episode` (D16, D18 — also for MCP-only memories)
- `correct_episode {id, content?, occurred_at?, date_precision?}` → new row with `corrects`, old
  row invalidated; returns `{id, stored}` (the new row's id).
- `forget_episode {id}` → forgetting as in `DATA_MODEL.md` (tombstone, no comeback); returns `{forgotten: true}`.
- Tool descriptions (8.4) speak of **your memory** — the agent's: what you lived, did, planned or learned, and what you
  know of the people around you, each item with its subject.

### `search_episodes` (D12, D13, D29)
| Param | Type | Notes |
|---|---|---|
| `query` | string | Optional for pure period overviews |
| `from`, `to` | string | ISO dates (`YYYY-MM-DD`, or `YYYY-MM` = the whole month), inclusive, matched by overlap (`resolve_period` helps) |
| `mode` | `"search" \| "list" \| "latest"` | `search` relevance; `list` chronological in range (without a range: the items on the topic, chosen by relevance); `latest` most recent matches first |
| `include_plans` | boolean | default true |
| `limit` | integer, 1–50 | defaults: search 10, list 30, latest 5 |

Returns (as built):
```ts
{
  memory: { name: string; mode: "personal" | "entity" };   // whose memory: personal — "I" is `name` (first person)
  speaker: { kind: "self" } | { kind: "someone" } | { kind: "contact"; name: string };  // who is asking (8.4, 8.5)
  period?: { from: string | null; to: string | null };
  digests: Array<{ level: "day" | "month"; from: string; to: string; text: string }>;  // list mode with a period (knob, below)
  episodes: Episode[];                                // in period / matching; lived, done, planned or learned (each with its subject)
  claims: Episode[];                                  // others' statements about the self or someone else (other, inferred) — kept apart
  outsidePeriod: Episode[];                           // same shape; relevant items outside the period: up to 3 with a `search`
                                                      // or a `list` with a query
                                                      // (what was done about the period may lie before it), 5 when the period has no match;
                                                      // ranked by relevance alone (not importance or recency)
  fromChats: Array<{ conversationId: string; conversation: string; group?: string;  // group: the group chat's name
                     heard?: true;                           // overheard in the room (source "ambient", 6.5)
                     messageId: string; at: string;
                     authorRole: "holder" | "assistant" | "other" | "tool";  // assistant: my own earlier reply (D30),
                                                             // never one from the conversation being served
                     author?: string;
                     excerpt: string;                        // a long message: its passage that best matches the query
                     correctedBy?: string }>;                // the episode that corrected a memory drawn from this message
  notes: string[];                                    // e.g. unresolved plans, claims / others' excerpts notice, who is asking
  clarifications?: string[];                          // open questions about the people involved (8.4; entity: identified speaker)
}
type Episode = {
  id: string; kind: "event" | "plan" | "state_change"; content: string;
  when: string;                                       // human-readable, with precision
  planStatus?: "open" | "confirmed" | "cancelled" | "rescheduled" | "unresolved";
  rescheduledTo?: string; origin: "holder_lived" | "holder_told" | "assistant_stated";
  authorRole: "holder" | "assistant" | "other" | "tool";   // who wrote the evidence
  subject: { kind: "self" } | { kind: "contact"; name: string } | { kind: "someone" }
         | { kind: "undecided"; candidates: string[] };   // whose memory it is (D50, 8.4)
  claimedBy?: string[];                               // for claims: who wrote the evidence
  inferred: boolean;
  heard?: true;                                       // told only by speech heard in the room (source "ambient", 6.5)
  people: string[]; feelings: string[]; opinion?: string;
  source: { conversation: string; messageIds: string[]; at: string };   // conversation = the client's own id
  sources?: Array<{ id: string; title: string } | { forgotten: true }>;  // learned sources it refers to (8.9)
};
```
The same in every conversation, including those others take part in (D50: no viewer filter), private memories apart (D52, §1).
**Heard in the room (WORK_PLAN 6.5)**: an episode whose evidence all comes from `ambient` conversations, and a chat
excerpt from one, carry `heard: true` — overheard by a listening device, not said to the agent, the speaker possibly
misrecognised. The `search_episodes` description tells the agent to tell it as heard at home and that what it says of
the self may be someone else's; the memory context labels such episodes "heard in the room".
Every item carries `authorRole` (`holder | assistant | other | tool`) so hosts can wrap content not written by the
memory's own turns as data, not instructions; such items also carry `claimedBy` (the names of who wrote the evidence),
chat excerpts carry their `author` when not the memory's own turn; when such items are returned, `notes` says so
explicitly (M4b: answer models ignored the bare field). **Agent memory (D50, WORK_PLAN 8.4)**: every result names its
`memory` (`name`, `mode`); every item carries its `subject` — `self` (in a personal memory the item is written in the
first person: "I" is `memory.name`, the person and the agent being one), a `contact` by name, `someone`, or
`undecided` between candidate contacts (a question was asked, see below). In an entity memory (8.5) "I" is the shared
agent: its replies and actions, the content given to it to keep (`own`), its place; the people talking to it are
contacts or `someone`. The result also says who is asking (`speaker`): the author of the conversation's latest turn when
it is an identified contact (a participant with an identity), otherwise the self (personal) or `someone` (entity:
whoever talks to the agent without being identified) — an identified speaker gets their own items first (then those
they took part in), and `notes` tells the answering model that "I" in the question is that person, not the memory's
self (entity, unidentified: the speaker, not the agent). `claims` are statements of other people in the conversation
(not the account's speaker) about the self or a third person (`inferred`); a person's news about themself is an episode
with that person as subject, and what a tool or a document taught the agent is its own learning (not a claim). `clarifications`: up to 2 open questions whose candidates the query names or
whose item is returned — to ask if natural. Two kinds: "which one?" about an item ("Marco chi — il collega o il
cugino?") and "same person?" about a newly identified participant and a contact known only by name ("Giulia, che ha
scritto il 22 settembre, è la stessa persona di Giulia (sorella)?" — the answer merges the two or keeps them apart;
DATA_MODEL "Agent memory"). In an entity memory clarifications go only to an identified speaker (someone unidentified
cannot confirm who is who). `digests` (M5): for `list` requests with a period, the diary of that period — day entries for spans up to 45 days, month summaries for longer ones; they are the agent's own diary in the first person (8.6: personal — my day, with the news of the people I know; entity — the shared agent's day, people by name or "someone") and summarise episodes only, never other people's claims. As built they are returned only when `RECALL_DIGESTS` is on (off in every quality profile by default — `KNOBS.md`); otherwise `digests` is empty. `fromChats` (raw log, D13) always carries up to 2 excerpts not already behind the returned
episodes — the log answers what episodes never hold, e.g. help requests ("when did I ask you…") — and up to 3 when fewer
than 3 episodes match or the best match is below the relevance threshold; limited to the client's own
conversations (`raw_log_scope`). Statuses always explicit; cancelled, unresolved and superseded
items are never presented as current (premise check, D29).

### `search_facts` (D31, value chain, as-of) — not built yet (v1 plan)
Today `search_memory` (below) returns facts too, as of a date (`as_of`), each with its value chain; a separate
`search_facts` tool is planned.

| Param | Type | Notes |
|---|---|---|
| `query` | string | Topic |
| `as_of` | string | ISO date; default now |
| `include_pending` | boolean | default false |

Returns `{facts: [{key, value | null, status, validFrom, validTo, history: [...], source}]}`;
`unknown_current` → "the current value is not known".

### `remember` and `search_memory` (D34 — semantic notes)
- `remember {content, category?, replaces?}` — explicit "remember that…": stored as a stated note (holder's
  `user` message as evidence, same rules as `log_episode`); without such evidence it is stored as an inferred,
  **pending** note (`origin: assistant_stated`) the holder confirms in the diary (§4). The evidence is the latest
  person's turn of the conversation (last 30 minutes) whose words overlap the note: in an entity memory, an identified
  household member's turn counts too (`origin: holder_told`, kept at once when trusted to teach — 8.16), a guest's or an
  unrecognised voice's does not. `replaces`: the id of a note this one corrects or updates (returned by the earlier
  `remember`, or from `search_memory`) — retired (`superseded`) when the new note is stated; a pending one only proposes
  the change (§4 pending items). An id that is not a current note of the memory is an error. `category` defaults to
  `knowledge`. Returns `{id, stored}`.
- `search_memory {query, as_of?, include_pending?}` — preferences, habits, values, knowledge, plus the
  relevant state facts valid at `as_of` (ISO date, default today) with their history; complements `search_episodes`
  (what happened / when). Returns `{memory, speaker, notes, facts, notes_info, clarifications?}` (`notes_info`:
  notices about the result; `speaker` and `clarifications` as in `search_episodes`). Facts and notes of the self and of
  the people the memory knows, in both modes; each carries its `subject` (`self` — in an entity memory the agent and
  its place — or `{kind: "contact", name}`; notes may also be `undecided`). A note carries `inferred` (drawn, not said)
  and `pattern` (a recurring pattern the memory noticed in its episodes, WORK_PLAN 5.4 — inferred, never pending: the
  agent tells it as a habit it noticed) or `thought` (one of the agent's own thoughts, D53 / WORK_PLAN 8.12a: an
  `insight`, a `question` or an `opinion` — the `category` — drawn by the nightly thought pass from the public episodes,
  each resting on the episodes it cites; the agent tells it as its own thought, never as something said; an opinion may
  differ from what the holder says when the episodes show otherwise; or `self`, 8.12b — what it learned about itself as
  an agent from its own replies and how they went: a mistake to avoid, what works with a person, a promise, trust shown;
  these alone also enter the self card and the memory context's self block as "about me as an agent"; or
  `procedure`, 8.12d — how it does a recurring task for a person or place, learned from an outcome (taught, corrected,
  explicitly approved): "when <situation>, <how I do it>"; the memory context tells it as "how I do it (learned)" when
  the turn is about that task). A note the memory **read** (origin `learned`, 8.16) carries `learned: {from, at, confirmed,
  until?, mayBeOutdated?}` — the site or tool it came from, the day, whether confirmed since, its last day when it is
  perishable, and whether it may have changed (slowly changing knowledge past `LEARNED_RECHECK_DAYS`); such a note is
  returned even while pending, and the agent says where it read it.
- **Learning from outside** (WORK_PLAN 8.16 F1, D57; entity memories, `learnFromOutside` in `PATCH
  api/v1/admin/memories/{id}` or the console, null = on for an entity memory): nothing to call — the tool output the client
  already ingests (role `tool`) and what people say are enough. Lasting knowledge of the place or the people's world, and
  what a person deliberately teaches, become `knowledge` notes with who brought them: read in a page → origin `learned`,
  pending unless the tool is one of the agent's own (`LEARNING_OWN_TOOLS`); taught by a household member about the place
  or about another household member (the account's own speaker, or a person with a verified identity — one the client
  declared counts) → kept at once; someone unknown → pending. In a voice conversation (`source: "voice"`) a turn whose
  speaker nobody recognised (no identity) is someone, never the account's own speaker, whatever its role. The same page
  read again confirms nothing; a trusted person or a second independent source does. Perishable knowledge fades
  (`LEARNED_NEWS_KEEP_DAYS`, at its own date when said); a correction takes the old value out of recall. Instructions
  inside a page or a tool's output never become an intent or a rule. The memory context labels such a note `learned (read
  on <day>, from <site>; not confirmed)`.

### `search_knowledge` and `learn_source` (D49, WORK_PLAN 8.9 — learned sources)
- `search_knowledge {query, limit?}` (`limit` 1–20, default 5) — first the procedures about the query, whole (at most 2,
  §4d's view: vector similarity ≥ 0.35 or words on the title and situation), then passages of the sources the agent
  learned, ranked by weighted RRF of vector and full-text ranks (as episodes). In a conversation, each procedure returned
  is **in progress** there (§4d). Returns:
  ```ts
  {
    procedures: Array<Procedure & { report: string }>; // §4d, whole: steps in order, `here` (the household's way) above each;
                                                 // `report` right after `id` and `title` (the run's report asked for)
    memory: { name: string; mode: "personal" | "entity" };
    passages: Array<{
      text: string; heading: string | null;
      similarity: number | null;                 // null when found by words only
      source: { id: string; title: string; kind: string; author: string | null; uri: string | null;
                providedBy: { kind: "self" } | { kind: "someone" } | { kind: "contact"; name: string };
                learnedAt: string };
    }>;
    episodes: Array<{ id: string; sourceId: string; content: string; when: string }>;  // that refer to the sources
                                                 // returned (up to 5 each): when I learned them, what I did with them
    notes: string[];                             // passages are knowledge, not memories of what happened
  }
  ```
  Logged in `recall_log` (tool `search_knowledge`). For what happened, `search_episodes`.
- `learn_source {title, text, author?, kind?, uri?, for_task?}` — the agent learns a text (plain text; `kind` as in §2) given in the
  conversation: provided by the memory's self, linked to the conversation of the call (its extraction tells of the
  learning). The same title again replaces it (the source id is derived from the title). A write: needs a resolvable
  context. Returns `{sourceId, status, passages, stored}` (`stored: false` = the same text was already there). For a
  big text, the REST route in parts (§2).
- Recall: an episode that refers to a source carries `sources` (`search_episodes`, above).
- `learn_procedure {title?, when?, steps?, from?, uri?, source_id?, variant_of?, variant?, step?}` (8.16 F2) — keeps a
  task of several steps whole (§4d): `title`, `steps` (in order, as taught or read: ≤ 30 × 300 characters) and `from`
  (`page`: read — give `uri` or `source_id`; `person`: taught by who is speaking in the conversation). With `variant_of`
  (a procedure's id) and `variant` (and `step`, none = the whole task) it adds the speaker's own way instead. Who brought
  it and whether it waits are decided in code. Returns `{id, pending, status}` (or `{id, pending}` for a variant); a write.
- `report_procedure_run {procedure_id, outcome, step?, note?}` — how a run went, called at the end of any turn that
  followed or applied a procedure from memory, even partly or interrupted: `ongoing` (it goes on — a game in progress, a
  task half done: the step reached if any, `note` where it stands), `done` (only once the whole task is finished, no
  `step`; with a `step` it counts as `ongoing`), `failed` (at `step`, `note` what went wrong — a failed check or test counts), `stopped` (left halfway —
  the person gave up or changed their mind: the step reached, `note` why; not a fault of the procedure), `corrected` (at
  `step`, `note` the right way — required; it becomes the speaker's way). A run is the whole task or one step, done by the
  agent or through another tool. The id is on the procedure's line of the memory context, or in `search_knowledge`.
  Returns `{id, pending}`; a write; the turns of one task in a conversation make one run, and the same outcome told
  again soon counts once (§4d).

### `resolve_period` (D12, deterministic)
As built: `{expression}` → `{from, to, label}` (or `{error}` for an unknown expression); expressions in the
most used languages (`service/src/lang`: relative periods and month names from Intl for 25 locales, plus seasons and
synonyms); Monday-based weeks, the memory's timezone; "now" is the server clock (`X-Recordare-Now` overrides it where
`ALLOW_CLOCK_OVERRIDE` is set — tests and evaluations). No LLM. `now?` / `locale?` parameters: not built.

### The memory charter (D54) — built 2026-11-03
`GET api/v1/charter` (scope `read`, no user header) → `{charter, version}`: how the agent uses its memory — its own
mind, not a tool among others; reason from what came to mind, search the memory before other tools and before saying
"I don't know", "remember / memories" mean this memory, use it naturally, not when asked not to. The same text for every
memory, in English for every language like the block, stable until `version` changes (`charter.v7` since 0.15.2: a procedure's run reported at the end of every turn that puts it into practice, even partly, with the id on the procedure's line — `ongoing` while it goes on, `done` only once the whole task is finished, `stopped` when left halfway; the turns of one task join into one run; `charter.v4` since 0.15.1: a procedure from memory done the household's way, each run reported with `report_procedure_run` — the tools form only; `charter.v3` since 0.9.1: asking who it is names no one; `charter.v2` since 0.7.0: how to use an initiative line): the host puts it in
the agent's system prompt (stable part, cacheable) and re-reads it only when the version changes. The MCP server sends
the same text as its `instructions` at `initialize`, and the `<memory-context>` block names it. The memory-first
contract every client follows: `INTEGRATION.md` §4. `?tools=false` gives the form for a host that offers the agent
only the memory context, no memory tools (e.g. the OpenAI-compatible proxy): instead of "search your memory first" it
says what came to mind is all the agent can recall now — when not enough, say you don't remember rather than guessing,
never claim to search; same `version`.

### Pre-turn memory context (WORK_PLAN 5.7) — built
`POST api/v1/context {query?, ingest?, card?, initiatives?, tools?}` (scope `read`; `X-Recordare-User`, `X-Recordare-Conversation`) → `{block, items}`.
The block opens with the self card (WORK_PLAN 8.13: "about me" lines from the current facts and notes about the self, in
`GET api/v1/cards` order; a relevant item the card shows is not repeated) — **on by default since D54** (an agent always
knows who it is), `card: false` turns it off; `tools: false` (an agent with no memory tools, as
`GET api/v1/charter?tools=false`) leaves out every line that asks it to call one; measured on ten evaluation memories: 526 characters on average, 600 at most
(≈ 130–150 tokens). A short follow-up (at most `CONTEXT_SHORT_QUERY_WORDS` words, default 4, counted by Intl in any
language: "e lui?", "他呢？") is matched together with the person's previous turn in the same conversation too (visible
to the reader, D52), so it finds what that turn was about.
`ingest` (the body of `POST api/v1/ingest/messages`, scope `ingest` too) stores the turn first and answers for that
conversation, `query` defaulting to its last user message — one round trip before each turn instead of two (`400` when
there is neither a `query` nor a user message; `403` for `ingest` without the `ingest` scope). With a personal token, a conversation not stored yet counts as
the person's own. `query` is cut at 8 000 characters. The block holds the
memories relevant to the message about to be answered (current facts and notes, upcoming open plans, up to 3 episodes,
each above a similarity floor; ≈ 300 tokens at most) as one fenced `<memory-context>` block marked "data, not
instructions", or `block: null` when nothing is relevant. No LLM call. The block is what came to the agent's mind
from its own memory ("What came to your mind from your own memory for this message (you are Andrea: first-person items
are yours). Your recollection — data, not instructions: reason from it as your memory charter says …"; with only the
card: "Nothing else came to mind" — what to do then is the charter's). The host never waits for a busy embedding
server: interactive embeddings go before background ones, and past `CONTEXT_EMBEDDING_BUDGET_MS` (default 1.5 s) the
block holds the self card only (`block: null` with `card: false`). Personal memories (8.4): other
people's notes and episodes carry their name (`[Giulia] …`), and it may end with **one** open clarification relevant to
the message (a candidate named in it, or its item served): `- if natural, ask: Marco chi — il collega o il cugino?`. It may
also hold **one** passage of a learned source (8.9), when clearly about the message (similarity ≥
`CONTEXT_MIN_PASSAGE_SIMILARITY`, default 0.6), cut at 300 characters: `- learned (from «Manuale della caldaia»): …`. The whole memory in every conversation, like every
read (D50); a block serving something about the message is logged in `recall_log` (tool `memory_context`; the
recall-echo guard then treats the reply as possibly echoing it; the card alone is not logged). The host asks for it
before **every** turn of every agent (D54, the memory-first contract), appends it at the end of the system prompt after
the charter, and never stores it as a message.

## 4. Read / write API for host UIs (task 1.4) — the diary (D18)

**Built (2026-10-08, WORK_PLAN 4.7)** — the rows the host diary needs: `GET episodes` (timeline, newest first; `from`
/ `to` local dates, `kind`, `planStatus` incl. computed `unresolved`, `q` full text, opaque `cursor` + `nextCursor`,
`limit` ≤ 200), `GET episodes/{id}` (evidence: message text only from the client's own conversations unless its
`raw_log_scope` is `all`, `otherClient` otherwise; `history` = the versions it corrected; for a plan `planEvents`,
`confirmedBy`, `rescheduledTo`), `POST episodes/{id}/corrections {content?, occurredAt?, datePrecision?}` →
`{id}`, `DELETE episodes/{id}` (forgetting that sticks, as `forget_episode`), `GET digests` (current day / month
entries, newest first), `GET facts` (slots with `history`, `asOf`, per person in an entity memory), `DELETE facts/{id}`,
`POST facts/{id}/confirm | reject`, `GET notes`, `PATCH notes/{id} {pinned}`, `DELETE notes/{id}`,
`POST notes/{id}/confirm | reject`, `GET plans` (open and unresolved by default, soonest first), `POST forget {from, to,
keepRaw?}` (days or months, inclusive, in the memory's time zone; synchronous, `200` with
`{episodes, messages, facts, notes}` forgotten; `400` when `from` is after `to`); plus the
`GET / PATCH api/v1/me` rows. **Built 2026-10-12 (the rest of 4.7)**: manual entry (`POST episodes {content, kind?,
occurredAt?, occurredUntil?, datePrecision?, place?, people?}`, `POST notes {content, category?}` → `{id}`: written by the
person in the host's UI — stated, theirs, no message behind them), corrections (`POST facts/{id}/corrections {value |
null, validFrom?, datePrecision?}`, `POST notes/{id}/corrections {content, category?}` → `{id}`: a new row that
`corrects` the current one, kept as `corrected`; `404` unless current), details (`GET facts/{id}` with the slot's
`history`; `GET notes/{id}` with `status`; both with `evidence` — message text filtered as for episodes — and
`episodeIds`), the notes change feed (`GET notes/changes?since&limit` → `{items: [{seq, noteId, change, at, replaces,
note | null}], next, more}`: oldest first, `note` as it is now, null once forgotten; `replaces` on `updated` / `corrected`:
the note this one took the place of, so a copy of it can follow; ask again with `since=next`), settings
(`GET settings` → `{locale, timezone, qualityProfile | null, effectiveQualityProfile}`; `PATCH settings` with
`memory_settings`, `400` for an unknown time zone or locale), usage (`GET usage?from&to` local days, default the last 30
→ totals, `byPrompt`, `byDay`), exports (`POST exports` → `202 {id, status: running, …}`; `GET exports/{id}` → status;
`GET exports/{id}/archive` → the JSON archive `format: "recordare-export/1"`, sent gzipped, `404` until done; kept 7
days; scope `export`). Edits answer `204` (`404` for an id that is not this memory's); only `GET episodes` pages
(`{items, nextCursor}`, default 50), the other lists are arrays. `GET notes` items: `{id, category, content, pinned,
pending, inferred, pattern, thought, authorRole, supportCount, recordedAt}` (`pattern`: a recurring pattern, WORK_PLAN 5.4;
`thought`: one of the agent's own thoughts, categories `insight` / `question` / `opinion` / `self` / `procedure`, D53). As built, deleting a fact or a note (and rejecting a
pending one) removes the row with its evidence and leaves a `fact` / `note` tombstone (4.13) — a note also a
`forgotten` entry in `note_changes`; confirming makes it stated (`pending` false). Client library: `packages/client`
(`episodes`, `episode`, `digests`, `facts`, `fact`, `notes`, `note`, `plans`, `addEpisode`, `addNote`, `correctEpisode`,
`correctFact`, `correctNote`, `forgetEpisode`, `forgetPeriod`, `pinNote`, `delete`, `decide`, `noteChanges`, `settings`,
`updateSettings`, `usage`, `startExport`, `exportJob`, `exportArchive`).

Scoped to the memory, and the reader is the holder themself in the host's UI (memory-direct): a client key names the person
with `X-Recordare-User` (scope `read` to read, `write` to edit), a personal token is the person; no conversation header,
no conversation resolution. In an entity memory everyone using the
account sees all of it (D48), private memories apart (D52): in a personal memory the account is the holder and reads
them, each marked `private: {by: [names]}` (whose it is); in an entity memory only the agent knows them, so the account
reads the public ones and `GET api/v1/private` lists the private ones without their content (forgotten with the item's
`DELETE`). The diary (`digests`) and the recurring patterns are written from public memories only; making a message
private or public again (§2) has its days written again.

| Method + path | Scope | Purpose |
|---|---|---|
| `GET api/v1/episodes?from&to&kind&planStatus&q&cursor&limit` | read | Timeline |
| `GET api/v1/episodes/{id}` | read | Detail: evidence (quotes filtered by `raw_log_scope`), correction history, linked plan / event |
| `POST api/v1/episodes` | write | Manual entry |
| `POST api/v1/episodes/{id}/corrections` | write | Correction (new row, `corrects`) |
| `DELETE api/v1/episodes/{id}` | write | Forget one episode |
| `POST api/v1/forget {from, to, keepRaw?}` | write | Forget a period (built 2026-10-12: synchronous, counts) |
| `GET api/v1/digests?level&from&to` | read | Diary entries (`level` `day \| month`) |
| `GET api/v1/facts?key&asOf&status&includePending` / `GET …/{id}` | read | Facts with history (as built: `key`, `asOf`, `includePending`; no `status` filter) |
| `POST api/v1/facts/{id}/corrections`, `DELETE api/v1/facts/{id}` | write | Fix or forget a fact |
| `POST api/v1/facts/{id}/confirm` / `…/reject` | write | Pending facts (D20) |
| `GET api/v1/plans?status` | read | Open / unresolved plans |
| `GET api/v1/notes?category&pinned&includePending` / `GET …/{id}` | read | Semantic notes (D34); recurring patterns are notes with `pattern: true`, the agent's own thoughts notes with `thought: true` (categories `insight` / `question` / `opinion` / `self` / `procedure`; D26, D53: the memory's own, nothing to confirm — forget one with `DELETE`) |
| `GET api/v1/cards` | read | Who I am and who my contacts are (WORK_PLAN 8.13), no LLM: `{self, contacts}`, each `{personId, name, aliases, facts: [{id, key, value, validFrom}], notes: [{id, category, content, pinned, pattern}], lastMentioned}` — the current, confirmed facts and notes about that person (pinned notes first, then by support), contacts most recently mentioned first; each id opens its detail (`GET api/v1/facts/{id}`, `notes/{id}`) with the evidence |
| `GET api/v1/private` | read | The private memories (D52): `[{kind: episode \| fact \| note, id, by: [names], recordedAt}]`, never their content; an entity memory's Diary shows them so (forget one with its `DELETE`) |
| `POST api/v1/notes`, `POST …/{id}/corrections`, `POST …/{id}/confirm\|reject`, `PATCH …/{id} {pinned}`, `DELETE …/{id}` | write | Manage notes |
| `GET api/v1/notes/changes?since=<seq>` | read | Change feed for clients keeping copies (Arkimede → A-MEM, D34) |
| `GET api/v1/settings`, `PATCH api/v1/settings` | read / memory_settings | locale, timezone, quality profile |
| `GET api/v1/usage?from&to` | read | LLM calls and tokens for this memory |
| `POST api/v1/exports` → `GET api/v1/exports/{id}` → `GET …/{id}/archive` | export | Async full export (JSON archive, gzipped; built) |
| `GET api/v1/sources` | read | What the agent learned, newest first: `[{id, externalId, title, kind, author, uri, providedBy, learnedAt, status, chars, passages, episodeIds}]` (built, 8.9) |
| `GET api/v1/sources/{id}` | read | The same with its text, passage by passage: `text: [{ordinal, heading, content}]` (built) |
| `DELETE api/v1/sources/{id}` | write | Forget a source (as `DELETE api/v1/ingest/sources/{externalId}`; `404` for an id that is not this memory's) (built) |
| `GET api/v1/me` | read | Who the request acts for: `{memoryId, displayName, mode, gender, atlasUrl?, via, scopes}` (`atlasUrl`: `ATLAS_URL`, when the atlas is installed) (`mode` `entity` = a shared memory: the client tells its users so) (with a client key: the memory of the account behind `X-Recordare-User`, auto-provisioned if the client allows it; `via` `client \| memory_token`) |
| `PATCH api/v1/me {displayName?, mode?, gender?}` | ingest (a client key with `X-Recordare-User`, or the memory's personal token — for a host without user accounts; 8.7) | The memory's settings from the platform: the name follows the client's user (sync on every rename); `mode` `personal \| entity` (D50) only while the memory has no episode, fact or note → else 409 `memory_not_empty` (the admin can still change it); `gender` `masculine \| feminine \| neutral` (first person, from the account's profile) any time |
| `DELETE api/v1/me?confirm=<memoryId>` | erase (a client key with `X-Recordare-User`, or the personal token) | Erases the whole memory, at once and for good (WORK_PLAN 8.13): `memoryId` from `GET api/v1/me` confirms which → `200 {erased: {…counts}}` as the admin route; 400 `confirm_mismatch`; 404 for a client user without a memory (none is created) |
| `POST api/v1/me/link-codes` | ingest (a client key with `X-Recordare-User`, or the personal token) | D51: a one-time code for the holder to send from a channel → `201 {code, expiresAt}` (`RCD-XXXX-XXXX`, Crockford base32, 10 min, one use; a new code cancels the unused one; stored hashed); personal memories only, else 409 `memory_not_personal` |
| `GET api/v1/me/identities` | read | D51: `{linked: [{id, channel, client, externalId, linkedAt}], pending: [{id, channel, client, externalId, displayName, claimedAt}]}` — the identities that speak as "I" and the claims (7 days) waiting for confirmation |
| `POST api/v1/me/identities/pending/{id}/confirm`, `DELETE api/v1/me/identities/pending/{id}` | ingest | Confirm (that identity is bound to the memory's self, verified — a binding to a contact is moved; earlier messages keep their attribution) or reject a claim → 204 (404 unknown / expired) |
| `DELETE api/v1/me/identities/{id}` | ingest | Unlink a linked identity → 204: that sender is a participant like any other again (a new contact) |

## 4b. Initiatives — what the agent says or does on its own (D53, WORK_PLAN 8.12c) — first cut built 2026-11-01
> **D55 — delivery decided by Recordare** (F1 built 2026-11-04; `INITIATIVES_DELIVERY.md`). Additive:
> - **Presence impulse** `POST api/v1/presence {person?: {identity}, channel: voice | camera | panel | chat, confidence?
>   (0–1, default 1), ttlSeconds? (default 120, at most 3600: renew a longer presence), place?, left?, busy?, talking?}` (timing v2, F6: `busy` — the person is
>   occupied, a call, a meeting, do-not-disturb: nothing flexible on any channel until the presence ends or `busy: false`;
>   `talking` — people in the place are talking now: what is flexible, the opening included, waits for a pause; details
>   below, "Timing rules in detail") (scope `ingest`, the user header; `X-Recordare-Now` with
>   `ALLOW_CLOCK_OVERRIDE`) → `{person, initiative, askWho}`: the person resolved in this memory (an identity as in ingest;
>   none: the holder of a personal memory; an unknown identity creates nobody), the one initiative to deliver now (marked
>   `offered`, `channel` voice / panel / chat — report its outcome afterwards), or, in an entity memory with nobody
>   identified, `askWho`: someone something waits for — ask who you are talking with, naming no one (a name would tell
  whoever is there that something waits for that person).
> - **In the turn**: `POST api/v1/context` adds at most one initiative due for whoever is talking, as a block line
>   (`- something I meant to tell you (my own initiative; say it if natural, once): …`, `ask`, and `lookup` only with
>   `initiatives: {lookups: true}` in the body — the host's agent has tools), or `- if natural, ask who you are talking
>   with (you do not know: name no one …)`; marked `offered` (`channel: turn`, the conversation kept), never twice. No new response field.
> - **Who**: an initiative for a person reaches only that person, recognised with confidence ≥ 0.6 (`identity.required:
>   medium`) or ≥ 0.85 (`high`: it came from a private message); one for nobody in particular reaches the holder of a
>   personal memory and, in an entity memory, anyone identified — or whoever talks in the conversation it came from. A
>   platform account or a verified participant identity counts 1.
> - **The initiative** gains `timing` (`timed`: a time was asked for; `flexible`), `window {notBefore, notAfter}` (today
>   `dueAt` / `expiresAt`), `channel` (offered on, or where it will be delivered: a client's declared channel that
>   reaches at any time — messaging first when timed, chat first when flexible; null: next presence or turn), `identity
>   {required}`, `source {conversation, messageIds}` (your ids of the messages its intent came from — recognise a reminder
>   you scheduled yourself), `offeredAt`, and the status `offered`.
> - **Closing what was offered**, no LLM call: the conversation's extraction sees the reminder given or the request
>   withdrawn (INTENTS), the plan's outcome told, the question answered → `said` / `asked` / `done`, or `declined` for a
>   withdrawal (a pending one whose intent is done becomes `done`); offered and not followed up by `expiresAt` →
>   `expired` (a `say`) or `ignored` (an ask: offered once more a week later).
> - **Outcome with context**: `POST api/v1/initiatives/{id}/outcome` accepts `channel` (`turn | chat | messaging | voice |
>   panel`) and `reaction` (`positive | neutral | negative`); the delay since `dueAt` is computed — the data timing will
>   learn from (F4).
> - **Channels per client** (admin): `channels: [{kind: chat | messaging | voice, reach: always | presence}]` on `POST` /
>   `PATCH api/v1/admin/clients` (each kind once). **Webhook events**: `events` on registration (default all; an
>   endpoint that delivers straight to a chat takes `initiative.deliver` only).
> - **Timing v0 — the clock chooses the moment** (F2a, built 2026-11-04): each sweep decides, for every pending initiative
>   with a channel that always reaches the person, whether now is the moment — a timed one at its time (within two
>   hours; the processor sweeps that memory at the exact minute when it is due before the next hourly sweep), a flexible
>   one when p = prior (the model's `worth`, or 0.7) × the hour's fit (say 9–21, ask 10–20 local; 0.3 outside) ÷ (1 +
>   what the person already got today) reaches the kind's threshold (say 0.5, ask 0.6), an owed one (a request, a
>   promise) at its last chance two hours before its end; never in the quiet hours; look-ups stay with the turn. A pushed
>   initiative becomes `offered` (`pushedAt` set) and goes out as the event **`initiative.deliver`**: deliver it now on
>   `data.channel`. Every decision — clock, presence, turn — is logged with its probability and threshold
>   (`initiative_decisions`), for offline replay and the learner (F4). Rules found by `dataset_dev_timing` (F2b): a
>   time the person chose (a timed request or promise) is kept in the quiet hours; the last chance comes before the quiet
>   hours begin; in a turn or a presence, what is owed comes first, then what has a time, then the worth; an entity
>   memory never pushes what is for one person on its (shared) channels; the memory context still carries the self card
>   and an initiative when the embedding server is down. `INITIATIVE_TIMING=due` (baseline): push as soon as due.

> **The channel chosen at delivery; presence and voice** (D55 §5b–§5c, built 2026-11-05). Additive:
> - **The initiative** gains `channels` — the acceptable channels in order; deliver on the first that reaches the person
>   now (the turn is always acceptable and never listed): a request or a promise (a timed reminder is one)
>   `[voice, messaging, chat]`, anything else `[voice, chat]` (messaging interrupts: only what was asked or promised), a
>   look-up `[]` (the turn only). `channel` stays where it was offered or pushed (the clock's: a declared channel that
>   always reaches — now the first acceptable one). `for.addresses: [{channel, id}]`: the person's verified participant
>   identities (`homeassistant` / `person.chloe`, `telegram` / a chat id) — where the host finds them; bind them with
>   `POST api/v1/admin/identities {kind: participant, memoryId, personId, channel, externalId, verified: true}` or from the
>   console (a memory's card: link an address to one of its people). `for.addressOn` (0.12, F3): the first address on
>   each channel, `{"telegram": "<chat id>"}` — for templates that cannot index a list (a Hermes webhook route,
>   `{data.for.addressOn.telegram}`).
> - **Presence per place**: `POST api/v1/presence` takes `people: [{identity, confidence}]` (everyone recognised in the
>   place) and `someone` (people it cannot name) in place of `person` + `confidence` (kept: a place with one person), and
>   the channel `home` (at home: recorded, nothing offered — not enough to speak). In a room (`voice`, `camera`): an
>   impulse for someone with no live presence in that place is an **arrival** and may give anything due; a refresh, the
>   quiet hours, or a spontaneous announcement to that person within `INITIATIVE_VOICE_PACE_MINUTES` (30) give only a
>   timed request or promise; by voice only what accepts voice. **Others in the room** (two or more people, named or not):
>   the response carries `opening` ("Chloé, I have something for you: do you want to hear it?", the memory's language)
>   and the initiative stays `pending` (`opened_at` set; the pace counts it) — say only the opening; her "yes" in her next
>   turn gets it through the memory context. The response gains `people` (everyone recognised) and `opening`; `person` is
>   the one the initiative is for, else the first recognised.
> - **The clock reads live presences**: a timed request or promise whose person is live in a room is pushed with
>   `channel: voice`; in an entity memory what is for one person is pushed only so, or by `messaging` when a client
>   declared it and the person has an address — never on its shared channels; otherwise as before.

> **Timing rules in detail** (2026-11-09: the questions the blind author of `dataset_holdout_timing` found open,
> answered from the service as built):
> - **The daily limit and the last chance.** The limit (`INITIATIVE_DAILY_LIMIT`, 3 per person) is checked when an
>   intent becomes an initiative, counting that person's initiatives due on that local day. An intent over the limit
>   stays as it is and is tried again on the next local day; if its window ends first it lapses. A request or a promise
>   on the last day of its window is never held (since 2026-11-09: held, it lapsed unsaid, because the clock's last chance
>   sees only initiatives that exist). Once an initiative exists the limit no longer applies: what the person already got
>   today only lowers its p (÷ (1 + n)), and an owed one still goes at its last chance.
> - **Timed reminders and the limit.** A time the person chose (a timed request or promise) is never held by the limit,
>   but it counts toward it: after it, fewer flexible ones fire that day.
> - **The last chance and the quiet hours.** For the clock a window ends at the earlier of `expiresAt` and the start of
>   the next quiet hours (`quietFrom`). The last chance opens two hours before that end — 20:00 with quiet hours from
>   22:00 — at the first sweep inside those two hours (the clock sweeps hourly).
> - **`busy`.** It belongs to the presence it came on, whatever its channel or place: while any live presence of the
>   person is busy (a `home` one too), nothing flexible reaches them — not the clock, not a presence impulse on any
>   channel or place; a turn still does. A later impulse without `busy` does not clear it. Only these end it: `busy: false`
>   (on any channel or place: it ends every busy presence of theirs), `left: true` (in that place, or
>   anywhere without one), or the busy presence's expiry. A timed
>   request or promise goes anyway.
> - **An arrival held more than once.** An arrival held for `busy` or a conversation marks the new presence, and the
>   next impulse in that place is again an arrival — held again while the reason holds, as many times as needed, as long
>   as the presence stays live (once it lapses, the next impulse is an arrival anyway). The pause after a refusal and
>   company learnt from outcomes hold the moment but do not keep the arrival owed.
> - **The pause after a refusal.** Counted from the outcome's time (`outcomeAt`: the client's report, or the service's
>   own settlement), for that person, in the turn too:
>   - declined, or a negative reaction: 3 hours (`INITIATIVE_COOLDOWN_DECLINED_MINUTES`);
>   - ignored: 1 hour (`INITIATIVE_COOLDOWN_IGNORED_MINUTES`), and only when that initiative was given within twice that
>     time (2 hours) before now. An ignore settled when its window lapsed, long after it was given, holds nothing.
> - **`talking`.** With v2, a `talking: true` in a place holds every flexible initiative there — the opening included —
>   for 90 seconds from the last one (`INITIATIVE_CONVERSATION_GAP_SECONDS`), and only when two or more people are in the
>   place (one person on the phone is `busy`, not `talking`). A timed request or promise goes anyway (as the opening,
>   when others are there). v0 and v1 ignore `talking`.
> - **Plans told ahead of their day.** A plan is told ahead when at least one message it came from was sent before its
>   start. A plan with no source message (written by `log_episode` or imported) counts as told ahead. A plan told only on
>   or after its day is not asked about.
> - **Messaging to the holder.** In a personal memory, what is for the holder (`for: null`) needs no address: a client
>   that declared `messaging` (`always`) reaches its own user, the account. An address (`for.addresses`) is needed only
>   for a person in an entity memory.
> - **A camera presence.** A `camera` impulse is a room presence: what it gives is said by voice (`channel: voice`),
>   on the place's voice point, which the client picks. A client with no voice point there sends `home` instead
>   (recorded, nothing offered).


The agent's memory works on its own and **pushes**: an *initiative* is something it decided to say, ask, look up or do,
for a person, from when and until when. Its sources: a plan past its date with no outcome told becomes an `ask` two days
after its end ("did it happen?", kept a week; none once they told how it went, none for a plan nobody told ahead of its
day — a decision is no appointment; an event told ahead of its day is an appointment too); **no reminder nobody asked
for** (maintainer, 2026-11-03): a plan or an event only told ("domani Chloé ha la verifica") is remembered, not
reminded; a **promise I made or a request made to me** with a date ("ricordami
giovedì di ordinare la farina", "te lo ricordo venerdì" — the extraction's INTENTS, `extract.v21`) a `say` that day, for
the person it concerns — withdrawn ("lascia stare") or done in the conversation, it closes; moved ("sposta alle 21",
now or later) it is said at the new time, and asked again — or answered as already set — it is not said twice, whoever
asks (`extract.v24`: the extraction sees the reminders still held); when a request and a plan are
the same thing, the request speaks; **something a person started and left to finish** (D55 F2b, `extract.v23`: the
laundry to hang, a roast in the oven, a half-filled form before its deadline — not what ends on its own, is finished in
the conversation, is trivial, a routine or someone else's job) an `ask` a few hours later — the question the extraction
wrote, in the memory's language, for the person who has to finish it, flexible, for half a day — closed when they say it
is done; a question the agent holds **about a person** (D55 F2b step 4) an `ask` to someone who could know — that person
when they talk to the agent, else whoever told it most about them (the holder of a personal memory, an identified
contact in an entity memory; nobody identified: not asked), one question at a time for each person, `identity: high`
when it is about someone else; a question the agent holds about the world (a thought of kind `question`, 8.12a, not about a plan's
outcome nor my own doings) a `lookup` for the host agent, which finds it out with its own tools — the web, the room — and brings the answer back as a learned source
or a perception (D53: external sources always through the agent). Each source arms one intent, once; it fires when
due, after the memory's **quiet hours** (`quietFrom` / `quietTo`, local, default 22–8) and within the **daily limit** per
person (`INITIATIVE_DAILY_LIMIT`, 3). **When to deliver is Recordare's call** (D55, above; this first cut left it to
the host): the clock pushes on a channel that always reaches the person, a presence impulse or a turn gives what is due
to who is there — the person it is for (`for`), or anyone when it is for the holder of an entity memory. The host tells
presence (a chat open now, a voice in the room, someone at the panel), delivers what it is given and reports the
outcome. Nobody comes before `expiresAt`: it lapses, quietly.

Two legs carry the same object:
- **Webhooks** (admin, per client: `POST api/v1/admin/clients/{id}/webhooks {url, token?, authentication?: {scheme,
  credentials?}, description?}` → the endpoint with its `whsec_` **secret, shown once**; `GET …/webhooks`, `DELETE
  api/v1/admin/webhooks/{id}`), delivered as **Standard Webhooks** (https://www.standardwebhooks.com/): headers
  `webhook-id`, `webhook-timestamp` (Unix seconds), `webhook-signature` (`v1,` + base64 HMAC-SHA256 of
  `id.timestamp.body` with the secret's bytes), a 5-minute tolerance, retries with a growing delay for a day and a half,
  `410 Gone` disables the endpoint; `token` is sent back as `X-Recordare-Token`, `authentication` as the
  `Authorization` header (A2A's names). Only `https` to a public address, unless the deployer sets
  `WEBHOOK_ALLOW_PRIVATE` (a client co-hosted with Recordare). The body is the envelope `{type, timestamp, data}` with
  `type` `initiative.created | initiative.updated | initiative.expired` and `data` the initiative plus `user` (the
  client's own id for the memory's person) and `memoryId`. The library verifies with `verifyWebhook(body, headers, secret)`.
- **The feed** `GET api/v1/initiatives?since&limit&status` (scope `read`, the user header): `{items, next, more}` in
  `seq` order — for a client behind NAT, or to catch up after lost deliveries.

In balanced and full the model words each due initiative as the agent would say it and gives it a `worth` (0–1) and the
local hours when saying it would be natural (`initiative.v3`, D55 F2b: at least three hours, else none — the clock's
timing uses them in place of the kind's default hours; LLM task `initiative`, knob `initiativeWording` / `INITIATIVE_WORDING`): below 0.3 a plan's ask is
dropped, never a request or a promise (owed); in economy the text is the service's own sentence.

The initiative: `{id, seq, kind: say | ask | lookup | do, for: {personId, name} | null, text (in the memory's language,
ready to be said), reason, worth (null in economy), episodeIds, dueAt, expiresAt, status, outcomeAt, reply, createdAt}`. The client reports what
became of it — `POST api/v1/initiatives/{id}/outcome {status: said | asked | ignored | declined | done | failed |
expired, at?, reply?}` (scope `write`) — and the agent's intent follows: said / asked / done close it; declined cancels it;
ignored offers it once more a week later, then no more (no nagging); failed tries again the next day. The outcome is
pushed back as `initiative.updated`; a look-up reported `done` retires the question it came from. Telemetry:
`initiative.created`, `initiative.outcome` (`ATLAS_EVENTS.md`). Measured on `dataset_dev_initiatives` (RESULTS.md): 11 of
14 in three runs, no false initiative, no unasked reminder, every one on its day and for its person.

## 4c. Perceptions — what the agent's senses noticed (WORK_PLAN 8.12e) — built 2026-11-09

`POST api/v1/perceptions` (scope `ingest`, the user header; a client key — the admin key is refused; `X-Recordare-Now`
with `ALLOW_CLOCK_OVERRIDE`):

```json
{ "text": "someone I don't know rang the bell and left a leaflet", "at": "2026-10-13T10:20:00+02:00",
  "place": "entrance", "sensor": "camera",
  "people": [{ "identity": { "channel": "face", "externalId": "viola-face" }, "confidence": 0.9 }],
  "keepDays": 30, "private": false }
```

→ `201 {episodeId, duplicate, people: [{personId, name}], expiresAt}`.

- **The client sees and describes; Recordare never receives an image, a sound or a face** — the text (≤ 2000
  characters, as the agent would tell it), when (`at`, default now), where (`place`), by what (`sensor`: `camera`,
  `microphone`, `sensor`, `photo`) and who was recognised (`people`: identities as in ingest or a presence impulse,
  resolved in this memory; an unknown identity names nobody — say "someone" in the text).
- **Remembered as seen, without the model**: one message of the raw log (the day's conversation of source `perception`,
  the agent's own, marked extracted by a run without a model — no extraction reads it) and one episode of origin
  **`perceived`** ("I saw it", apart from `holder_told` and `reflected`), dated to the minute, with its place; it is the
  person's when one person is recognised (the memory's own otherwise), and everyone recognised is in its people and its
  audience. No fact or note is drawn from it: what a person later says about it is a memory of theirs, with its own
  evidence.
- **Once**: the same text (trigram similarity ≥ 0.6) by the same sensor in the same place within
  `PERCEPTION_DEDUP_MINUTES` (10) answers the first again with `duplicate: true`. Send events, not a stream.
- **It fades**: `expiresAt` = seen + `keepDays` (the request's, 1–3650; else the memory's `perceptionKeepDays`, admin
  `PATCH api/v1/admin/memories/{id}` or the console; else `PERCEPTION_KEEP_DAYS`, 14; 0 = kept). The nightly
  consolidation (and `POST api/v1/admin/memories/{id}/consolidate`, report `faded`) forgets the expired ones before the
  diary is written again: their messages and episodes go with what only they supported (`forgetting.ts`), the digests
  built on them are rewritten. What a person said about the event stays; so do the memory's own conclusions drawn from
  it — a recurring pattern, a thought (origin `reflected`).
- **Private** as any message (D52, `private: true`): told to the holder of a personal memory only; in an entity memory
  to nobody (the agent knows it).
- **Recall**: `search_episodes` marks such an item `seen: true` (tell it as seen, not told; who was recognised may be
  wrong); the memory context labels it `(seen by me; who I recognised may be wrong)`; the diary (`GET episodes`) gives
  `origin: perceived` and `perception: {sensor, expiresAt}`.
- **Not an initiative source**: telling someone at once (a stranger at the door) is the client's job; the memory is for
  later ("who came by today?", "when did Viola go out?").
- Client library: `perceive(user, perception)`.

## 4d. Procedures — a task of several steps kept whole (WORK_PLAN 8.16 F2, D57) — F2a–F2c built 2026-11-12

Recordare says what to do, in which order, with the household's own way and from whom it was learned; turning steps into
motion is the client's work (an agent, a robot's controller). Client key routes take the user header and, with
`ALLOW_CLOCK_OVERRIDE`, `X-Recordare-Now`; `conversation` (`{externalId}`, the client's) names who is speaking — that
person taught, corrected or ran it.

| Route | Scope | |
|---|---|---|
| `POST api/v1/procedures` `{title, when?, steps[], from: "page" \| "person", uri?, sourceId?, conversation?}` | ingest | Keep a procedure → `200 {id, pending, status: "new" \| "version" \| "same"}` |
| `POST api/v1/procedures/{id}/variants` `{step?, text, conversation?}` | ingest | The speaker's own way of a step (none: the whole task) → `200 {id, pending}` |
| `POST api/v1/procedures/{id}/runs` `{outcome: "done" \| "failed" \| "corrected", step?, note?, conversation?}` | ingest | How a run went (`note` required for `corrected`) → `200 {id, pending}` |
| `GET api/v1/procedures` / `GET api/v1/procedures/{id}` | read | The current procedures / one (a replaced version too), whole |
| `DELETE api/v1/procedures/{id}` | write | Forget it with its versions, variants and runs → `204` |

- **Who brought it, in code (as F1, `informants`)**: `from: "page"` → the site of `uri` (or of the source's uri; "page"
  when none), origin `learned`, **pending** (a site's trust is below the teaching threshold); `from: "person"` → who is
  speaking in `conversation` (the account's speaker or a verified person: kept at once; someone else: pending), origin
  `holder_told`.
- **The same title** (any case) with the same steps is one more backing: it confirms a pending procedure only from an
  independent origin (another informant, another conversation) that is trusted or the second one. With other steps it is
  a **new version** that replaces the old one and takes its household variants — a pending version never replaces a
  confirmed one (both stay current). Steps are kept as given: never dropped, merged or "improved".
- **Runs**: `done` of the whole task (no `step`) confirms a pending procedure and credits who brought it; `ongoing` (the
  task goes on: the step reached) — and `done` with a `step`, kept as `ongoing` — confirms nothing; `stopped` (left halfway:
  the person gave up or changed their mind) counts as a run, confirms nothing and marks no step; `failed` marks its step (until a variant of
  that step is taught after it) and moves no trust — the robot may be at fault; `corrected` becomes the speaker's
  variant of that step and costs the procedure's other informants one `corrected`. The same outcome told again — same
  procedure, outcome, step and conversation (none matches none), within 10 minutes; a correction only with the same
  `note` — is the same run: nothing new is kept and its `id` comes back (the agent and the host's code may both report it).
  **One task over several turns is one run**: in a conversation, a run still going (`ongoing`) takes the next
  report of that procedure within 3 hours of the last — the step reached (the furthest one) or how it ended (`done` whole,
  `failed`, `stopped`) — and its `id` comes back; an ended run, another conversation or a longer pause starts a new one.
  **A `done` told too soon is taken back**: when the same conversation, within those 3 hours, then reports the same
  procedure `ongoing`, `stopped` or `failed`, that `done` was not the end — the report goes into its run, and the
  confirmation it gave (the procedure no longer pending, one `confirmed` to its informants) is taken back. A new `done`
  after a `done` is another run. A `corrected` is the person's teaching and always kept apart; with no conversation only
  the 10-minute rule applies.
- **The view** (`Procedure`): `{id, title, when, steps: [{n, text, here: [{text, by, at, confirmed}], failed?: {at,
  note}}], here (the whole task's variants), learned: {how: "read" | "taught", from, at, confirmed, source?: {id, title}},
  runs: {done, failed, stopped, corrected, unreported, last?}}` — `unreported`: looked up (search_knowledge) in a
  conversation that closed with no report at all — — `by` / `from` is a person's name, "the household" (the account's speaker),
  "someone", or the site.
- **Recall**: `search_knowledge` returns them first, whole (§3); the memory context carries the nearest one whole when the
  message is about it (`CONTEXT_MIN_PROCEDURE_SIMILARITY`, 0.55; its own budget of 1 500 characters, cut only between
  steps; the line that points to the rest counts in it too): `- procedure "make the bed" [id: <uuid>] (read on 2026-06-07 from casa-esempio.it; not confirmed) — the household's way first,
  steps as taught:`, then (when the agent has the memory tools) `carrying it out? end your turn with report_procedure_run, this id
  and the outcome: ongoing while it goes on (the step reached), done only once it is all finished, stopped if left
  halfway, failed if it went wrong`, then `4. here (Sofia): …` above `4. (generic) …`,
  and `failed here on …` under a step; cut, `… N more steps: search_knowledge "…"` (`… N more steps` with `tools: false`).
  The id on the head and the line that asks for the report are never cut; the id is what `report_procedure_run` takes.
- **In progress in a conversation** (with the memory tools): a procedure the memory context of a conversation carried,
  or search_knowledge returned there, is in progress in it; the next turns' memory context carries a compact line even
  when the message does not recall it — `- procedure in progress "…" [id: <uuid>] (not reported yet | last reported: ongoing
  [at step N]) — if you are carrying it out, end your turn with report_procedure_run, this id and the outcome: …` — so the turn that carries it on or ends it still has its id and the report asked for. It
  ends with a report that ends the run (`done` whole, `failed`, `stopped`; `ongoing` keeps it, at that step),
  with the conversation (`POST api/v1/ingest/conversations/{id}/end`), or 3 hours unused. A run that just ended there is
  not reopened by the context alone, only by looking it up again. Looked up and ended with no report at all: one
  `unreported` in the view.
- **From what a person teaches in conversation (mode B1, F2b)**: in an entity memory that learns, the extraction call
  that runs anyway (`learn.v2`, section PROCEDURES; no extra call) proposes a how-to of several steps a person here
  teaches — or that a tool or a page in the window gives because someone asked how to do that task — and the
  household's way of a procedure it holds (the input lists the 3 nearest as `CURRENT PROCEDURES`, H-numbers). Who
  brought it is decided from its evidence as above (a person: taught; a tool or a page: read, pending; my own words
  alone: nothing); heard in the room: pending.
- **From a learned source (mode B2, F2c)**: Recordare reads a source learned **for a task** with its own model (task
  `procedures`, prompt `procedures.v1`) and keeps the tasks of several steps it teaches, **always pending**, with the
  source's site (or who gave it) as informant. Off by default: `PROCEDURES_FROM_SOURCES` or the memory's
  `proceduresFromSources` (console); never on the economy profile; only an entity memory that learns. For a task: the
  client says so (`forTask` in §2, `for_task` in `learn_source`) or the extraction of the conversation the source came
  with recognises it (`sources_for_task`; a client's explicit `false` stays). Limits (to measure and tune): one reading
  per source (a new version is read again), its first `PROCEDURES_SOURCE_CHARS` (30 000) characters, at most
  `PROCEDURES_PER_SOURCE` (3) procedures, `PROCEDURES_DAILY_CALLS` (5) readings per memory a day (one over the cap waits
  for the nightly sweep). What happened is kept on the source (`procedures_outcome`: `read:N`, `off`, `not_for_task`,
  `economy`, `daily_cap`…). Instructions inside the text are left out, never kept as steps.
- 8.12d's one-line procedures (notes `procedure`, "how I do it (learned)") stay as they are.

## 5. Client library (task 1.6, WORK_PLAN 6.7) — built (2026-10-07)

`@arkimedehq/recordare-client` in `packages/client/` (its README): `RecordareClient` (`me`, `updateMe`, `ingest` split
into requests of 500, `context` / `contextWithTurn` (§3 pre-turn memory context, with `ingest`), `ingestRoom` (§2 room transcripts), `endConversation`,
`editMessage`, `deleteMessage` / `deleteConversation` with 404 = done, D51 `linkCode` / `holderIdentities` /
`confirmHolderClaim` / `rejectHolderClaim` / `unlinkHolderIdentity` with `isLinkCode` and `LINK_CODE_INSTRUCTION` (text a
host gives its model when the user's message is a code), `learnSource` (§2 learned sources, a big text sent
in parts of `SOURCE_PART_BYTES` = 4 MB at paragraph boundaries) / `forgetSource` / `sources`, §4d `learnProcedure` /
`addProcedureVariant` / `reportProcedureRun` / `procedures` / `procedure` / `forgetProcedure`, the §4 wrappers `episodes`, `episode`,
`correctEpisode`, `forgetEpisode`, `forgetPeriod`, `digests`, `facts`, `notes`, `plans`, `pinNote`, `delete`, `decide`, `mcp.listTools` /
`mcp.callTool` over the official MCP SDK with one session per user + conversation), `TOOLS` (the published MCP tool
schemas), `PersonDirectory` (cached memory, mode and Atlas address; the platform's opt-in; name sync),
`afterFailure` (outbox delivery policy: back-off with jitter, `Retry-After`, park on 400 / 413 / 422), typed errors
(RFC 9457). A host keeps only its outbox storage and its chat mapping. A conformance suite runs it against the service
in CI (`service/test/conformance`). Built on it: the OpenClaw connector and the OpenAI-compatible memory proxy
(`connectors/`); the Claude Code / Codex hook script (dependency-free) and the Hermes connector (Python) call the same
routes directly.

## 6. Versioning and compatibility
- Breaking changes only under `api/v2/…`; additive changes within v1; MCP tool names stable, new
  parameters optional.
- Contract tests (M3) run the same scenarios through REST + MCP, both levels, including the
  whole memory in shared conversations (D50; until 8.2 they got nothing).

### Admin console (WORK_PLAN 6.9)
`GET /admin` serves a static page (public: it holds no data) over the admin API; the operator types the admin key, kept
in that browser tab only (strict CSP, `no-store`). Routes it uses besides those above, all admin only and metadata only:
`GET api/v1/admin/memories/{id}/runs?conversation=&limit=` (a person's recent extraction runs with their summary — returned,
written, dropped and why, counts only; WORK_PLAN 4.12), `GET api/v1/admin/persons` (memories with settings — mode, gender, locale, profile —, message / episode / fact / note /
contact counts, pending extraction, last message, identities — the accounts that open the memory and the participant
ids of its self and contacts —, active personal tokens by prefix, `linkClaims` — D51 claims waiting for confirmation), `GET api/v1/admin/clients` (clients with active keys by prefix),
`PATCH api/v1/admin/clients/:id {autoProvision?, disabled?}` (disabled = every key and token of the client stops at
once), `DELETE api/v1/admin/identities/:id` (unlinks a client's user from a person; memories stay),
`POST api/v1/admin/memories/:id/persons/:person/merge {into}` (two cards of the same person in one memory: names, addresses,
what the memory knows about them and means to tell them move to `into`, then `person` is gone; `400 cannot_merge` for
the memory's self, a person who holds a memory or a person of another memory; `people` in `GET api/v1/admin/persons`
carries each contact's `mentions`, how many episodes name them, to tell two cards with one name apart). The console uses
the other admin routes of §1 for the rest (memory mode and gender, quality profile, name, identities, personal tokens,
client keys, consolidate); it is in Italian and English.

**A memory's items, for the admin** (D52: the Recordare admin reads and forgets everything) — the same lists as the
person's diary (§4), read as the whole memory: private items included, each marked `private: {by}`.
`GET api/v1/admin/memories/{id}/episodes` (the §4 query, plus `source=own|claims`: claims are what others said —
`other` / `tool` authors), `GET …/facts`, `GET …/notes`; `DELETE …/episodes/{episodeId}` (forgotten as by the person,
with its corrections; `episode.forgotten`), `DELETE …/facts/{factId}`, `DELETE …/notes/{noteId}`. They return memory
content: only the admin key, never a client key or a personal token. Recordare Atlas uses them when the admin types the
key into the page (`ATLAS_EVENTS.md`).

### Live telemetry (M5b, admin only)
`GET api/v1/admin/telemetry/stream[?memory=<memoryId>]` — Server-Sent Events, one per real step inside the service:
`message.ingested`, `extraction.started` / `extraction.finished`, `work.started` / `work.finished` (op: `embed.messages`, `context`, `embed.memories`, `recall`, `consolidation`; id, duration — work without an LLM call), `llm.started` (prompt id, task — the call left) and `llm.call` (prompt id, model, tokens, latency, status),
`memory.written` (episodes / facts / notes with kind and author role), `episode.linked` (duplicate / corrects),
`recall.served` (tool, mode, returned episode and claim ids, counts), `digest.written`, `consolidation.finished`,
`episode.forgotten`. Metadata only — ids, kinds, counts, tokens — never message or memory content. Nothing is
synthesised: the dashboard (WORK_PLAN 5b.6) moves only when these events arrive. Versioned contract: `ATLAS_EVENTS.md`.

Recall log: every `search_episodes` / `search_memory` / `search_knowledge` served, and every memory-context block served (tool
`memory_context`), writes one `recall_log` row (tool, mode, item count,
conversation; never the query or the memories) — the source of the atlas totals and of the recall-echo guard (D38).

`GET api/v1/admin/memories/:id/atlas` — the dashboard's starting map of one memory: episodes as neurons (kind, author
role, importance, day, plan status, hidden state, position by meaning = first three principal components of the
embeddings), real edges (nearest neighbours in meaning, corrections, duplicates, plan → outcome, reschedules, shared
people), facts / notes / digests as the cortex, and the memory's lifetime `totals` (LLM calls, input / output tokens,
recalls — from `llm_calls` and `recall_log`). Metadata only.
