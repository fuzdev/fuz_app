# Security Reference

NOTE: AI-generated

Security reference for fuz_app's auth stack, cells and facts, and for their
Rust twin, the spine crates in [fuz](https://github.com/fuzdev/fuz). For design
rationale and identity model, see ./identity.md. For error schemas, DB, and
session internals, see ./architecture.md.

Where to look:

- **Threats and requirements**: [Security Posture](#security-posture)
- **Credentials**: [Credential Type Hierarchy](#credential-type-hierarchy),
  [API Token Security](#api-token-security), [Daemon Token](#daemon-token),
  [Test Backdoor Actions](#test-backdoor-actions),
  [External Bearer Auth Is Enabled](#external-bearer-auth-is-enabled)
- **Sessions, login and signup**: [Authentication](#authentication),
  [Bootstrap](#bootstrap), [Session Security](#session-security),
  [Signup](#signup)
- **Browser and request gates**: [CSRF Protection](#csrf-protection),
  [DNS Rebinding (Host Gate)](#dns-rebinding-host-gate),
  [Prototype Keys in Params](#prototype-keys-in-params),
  [NUL in Request Bodies](#nul-in-request-bodies)
- **Live connections**: [SSE Connection Security](#sse-connection-security),
  [WebSocket Connection Cap](#websocket-connection-cap),
  [Connection Admission](#connection-admission),
  [Closing on Revocation](#closing-on-revocation)
- **Limits**: [Rate Limiting](#rate-limiting),
  [Body Size Limiting](#body-size-limiting),
  [WebSocket Request Bounds](#websocket-request-bounds),
  [Inbound JSON Bounds](#inbound-json-bounds),
  [Outbound Bounds](#outbound-bounds),
  [Database Unavailable](#database-unavailable)
- **Authorization**: [Authorization](#authorization),
  [Fact Access Control](#fact-access-control)
- **Records and locks**: [Audit Logging](#audit-logging),
  [Row Locks](#row-locks)
- **Deployment**: [nginx Static File Serving](#nginx-static-file-serving),
  [Process Hardening (systemd)](#process-hardening-systemd),
  [Trusted Proxy / Client IP](#trusted-proxy--client-ip)
- **Known limits**: [Known Limitations](#known-limitations),
  [Investigated and Ruled Out](#investigated-and-ruled-out)

## Security Posture

The auth stack, on both spines, is designed to protect against:

- **Network attackers without credentials** — all sensitive routes require auth
- **Password brute force** — rate limiting + account enumeration prevention
- **Credential theft** — HttpOnly cookies, bearer token origin rejection
- **Privilege escalation** — credential type hierarchy, admin-grant-path enforcement
- **Insider threats** — an audit trail for auth mutations, where a success
  row commits with its change or the change rolls back and failure rows are
  best-effort (see [Audit Logging](#audit-logging)), and `granted_by` provenance

Current deployment target: single-process, single-node. See [Known Limitations](#known-limitations).

### Production Requirements

HTTPS is required in production. Session cookies are set with `Secure`, which
browsers silently ignore over plain HTTP — the cookie is never sent, and login
appears broken with no error. TLS termination at the reverse proxy (nginx) is
the expected configuration. The app server does not handle TLS directly.

### Response Headers

The app server emits **no backend-fingerprinting response headers** — no
`Server`, `X-Powered-By`, or `WWW-Authenticate` on any response, including
401s and errors. Both spines hold this: a prober cannot tell which
implementation or framework is serving the request from the response headers,
and a 401 carries no auth-scheme challenge to probe. The cross-impl
conformance suite enforces it as an always-on invariant over every case (the
`FINGERPRINT_HEADERS` floor in the conformance-table runner) plus an explicit
`expect.headers` row, so a framework upgrade or consumer middleware that adds
one of these to a single spine fails the suite rather than silently becoming a
fingerprinting oracle.

This is the _application_ posture; `server_tokens off` (see [nginx Static File
Serving](#nginx-static-file-serving)) suppresses the reverse proxy's own
`Server` banner at the edge.

## Credential Type Hierarchy

Three credential types with privilege ceilings enforced by credential type — not
just by role_grant existence. A session cookie with a keeper role_grant cannot exercise
keeper routes; only a daemon token can.

| Credential     | How obtained                                  | Max privilege |
| -------------- | --------------------------------------------- | ------------- |
| Session cookie | Login, signup, bootstrap (meant for browsers) | admin         |
| API token      | `account_token_create` RPC (CLI/programmatic) | admin         |
| Daemon token   | Test harness only (§Daemon Token)             | keeper        |

Session cookies and API tokens can grant admin-level access. Only a daemon token
can reach the keeper-only surfaces (`account_purge` and, on the TS spine's default
mount, the db-admin browser; §Daemon Token), and only the cross-process test
harness holds one.

Each credential has one accepted spelling in its header, read by one strict
reader per spine (`auth/credential_headers.ts`, the Rust
`fuz_auth::credential_headers`) and held to one table of raw header lines,
`testing/cross_backend/credential_conformance.json`. A value reads exactly or
it is not that credential — nothing is decoded, unquoted, or repaired, since a
lenient side would authenticate a request the other refuses. An
`Authorization` or `X-Daemon-Token` header sent on two lines is discarded,
never resolved to one of them, and the request continues without that
credential; `Cookie` lines read as one header, joined with `; `, which is what
an HTTP/2 client's split cookie means.

### Credential-channel gating

Ten endpoints declare `credential_types: ['session']` on their `auth` axis: those
in the list below, `POST /logout` and `GET /audit/stream`. So do the realtime
verbs that admit (after the list). The
dispatcher rejects non-session credentials with 403
`ERROR_CREDENTIAL_TYPE_REQUIRED` + `required_credential_types: ['session']`
before the handler runs. Most close a credential-minting, lockout, or
privilege-pivot threat (list below); `POST /logout` and `GET /audit/stream`
are gated for reasons that aren't a threat of their own (both noted after the
list).

- `account_token_create` — Bearer-spawn-bearer persistence — leaked API token mints siblings with innocuous names to outlive revocation.
- `account_token_revoke` — Sibling disruption — leaked bearer revokes the legitimate sibling token to disrupt the user.
- `account_session_revoke` — Lockout-by-composition — leaked bearer enumerates via `account_session_find` then revokes each session.
- `account_session_revoke_all` — Lockout — leaked bearer revokes every session in one call.
- `POST /password` (REST) — Lockout + credential reset — leaked bearer rotates the password to lock the legitimate user out.
- `role_grant_offer_create` — Privilege pivot onto another account — leaked bearer offers a role to an account its holder controls, which accepts over its own session, and the resulting role grant outlives revoking the token. Under a consumer `authorize` that delegates offering to scoped holders, every holder's token would be a role-minting credential. Scripted conferral is `role_grant_assign`'s (admin-gated, narrowable by a token scope).
- `role_grant_offer_accept` — Privilege pivot — leaked bearer accepts a pending admin offer, and the resulting role grant outlives revoking the token. `_decline` / `_retract` stay ungated: they destroy a pending offer and confer nothing.
- `self_service_role_set` — Privilege pivot — same shape, self-targeted: a leaked account-wide token grants itself an eligible role. The verb exists to serve a UI affordance, so the bearer channel buys nothing.

Cookies are tied to a browser context (HttpOnly + SameSite=Strict + Secure)
— the right trust bar for "mint a long-lived credential / rotate password
/ revoke everything / move your own authority." Admin token/session revoke
specs in `admin_action_specs.ts` deliberately stay unrestricted because admin
scripting from CLI/bearer is legitimate operator workflow.

**`POST /logout` — gated for forensic fidelity, not a threat.** Logout
_tears down_ access, so a leaked bearer "logging out" harms no one — it
holds no session to end. Without the gate the handler would return a
misleading `200 {ok: true}` and emit a phantom `logout` audit row for an
event that never happened; the session-credential gate refuses such a
caller instead (403 `ERROR_CREDENTIAL_TYPE_REQUIRED`), on both spines.

**`GET /audit/stream` — gated because it is a long-lived admin feed.** The
stream carries every audit row on the instance for as long as it stays open,
so it is not handed to a credential channel the deployment never chose: the
route admits sessions only. The gate is not what keeps a stream closable — the
handler registers a bearer's stream under its API token id and a token
revocation closes by that id, so a consumer that widens the channel loses no
close. The route's `required_scope` is declared beside the gate and is
unreachable behind it on the default mount; see §Token scoping.

**The realtime verbs that admit — gated so a leaked API token can't listen
in.** `room_join` and `room_watch` hear a room live, `presence_watch` hears a
presence set live, and `presence_hold` shows the actor in one. A token with
full scope can still open the socket, and its join, watch or hold is then
refused `credential_type_required`. The verbs that act on what those granted
(leave, send, state set, unwatch, release) take any credential. A consumer
changes the gate with the `admit_credential_types` option of
`create_room_actions` and `create_presence_actions`: a list names the
credential types the four verbs take, `null` takes any credential, and an empty
list throws (`actions/admit_action_spec.ts`).

**`account_delete` self path — handler-enforced.** A self-delete (no
`account_id`, or the caller's own) is session-only: a leaked API or daemon
token can't end the account it belongs to. The spec declares no
`credential_types`, because the same verb is how an admin deletes _another_
account and that path keeps any credential (operator scripting, as above), so
the handler checks the channel on its input instead — before the keeper and
last-admin guards, so a refused token learns nothing about the account — and
refuses with the dispatcher's own body: 403 `ERROR_CREDENTIAL_TYPE_REQUIRED`
with `required_credential_types: ['session']`. Both spine impls build it with
the dispatcher's builder (`credential_type_required_error` /
`fuz_auth::credential_type_required`). Because the gate is in the handler, it
does not show in the action manifest's `credential_types`.

**Defense in depth — audit metadata.** The self-service credential-lifecycle
and password events record the request's `credential_type` in audit metadata
(`token_create`, `token_revoke`, `session_revoke`, `session_revoke_all`, and
all three `password_change` outcomes); the other gated endpoints' events
don't. The field is typed against
`BuiltinCredentialType`. Forensics survive a future loosening or
bypass of the spec-level gate even though the prevention layer alone
already restricts the channel.

## Authentication

### Password Hashing

Argon2id with OWASP-recommended parameters. Two password schemas: `Password`
enforces `PASSWORD_LENGTH_MIN` to `PASSWORD_LENGTH_MAX` (300) on creation paths
(signup, bootstrap, password change). `PasswordProvided` takes a minimum of 1 on
login and current-password verification for forward-compatibility if length
requirements change.

**Bounded password work.** Each hash and verify allocates its Argon2 memory
(~19 MiB) on a worker thread, and a rate limiter counts attempts, not
concurrent ones, so a burst of logins or signups would otherwise cost a burst
of memory and an unbounded queue. Every hash, and every verify of a hash on the
production parameters, first takes a permit from one process-wide gate, one
permit per available core, or fewer on the TS spine, which leaves a thread of
libuv's pool to file system and DNS work unless `UV_THREADPOOL_SIZE` makes it a
pool of one. At most
`ARGON2_QUEUE_PER_PERMIT` callers per permit wait, each at most
`ARGON2_WAIT_MAX_MS`. A caller past either is refused with the flat 503
`{"error": "service_unavailable"}` (no message, as a database that can't serve
the request answers) and charged to no rate-limit bucket — the request never
reached the password, and writes no audit row (load, not a fault). The bound is per process: a consumer running several
processes on one machine multiplies it. Twin of the Rust
`fuz_auth::password_argon2`, same constants.

**Stored hash parameters.** A verify refuses, as a wrong password, a stored
hash naming anything but the production parameters (Argon2id, v19, the OWASP
cost, a 32-byte digest), before any Argon2 work (the Rust spine logs it too): a stored hash is
trusted only as far as the cost it names, so a weak one would verify cheaply
and a huge memory cost would allocate whatever it asks. A change of the
production cost adds the previous set to the check, or every stored hash stops
verifying.

**The hash stays in two reads.** Only the login lookup
(`query_account_with_password_hash`) and the password change's read through
its own session (`query_session_live_password_hash`) return a stored hash.
Every other account read leaves it out — `Account` has no `password_hash` —
and the account a request context holds (`RequestContext.account`, the
`ResolvedAuth` row every credential leg reads) is `AccountRow`, `{id,
username}` alone, on every transport, so no route or action handler holds a
hash it could return, as on the Rust spine.

### Account Enumeration Prevention

Both login failure paths — account not found and wrong password — return identical
`{error: 'invalid_credentials'}` with status 401. `verify_dummy()` is called on
the "account not found" path to equalize Argon2id timing with the real
`verify_password` call. A regression test asserts byte-identity of both responses —
a change to either error message fails the test suite.

**Cross-impl parity**: the found-vs-not-found match is held on both the
TS spine and the Rust spine by the conformance suite's `equivalence_group` gate
(`login_enumeration_shadow`) — wrong-password and account-not-found must
answer the same status and a deep-equal body on each impl, so a prober hitting
either spine cannot distinguish them by content. (Each
spine floors its login denials and tests the floor in-process; the conformance
runner does not compare timing.)

Beyond the constant-time Argon2id baseline, every login 401 is floored to
`DEFAULT_LOGIN_FAIL_FLOOR_MS` (250ms) plus `DEFAULT_LOGIN_FAIL_JITTER_MS`
(±25ms) random jitter. The handler starts the floor timer, then awaits it after
the work, so observed response time is `max(work, delay)` — found-vs-not-found and
rate-limit-skipped-vs-not paths all converge, unless the work outruns the delay.
429 responses are intentionally not padded: padding would let blocked attackers
hold server resources open.
Both floor and jitter are configurable via `login_fail_floor_ms` /
`login_fail_jitter_ms` on `AccountRouteOptions` — tests set them to `0`. A
floor of `0` or less turns the defense off, so the route factory announces it
on stderr once per fuz_app module instance — per resolved copy
(`LOGIN_FAIL_FLOOR_DISABLED_BANNER`, and `SIGNUP_FAIL_FLOOR_DISABLED_BANNER`
for signup's floor — the Rust spine's text, `auth/fail_floor.ts`): a
production server must never print it.

A full login success bucket is an accepted exception: while an account's is
full, a login that names the account answers 429 instead of 401, which shows
that it exists (§Rate Limiting).

### Bootstrap

First-user setup uses a one-shot filesystem token, not first-signup-wins. The
operator's setup step or deploy recipe writes a secret token to a file, which the
server only reads and, on use, deletes. The operator enters it at `/bootstrap`;
using it permanently deactivates the endpoint.
This prevents a network attacker from creating the admin account before the
legitimate operator.

**Hardening layers**:

- **Atomic DB lock**: `bootstrap_lock` single-row latch prevents TOCTOU races —
  the UPDATE-guarded latch is the _single_ account-creation signal, and the
  test writer flips it as production does; direct DB tampering with
  `bootstrap_lock` is out of scope for the write contract
- **Early in-memory check**: `bootstrap_status.available` short-circuits before
  any rate limiting, file reads, or crypto after bootstrap completes — and an
  unreadable token file flips it to `false`, closing the window rather than
  leaving the probe answering (and audit-writing) indefinitely
- **The token is burned before the commit**: deleting the token file is the
  last step inside the bootstrap transaction, on both spines, so a live token
  never outlives a successful bootstrap. The burn unlinks the entry at the
  token path (a symlink itself, never its target; a directory is refused),
  counts a missing entry as burned, and fsyncs the parent directory so a
  crash after the commit can't bring the file back (Windows skips the fsync).
  Deletion is what makes the token single-use across databases: the lock
  protects this database, and a leftover token would reopen bootstrap on a later
  empty one (a wipe, a restore from a pre-bootstrap backup). An unlink removes
  one name, so a token file with a second hard link would survive its burn:
  bootstrap's read refuses a token file whose link count is not one, at boot and
  on a request, as it refuses a symlink or a permissive mode. Only this read
  asks for it — a signing key hard-linked by a snapshot tool still loads
- **A secret file another user owns is refused**: the secure read, on both
  spines, accepts only a file owned by the server's effective uid or root,
  read from the same descriptor, so another user who can write in the token's
  directory can't plant a token of their own there
- **A token that can't be burned refuses the bootstrap**: 500
  `token_file_undeletable`, with nothing created, the attempt charged to the
  limiter and audited, and the window left open — only a caller holding the
  right token reaches it. The server user needs write access to the token's
  directory; fix it and submit the same token again, no restart. If the file
  is already gone (the unlink succeeded and the directory's fsync failed),
  write a new token before retrying: an attempt with no file closes the
  window until a restart. If the burn succeeds and the commit then fails,
  the token is gone, and the bootstrap may still have landed: a commit whose
  answer was lost can have committed. The log says it rolled back either way,
  so check whether the account exists before writing a new token and restarting
- **One atomic bootstrap**: the account, its grants and its session are
  written in the one transaction, the session through the capped minter login
  uses, and the cookie is signed inside it — a session or cookie exists only
  for a bootstrap that committed. On the Rust spine the write runs on a task of its own, so a client that disconnects can't split the burn from the commit; only the process exiting between the two can, on either spine
- **The boot report**: the lock is read first. A readable token file still
  present on a bootstrapped database is a warning naming the path — it would
  reopen bootstrap on an empty database, so delete it; a setup step that
  re-creates the token on every start causes it. A file the read refuses there (a
  symlink, a permissive mode) is a warning with the reason. It isn't needed any
  more either, so delete it rather than fix it. An unreadable token file on an
  open window is a warning with the reason, a missing `bootstrap_lock` row reads
  as unavailable with an error, and a lock read that fails stops the boot. A
  bootstrapped database where no live account holds the keeper role is a warning
  at every boot, with or without a token file: bootstrap won't open again there,
  so only an undelete of a removed keeper or a change in the database brings one
  back
- **The lock race loser** answers 403 `already_bootstrapped` and closes its
  window, with no audit row and no limiter charge, on both spines
- **The keeper is set after the commit**: a successful bootstrap sets the
  daemon-token keeper only once its account has committed, so a rolled-back
  bootstrap leaves no daemon token resolving to an account that never landed
- **Input validation**: Bootstrap username uses the `Username` schema (same
  constraints as signup), not a weaker `min(1)` check. The token is at most
  `BOOTSTRAP_TOKEN_LENGTH_MAX` (4096) UTF-16 code units, the token file's cap:
  a longer one can never match, so it is a malformed body (`400
  invalid_request_body`), refused before the window check and the token read,
  with no audit row. The body is validated first on both spines
- **Exact token compare**: the provided token must equal the token file's raw
  bytes less one optional trailing LF, compared in constant time — nothing is
  trimmed, so a file holding `tok\r\n`, `tok  \n`, or a leading newline
  refuses `tok`. Write the token exactly; both spines apply the same rule.
- **Minimum token length**: a token under `BOOTSTRAP_TOKEN_MIN_BYTES` (32,
  counted after that one LF) reads as unreadable — at boot bootstrap is
  unavailable, at request time the window closes as for a missing file — and
  logs an error naming the file. An empty or `"\n"` file would otherwise
  advertise an open window nothing can match, and a short token is guessable.
  The generators (`setup_bootstrap_token`, the deploy recipes) write 32 random
  bytes as 64 lowercase hex characters plus one LF, what `openssl rand -hex 32`
  writes.

## Session Security

- **Cookie attributes**: `Path=/; HttpOnly; Secure; SameSite=Strict`, fixed —
  no option weakens them, and both spines write the same `Set-Cookie` string,
  attribute order included (`SESSION_COOKIE_ATTRIBUTES`, pinned by exact-string
  tests on each)
- **A `__Host-` name**: the session cookie's name must start with `__Host-`
  (`HOST_COOKIE_PREFIX`, default `__Host-fuz_session`); a server configured
  with any other name refuses to boot, on both spines. A browser stores a
  `__Host-` cookie only from a secure origin, with `Secure`, `Path=/` and no
  `Domain` — which the fixed attributes always satisfy — so no other host, a
  sibling subdomain included, can set or shadow it. That keeps the
  first-pair read below safe: a duplicate can only come from the same host
- **One spelling on the wire**: the cookie value is written raw, never
  percent-encoded, and read back verbatim from the `Cookie` header — the first
  `name=` pair of the header's lines (several lines read as their `; ` join),
  each pair stripped of SP and HTAB only. Nothing is percent-decoded or
  unquoted, and an invalid first pair is not skipped for a later one, so a
  request authenticates on one spine exactly when it does on the other. The
  mint refuses a name or value outside RFC 6265 instead of writing a header
  that would read back differently
- **An invalid cookie is cleared**: a session cookie that is present and does
  not verify — malformed, a bad MAC, its signed expiry passed, an empty value
  — is answered with a clearing `Set-Cookie` on `/api` responses past the body
  cap and the host and origin gates, whichever credential authenticates the
  request, and ahead of a `Set-Cookie` the handler appends, so a login
  carrying a stale cookie keeps its new session. A cookie that verifies but
  names no live session row is not cleared: revoking a session leaves the
  browser's cookie in place until it expires or a new login replaces it (a
  logout needs a live session, so it answers 401 and clears nothing). The TS
  spine clears on every response the route system builds, and a consumer's own
  middleware or raw Hono route answering its own `Response` misses it (logged
  in DEV); the Rust spine clears every non-`101` response — root
  ../CLAUDE.md §Middleware Ordering step 9. Where the two routers read the
  path differently, the clear's scope does too (§CSRF Protection, "One
  spelling per path")
- **A cookie is sent only for work that committed**: a route's session cookie
  (a login's, a logout's clear) is part of its success result, and the
  response is built after the commit. A login whose commit fails, or a logout
  whose audit write fails, answers its error with no cookie of the handler's
- **Server-side sessions**: Cookie contains a signed opaque ID (HMAC-SHA256);
  session data is DB-resident, stored as a blake3 hash
- **Absolute lifetime**: 30-day hard cap, fixed at mint on both layers — the
  DB row's `expires_at`, set on the database clock (`NOW()` plus the lifetime,
  `auth/session_queries.ts`), and the cookie's embedded expiry. There is
  deliberately no touch or renewal on either (a sliding window renews a leaked
  cookie forever at one request per window); the only recovery from an
  aged-out session is a fresh login
- **Expiry and live connections**: an expired session is refused on every
  request, and a WebSocket or SSE stream it opened closes at the session's
  deadline (`auth/credential_deadline.ts`). The auth cleanup (`auth_cleanup`
  on `create_app_server`, required — `{every_ms, audit_retention}` in production) deletes
  expired session rows and closes any connection still open on them; see
  [Connection Admission](#connection-admission), "What remains"
- **Session limits**: Per-account cap (5 by default, configurable on the TS
  spine and fixed on the Rust one). A login at
  the cap evicts the oldest other sessions, never the one it mints, and the
  connections they opened are closed once the login commits. Logins of one
  account take turns on the account row, so concurrent logins never overshoot
  the cap (§Row Locks)
- **Password change**: Revokes all sessions and API tokens — every session
  of the account, not only the one the change was made on — and clears the
  session cookie, so a compromised credential does not persist after
  rotation. Only the new password logs in afterwards; other accounts'
  sessions are untouched. A login or an API-token creation in flight when
  the change commits does not outlast it: each mints inside a transaction
  that first locks the account row and re-checks it (the login, that the
  account still holds the hash it verified; the token creation, that the
  session authorizing it still exists), so it either waits for the change
  and is refused — the login exactly as a wrong password is — or commits
  first and is revoked with the rest. The change itself verifies
  `current_password` against the hash read through its own session while it
  is live, so it never verifies against a later change's hash. Its
  transaction then takes the account row, reads the session again under it,
  and writes only with the session live, the account live and the verified
  hash still stored: a change, a delete or a purge, or a logout or a session
  revoke of the session it was made on, committed before that lock was
  granted makes it a lost race — `401 invalid_credentials`, charged to both
  login limiters, audited as `concurrent_change` — an undelete since
  included. A delete, a purge or another change committing after the lock
  waits on the account row, ordered after the change; a logout or a session
  revoke takes no account row, so one committing after the re-read is
  ordered at the change's revoke-all, which ends that session with the
  rest. The second session read is what keeps a
  revoked session from changing the password: one inside the `UPDATE` alone
  reads as of the statement's start and misses a revoke that commits while
  the `UPDATE` waits on the row. The handler closes the account's WebSockets and SSE streams once
  the change commits (see [Closing on Revocation](#closing-on-revocation))

### Cookie Signing Keys

`SECRET_FUZ_COOKIE_KEYS` must hold at least one key, and every key must be at
least 32 characters: `create_keyring` refuses the value otherwise, with every
reason, so a weak key fails at startup instead of signing cookies (the Rust
spine's `Keyring::new` applies the same rule). The cookie MAC is HMAC-SHA256,
written as padded standard base64, and decoded strictly: exactly 43 characters
then one `=`, no whitespace, no non-zero trailing bits. One MAC has one
accepted spelling, on both spines.

### Cookie Key Rotation

`SECRET_FUZ_COOKIE_KEYS` supports key rotation via `__`-separated keys:

1. **Prepend** the new key — it becomes the primary signer
2. **Old keys remain** for verification — a cookie signed by a retired key
   keeps verifying as-is (it is never re-signed; any re-sign would extend the
   absolute lifetime)
3. **Remove old keys** after the rotation window — exactly `SESSION_AGE_MAX`
   (30 days), since every cookie a retired key signed has expired by then —
   or accept that sessions signed with removed keys will be invalidated
4. **Emergency rotation** — replace all keys at once. All active sessions are
   immediately invalidated; users must log in again

### TURN Relay Secret

`SECRET_FUZ_TURN_SECRET` is the shared secret of a TURN relay a server's room
joins list (`actions/room_ice.ts`; the Rust spine's `fuz_actions::room`): with
it, anyone mints relay credentials. It must be at least
`TURN_SECRET_MIN_BYTES` (32) UTF-8 bytes with no whitespace at either end,
is required when `FUZ_ICE_URLS` lists a `turn:` or `turns:` URL and refused
when none does, and never appears in a refusal, a log, or serialized state
(`TurnSecret`; a redacting `Debug` on the Rust spine). Each join mints a
credential for its seat, `base64(HMAC-SHA1(secret, "<expiry>:<member_id>"))`,
expiring after `FUZ_TURN_TTL_SECONDS` (default 12 hours, at most 7 days), so a
leaked credential relays only until then and names no account. Rotating the
secret means changing it on the relay and the server together; credentials
minted under the old one stop working at the relay once it drops the old secret.

## API Token Security

- **Secret scanning prefix**: `secret_fuz_token_` triggers automatic secret
  scanner detection
- **One line, exact shape**: `Authorization` must be a single line — `Bearer`
  in any case, one space, the prefix and 43 base64url characters. Anything
  else is no credential and costs no database lookup
- **Blake3-hashed server-side**: Raw token is never stored — only the hash and the
  public id, which is `tok_` and the first 12 characters of the token's body
- **Required lifetime at mint**: `account_token_create` takes a required
  `lifetime` union — `{kind:'eternal'}` or `{kind:'ttl', days}` — with
  deliberately no default, so a request without one is refused
- **Browser context discard**: a bearer token sent with any `Origin` or
  `Referer` line is discarded, not rejected (§CSRF Protection, "Browser/CLI
  split")
- **Soft-fail for invalid tokens**: Bearer middleware never returns 401 or
  error diagnostics. Invalid, expired, or empty tokens are treated as "no
  credential" — downstream auth enforcement (the RPC dispatcher's
  pre-authorization auth gate, or `require_auth` on REST) returns generic
  errors without leaking token-specific information (`invalid_token`,
  `account_not_found`). The bearer middleware has no hard-fail at all — it
  never returns a status of its own
- **Token limits**: Per-account cap (10 by default, configurable on the TS
  spine; the Rust spine's `account_token_create` fixes it). A creation at
  the cap evicts the oldest other tokens, never the one it mints, and the
  connections they opened are closed once the creation commits. Token
  creations take turns with each other and with logins (§Row Locks)

### Token scoping

A token carries a scope naming what it may do, stored on
`api_token.scope JSONB NOT NULL`. Two variants and nothing else — `full`
(every RPC method, every spine surface) or `methods` (only the named RPC
methods). `account_token_create` takes a **required** `scope`, so full
authority is spelled at mint rather than defaulted into; sessions and daemon
tokens resolve to `full` by construction. `parse_token_scope` fails closed —
an unreadable document refuses the credential rather than widening it.

The mint's `scope` is a closed shape on both spines: an unknown key is refused
(400), `version` and `grandfathered` included — the first is stamped at mint,
and the second marks tokens that predate scoping, which a minter forging it
would launder — as are a `methods` list on `full` and a `null` one. Duplicate
method names collapse into one. A document past the 4 KiB cap
(`MAX_TOKEN_SCOPE_BYTES`) is refused 400 before anything is written, and a
stored one past it fails closed when read; both spines count the cap the same
way (`auth/token_scope.ts`).

**A narrowed token is RPC-only.** `methods` denies outright every non-RPC
spine surface that reads account data or carries authority, whatever its
method list says: the db-admin table browser, the bare-hash fact read
(`GET /api/facts/:hash`), the audit SSE stream (`GET /audit/stream`), the
surface explorer (`GET /api/surface`, when mounted), and the WebSocket upgrade.
This is the load-bearing half of the design. The predicate is all-or-nothing
— no per-surface vocabulary decides what a narrowed token may reach — while
its placement is per site: each surface declares its refusal (or, below,
reads the credential through the anonymous downgrade), and the surface census
pins every site. A method-name allowlist alone would have been a false
promise — the db-admin browser serves paginated rows of every browsable table
plus row `DELETE` (the credential tables sit behind `NON_BROWSABLE_TABLES`,
but browsable rows can still carry secrets in data columns, and could be gated
on a global role a bearer satisfies), so a token whose UI badge read "scoped
to `cell_get`" could still bulk-read and delete browsable rows.

Two non-RPC surfaces answer anonymous callers, and a narrowed token on either
is answered as one rather than refused — a 403 there would enforce nothing,
since the holder drops the `Authorization` header and gets the anonymous answer
anyway:

- the per-cell fact read (`GET /api/cells/:cell_id/facts/:hash`) — the token
  reads public cells and nothing its account could otherwise view;
- the account status read (`GET /api/account/status`) — the token gets the
  anonymous `401` with the bootstrap flag, byte for byte, never the account's
  email, its verification state, or the acting actor's role grants.

On the RPC endpoint it is the other way: a method that answers anonymous callers
refuses a narrowed token that doesn't list it (403 `token_scope_required`), where
the same request with no credential is answered. That protects nothing the holder
couldn't reach by dropping the header; it tells them the token is the reason,
rather than answering as if they had sent none.

One opt-in route answers a narrowed token as it answers any authenticated
credential: the server status read (`GET /api/server/status`, from
`create_server_status_route_spec`, TS spine only) declares no `required_scope`,
so the token reads the server's version and uptime. That is non-account
metadata — no account data, no authority.

Refusals sit at two kinds of site, both ahead of the role gate (the two
anonymous answers above read the credential through `get_public_account`,
which a consumer's own `reads_credential` route uses the same way):

- **Per method**, inside `perform_action` — between the credential gate and
  the role gate, so the order is credential → scope → role. Every transport
  that reaches the dispatcher (HTTP RPC, WebSocket) inherits it.
- **Declaratively on a route spec** — `auth.required_scope` names the
  capability the caller's scope must admit, and `fuz_auth_guard_resolver`
  mounts the refusal as a pre-authorization guard. The WS upgrade mounts
  the same guard ahead of `upgradeWebSocket`, whose callback cannot produce a
  denial.

`required_scope` is the `<section>:<id>` capability string a denial reports
back, and it has two arms:

- `surface:<name>` — a non-RPC surface, refused to **every** narrowed token
  whatever its method list says. `surface:audit_stream`, `surface:fact_bare`,
  `surface:app_surface` (the opt-in, admin-only `GET /api/surface` explorer —
  TS spine only) are the spine's route-spec
  surfaces; the WS upgrade and the db-admin browser round out the set the
  spine knows.

  `/audit/stream` also carries the session channel gate
  (§Credential-channel gating), which refuses every bearer ahead of this one;
  its `required_scope` stays declared for the surface census and for a
  consumer that widens the channel. Widening it loses no close: a bearer's
  stream registers under its API token id, which a token revocation closes by
  (§SSE Connection Security).
- `rpc:<method>` — one action method, refused unless the token lists it. What
  the dispatcher's per-method gate reports; a route spec may not declare it
  (registration throws), since a route never reaches that gate.

**The identifier half is deliberately open.** A consumer names its own surface
— `surface:file_store`, `surface:git_http` — with no upstream release and no
registration: the RPC-only rule is all-or-nothing, so a surface name decides
nothing and only labels which surface refused. Registration throws on a
capability that isn't `surface:` and a name on `auth/name_schema.ts`'s
grammar, on the field appearing on an `ActionSpec` (the dispatcher derives it
from the method there), and on an unrestricted route (the same holder reaches
it by dropping the credential) — each would be a control that silently
does nothing.

Denials are `403` with a flat `{error: 'token_scope_required', required_scope}`
body (`-32002` in the JSON-RPC envelope for the per-method gate), identical on
both spines. The coarser credential gate outranks the scope gate when both
would fire: a channel that may never call the method learns that, not which
scope it is missing.

**Consumers carry their own census.** The spine gates the surfaces the spine
mounts. A consumer that mounts its own bearer-reachable surface — a file store,
git smart-HTTP — or that rewrites a spine route's `auth` to admit a credential
the shipped gate refused, has to make the same call for that surface. The
second case is the sharper one, and `http/db_routes.ts` is the live example:
the shipped table browser needs no surface gate because
`credential_types: ['daemon_token']` already excludes every bearer, but a
consumer that re-auths it to a role a bearer satisfies loses both controls at
once and puts every browsable row — the credential tables are floored, but
data columns still carry consumer secrets — behind a scoped credential.

Declaring the capability is the whole of it — you get the refusal, in the right
position (ahead of the role gate, so a narrowed token hears about its scope
rather than about a role it also lacks), and a `token_scope_required` entry in
your generated attack surface:

```typescript
const stream_route = define_route({
	method: 'GET',
	path: '/api/files/:id',
	auth: {
		account: 'required',
		actor: 'required',
		roles: ['admin'],
		required_scope: 'surface:file_store',
	},
	// ...
});
```

A surface that isn't a route spec — your own WebSocket upgrade, anything Hono's
`upgradeWebSocket` shape rules out — mounts the resolver's guards for an auth
shape declaring the capability ahead of it, as the spine's own WS upgrade does
(`register_action_ws` hands `fuz_auth_guard_resolver` the upgrade's shape), or
calls `token_scope_surface_denial(c, 'surface:<name>')` directly in the
position the resolver would have: after `require_auth`, before the role gate.

What the spine still cannot do for you is **know your surface exists**.
`src/test/auth/token_scope_surface_census.test.ts` is the pattern: enumerate
every credential-consuming site and classify each as resolving the scope,
consulting it, or exempt with a stated reason, so an unreviewed surface fails
the suite instead of shipping ungated.

## Daemon Token

The keeper credential, `X-Daemon-Token`:

- The token file lives at `~/.{app}/run/daemon_token` as JSON
  `{"token": "<base64url>"}` — wrapper leaves room for future fields
  (a version, say) without changing every reader; matched by the Rust
  spine writer (`write_token_file` in `fuz_testing`) for wire parity
- **The producer is test-only on both spines.** No production assembly mints
  daemon tokens: the TS generator and writer live in
  `testing/daemon_token_file.ts` behind the dev-env guard (importing it in a
  production bundle throws), and the Rust writer lives in `fuz_testing`,
  which a release audit keeps out of every production binary. The credential's only remaining role is the
  cross-process harness's keeper channel (`_testing_reset` &c.);
  `auth/daemon_token_middleware.ts` keeps only the consumer half. No caller
  in the ecosystem sends `X-Daemon-Token` outside that harness
- **Keeper-only surfaces go with it.** The db-admin browser
  (`http/db_routes.ts`) and `account_purge` (`auth/admin_action_specs.ts`)
  need a daemon-token credential and the keeper role, so they stay mounted but
  no request passes their gates unless the server was given a
  `daemon_token_state`, which only the test-only producer makes. On the Rust
  spine the browser's credential gate and role have no default: the mounting
  server names both (`DbAdminRouteState`)
- **Mode `0600` is applied at creation.** The test-only producer writes the
  file via `write_file_atomic` with a unique exclusive temp and mode `0600`,
  so it never exists group/other-readable, whatever the umask
- The token is static for the server's life; the harness reads the file once
  at spawn
- Both the REST guard composition
  (`require_credential_types(['daemon_token'])` +
  `require_role(['keeper'])`) and the RPC dispatcher's post-authorization auth
  gate (`check_action_auth_post_authorization`, JSON-RPC endpoints) check
  **both**: daemon token credential type AND an active keeper role_grant
- **One line, exact shape**: the header must be a single line holding 43
  base64url characters, checked before the constant-time compare on both
  spines. A value of any other shape, and an `X-Daemon-Token` sent on two
  lines, is discarded — the request continues without the credential
- **Browser context discard**: like a bearer token, a daemon token sent with
  `Origin` or `Referer` is discarded (§CSRF Protection, "Browser/CLI split")
- Compromising the web layer cannot escalate to keeper: session and API-token
  callers are capped at admin, and no production assembly holds a daemon token

## Test Backdoor Actions

Cross-process integration tests need a few privileged operations the production
wire never exposes — wiping auth tables between tests, forging an expired
session on a deleted account, seeding a content-addressed fact
without a store handle, flooding a connection past its outbound budget. These
live as the `_testing_*` RPC actions `TESTING_BACKDOOR_METHODS` lists
(`testing/cross_backend/spine_surface_constants.ts`)
that a consumer's **test
binary** appends to its RPC endpoint at assembly time (fuz_app's own spine
binary, like the Rust stub, also serves them on its WS endpoint, behind the
same per-message gate). They are a deliberate
backdoor, fenced on three independent axes:

- **Daemon-token-gated.** Every `_testing_*` spec declares
  `auth: {account: 'required', actor: 'none', credential_types: ['daemon_token']}`.
  A session cookie, an API token, or an anonymous caller is refused before the
  handler runs (401 for no credential, 403 `credential_type_required` for a
  non-daemon one) — the same credential-type ceiling that gates keeper
  operations. Only the harness holding the daemon token can fire them.
- **Off the declared surface.** They are never registered on a
  surface-generating registry, so they appear in no `AppSurface`, no committed
  `*_attack_surface.json` snapshot, and no generated docs — a published binary's
  attack surface stays the authoritative "what the server exposes" map.
- **Excluded from production builds.** Every runtime-reachable module in the
  testing tree begins with a load-time `assert_dev_env` guard (`DEV` from
  `esm-env`) that throws if imported under `DEV=false` (the lone exemption is a
  build-config helper that never reaches a runtime bundle); a coverage test
  enforces the guard is present on each module. The Rust twin keeps the
  `fuz_testing` crate out of production dependency graphs
  (`cargo xtask check-release`).

`_testing_mint_session` is further constrained: its `expires_in_seconds` is
required negative, so it can only mint an _already-expired_ session row, never
a usable session for an arbitrary account. The constraint is a
make-impossible-states floor under the gates above — even a misuse cannot forge
a live credential.

`_testing_shorten_credential_expiry` is constrained the same way: it sets an
expiry of `LEAST(expires_at, NOW() + seconds)` with `seconds` from 1 to 60, so
it can only bring an account's credentials closer to expiry — never extend
one, never revive an expired one.

`_testing_flood_notifications` is bounded the same way: at most 65 536
notifications of at most 16 MiB each, and 64 MiB between them, all onto the
caller's own connection — so one call holds the event loop for a bounded
burst and can overflow nothing but the socket that asked.

## SSE Connection Security

SSE (Server-Sent Events) streams are long-lived HTTP connections. Auth is
checked at connection time via route-level guards (e.g., `require_role('admin')`
for the audit log stream), and re-read once the stream is registered (see
[Connection Admission](#connection-admission)). Because the connection
persists, permission changes during the connection lifetime require active
enforcement:

- **Identity slots**: an `SseRegistry` subscription carries a `scope`
  (single, capped identity — typically the session hash) and `groups` (any
  number of uncapped identities — typically `[account_id]`).
  `close_by_identity()` matches either slot, so coarse close (account-wide)
  and fine close (session-specific) share the same API. It reaches a
  registration still pending admission as well as an open stream.
- **Per-scope cap**: `max_per_scope` bounds concurrent streams sharing a
  single scope. Audit log SSE defaults to `AUDIT_LOG_SSE_MAX_PER_SCOPE = 10`
  (i.e., up to 10 tabs per session). Groups are never capped, so an
  account's total streams is bounded transitively by
  `max_sessions × max_per_scope`, unless either is `null`; a stream with no
  session hash isn't capped. Overflow closes the oldest FIFO. The cap
  counts admitted streams and is applied at admission, so a request that is
  refused never closes another stream.
- **Outbound budget**: the frames waiting in one stream are bounded by
  `SSE_OUTBOUND_QUEUE_BYTES` (1 MiB) — see
  [Outbound Bounds](#outbound-bounds). A frame that does not fit ends the
  stream.
- **Handler close**: every revocation handler closes the connections of what
  it revoked through `deps.connection_closer`, after its transaction commits
  (see [Closing on Revocation](#closing-on-revocation)). A registry reaches
  that closer through `create_sse_connection_closer(registry)` — one
  `close_by_identity` per session hash, API token id, or account id, and
  `close_by_role` for a revoked role, which closes the account's streams
  registered with it in their `required_roles`.
- **Revocation guard**: `create_revocation_guard(closer, log)` repeats those
  closes when the audit row is announced, through the same closer, by the
  `RevocationScope` each event declares (`audit_event_revocation_scopes`, twin
  of the Rust `AuditEventType::revocation_scope`): a session-scoped event closes
  the stream whose `scope` is that session's hash, a token-scoped one the stream
  registered under that token id, an account-scoped one the account's streams,
  and a revoke of a global grant the account's streams gated on that role. The
  per-revocation table is under [Closing on Revocation](#closing-on-revocation)
- **Success guard**: Only `outcome='success'` events act — an outcome outside
  the enum is inert. Failed revoke attempts carry attacker-submitted identifiers (e.g. guessed session
  hashes) in metadata — acting on them would let any authenticated user close
  another user's SSE stream by guessing or leaking a hash.
- **No polling**: Disconnection is reactive — triggered by the revocation
  itself. No periodic role_grant refresh is needed.
- **Client disconnect**: `create_sse_stream` closes its stream when the client
  disconnects, including one that leaves before the handler returns — a runtime
  cancels a body only once the handler has returned it, so the stream watches
  the request's `signal`. The audit route registers the stream's close listener before
  admitting it, so a client gone by then takes no slot and evicts no other
  stream.
- **Factory-managed**: `audit_log_sse: true` on `create_app_server` handles all
  wiring (registry, guard, closer, broadcaster, `on_audit_event` composition,
  event specs). `create_audit_log_sse({log, connection_closer})` remains for
  manual control.

The audit log SSE route (`/audit/stream`) registers each stream with
`scope = session_hash`, `groups = [account_id]`, plus the API token id for
a bearer on a route widened to admit one, and `required_roles`, the role the
route is gated on.

**Behind nginx.** Every SSE response answers `X-Accel-Buffering: no`
(`SSE_RESPONSE_HEADERS`; the Rust spine's audit stream sends it too), so nginx
passes each event on as it is written, and the keep-alive comment every
`SSE_KEEP_ALIVE_INTERVAL_MS` keeps an idle stream inside nginx's default 60 s
read timeout. A deploy's ordinary proxied `/api` location carries the stream;
it needs no location of its own. A proxy that ignores the header (anything but
nginx) needs response buffering off for the stream's path, or an event waits
in its buffer, and the audit feed with it.

## WebSocket Connection Cap

`ConnectionRegistry` bounds concurrent WebSocket connections per
account: `max_connections_per_account`, default
`DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT = 50` (set it on the connection registry, or on
`WsEndpointSpec` for the registry `create_app_server` creates; `null`
disables). It counts an account's connections across every credential type —
session, API token, and daemon token, none exempt — and is per connection registry, so
endpoints sharing one registry share one count.

- **Evict-oldest, never refuse**: a connection past the cap is always admitted
  and the account's oldest is closed. Refusing the newcomer would let half-open
  sockets lock a user out with their own dead connections, and would let a
  stolen credential fill every slot ahead of the real user. Revocation is the
  answer to a stolen credential, and evict-oldest never stands in its way.
- **After every upgrade gate**: the cap is applied when the connection is
  admitted, once the origin check, authentication, the token-scope gate, and
  any role gate have passed and the credential has been re-read (see
  [Connection Admission](#connection-admission)) — an unauthenticated,
  forbidden, or just-revoked request can't close anyone's socket. A connection
  still pending admission neither counts toward the cap nor is evicted by it.
- **Its own close code**: the evicted socket closes with
  `WS_CLOSE_CONNECTION_LIMIT` (4004, reason `connection limit`), not the
  revocation code `WS_CLOSE_SESSION_REVOKED` (4001). The credential is still
  good, so `FrontendWebsocketClient` doesn't enter its `revoked` state — but it
  doesn't auto-reconnect either, since a reconnect would close a newer socket
  in turn and clients past the cap would close each other in a loop. It stays
  closed with `superseded` set until the app calls `connect()`.

The Rust spine applies the same cap, policy, close code, and reason; a server sets the cap with `SpineBackendOptions::max_connections_per_account`.

## WebSocket Request Bounds

Requests on one socket dispatch concurrently — `@hono/node-server` does not await
`onMessage`, so nothing in the adapter serializes them. `register_action_ws`
(its socket session, `actions/ws_socket_session.ts`) bounds them itself, the same
way the Rust spine does:

- **In-flight ceiling**: at most `MAX_INBOUND_DISPATCHES_PER_CONNECTION` (128)
  requests run at once per socket. One more is answered `queue_overflow` with
  its id and not dispatched. The socket stays open and keeps reading, so the
  requests already running still answer, and a reply to a server-initiated
  request still reaches the handler awaiting it — blocking reads at the cap
  would deadlock that handler.
- **One live request per id**: a request whose id names a request still
  running on the socket is answered `invalid_request` with `data.reason:
  'duplicate_request_id'` and not dispatched. Two requests under one id would
  share a `cancel` entry and a reply id, and the first to finish would clear
  the other's; the running request keeps both. The id is free again once its
  request has been answered.

The duplicate check runs first, so a duplicate is refused as one whatever the
load. Neither refusal reaches the dispatcher, so neither charges the action
rate limiters — the per-socket ceiling is what bounds a flood of them, and
each costs a parse and an error frame. Both spines refuse the same ids (a
string and a number with the same digits are different ids; `7` and `7.0`
are the same one), with the same codes, messages, and data. The one
divergence is a request for an unknown method: Rust looks the method up inside
the dispatch, so the request holds its id until its `method_not_found` reply
is written, while TypeScript answers it before the id is taken — a client that
reuses the id in the very next pipelined frame can be refused as a duplicate on
Rust and dispatched on TypeScript.

## Inbound JSON Bounds

The body cap bounds one message's text, not the tree a parse builds from it
nor what the server holds while messages run, and a parsed tree costs many
times its text. Both spines bound inbound JSON the same way
(`http/inbound_budget.ts`, the Rust `fuz_http::inbound_budget`). The RPC
endpoint reads its body ahead of every per-action auth check, so an anonymous
caller is bounded too:

- **Token cap**: every body, `GET /rpc` `?params=` and WebSocket frame is
  scanned before its parse (`count_json_tokens`); past `MAX_JSON_TOKENS`
  (16,384 `{`, `[`, strings, numbers and literals) it is refused with the
  answer an unparseable one gets.
  The Rust count needs `serde_json` to parse every object as an object, which
  its `raw_value` and `arbitrary_precision` features change for one key each.
  Any dependency can turn one on for the whole build, so `compose_stack`
  refuses to start a server built with either.
- **The charge**: its UTF-8 bytes plus `JSON_TOKEN_HEAP_BYTES` (256) per token.
- **Per socket**: a WebSocket holds at most 16 MiB of charges in flight, or one
  message's worst charge at its cap where that is more; past it a request is
  answered `queue_overflow` and the socket stays open.
- **Per process**: one 128 MiB budget per server, shared by the WebSocket
  endpoints, `/rpc` and REST bodies, held until the response; past it the
  request is shed, never queued: `queue_overflow` on a frame, 503
  `service_unavailable` over HTTP.
  Assembly throws on a body or message cap whose one message couldn't fit.
- **When it is charged**: an HTTP body's bytes as they arrive, each piece before
  it is kept, and its tokens after the scan and before the parse. A WebSocket
  request is charged after its parse. Nothing is reserved, so a request is charged
  what it has sent, and one whose body never comes holds nothing. The buffer a
  body is read into grows by doubling, so during the read it can be up to twice
  the charge. A body is
  refused at the first piece the budget can't hold, the rest unread, and unread
  altogether when it declares a length the budget can't hold at that moment. A
  wrong content type or a foreign origin still gets its own answer first, and so
  does a missing credential on a REST route. `/rpc` reads its body ahead of the
  credential walk, so there the 503 comes first.

Clients that together send the whole budget and stall can still hold it full,
for as long as the bullet on time below allows, and a request carrying JSON is
refused meanwhile. A reverse proxy that buffers request bodies closes this on
both.

The twins differ in four places:

- **Credentials before the charge on TypeScript.** The TS auth middleware
  resolves the session or bearer credential before any route reads a body, so
  a declared length is charged after the credential walk; the Rust RPC handler
  charges before its own. A body with no declared length is charged ahead of
  both, by the body limit that buffers it.
- **What is charged without a declared length.** The TS body limit buffers every
  such body under its cap, so it charges one no route reads as JSON too, an
  upload included, until the response. Past what the budget can hold it stops
  buffering, and a handler that streams the body itself still gets all of it.
  Rust charges only what a JSON handler reads.
- **How long a body may take.** Rust gives a JSON body 30 seconds to arrive, and
  answers one that takes longer as a body it couldn't read, a plain-text 400 from
  the extractor, so ahead of the handler's own 415 or 401. TS sets no time of
  its own, so a request that stalls holds what it sent until the runtime's own
  request timeout or the client is gone.
- **When a WebSocket request is credited.** TypeScript runs every accepted
  message to completion, so both charges are credited when the handler
  returns, a socket's close included. Rust credits the socket's count when the
  dispatch completes or the socket ends, and releases the process charge when
  the dispatch is dropped — for one past its commit, only once the background
  write it was handed to finishes.

## Outbound Bounds

A server never waits on a client to send to it: a broadcast is synchronous and
called from anywhere, and a WebSocket's requests keep being answered whether or
not their client reads the answers. So a client that stops reading — or reads
slower than it is sent to, including by its own requests — makes the server
hold what it has not taken. Both long-lived transports bound that, per
connection, with one rule:

- **The charge**: each frame waiting to be written is charged the UTF-8 length
  of its text plus `OUTBOUND_FRAME_OVERHEAD_BYTES` (64). The fixed part keeps
  empty and tiny frames from being free.
- **The rule**: a frame is accepted when the charges waiting plus its own are
  within the connection's budget — and always when nothing is waiting, so a
  single message larger than the whole budget is still deliverable. Nothing
  counts frames.

**WebSocket.** The budget is `outbound_queue_bytes`, default
`DEFAULT_WS_OUTBOUND_QUEUE_BYTES` (4 MiB, its own value, not derived from the
inbound message cap; on `ConnectionRegistry`, or on `WsEndpointSpec` for the
registry `create_app_server` creates; on the Rust spine, on `ActionWsOptions`).
Every frame the spine sends a connection goes through it — responses, error
frames, notifications, broadcasts, server-initiated requests.

- **Overflow closes the connection**: a frame that does not fit is not
  delivered, and the socket closes with `WS_CLOSE_OUTBOUND_OVERFLOW` (4005,
  reason `outbound queue overflow`). The connection leaves the registry in the
  same step, its in-flight handlers are cancelled, and no frame follows the
  close frame.
- **Not a revocation**: the credential is still good, so
  `FrontendWebsocketClient` reconnects under its ordinary backoff; the close
  is the client's notice that it missed messages, and a consumer re-reads the
  state it tracks.
- **A client that stops reading is cut**: bytes still in a socket's buffer when
  their write deadline passes (`WS_WRITE_STALL_TIMEOUT`, 10 s) end the
  connection with no close frame, and a close frame gets
  `WS_CLOSE_WRITE_TIMEOUT` (1 s). An overflow or a stall logs one warning and
  writes no audit row — a client can provoke either at will. On Node, keep
  `ws`'s `perMessageDeflate` off, its default: the write deadline can't be
  relied on with it.
  The deadlines and the pump are `actions/ws_outbound_writer.ts`'s TSDoc.
- **Pongs are bounded apart from the budget.** The runtime answers a client's
  pings itself, so a client that sends pings and reads nothing makes the server
  hold pongs the budget never sees. The Rust spine reads nothing more from a client
  while 60 of its pongs are unwritten, and drops one whose pongs aren't written
  within the write deadline, with no close frame. On Node the bound is the `ws`
  package's own (`maxPendingAutoPongs`, 60 by default): it drops a client that
  sends another ping while 60 pongs are unsent, which a client that reads can
  also meet by sending more than 60 pings in one write. **`ws` 8.22.0 and earlier
  have no limit, and one such client can grow the server's memory until it runs
  out**, so the peer range starts at 8.23.1. Bun 1.5.0 doesn't drop the client:
  it holds up to its `backpressureLimit` of pongs for each socket, about 16 MiB by
  default, so one account's sockets together can hold hundreds of megabytes.

What the WebSocket bound leaves, the first two on the TS spine alone (the Rust
spine's endpoint hands out no socket, and waits on each write itself):

- **The raw socket.** An `on_socket_open` hook receives the socket itself
  (`SocketOpenContext.ws`). A frame a consumer sends on it directly goes around
  the budget and the deadlines; `notify` on the same context goes through them.
- **A socket the runtime does not report on.** The pump reads the runtime's
  socket buffer (`bufferedAmount` on Node's `ws`, `getBufferedAmount()` on
  Bun). An adapter whose socket exposes neither reads as never backed up: its
  frames are budgeted while they wait for the pump, and no stall is detected.
- **A closing socket.** A connection the server closed leaves the registry at
  once, so the per-account cap no longer counts it while its socket closes.
  What the runtime holds for it, where the pump can read its buffer, is
  bounded (under `WS_WRITE_HIGH_WATER_BYTES`,
  64 KiB, plus one frame and the close frame, as the runtime counts them) and cut at the close deadline on
  Node's `ws` and Bun; a socket with no way to be cut (no `terminate`) whose
  client isn't reading stays in the runtime until the runtime or the client
  ends it. On the Rust spine it is the write in progress, the close frame and,
  at a revocation, the replies still owed (below), cut at the same deadline.
- **One frame of any size.** A frame is accepted when nothing is waiting,
  whatever its size.

**SSE.** `create_sse_stream` holds the frames its response body has not taken
yet to `SSE_OUTBOUND_QUEUE_BYTES` (1 MiB, fixed), with the same charge and the
same rule. A frame that does not fit ends the stream: the waiting frames are
dropped, the body ends with no final frame, and its registration is removed.
A client that is reading reconnects and misses the rows in between — the audit
log itself is the record. One warning names the account; no audit row is
written, since each one would itself be fanned to every stream.

The Rust spine applies the same budgets, charge, rule, close code, reason, and
deadlines. The outbound-overflow cross-backend suite checks the WebSocket
overflow and its close on both. What each implementation decides for itself:

- **What "waiting" measures.** On the TS spine a frame sent to an idle
  connection goes straight to the socket; the rest of a burst sent in one
  synchronous run waits, as does anything sent while the runtime's own socket
  buffer is backed up. The Rust spine queues every frame for its connection's
  writer.
- **Frames accepted before an overflow.** Both spines discard what was still
  waiting; a frame already handed to the socket may reach the client ahead of the
  close frame. On the TS spine that includes the first frame of a burst to an
  idle connection, which never waits.
- **Frames waiting at any other close.** At a revocation, a cap eviction, the
  shutdown, or `close_connection`, the TS spine hands its waiting frames to the
  socket ahead of the close frame while the socket's buffer is below
  `WS_WRITE_HIGH_WATER_BYTES`, and discards the rest. A reply sent to an
  otherwise idle connection just before a self-revoking close still arrives; a
  reply queued behind more than that mark of unwritten bytes is not delivered.
  The Rust spine discards every waiting frame but, at a revocation, the newest
  64 KiB of responses to requests that settled with post-commit effects.
- **Cutting a socket.** The cut needs the runtime to drop a socket without the
  closing handshake: Node's `ws` and Bun do. On a socket that cannot be cut (no
  `terminate`, as on a web-standard `WebSocket`) a stalled connection is closed
  with `WS_CLOSE_OUTBOUND_OVERFLOW` instead — removed from the registry and its
  handlers cancelled all the same — and a stalled or closed socket whose client
  is not reading stays in the runtime until the runtime or the client ends it.
- **A stalled SSE stream.** The budget bounds memory, not the connection. On the
  TS spine a stream whose client stopped reading stays open on its socket,
  holding nothing more, until the client goes away or the server shuts down. The
  Rust spine drops the connection once a write to it has waited 60 s
  (`WRITE_PROGRESS_TIMEOUT`) with no byte accepted.

**A page of cells.** An HTTP answer has no such budget, so what bounds one is what
its handler reads. A page of whole cells (`cell_find`, and a relation find's
`with_cells`) holds at most `CELL_FIND_DATA_BYTES_MAX` (2 MiB) of `data`, in bytes
of jsonb text, or one cell where that alone is larger. The database does the
weighing, so what is past the bound never reaches the server, and only cells the
caller may view are weighed. What it leaves:

- **Answers waiting for a slow HTTP reader.** Each is held until its client has
  read it, after its database connection is back in the pool, and nothing counts
  them.
- **A query of whole cells with no page**: `query_cell_load_many`, whose caller
  bounds the ids, and `query_cell_find_by_kind`, which reads every cell of the kind
  unless its caller gives a limit.

## Connection Admission

A WebSocket's or an SSE stream's credential is checked as it opens and not
again, so a revocation ends the connection only by _closing_ it: per-message
WebSocket dispatch re-reads role grants, never the session or token, and a
one-way stream re-reads nothing. Closes reach connections by identity, so they
reach only connections that are _registered_. That leaves the moment of
opening: the credential is read by the auth middleware, and the connection is
registered later — for a WebSocket, after the `101`, the upgrade, and the
adapter's open event. A revocation landing in between (session revoke, logout,
password change, token revoke, account delete) would close nothing, and the
connection would then open on the dead credential and keep it. On a WebSocket
it could also evict a live socket of the same account past the connection cap.

Both transports close that window the same way, the twin of the Rust spine's
admission:

1. **Register pending.** The connection is registered first, un-admitted
   (`ConnectionRegistry.register_pending`,
   `SseRegistry.subscribe_pending`). A pending registration is closeable
   by every revocation from that instant, and is otherwise inert: no broadcast,
   targeted notification, or server-initiated request is delivered to it,
   nothing is queued for it, no count includes it, and the caps neither count
   it nor evict for it.
2. **Re-read.** The credential is read again
   (`revalidate_resolved_auth`, `auth/resolved_auth.ts`) with the resolve
   path's own queries: the session or API-token row still exists, is
   unexpired, and belongs to the same account, and the account is live (a
   daemon token has no row, so only its account is re-read). The re-read
   writes nothing — re-checking a credential is not using it. A WebSocket also
   re-reads its acting actor (a soft-deleted actor is refused like a dead
   credential), and the audit stream and a WebSocket endpoint with
   `required_roles` re-read the actor's role grants, a lost role refusing the
   stream with 403 and the socket with `WS_CLOSE_PERMISSION_REVOKED`.
3. **Admit.** `admit` refuses when the pending registration is gone — a
   revocation closed it — and otherwise applies the cap and opens the
   connection.

A revocation whose close ran after step 1 found the registration; one that
committed before step 2 is seen by the re-read. Every revocation closes only
after it commits, so every revocation is one or the other.

**What a refused connection sees.**

- **WebSocket.** The handshake has already answered `101`, so a refusal is a
  close frame: `WS_CLOSE_SESSION_REVOKED` (4001, reason `Session revoked`) for
  a dead credential or a deleted acting actor — the same frame a socket
  revoked a moment later gets, so the two are indistinguishable — and
  `WS_CLOSE_INTERNAL_ERROR` (1011, reason `internal error`) when the re-read
  itself failed. A registration closed while pending gets the code of the close
  that reached it (4001, 4006 or 1001). Admission **fails closed**: a credential that could not be
  re-checked is not a valid one. Nothing else is written to a refused socket,
  it evicts nothing, and its `on_socket_open` / `on_socket_close` hooks never
  run.
- **Audit SSE stream.** A dead credential answers `401
  authentication_required` and a lost role `403 insufficient_permissions`,
  the statuses the gates would have given a moment later; a failed re-read
  answers `500` or `503`, unless the server is shutting down. A registration
  closed while pending, when the re-read gives none of these answers, gets
  `200` with a body that is the connect comment and nothing else — to an
  `EventSource`, a stream closed the instant it opened — and the client's
  reconnect is answered by the gates.

**Frames sent before admission.** Frames a client sends after the handshake
are queued, dispatched in arrival order once the connection is admitted, and
dropped unread on a refusal, so nothing is dispatched on a credential that
hasn't been re-read. The queue is bounded in frames and bytes
(`MAX_PRE_ADMISSION_FRAMES`, `PRE_ADMISSION_QUEUE_BYTES_FACTOR`); past either
the socket closes with `WS_CLOSE_POLICY_VIOLATION` (1008), which a client
flushing a large durable queue on reopen can meet. The Rust spine keeps no such
queue and sends no such close: the frames wait in the socket.

**What a client must not assume.** A server-initiated message sent between the
handshake and admission is not delivered, just as one sent before the
handshake is not. A client that needs to know its connection is live sends a
request and waits for the answer.

**A closed socket dispatches nothing.** A runtime can keep delivering frames
after the server closes a socket, until the close handshake completes; a
close through the registry removes the connection and aborts its handlers at close
time, and later frames are dropped, so a revoked or evicted socket can't keep
running handlers by ignoring the close.

**What the guarantee rests on.** The two halves above leave one schedule
uncovered by themselves: a revocation whose close ran *before* the
registration and which commits *after* the re-read. The close missed the
connection and the re-read saw the credential alive. That schedule needs a
close fired before its own commit, and no revocation fires one — see
[Closing on Revocation](#closing-on-revocation). A close runs only after its
revocation has committed, so a close that missed the registration belongs to a
revocation the re-read sees.

**What remains.**

- The re-read is one read at open, not a per-message check.
- A close reaches only the connections registered in the process that ran the
  revocation. The closer is in-memory (see
  [Single-Process Architecture](#single-process-architecture)): a second
  process serving the same database keeps its connections on a credential this
  one revoked.
- When the commit step itself fails — the `COMMIT` refused, or its answer
  lost with the connection — a revocation's closes run anyway, as does whatever
  else was queued as a revocation (room and presence evictions, presence
  withdrawals, a consumer's own `emit_revocation`, or `push_revocation` on the
  Rust spine), and no other queued effect does: a commit with no answer may have
  landed, and a close for a refused one only drops connections that reconnect on
  a credential still good. A handler throw, a refused statement (a swallowed one
  included: the pg adapter reads the `COMMIT` answered `ROLLBACK`, and the
  pglet and PGlite adapters probe the transaction before their engine's own
  `COMMIT`), or a refused audit row rolls back for certain and closes nothing. The adapters throw a
  `TransactionCommitError` for the commit step, which is how the dispatchers
  tell it apart. A consumer's close queued through a raw `emit_after_commit`
  thunk is dropped with the other effects — close with
  `queue_connection_close`. The expired-session sweep closes for the sessions
  its delete returned whatever became of its commit.
- A role that ends any other way closes nothing: a grant reaching its
  `expires_at`. The stream stays open until it reconnects; the role gate
  refuses it then. (The db-admin browser refuses deleting a `role_grant` or
  `actor` row, `NON_DELETABLE_TABLES`, so a raw delete can't end one.)
- Expiry is not an event, so no revocation listener hears it. Instead each
  connection carries its credential's **deadline**
  (`ResolvedAuth.credential_deadline`) and closes there itself: a WebSocket
  with `WS_CLOSE_SESSION_REVOKED` and reason `Credential expired`, an audit
  stream by ending as a revoked one does. The deadline is the earliest expiry
  the credential carries, each row's read on the database clock, so clock
  skew moves none; how the wait survives `setTimeout`'s ceiling and a host
  suspend is `auth/credential_deadline.ts`'s TSDoc (a suspend delays the
  close by at most an hour after the resume). The re-read refuses an
  already-expired credential at open. The Rust spine closes at the same
  deadline, with the same code and reason. The auth cleanup's session sweep
  also closes the connections of the expired rows it deletes, after the
  delete commits (`src/lib/auth/CLAUDE.md` §Cleanup); an expired API token's
  row isn't swept, and its connections close at their deadline.
- A new daemon token (a restart) closes nothing: the token has no row and no
  revocation event, so a connection opened on an earlier token keeps running.
- A revocation made by code that neither queues a close nor emits an audit
  event closes nothing — a consumer's own handler deleting a session row, or a
  direct database write. A consumer handler that ends a credential closes its
  connections with `queue_connection_close`.

## Closing on Revocation

A WebSocket's or an SSE stream's credential is checked as it opens and not
again, so revoking it does nothing to the connection unless something closes
it. Every revocation handler in fuz_app does, and each close runs **after the
revocation's transaction commits** — never before it, and never for a
revocation that rolled back. When the commit step itself fails, the
handler's close runs anyway, since a commit with no answer may have landed
([Connection Admission](#connection-admission), "What remains"). What ends a
credential without a handler —
expiry, a raw row delete — is under
[Connection Admission](#connection-admission), "What remains".

**Two closers, one order.**

- **The handler.** Every handler that ends a credential queues a close on the
  request's post-commit queue (`queue_connection_close(ctx,
  deps.connection_closer, target)`), run once its transaction commits and
  discarded when it throws — but kept when the commit step itself fails
  (`TransactionCommitError`), as a room or presence eviction queued beside it
  is; `/login` and `/password`, and `/logout` on the Rust spine, open their own
  transaction and close straight after that commit
  (`close_connections_after_commit` on the TS spine), and on a failed commit step
  too, before their 500. The close depends on no audit row: a revocation's
  success row is in its transaction, so a failed audit INSERT rolls the
  revocation back and no close runs, and no close waits on the request's failure
  rows.
- **The audit listener.** `create_revocation_guard`, registered once on the
  backend's closer when `create_app_server` mounts a WebSocket endpoint or the
  audit stream (`register_revocation_guard` on the Rust spine, at every boot),
  repeats the close on every transport when the audit row is announced. The
  emitter announces a
  **success** row from the same post-commit queue, waiting for the write — so
  a listener's close is post-commit too, and a rolled-back revocation is never
  announced. A **failure** row is announced as soon as it is written; the
  listener ignores it. Closing is idempotent, so the overlap with the
  handler's close is a repeat.

**What closes.**

| Revocation | Closes |
| --- | --- |
| `account_session_revoke` | the revoked session's connections |
| `account_session_revoke_all`, `admin_session_revoke_all` | the account's connections |
| `account_token_revoke` | the revoked token's connections |
| `admin_token_revoke_all` | the account's connections |
| `account_delete`, `account_purge` | the account's connections |
| `POST /logout` | the logged-out session's connections |
| `POST /password` | the account's connections |
| `POST /login`, when the session cap evicts | each evicted session's connections |
| `account_token_create`, or an app's own verb over `create_capped_api_token`, when the token cap evicts | each evicted token's connections |
| `role_grant_revoke` of a global grant, `self_service_role_set` disabling a role | the account's WebSockets and audit streams gated on that role |

A cap eviction writes no audit row, so the minting path's close is the only one
it has: `create_capped_api_token` queues an evicted token's, and the login
handler closes an evicted session's. A role revocation closes a WebSocket with
`WS_CLOSE_PERMISSION_REVOKED` (4006), not `WS_CLOSE_SESSION_REVOKED`: the
credential is still good. It closes only connections an endpoint gated on the
revoked role (`required_roles`), and only for a global grant — a role gate
admits on global grants alone, so a scoped revoke closes nothing. An endpoint
gated on several roles closes on the loss of any of them, whether or not the
account still holds another; its client may connect again, and the role gate
decides. Nothing is sent on a socket after its close. On the Rust spine a role
revocation's handler queues no close of its own: its audit row, emitted in the
transaction, queues the close its revocation scope names, which a failed commit
step keeps as it keeps a handler's. A failed revocation (`revoked: false` — the
id was wrong, or another account's) closes nothing: it carries a
caller-supplied id.

**Work already in flight.** An HTTP action past its gate completes on the
credential it was admitted with. So does a WebSocket dispatch on the TS spine,
where the close only aborts its `ctx.signal`. The Rust spine drops the closed
socket's dispatches, so one in a transaction rolls back unless its commit has
started. Minting a credential and changing the password don't rest on the
credential as admitted: each re-reads it under the account's row lock.

**Expired sessions.** One close is not a revocation: the auth cleanup's
session sweep closes the connections of each expired session it deletes,
through the same `deps.connection_closer`, after its delete commits, and
writes no audit row (nobody performed an expiry), so no listener repeats it.
It runs only where the cleanup is scheduled (`auth_cleanup` on
`create_app_server`, a required `{every_ms, audit_retention}` or `'off'`;
`AuthCleanupSchedule` on the Rust spine's backend, required too).

**One closer for every transport.** `deps.connection_closer` is a
`RealtimeCloser`: each close fans out to every member added to it, and one
member that throws doesn't stop the others. `create_app_backend` creates it
and `create_app_server` adds each WebSocket registry it mounts and its audit
stream registry, so the standard assembly needs no wiring; the factories whose
handlers revoke require it on their `deps`. Assembling by hand, and joining a
consumer's own `SseRegistry` (`create_sse_connection_closer`):
`src/lib/actions/CLAUDE.md` §Connection closer. On the Rust spine
`AppBackend::connection_closer` covers two registries, the backend's WebSocket
one and its audit stream's where that is mounted, and nothing joins it later.

**A socket that revokes itself is answered first.** When a WebSocket request
revokes the credential its own socket runs on, the response is sent before the
post-commit queue runs, so the caller reads its reply and then the
`WS_CLOSE_SESSION_REVOKED` close. The exception is a socket holding
`WS_WRITE_HIGH_WATER_BYTES` or more unwritten at that instant — a client that
stopped reading, or one just sent a large frame the runtime is still writing: a
reply waiting behind it is discarded with the close, and the caller's request
rejects on the `WS_CLOSE_SESSION_REVOKED` close
([Outbound Bounds](#outbound-bounds)).

The Rust spine closes after commit at every site as well (`ConnectionCloser`,
`queue_connection_close`, `RealtimeCloser`), and answers the self-revoking socket
the same way: the dispatcher marks the request's reply owed before its
post-commit drain closes the connection, and the socket loop waits up to 500 ms
for that reply and writes it ahead of the close, discarding what else was queued
but the replies [Outbound Bounds](#outbound-bounds) names. A reply that misses
the wait is dropped, and the caller's request rejects on the close. The
cross-backend WebSocket suite holds both spines to the reply-then-close order.

## Rate Limiting

In-memory sliding window. Applied to login, bootstrap, password change, and
signup — the password-bearing surfaces. Every RPC and WebSocket action whose
spec declares `rate_limit` is also charged to the action limiter its class
names — per IP, per account, both, or the per-account mutation limiter
(`rate_limiter.ts`, `default_action_ip_rate_limit`,
`default_action_account_rate_limit` and `default_action_mutation_rate_limit`).
**Bearer auth carries no rate limiter** (see below).

- Login IP rate limiter (5 attempts / 15 min) — Per resolved client IP, shared by login + password change (the same instance, mirroring the Rust spine's `login_ip_rate_limiter`)
- Signup IP rate limiter (5 attempts / 15 min) — Per resolved client IP, signup only
- Bootstrap IP rate limiter (5 attempts / 15 min) — Per resolved client IP, bootstrap only, on both spines (the Rust spine's `BootstrapOptions.bootstrap_ip_rate_limiter`). A refused attempt inside the open window is charged; a success and the lock race loser are not
- Login account rate limiter (10 attempts / 30 min) — Per `account.id` when the account exists, per normalized submitted identifier otherwise. Per `account.id` on password change.
- Signup account rate limiter (10 attempts / 30 min) — Per submitted username (lowercased), signup only
- Login success rate limiter (30 successes / 15 min) — Per `account.id`, login only; charged only by a login that mints a session (below)

**Every action spec declaring side effects, or callable without an account
(`auth.account` `'none'` or `'optional'`), declares a class.** The room and
presence verbs don't need one: they are `side_effects: false` with a required
account. `room_join`, `room_watch`, `presence_watch` and `presence_hold`
declare `'account'` all the same, and `room_join`, `room_send` and
`room_state_set` charge the per-connection room limiter
(`DEFAULT_ROOM_RATE_LIMIT`). The `'mutation'` class charges a third,
per-account limiter (`default_action_mutation_rate_limit`,
2400 / 15 min) — the budget for content writes: `cell_update`, `cell_delete`,
the grant, field and item verbs. It is separate from the account budget so an
interactive write path (a dragged map pin is a few calls a second) neither
exhausts nor is exhausted by the `'account'` class, which the session and token
revokes and the offer decline and retract carry. The rate census
(`testing/cross_backend/rate_limit_census.ts`) holds a backend to it: every
method declaring side effects or callable without an account carries a class or
an exemption with its reason, and `describe_spine_cross_suites` runs it over the
backend's live action manifest (its `rate_limit_exemptions` option, beside the
spine's own `SPINE_RATE_LIMIT_EXEMPTIONS`). The `_testing_*` backdoors are out
of its scope.

**A method can carry a budget of its own.** `action_method_rate_limits`
(`AppServerOptions`, method → `RateLimiterOptions` or a `RateLimiter`) caps one
method tighter than its class's shared budget allows — an anonymous write on a
public read bucket, say. The budget is server configuration: specs, the surface
and the attack surface don't carry it. It **stacks** on the class limiter,
never replaces it, and is keyed as the class keys: the client IP's
`rate_limit_ip_key` for `'ip'`, the account id for `'account'` and
`'mutation'`. The dispatcher checks the class IP limiter, the class account
limiter, then the method budget; a refusal at any step records nothing on any
of them, and when all pass, all record. A refusal is the class refusal's
`rate_limited` with `retry_after` (429 over HTTP RPC); nothing says which
budget refused. Assembly refuses a budget naming a method no RPC or WS endpoint
mounts, or one on a spec with no class or `'both'`, in either `rate_limiters`
mode. The TS spine also refuses a method its endpoints mount with specs of
different classes; the Rust spine, whose transports share one registry, a method
given two budgets. Options build no limiter under `'disabled_for_testing'`; the
TS spine also takes a `RateLimiter` instance, used as given. One instance per
method, shared across both transports. The Rust spine's twin is
`ActionRateLimits::with_method`.

**An IPv6 client is keyed by its `/64`.** Every IP-keyed limiter — the three
listed above and the action dispatcher's — buckets by `rate_limit_ip_key`
(`http/ip_canonical.ts`): an IPv6 address keys its `/64` network
(`2001:db8:1:2::/64`), the smallest block a host is commonly handed, so cycling
through one's own subnet buys no fresh budget; an IPv4 address keys itself.
Only the limiter key changes — audit rows and `last_used_ip` keep the full
address. A `max_attempts` of `0` refuses every attempt.

**Success clears the account bucket only.** A successful login, password change,
or signup resets that principal's *account-grain* counter — forgiving a user's
own typos, which is safe because the key **is** the account being attacked, so
clearing it requires that account's credential. Bootstrap is the exception in
the other direction: it has no account-grain bucket (it predates any account),
so a successful bootstrap clears **nothing**.

**Successful logins have a budget of their own.** The login success limiter
(`default_login_success_rate_limit`) bounds the sessions, and the `login`
audit rows, one account's credentials can mint — a leaked password otherwise
mints without bound, each mint evicting a legitimate session past the cap and
writing a row. A slot is reserved per account id after the failure buckets and
before the Argon2 verify, recorded only once the session commits, and released
on every other path, so wrong passwords never charge it. A full bucket answers
the ordinary 429 with `Retry-After` — no fail floor and no audit row — to a
right password and a wrong one alike, so it says nothing about the password.
While a bucket is full, any caller who submits that username gets the 429
instead of the 401, so the answer reveals the account exists — but only while
its bucket is full, and filling it takes the password. Nothing resets it, and
a success charges no other bucket.

The **per-IP buckets are never cleared**. They bound guessing from
one address across many accounts: if a success refunded one, an attacker
holding any one credential could interleave their own logins with guesses
against arbitrary victim usernames and spray indefinitely — and under open signup
the cheapest version needs no credential at all, since creating a throwaway
account would zero the budget. No success clears an IP bucket, so with no reset
each is a monotone-within-window counter that only time, an eviction at the key
cap (§Rate Limiter Limitations), or a restart clears.

**A successful open signup is charged to the signup IP bucket** like a failure.
With no invite to spend, account creation is otherwise unbounded from a single
address — throwaway accounts, each one a row and a session. An invite-gated
success charges nothing: it spends an invite an admin minted, and a class
signing up on its invites from one NAT egress would otherwise run the bucket dry.

**One IP bucket per surface, not one shared by all.** Because they are
monotone, a shared instance would mean a failure on any surface spends the budget that
bounds guessing on every other one — a fumbled bootstrap token could leave the
operator's login budget nearly exhausted on a deployment where their new account
is the only one that exists, and an open-signup bot could deny login to every
user behind its egress. Login and password change still share (password change
is password-bearing on the same account grain, and the Rust spine shares the
same instance across both); signup and bootstrap each get their own. Consumers
wanting one budget across these surfaces pass the same `RateLimiter` to
`login_ip_rate_limiter` / `signup_ip_rate_limiter` / `bootstrap_ip_rate_limiter`.

**Turning a limiter off is loud.** On the TS spine an explicit `null` disables one
limiter, and `rate_limiters: 'disabled_for_testing'` every one not passed
explicitly — for test apps and test binaries that drive many round-trips from one
address (./usage.md §Rate limiters). Each explicit `null` (under `'enforced'`)
and the mode are startup-logged surface warnings. On the Rust spine
`RateLimiterMode::DisabledForTesting` leaves off every limiter built through it,
each login, signup or bootstrap limiter that is `None` logs a startup warning,
and an action limiter is off only with the mode. On both, the mode also prints a
stderr banner a silenced logger can't hide, and nothing refuses it at runtime.
The Rust spine keeps it to test code by convention: its release audit checks
crates and features, not which mode a server picks.

Costs to accept, bounded by the split but not eliminated by it:

- On a NAT'd egress the IP budget is unforgiving within its window — a
  colleague's earlier failed logins count against you, and no success drains
  the bucket.
- A deliberate lockout is cheap to sustain: about one failed request per
  `window / max_attempts` holds an address at the cap.
- There is no operator "clear this IP" action: within a window the remedies
  are waiting it out or restarting the process (in-memory state, see
  §Known Limitations). `RateLimiter.reset` is public, so a consumer can expose
  an admin action over it — on IP keys an operator escape hatch, not the
  success-forgiveness the method's TSDoc forbids.

Pinned on both spines by the `login_security` cross-backend suite (interleaved
successes must still 429 within a bounded request budget, a concurrent burst
of wrong logins gets at most the cap past the limiter, and the success budget
is charged by successes alone) and, in-process on the TS spine, by
`rate_limiter.handlers.test.ts` (login + signup), `password_change.test.ts`, and
`rate_limiter.bootstrap.db.test.ts`.

**Rate limiter key normalization**: Submitted identifiers are lowercased + trimmed
before lookup. When the account exists, the rate limit is keyed by `account.id`
rather than the submitted identifier — otherwise an attacker could alternate
between the account's username and email (different strings, same account) to
double the per-account bucket. When the account does not exist, the normalized
identifier itself is the key (keeps case variants `alice` / `Alice` / `ALICE` in
the same bucket). The two are separate key spaces (`login_account:<id>` and
`login_name:<identifier>`, `auth/account_rate_keys.ts`, the same strings on the
Rust spine), so a miss that submits an account's id as its username charges
nothing of that account's.

**Enumeration prevention**: Both failure paths (account not found, wrong password)
record equally on the per-account limiter. The 429 response shape is identical
across paths, even though account-found buckets and account-missing buckets
differ. A regression test verifies the response is indistinguishable.

**Ordering**: On login the IP rate limit check runs before the account lookup
and the hash, so a request it refuses pays for neither. Per-account rate limit check
runs **after** an indexed `query_account_with_password_hash` lookup so the bucket
can be keyed by canonical `account.id`. A request refused there therefore still
pays one indexed DB lookup, but skips the expensive Argon2 verification. This is
a deliberate tradeoff to close the username/email alternation bypass.

Client IP is resolved by trusted proxy middleware (see [Trusted Proxy](#trusted-proxy--client-ip)) before rate limiting.

**Cross-impl parity**: the per-IP login `429` + `Retry-After` shape is pinned
over the wire on both the TS spine and the Rust spine by the `login_security`
cross-backend suite — the first request past the per-IP cap on one forwarded IP
returns `429 {error: "rate_limit_exceeded", retry_after}` with a
`Retry-After: ceil(retry_after)` header on both impls
(`route_fail(REST_RATE_LIMIT_EXCEEDED, {retry_after})` ↔
`route_response::rate_limit_exceeded`).

**RPC refusals carry the header too.** Every `rate_limited` error answered over
HTTP RPC, `POST` or `GET`, that carries a `data.retry_after` — every action
limiter's does, and a handler's own may — is `429` with
`Retry-After: ceil(retry_after)` (up to `Number.MAX_SAFE_INTEGER`), derived from the
envelope by `jsonrpc_error_http_headers` ↔ `fuz_http::jsonrpc_error_http_response`.
A WS frame has no headers and carries `data.retry_after` alone; neither spine
takes a batch. The `ws_action_rate_limit` cross suite pins the header on every
HTTP refusal and its absence under the cap, on both spines.

### Account lockout

The per-account failure bucket (`login_account_rate_limiter`,
`default_login_account_rate_limit`) bounds password guessing against one account
from any number of addresses, and that same bound is a lockout anyone can
trigger: knowing a username is enough to spend its bucket (about two addresses'
worth of the per-IP budget) and refuse the owner's logins until the window
passes. Lockout is the accepted cost of the bound. Without the per-account cap,
a distributed guesser is limited only per address.

What limits the damage:

- **Password change has a bucket of its own** (`password_change:<id>`, the same
  limiter), so failed logins against a username don't spend the signed-in owner's
  budget for changing the password.
- **No escalation**: a refused request records nothing, so holding an account
  locked costs one failed request per `window / max_attempts`, and the lock
  never outlasts the window of the failures that set it.
- **An admin can clear it**: `account_lockout_clear` (admin-only, audited)
  clears the account's login and password-change buckets once its audit row
  commits, in the process that answers it — the per-IP buckets, a missed
  login's identifier buckets and the success budget stay. A restart clears
  every bucket too: the counters are in memory (§Rate Limiter Limitations).

A clear is also a fresh budget: clearing an account while its attack is still
running hands the attacker another round, and an admin credential (any
channel) can clear any account's buckets, its own `password_change:` bucket
included, as often as its own `rate_limit: 'account'` budget allows — beyond
that, only the per-IP buckets bound its guessing. An admin credential already
reaches further than that; the action is not refused for it.

**A login 429 can link an email to a username.** Every identifier that resolves
to one account shares its bucket, so after spending the bucket through an email,
a login with a username answers 429 exactly when the two name the same account.
Keying by the submitted string instead would close the link and reopen the
username/email alternation the account key exists to stop; the link is kept.

### Why bearer auth is not rate limited

An API token is 32 bytes of CSPRNG output (`secret_fuz_token_` + 43 base64url
chars) resolved by a blake3 hash lookup. Guessing one is bounded by entropy, not
by throttling: even ignoring every edge control, the residual search space after
subtracting the publicly-visible token id prefix is ~184 bits. A limiter here
changes an unreachable number into a slightly larger unreachable number.

It is not free, though. The check/record must precede the async token lookup to
close its own TOCTOU window, so a burst of concurrent requests carrying a
**valid** token records against itself and the last one 429s — an availability
bug for exactly the automation bearer auth exists to serve (CI runners, a NAT'd
office egress). The limiter also short-circuits ahead of the RPC dispatcher, so
a throttled RPC call would answer with a REST-shaped error instead of a
JSON-RPC envelope.

Rate limiting belongs on low-entropy credentials — passwords — and on bounding
attacker-controlled writes. Neither spine limits bearer auth.

What the path does bound is the work a junk value costs. Both spines refuse a
bearer that is not token-shaped (`is_api_token_shaped`: the prefix plus exactly
43 base64url chars) before any pool checkout or query, so a flood of malformed
bearers costs no database work. A well-formed unknown token still costs one
indexed lookup. Either way the request soft-fails to "no credential".

### Rate Limiter Limitations

- **Concurrent attempts are counted while in flight.** Every password-bearing
  handler (login, password change, signup, bootstrap) reserves the attempt —
  admitting it and counting it in flight in one synchronous step — and settles
  it after the Argon2 work, so each attempt admitted from a concurrent burst
  counts against the cap before its outcome is known. The Rust spine reserves
  the same way, except that a login or password change whose client disconnects
  mid-verify, and a signup whose client disconnects between the start of its hash
  and its commit, are recorded there.
- **Excess concurrent attempts wait briefly.** An in-flight attempt might be a
  correct one, so when the cap is reached only by attempts in flight a request
  waits up to `RESERVATION_WAIT_MAX_MS` (5 s) for a slot instead of refusing,
  and answers `429` with `retry_after: 1` when the wait runs out; a wrong guess
  still spends its slot.
  A waiting request holds no database connection.
  The rules (who waits, how many, the wake-up) are `rate_limiter.ts`'s TSDoc.
  The action dispatchers' limiters don't wait.
- **Blocked requests don't extend lockout**: A 429 reserves nothing and records
  nothing. Continued abuse during lockout doesn't extend the window.
- **Tracked keys are capped**: a limiter holds at most `max_keys` keys (default
  `DEFAULT_RATE_LIMITER_MAX_KEYS`, 100,000; `null` removes the cap) and evicts
  the least recently used past it, which starts over with a fresh budget. A
  caller who can bring that many fresh keys (IPv6 `/64`s, submitted usernames)
  can reset the budget of a key left idle meanwhile. Both spines.
- **Single-process**: counters are per process; see
  [Known Limitations](#known-limitations).

## Body Size Limiting

`create_app_server` caps request bodies (`http/body_limit.ts`) ahead of the
host gate, the origin check and auth: default 1 MiB
(`DEFAULT_BODY_LIMIT_BYTES`), `max_body_size` on `AppServerOptions` to
change it, `null` to disable (a security warning in the startup diagnostics).
An oversized body answers 413 `payload_too_large`; a `Content-Length` that isn't a plain run of ASCII digits — which a cap can't
compare — answers 400
`invalid_content_length`. Every route's error map declares both.

**A refusal closes the connection, the rest of the body unread.** A request whose
declared `Content-Length` is over the cap is refused on the header, before any
auth, with `Connection: close`: an unread body can't safely share a
keep-alive connection, since its bytes could parse as the next request
(request smuggling), and reading past it to reuse the connection takes up to
the attacker-declared length off the socket. No backend serves a request
pipelined behind a refused one (`testing/cross_backend/body_size_smuggling.ts`),
and the reject never reads the body (`server/create_app_server.db.test.ts`).
A body with no declared length is measured as it arrives and refused once past
the cap, also with `Connection: close`: the rest of it is still on the socket,
and without the close `@hono/node-server` holds the connection to drain it.

**Runtime floors.** The `Connection: close` is what makes the runtime close at
once. **Bun 1.5.0 is the tested floor** (CI's pin, where the test server's
clean shutdown is verified); the close after the 413 needs 1.4.3 — an older
Bun kept the connection and served the next request — so run Bun deployments,
and the Bun leg of the cross-backend suites, at the floor or later. The parser
behavior the defense-in-depth checks were measured against is Node 24.14.1
and Bun 1.5.0; the Rust spine's `Transfer-Encoding` + `Content-Length`
handling needs hyper 1.11.1 or later. The per-runtime matrix — which parser
refuses which malformed length, what each runtime does after the 413 — is
`http/body_limit.ts`'s TSDoc.

**What the spines decide for themselves.** A declared length over the cap
that the runtime's parser accepts answers 413 on every backend whatever the
request's origin or credentials, and so does a chunked body run past the cap.
Two cases differ, the outcome (nothing past the cap reaches a handler) the same:

- **An over-cap body with no declared length, when another refusal also
  applies.** The TS spine reads the body up to the cap before later
  middleware, so its 413 comes first; the Rust spine counts the body as the
  handler reads it, so the origin check's 403, or a handler's own status, can
  answer first. When the in-flight budget runs out before the cap is
  reached, a JSON route answers 503 on both
  ([Inbound JSON Bounds](#inbound-json-bounds)); on the TS spine a route of any
  other kind then gets the body unbuffered, up to the cap, and answers for
  itself.
- **A repeated `Content-Length` with equal values.** The TS spine answers 400
  `invalid_content_length` where the runtime hands the repeat to the
  application (Bun); hyper folds it into one value and accepts the request.

**The cap is global, not per-route.** A route that legitimately needs large
bodies (content uploads) should not be served by raising or disabling the
global cap, which strips the protection from every other route, the RPC
surface included — and a chunked request is buffered up to the cap, so a cap
raised to upload sizes buffers, and charges to the in-flight budget, up to that
much per request. Give such a route a bounded **streaming** handler that enforces its
own ceiling (the fact store's `put_stream` is the in-stack example).

**WebSocket messages.** The body limit doesn't see WebSocket frames:
`register_action_ws` caps each inbound message at
`DEFAULT_WS_MAX_MESSAGE_BYTES` (1 MiB; `max_message_bytes` on
`WsEndpointSpec`) and closes the socket with 1009 on a larger one, as the Rust
spine does. The check runs after the adapter has assembled the message, so it
bounds dispatch work, not what the adapter buffers: also set the adapter's own
frame limit (the `ws` library's `maxPayload` defaults to 100 MiB) above
`max_message_bytes` — twice it, as the cross-backend test adapters do, since a
message past the adapter's limit is refused without the `message too big`
reason. What the server sends a socket is bounded separately —
[Outbound Bounds](#outbound-bounds).

## Database Unavailable

Every pool checkout a request makes — a per-statement query, a transaction's
connection, a credential leg's read — gives up after
`FUZ_DB_CHECKOUT_TIMEOUT_MS` (default 5000, `1..=600000`, refused at boot when
malformed) instead of queuing forever, so a saturated or unreachable database
sheds requests rather than holding them and their memory without bound. A
failed **checkout** answers `service_unavailable`, a 503 over HTTP: the JSON-RPC
envelope's (-32007, message `database unavailable`, no `data`) over
HTTP RPC and WebSocket frames, and the flat `{"error": "service_unavailable"}`
on REST routes, the SSE open, fact serving, and the credential walk — which
still stops at the faulted leg rather than trying the next credential. So
does a statement Postgres ends for taking too long (`57014`, `55P03`: the pool's
session timeouts, 30 s a statement and 10 s a lock wait, the db-admin browser's
own 5 s, or a cancel) or to break a deadlock (`40P01`; no retry in the server). Any other failed **query** on a connection already
checked out keeps its 500 (the flat `internal_error`, or `text/plain`
`Internal Server Error` from a credential leg), a transaction the server ended
for idling past 30 s included: its caller sees a closed connection. A WebSocket whose post-upgrade
admission re-read cannot check out closes 1011. No `Retry-After`: an exhausted
pool has no known reset time. The Rust spine answers byte for byte the same.
One bound covers the wait for a free connection and a new connection's connect
together. The Rust spine bounds them one by one, so there it can take about
twice the bound.

Audit rows written on the pool (failure rows) wait longer: `FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`
(default 30000), so saturating the pool to shed requests does not also drop
the forensic rows recording them; a row dropped anyway is logged in full, as one
`audit row dropped` error line. No builtin event declares a secret metadata
field. In an app's own events, the TS spine masks a top-level field whose schema
is marked `sensitivity: 'secret'` and the Rust spine masks nothing, so keep
secrets out of audit metadata. In production no response waits for a failure row;
with `await_pending_effects: true` (tests) the flush awaits it.

On the TS spine the app passes both vars to `create_app_backend`
(./usage.md §Server Assembly); one it leaves out keeps its default whatever the
env says. PGlite and pglet have no pool, so both bounds are inert there (a value
passed with one is warned of at boot); an in-process query behind a long
transaction still waits.

## Prototype Keys in Params

The RPC dispatcher refuses a call whose object `params` hold an own
`__proto__` key at any depth: `invalid_params` (400) with `data.reason`
`params_proto_key`, on every method and transport (POST, GET, WebSocket),
before the input schema runs and after the authority gates and the rate
limit. `JSON.parse` reads `"__proto__"` as an ordinary own key, but a client
that copies stored JSON back with plain assignment — a merge loop or
`Object.assign` over cell `data` — hits the prototype setter instead, the
classic prototype-pollution sink. Without the walk the key would be stored and
served: a loose schema passes it through, and the Rust spine keeps it. Own `constructor` and
`prototype` keys stay admitted. The walk is
iterative and linear in the body's nodes. The Rust spine
(`fuz_http::scan_json_value`) answers the same body.

## NUL in Request Bodies

`"\u0000"` is valid JSON that both spines' parsers accept, but Postgres
refuses U+0000 in `text` and `jsonb`, so a value holding one would fail its
write with a 500. The same walk that finds a prototype key (`scan_json_value`)
finds a NUL in any string or object key, at any depth: the RPC dispatcher
answers `invalid_params` with `data.reason` `params_nul` (after the proto key,
the authority gates and the rate limit), and a route's JSON body is 400
`invalid_request_body`, ahead of its schema. The walk reads the parsed value,
so of duplicate keys only the kept (last) one counts, on both spines.

## Authorization

Roles are declared at server init via `create_role_registry()` — not stored
in a DB table. Built-in roles: `keeper` (system-level) and `admin` (app-level);
consumer apps add their own at init, and unknown roles are hard rejections.

### Roles and grants

**Caller text is bounded before it reaches an audit row.** A role name and a
`scope_kind` are lowercase letters and single underscores, at most 64
characters (`RoleName`, `ScopeKindName`; the Rust `is_valid_name`): a
registered role off that grammar throws at assembly, and a param off it is
refused at input validation, before any gate that would record it in a
failure row. The grammar also keeps out the index-side `'GLOBAL'` token (see
Duplicate prevention below). The other caller strings that reach audit
metadata — an API token's `name`, a cell's `kind` — are length-capped at
validation on both spines, counted in UTF-16 code units (`bounded_string`,
`primitive_schemas.ts`; `Email` in UTF-8 bytes).

| Role        | Granted how                                             | Scope                                                 |
| ----------- | ------------------------------------------------------- | ----------------------------------------------------- |
| `keeper`    | Bootstrap only; acts via the daemon token               | `account_purge` and, by default, the db-admin browser |
| `admin`     | Bootstrap, or web (by admin)                            | App-level: users, role_grants, audit, config          |
| App-defined | Web (by admin, a consumer `authorize`, or self-service) | App-specific (`teacher`, `approved`, etc.)            |

**Role grants vs flags**: Every role is held through a revocable role_grant
with an optional expiry and a `granted_by` field. No role_grant = no role (safe by default).

**Grant authority enforcement**: The admin-grant-path gate
(`RoleSpec.grant_paths` includes `'admin'`) is checked server-side on every
offer-create and immediate `role_grant_assign` request alike. The opt-in
`self_service_role_set` checks its own eligible set instead, which never holds
a builtin role. Direct API calls respect the same restrictions as the UI.
Keeper's `grant_paths` is `['bootstrap']` (no `'admin'`), so it cannot be
granted via web.

**Scope rules**: a scoped grant or offer must name a scope kind its role lists
in `RoleSpec.applicable_scope_kinds` and a scope that kind's `exists`
resolver admits. The spine checks both on
offer-create and `role_grant_assign`
whatever a consumer `authorize` decides — the kind before the callback, the
scope after it under the scope lock, so a caller the callback refuses never
learns whether a scope exists — and again at accept, so an offer whose scope
was torn down refuses rather than minting a grant there. A resolver that
fails during a revoke's re-check of the revokee's outgoing offers aborts the
revoke (fail closed): while a kind's resolver is broken, revoking a grant of an
actor with pending scoped offers fails, though `account_delete` still works (it
supersedes every offer without a re-check). For a cell-backed kind
(`create_cell_scope_kind`, whose `ScopeKindMeta.cell_kind` names the cell
kind), the `cell_delete` action is the scope's teardown, for every consumer.
It needs manage (a global admin or the cell's owner), so an `editor` grant on
the cell can't end the scope's grants. It takes the cell's scope lock exclusive
before its row (`query_cell_delete` alone takes none), so a grant, assign or
accept racing the delete either commits first or waits and reads the cell gone.
It then revokes every unrevoked grant at the cell and supersedes every pending
offer there, reason `scope_destroyed`
(`query_role_grant_revoke_for_scope`), writing a `role_grant_revoke` row per
grant and a `role_grant_offer_supersede` row per offer
(`emit_scope_teardown_audits`). The revokees are not notified and no
connection closes (a connection gate admits on global grants alone). Only the
deleted cell is torn down — a delete is not recursive, so a scope cell beneath
it keeps its grants — and a kind whose `exists` is hand-written over cells,
with no `cell_kind`, gets no teardown.

**Admin self-replication**: The admin role is self-replicating — any admin can
grant admin to another user. The admin-grant-path gate prevents admin from
granting `keeper`, but does not prevent admin-to-admin grants. For deployments
where admin self-replication is undesirable, implement app-specific role
hierarchy checks in a custom grant guard.

### Removing accounts and admins

**Account-removal target guards**: `account_delete` (soft) and `account_purge`
(hard) refuse two target classes regardless of caller privilege, each writing
a failure row before any mutation. `ERROR_CANNOT_DELETE_KEEPER` (403) blocks
any account holding an active keeper grant — daemon-token resolution pivots on
it, so removing it would brick keeper auth for good (a lost or stolen password
is ./recovery.md); keeper removal stays out-of-band. `ERROR_CANNOT_DELETE_LAST_ADMIN` (403) blocks the
sole remaining _active_ admin; the count locks the rows it counted, so two
removals racing for the last two admins serialize and the second is refused
(§Row Locks).

**A purge leaves the account's cells.** It deletes the account, its actors, their
credentials and grants. A cell they made stays, and its `created_by` keeps the
purged actor's id, which names nobody (§Authorization, "Who reaches a cell"): the
cell is still public if it was, its grantees still view and edit it as they did,
and a global `admin` alone manages it. `updated_by` keeps the id too if they were
its last editor. No verb erases a cell's content: `cell_delete` is soft, so a
deleted cell's row stays too, and the files it names with it.

**An undelete restores the account, never a credential.** `account_undelete`
(admin-only) clears the tombstones of the account and its actors; the sessions
and API tokens the delete revoked stay revoked, and the owner logs in fresh.
Its role grants come back, having sat inert while it was tombstoned (nothing
authenticates as the account, it can't accept or make an offer, and it doesn't
count toward the last-admin guard). What doesn't come back: the pending
offers to and from it, which the delete superseded, and the unclaimed invites
it issued, which the delete removed. A login, token, offer or invite created
in flight across the delete is ordered against it by the account-row lock:
refused, or committed first and ended by the delete. So is a
`role_grant_assign` to the account: refused, or committed first and kept
with the account's other grants.

**Admin-grant guards on revoke**: `role_grant_revoke` guards a global `admin`
grant the way removal guards its account. `ERROR_CANNOT_REVOKE_KEEPER_ADMIN`
(403) refuses the keeper account's: bootstrap is one-shot, so the keeper would
depend on another admin to grant it back. `ERROR_CANNOT_REVOKE_LAST_ADMIN` (403)
refuses one whose revoke would leave no active admin account, under the same
locked count less the revoked grant: only a global `admin` can confer `admin`,
so no one left could grant it again from inside the app.

**A revoked `admin` takes its unclaimed invites with it.** An invite records no
authority, so one that outlived its issuer's `admin` would still admit a signup.
`role_grant_revoke` of a global `admin` grant deletes the invites that actor
issued and nobody has claimed, in the revoke's transaction, each with an
`invite_delete` audit row as the revoker's, and answers how many
(`invites_deleted`). Revoking one's own does the same. An invite created in
flight is refused, or commits first and is deleted. An `admin` granted again
brings none back. What an actor made another way stays: a role it granted, a
cell it shared.

### Masks and id access

**IDOR guard**: `query_revoke_role_grant()` requires an `actor_id` constraint. The
`role_grant_revoke` RPC action looks the grant up by `input.role_grant_id` and
`input.actor_id` together and returns 404 on mismatch — a handler cannot revoke
a role_grant belonging to a different actor. The same
404-over-403 pattern applies to `query_accept_offer`, which throws
`RoleGrantOfferNotFoundError` on both a missing offer id and a wrong-recipient
lookup to avoid disclosing whether an offer id exists.

The 404 mask is scoped to **cross-principal** disclosure. An offer that exists
on the **caller's own account** but is targeted to a _different actor_ (a sibling
persona) is refused with **403** `role_grant_offer_actor_mismatch`, not masked to
404 — every actor in that distinction belongs to the one account already
authenticated, so the 403 leaks nothing across a trust boundary, and masking it
would only obscure a legitimate "not yours to decide, pick the right persona"
signal. Decline answers the same: an actor-targeted offer is its target's to
decline as to accept. The cross-account lookup (an offer on another account) stays 404. Both
arms hold identically on the TS and Rust spines
(`describe_role_grant_offer_enumeration_cross_tests` for the 403,
`testing/cross_backend/id_seeding.ts` for the cross-account 404).

**404-over-403 is the general mask, not a per-handler quirk.** Any
resource-scoped lookup where existence itself is privileged returns the
**same `not_found` shape** for "no such row" and "exists but the caller
can't view it" — never a `forbidden` that would confirm the id. The cell
surface applies it uniformly: `cell_get` / `cell_clone` (no `view`
level), `cell_update` (no `edit` level) and `cell_delete` (no `manage`
level, so an editor who can read the cell gets it too) answer
`ERROR_CELL_NOT_FOUND`, identical to a genuine miss. The uniform property is
the **wire shape**, not one shared predicate: a caller cannot enumerate
private cells, offers, or another actor's grants by id. Both spines hold the
masks (the cell and conformance cross suites), and
`cell_actions.authz.db.test.ts` pins the cell mask byte-identical across an
unviewable cell, a view-but-not-edit cell (`cell_update`), an
edit-but-not-manage cell (`cell_delete`), and a genuine miss.

**Every id field an action takes declares how its access is checked.** A field
carrying an id — a uuid, a hash, an API token id, or a string named `id`, `ids`,
`*_id` or `*_ids` — declares an `id_access` kind on its spec (`id_access.ts`):
`view`, `edit` or `manage` of the row, `member` of the scope, `own` (the
caller's account, actor or connection), `self_or_admin`, `admin`, `target`,
`public`, `bound` to another field, `possession`, or `delegated` to a predicate
the mounting injects. The id-access census
(`testing/cross_backend/id_access_census.ts`) holds a backend's specs to it:
every id field declares one kind or carries an exemption with its reason, a
`delegated` field is restated by the mounting in an override with its reason
(`DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES` for the default offer predicate),
`admin:role` sits only on an admin-gated method (every role `admin` or `keeper`,
since a role gate admits any of its roles), and a `bound` field names another
declared field. It runs in-process over the specs and in
`describe_spine_cross_suites` over the mounted RPC surface (its
`id_access_exemptions` and `id_access_overrides` options), and the action
manifest carries each spec's declarations, so the manifest parity gates hold the
Rust spine's to the TS spine's. Rust specs carry no input schema, so the Rust
census (`fuz_testing::assert_id_access_census`) checks the declarations a spec
makes and can't find an undeclared field. WS-only verbs (the room verbs, say)
are not on the RPC surface the cross call checks; the in-process census covers
them, and a consumer mounting room verbs restates its own room authorizer's kind
there. The census guarantees a declaration, not the handler's behavior.

**A masked id answers a real row the caller can't reach as it answers a nil
id.** The id seeding runner (`testing/cross_backend/id_seeding.ts`, in
`describe_spine_cross_suites` with its `id_seeders` and `id_seeding_skips`
options) checks the handler keeps each masked declaration (`view`, `edit`,
`manage`, `member`, `own`, `self_or_admin`, and `bound` to one of those). Per
method it seeds two worlds, through the public verbs where it can, and, as the
first world's owner, sends each masked field once naming the second world's row
and once naming the nil id: the two answers must match exactly — status, body, every
response header but the framing ones (`connection`, `content-length`, `date`,
`keep-alive`, `transfer-encoding`), and every `Set-Cookie` line — so a header
can't tell a real row from a missing one either.

A `view`, `edit` or `manage` field is held at its **level boundary**: the
second world grants the caller through the public verbs (a cell's through
`cell_grant_create`) exactly one level below the field's kind on the row it
names — nothing below `view`, a `viewer` grant below `edit`, an `editor`
grant below `manage` — and that call must answer as the nil id, sent by the
same caller holding the same grants. Then, after every such call, since it
may write, the caller at the level — a `viewer` grant for `view`, an
`editor` grant for `edit`, the owner on its own row for `manage` — must
answer otherwise, and not with a refusal. So a verb that lets a viewer edit,
or an editor manage, fails here even though a stranger is refused, and so
does one that refuses the caller at the level. Before any grant, every
leveled field is also called as a stranger holding nothing on the row,
which must answer as the nil id. The levels are actor grants on
the row the field names; what a role grant, a grantee revoking its own grant,
or a visibility write admits is not this check's. A field that deviates is listed
on its seeder with the side and the reason, and the list is checked both
ways: an unlisted deviation fails, and so does a listed one that stops
deviating or that no call reached. A deviation below the level names the
refusal its call must answer, so an admission never passes as one. The
spine has none.

A last call naming the owner's own rows must answer otherwise for each field
no call at its level proved — an unleveled field, or one whose call at the
level answered as its nil or was refused — which shows the worlds planted what the params
name. A world's owner holds no global admin or keeper role unless the seeder
says why. Every masked method of the mounted RPC surface has a seeder (the
spine's are inherited) or a skip with its reason, and every `view`, `edit` or
`manage` field a seeder covers has a way to grant its levels or a reason it
has none. `admin`, `target`, `public` and `possession` fields stay declared,
not tested; WS-only verbs are not on the RPC surface it runs over. A name
alone doesn't make a field an id (`path`, `slug`, forge's `ref`), and ids
inside free-form `data` are covered by neither.

**Slot verbs answer by slot, not by cell.** An editor of a list owns its
item and field lists, not the cells they name. `cell_item_move` reaches
only the slots the forward `cell_item_find` shows the caller, so a slot
holding a cell the caller can't view, or a tombstoned one, answers as an
empty slot (404 `cell_item`), even when moved onto a taken position.
Occupancy alone stays visible to an editor: removing a hidden edge answers
`removed: true`, and a hidden occupant refuses `cell_item_position_taken`.

### Cell access

**Who reaches a cell.** Access is one of four levels, each including the ones
before it: none, view, edit, manage. A caller gets the highest level any row
below gives it. No row takes a level away, so another grant never lowers what a
caller can do.

| Caller                                       | Level  | While              |
| -------------------------------------------- | ------ | ------------------ |
| A global `admin`                             | manage | always             |
| The cell's owner, the actor in `created_by`  | manage | always             |
| Anyone, signed in or not, on a `public` cell | view   | always             |
| The holder of a `viewer` grant               | view   | always             |
| The holder of an `editor` grant              | view   | always             |
| The holder of an `editor` grant              | edit   | the cell is owned  |

- **A grant names an actor or a role.** One naming an actor admits that actor
  alone. One naming a role admits every actor holding an active grant of the
  role: at the scope the cell grant names, or at any scope when it names none.
  A global grant of the role (one at no scope) matches only a cell grant
  naming no scope, so holding a role globally doesn't reach a cell shared with
  the role at a scope.
- **A system cell** (`created_by` null) has no owner. Only a global `admin` edits
  it; an `editor` grant on one gives view.
- **A purged owner's cell isn't a system cell.** Its `created_by` still holds an id,
  so its `editor` grants still edit it. Nobody is that actor, so only a global
  `admin` manages it.
- **A deleted cell reaches nobody**, its owner and a global `admin` included:
  `cell_get` answers 404 `cell_not_found`, and no listing returns it.
  `cell_delete` is soft, so its row and its grants stay.
- **An `admin` grant at a scope is not a global `admin`.** No grant path writes
  one.
- **Role grants need an acting actor.** A request with no acting actor (an
  account-grain route, or an optional-actor read sent without `acting`) holds
  no role grants, so every arm that reads a role — a role-shaped cell grant
  and the global `admin` bypass — admits only a request that resolved an
  actor. The request context's type
  admits no other state (`RequestContext`, and `CellCaller` in SQL), so no
  handler or query can be handed an actor-less caller holding roles.
- **A request with no acting actor** reaches what an anonymous one does, and
  is refused what an anonymous one is: `cell_find`'s `created_by` and
  `shared_with` filters (`cell_find_created_by_requires_auth`,
  `cell_find_shared_with_requires_auth`), on both spines.
- **A cell names its last editor only to an editor.** Every verb answering a
  cell answers `updated_by` as `null` to a caller below edit on it, and
  `grant_count` as `null` to one below manage: who edits a cell is usually a
  grant's holder, and who holds grants is the manager's to list.
  `created_by` stays, as the byline. `updated_by` names the last actor to
  write the content: a visibility change, a grant change and a delete leave
  it. A delete is in the audit log alone, as `cell_delete`. So is a visibility
  change, as a `cell_update` that doesn't say what changed.
- **`shared_with: 'me'` lists what a grant lets the caller view and it
  doesn't own.** `cell_find` leaves out every cell the caller owns, even one
  carrying a grant of a role it holds. Each listed cell comes with the grants
  on it that name the caller (`cell_grants`): one naming its actor, or one of
  a role it holds, naming a scope it holds the role at or naming none,
  whatever the grant's level.

**What each cell verb needs of each id.** `Needs` is the `id_access` kind the
field declares on its spec: a level, which the handler asks of the caller on
the row the id names unless `Then` says otherwise, or a kind that isn't a
level (`target` names whom the call acts on, `own:actor` asks that the row be
the acting actor's, `admin:field` asks that the caller hold the global `admin`
role, whatever its level on the row). `Then` is what else the handler asks of
the caller, not every check it makes.
`src/test/auth/cell_action_specs.verb_table.test.ts`
holds the table to the specs both ways: an id field with no row fails, and so
do a row naming no id field and a row whose `Needs` differs from the
declaration. The action manifest's parity gates hold the Rust spine's
declarations to the same specs, and the id seeding runner holds each handler
to its masked declaration, a listed deviation aside (above).

| Verb                | Field                | Needs         | Then                                                                                                                                                                                |
| ------------------- | -------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cell_create`       | `parent_id`          | `view`        | then the create authorizer, where one is mounted                                                                                                                                    |
| `cell_get`          | `id`                 | `view`        |                                                                                                                                                                                     |
| `cell_update`       | `cell_id`            | `edit`        | manage to change its `visibility`                                                                                                                                                   |
| `cell_delete`       | `cell_id`            | `manage`      |                                                                                                                                                                                     |
| `cell_find`         | `created_by`         | `view`        | a filter: a cell the caller can't read is left out, not refused                                                                                                                     |
| `cell_find`         | `ids[]`              | `view`        | a filter, as above                                                                                                                                                                  |
| `cell_find`         | `ref`                | `view`        | a filter, as above                                                                                                                                                                  |
| `cell_find`         | `root_id`            | `view`        | a filter, as above                                                                                                                                                                  |
| `cell_find`         | `parent_id`          | `view`        | a filter, as above                                                                                                                                                                  |
| `cell_clone`        | `original_id`        | `view`        | then the create authorizer, as on a root `cell_create`, for each cell it writes                                                                                                     |
| `cell_grant_create` | `cell_id`            | `manage`      | then `authorize_grant_create`, where the app mounts it (403 `cell_grant_not_authorized`)                                                                                            |
| `cell_grant_create` | `principal.actor_id` | `target`      | the grantee                                                                                                                                                                         |
| `cell_grant_create` | `principal.scope_id` | `target`      | the scope of a role-shaped grant                                                                                                                                                    |
| `cell_grant_revoke` | `grant_id`           | `manage`      | of the grant's cell, or the grantee of an actor-shaped grant, or, where the app mounts `authorize_grant_revoke`, the steward of a role grant's scope; anyone else gets the 404 mask |
| `cell_grant_find`   | `cell_id`            | `manage`      |                                                                                                                                                                                     |
| `cell_field_set`    | `source_id`          | `edit`        |                                                                                                                                                                                     |
| `cell_field_set`    | `target_id`          | `view`        |                                                                                                                                                                                     |
| `cell_field_remove` | `source_id`          | `edit`        |                                                                                                                                                                                     |
| `cell_field_find`   | `source_id`          | `view`        |                                                                                                                                                                                     |
| `cell_field_find`   | `target_id`          | `view`        |                                                                                                                                                                                     |
| `cell_item_insert`  | `list_id`            | `edit`        |                                                                                                                                                                                     |
| `cell_item_insert`  | `item_id`            | `view`        |                                                                                                                                                                                     |
| `cell_item_move`    | `list_id`            | `edit`        | a slot holding a cell the caller can't view answers as empty                                                                                                                       |
| `cell_item_remove`  | `list_id`            | `edit`        |                                                                                                                                                                                     |
| `cell_item_find`    | `list_id`            | `view`        |                                                                                                                                                                                     |
| `cell_item_find`    | `item_id`            | `view`        |                                                                                                                                                                                     |
| `cell_audit_find`   | `cell_id`            | `admin:field` | the owner, an editor and a viewer get the 404 a missing id gets; an admin gets it for a missing or deleted cell                                                                     |

What no id field carries:

- **A cell's visibility is manage's.** `cell_update` asks edit of `cell_id`,
  and a `visibility` that changes the cell's asks manage: an editor gets 403
  `cell_visibility_manage_only`. Resending the current value passes.
- **A cell's `path` is a global `admin`'s to write**, on `cell_create` and
  `cell_update` alike (403 `cell_path_admin_only`, checked on `cell_update`
  before the cell is read). `cell_get` by `path` asks view, as by `id`. A
  `path` is not an id, so it has no row.
- **A create asks view of the parent it names, then the create authorizer**
  where the app mounts one: it is handed the new cell's kind and `data`, the
  parent's id and kind, and the governing root's id, and its refusal is 403
  `cell_create_forbidden`. It is asked of a root creation too, and of each
  cell `cell_clone` writes. With none mounted, creation is open. An edit asks
  no authorizer.

**Deleting a root leaves the cells under it.** `cell_delete` takes one cell, and the
view rule never asks whether a cell's root is live. Under a deleted root
a cell keeps its visibility, its grants and its owner, so a public one is
still listed and read. Nothing more can be created there; its owner or a global `admin` can delete
it.

**A clone is bounded.** `cell_clone` spends the budget a create does and
writes many rows, so it refuses (400 `cell_clone_too_large`) a source with
more than `CELL_RELATIONS_BUNDLE_LIMIT` fields or items, and a clone that
would write more than `CELL_CLONE_DATA_BYTES_MAX` of `data`: the root with its
patch merged, so cloning a clone can't grow a cell, and in a deep clone every
item cell, weighed before any is loaded. It also refuses to write a cell of more
JSON tokens than one request may hold (`MAX_JSON_TOKENS`), which a chain of patched
clones could otherwise build, and which costs far more memory to read than its
bytes. Only edges the caller may view are counted, so a refusal doesn't reveal
that some are hidden. Nothing bounds the total one account stores.

**A clone starts private.** Every cell `cell_clone` writes is `private`, a copied item
included, whatever its source's visibility. Opening one is a `cell_update`, at manage.

**A repeated create says nothing of anyone else's cell.** The `nonce` of a `cell_create`
or a `cell_clone` derives the cell's id with the acting actor in it, always an actor of the
caller's own account, so no caller can name an id another account's nonce makes, or
learn from an answer that it is taken. A repeat is looked up ahead of the
verb's own gates, which decide whether a cell may be made, and answered through the
view rule: a cell its maker can no longer view, or a deleted one, is 409
`cell_nonce_spent`, which doesn't say which. It writes no row and no audit event, counts
against the rate limit, and commits on the caller's authority as any mutation does
(below). A nonce is no credential, and a guessable one harms only its sender, whose own
creates then collide. An id is no secret either: never rest a share on knowing one.

**A content write re-checks its gate on the locked row.** A content write,
and any `cell_update` patch, reads the caller's level again after it locks
the cell's row, so a grant revoked between the gate and the write refuses,
and decides everything else (`expected_revision`, `cell_update`'s visibility
check, the per-kind `data` validation, a link's far end) after the lock. The
409 `cell_revision_conflict` names the cell's revision, and comes after the
level, so a caller who can't edit the cell gets the 404 mask. A grant revoke or
downgrade locks the row too, so one that answered is never followed by a
write it should have refused (§Row Locks).

### Gate order, and what a mutation commits on

**Phase ordering hides the input shape from callers who lack the authority to
call.** Every dispatch surface (HTTP RPC, WS) runs **401 → authorization phase
→ 403 → 429 → 400 → handler** — the per-action rate limit is the dispatchers'
only. REST routes have no such limit, validate params and the query string
first, and run their credential-type and token-scope 403s ahead of the
authorization phase. A caller the authority gates refuse never learns the input
schema from a parse error, which would describe how to call the method: coarse
authority facts before fine ones, the argument that also puts the credential
gate ahead of the scope gate. Both spines implement the same order,
pinned in-process and by a cross-backend conformance row (module detail:
`src/lib/http/CLAUDE.md` §Validation pipeline). A mutation's handler is
followed, inside its transaction, by the pre-commit reconfirm below.

**A mutation commits only on the authority it was admitted on.** The
authorization phase reads the acting actor's role grants — the request's role
snapshot — before the handler's transaction opens, so a revoke committing
while the handler runs would otherwise let writes authorized on the revoked
grant commit after it. After the handler returns anything but a `route_fail`,
last before the commit, the spine reconfirms the snapshot
(`confirm_role_grants_active`): it locks every grant in the snapshot
`FOR SHARE`, by id in one id-ordered statement
(`query_role_grant_lock_active`), and refuses unless each still stands. A revoke in flight is waited for and then read; a revoke that starts
later waits for the request's commit.

- **Every grant of the snapshot, not only the one a check read.** An
  unrelated revoke of one of the caller's grants in flight refuses too —
  rare, and it fails closed. An actor holding no grants reads nothing.
- **`FOR SHARE`, not `FOR KEY SHARE`.** A revoke writes the non-key
  `revoked_at`, which takes `FOR NO KEY UPDATE`, and only `FOR SHARE`
  conflicts with that.
- **Last, after every lock the handler took.** Grants come last in the class
  order (§Row Locks); taken at the transaction's start, the lock would
  deadlock a revoke, which locks its revokee's account before the grant.
- **The request's own revoke stands.** A grant whose `revoked_by` is the
  acting actor and whose `revoked_at` is `NOW()` — the transaction's start,
  which every revoke writer stamps — was revoked by this request (an admin
  revoking their own grant, a self-service disable): its act, not a race. A
  revoke by the same actor in another transaction carries that transaction's
  start, so it refuses (but for one begun the same microsecond). Expiry is
  judged at `NOW()` too.

Where it runs: the action dispatcher (`perform_action`) on every `side_effects:
true` action, over HTTP RPC and per WebSocket message alike; the REST route
runner (`apply_route_specs`, through `AuthGuards.before_commit`, which
`fuz_auth_guard_resolver` sets on every route with `auth.actor !== 'none'`) on
every non-`GET` route in its transaction; and a transaction a `transaction:
false` mutation opens through `transaction_with_post_commit_rollback`, which
runs `route.before_commit` last before that commit. On the Rust spine,
`dispatch_in_tx` runs it between the handler's `Ok` and `commit_checked` (an
`ActionSpec::no_db` action opens no transaction and isn't reconfirmed, whatever
its `side_effects`), and a REST route — `fuz_db_admin`'s delete, a consumer's
own transactional route — calls `route_helpers::reconfirm_route_role_snapshot`
last before its commit. It does not run on a read (a `side_effects: false`
action, a `GET` route), an account-grain context (no actor, no grants), a
`route_fail` (which rolls back regardless), a TS test harness's preset context
(its grants have no rows), or a route writing on the pool outside a transaction.

**Grant expiry is judged on the database's clock alone.** The snapshot's load
keeps only grants with `expires_at > NOW()` (`role_grant_active_sql`), and
the in-memory checks over it (`has_scoped_role`, `has_any_scoped_role`, the
cell grant-admit and caller) match the snapshot without judging a stamp, on
both spines. A grant that expires between the load and a check still admits
for the rest of that request; a mutation's reconfirm refuses one that expired
before its transaction began (its `NOW()`). The client's `is_role_grant_active`
and `has_global_role` judge a stamp against the browser's clock, for the UI
only.

**The refusal is 403 `role_revoked` and one audit row.** Either check refuses
403 `role_revoked` (the JSON-RPC `forbidden` with `data.reason: 'role_revoked'`;
on REST the flat `{"error": "role_revoked"}`) and rolls the transaction back —
the handler's writes, its success audit rows, and the post-commit effects it
queued. One `role_snapshot_refused` failure row is written on the pool: the
acting actor and its account, the client IP, and `{surface, name,
revoked_grant_ids}` — `surface` `action` with the method, or `route` with
`<METHOD> <path pattern>`, and the snapshot's grants found no longer standing,
in id order (empty when what ended was no grant: the caller's account or actor).
On the TS spine, every non-`GET` route that resolves an acting actor declares
the 403 in its derived errors. A handler's own re-read refuses the same way,
through `role_revoked_refusal` (Rust `fuz_auth::refuse_role_snapshot`). **Twin
difference:** the TS spine writes the row where a dispatcher — the action
dispatcher, or the REST runner's outer catch — catches the refusal, so a handler
that catches one and answers otherwise records none; the Rust
`refuse_role_snapshot` writes it where the refusal is built.

**What it costs.**

- **Waits.** A mutation by an actor holding grants waits at its commit for a
  revoke of any of them in flight, and such a revoke waits for the mutation's
  commit. On Postgres a wait past the
  pool's lock timeout answers 503 (§Database Unavailable).
- **A deadlock answers 503, with no retry in the server.** A handler that
  already holds grant rows (a revoke, a scope teardown) can meet another such
  request at the reconfirm in opposite orders — two requests revoking each
  other's grants. Postgres ends one (`40P01`), answered 503
  `service_unavailable` on both spines; a client may retry.
- **One locking read** per mutation by an actor holding grants.

**What it does not cover.**

- **Reads**, which answer on the snapshot they were admitted on.
- **A consumer `authorize` callback whose decision rests on the consumer's
  own state** rather than role grants — a `role_grant_assign` the callback
  admits on a consumer row, say. The reconfirm holds the snapshot's grants
  only; that state's writers and the callback order against each other by
  locks the consumer takes.
- **A removal of the caller's account or actor in flight**, which revokes no
  grant — the handler's to meet, as any tombstone
  landing after the authorization phase is. A purge writes no cell, so it
  never waits on a cell write's row. It does delete the `cell_grant` rows
  naming the purged actor, after that actor's role grants, so a caller revoking
  a cell grant made to itself, which holds that row and takes its role grants
  last, can deadlock with its own purge: Postgres ends one (`40P01`), answered
  503.
- **A `cell_create` or `cell_clone` in flight while its caller is purged.** Neither
  locks the caller's account. A caller holding a role grant is refused at the
  reconfirm, and one holding none commits: the cell names the purged actor in
  `created_by`, and a global `admin` alone manages it. One that adds a
  file's ref after the purge is refused (`cell_ref_not_held`): the purge took the
  caller's `fact_holder` rows.
- **A write outside a reconfirmed transaction**: a route, or a
  `side_effects: false` action, writing on the pool,
  a Rust consumer route that doesn't call `reconfirm_route_role_snapshot`.

`cell_grant` rows are not role grants and not in the snapshot; a cell write
and a cell grant change order on the cell's row instead (§Row Locks, "A
cell's row before what hangs off it").

### Cell grants and actor search

**Cell grants can't be minted inert or widened by a hook.** A role-shaped
`cell_grant` (`{role, scope_id?}`) for an unregistered role is refused
(`invalid_params` / `cell_grant_unknown_role`), an actor-shaped grant to the
cell's own owner is refused (`cell_grant_principal_is_owner`), one to an
actor that is missing or deleted is refused as `not_found` (`actor not
found`, the same answer for both, so no grant waits to wake on an undelete) —
each after the manage-tier authorization, so a non-manager still gets the 404
mask, not a role-registry or actor probe. A consumer's
`authorize_grant_create` hook can narrow who a manager may share with, never
widen it; `authorize_grant_revoke` is
asked only of a caller who is neither the manager nor the self-revoker, and
only for a role-shaped grant with a `scope_id`, and its refusal keeps the 404
mask. The per-verb rules are the module comments of `auth/cell_actions.ts` and `auth/cell_grant_actions.ts`.

**Actor-search scope gate**: an **unbounded global `actor_search` is
admin-only** (a global `admin` grant on any of the caller's actors). Anyone else
reaches the scopes on which an active actor of their account holds an _active_
grant. Any role does, so every holder on a scope can search it, and sees the
actors holding an active grant there. `scope_ids` narrows either reach, so an
empty list matches no one; for a non-admin, a scope the account doesn't hold
answers as an unknown one does. The result cap (`ACTOR_SEARCH_LIMIT_MAX`) and
the per-account rate limit bound enumeration within a held scope. `actor_lookup`
needs no gate: it resolves only ids the caller already holds, and its rows omit
`account_id`, `email`, timestamps and role state.

### Granting roles: offers and assigns

**Duplicate prevention**: A partial unique index on
`(actor_id, role, COALESCE(scope_kind, 'GLOBAL'), COALESCE(scope_id, sentinel))`
prevents duplicate active role_grants per resource scope (global role_grants
collapse via the `'GLOBAL'` token and the sentinel uuid). The grant inputs
refuse `'GLOBAL'` as a `scope_kind`, so no row they write shares that key.
`query_create_role_grant()` is idempotent over the active grant (`ON CONFLICT
DO NOTHING`); an expired but unrevoked row in the slot is first revoked
(`revoked_reason = 'expired'`) and replaced by the fresh grant.

**Consent as an authorization property**: fuz_app treats explicit recipient
consent as a security property of web-path role grants, not a UX nicety.
Missing consent is an authorization bug, not a missing button.

Three ways a role grant is written, each with its own gate:

- **Direct grant** (`query_create_role_grant`) — the low-level write, with no
  consent step. Process-gated callers (keeper bootstrap, dev seeding, test
  fixtures) are not network-reachable, and a consent step there would itself
  be the vulnerability. Network actions call it too: `self_service_role_set`
  (self-target only, so consent is structural), `role_grant_offer_accept`
  (through `query_accept_offer`, once the recipient has agreed) and
  `role_grant_assign` (below). "Direct" names the write, not an off-network
  boundary; the authorization comes from each caller's own gate.
- **Offer flow** (`role_grant_offer_create` → recipient
  `role_grant_offer_accept`) — the consentful path: a role_grant row exists
  only after the recipient atomically accepts. A role that models membership
  the recipient should agree to (a classroom, a workspace) goes through it, so
  a web-path admin can't draft an account into a group without the recipient
  seeing and agreeing — closing the "silently drafted into a private
  workspace" class of social engineering. The `role_grant_offer_received`
  notification and the persistent inbox show the recipient every pending
  offer.
- **Immediate assign** (`role_grant_assign`) — the admin-only direct web path,
  for a capability _unlock_ where waiting on consent is the wrong model ("you
  may now post"). Same admin-grant-path gate and idempotent write, no offer.
  Its safeguards are **admin-only conferral** (holding a role confers no
  power to hand it out) and a `role_grant_create` audit row, not consent — so
  it is never the path for membership-shaped roles.

Keeper stays direct by design: only bootstrap grants it, and neither web path
admits it.

Admin surface hardening on the offer flow:

- **The admin-grant-path gate** runs before the offer insert, so `keeper`
  (no `'admin'` in its `grant_paths`) can't be offered via the web.
- **Self-target rejection** (400 `role_grant_offer_self_target`), audited as a
  failed `role_grant_offer_create`, so self-grant probes leave a trail.
- **Builtin roles are global-only, and every builtin gate reads the global
  grant** — a scoped `admin` row passes none, no grant path mints one
  (400 `role_grant_builtin_scoped`), and offering a builtin needs a
  global-admin caller whatever the consumer `authorize` says.
- **An offer carries its grantor's authority.** Accept re-runs the offer
  rules against the grantor's current grants under the grantor's account lock
  (§Row Locks) — the admin-grant-path gate, a global `admin` for a builtin, the
  mounting's `reauthorize` (by default its `authorize`) for an app role — and
  refuses an offer whose grantor can no longer confer it (403
  `role_grant_offer_not_authorized`, audited, the offer left pending), so a
  grant that expired or was revoked since the offer confers nothing through
  it.
- **An admin's revoke sticks.** `self_service_role_set` refuses to re-enable
  a role (403 `role_self_service_revoked`) while an actor outside the account
  has revoked the account's global grant of it and no one outside the account
  has granted it since (`query_account_global_role_revoke_stands`). An expiry
  and the account's own disable never stick; a later grant from outside the
  account (`role_grant_assign`, an accepted offer) clears it. This makes the
  provenance stamps `role_grant.revoked_by` and `granted_by` an input to an
  authorization decision: a stamp whose actor is gone (purged) counts as not the
  account's, so a purged admin's revoke still sticks. Each refusal writes a
  `role_grant_create` failure row.
- **A role can be revoked with another** (`RoleSpec.revoked_with`): an admin's
  `role_grant_revoke` of an actor's global grant of the anchor role revokes the
  actor's grants of every role declaring it, at any scope, in the same
  transaction, each audited as its own `role_grant_revoke` (`reason`
  `role_grant_revoked_with`, `cause_id` the anchor grant). A self-service
  disable of the anchor cascades nothing.
- **A replayed accept confers nothing**: it answers the offer's grant, an
  expired one included, until that grant is revoked or a purge of the grantor
  deletes the offer, writing no row and sending no notification; after a revoke
  the offer is terminal (400 `role_grant_offer_terminal`).
- **Retract is grantor-scoped** (`from_actor_id = ctx.actor.id`), so one admin
  can't retract another's offer.

The per-action refusals are the module TSDoc of
[`auth/role_grant_offer_actions.ts`](../src/lib/auth/role_grant_offer_actions.ts);
the data layer and audit chain are ./identity.md §Direct grant vs
offer flow.

**Consentful grants + revoke-bypass defense**: several grantors may have
pending offers for the same `(recipient, role, scope)`, so a terminal
`superseded_at` state closes the revoke-bypass path — each supersede audited
as `role_grant_offer_supersede` with its `reason` and `cause_id`:

- accepting an offer supersedes its pending siblings (`sibling_accepted`);
- revoking a grant — by an admin or by its holder through
  `self_service_role_set` — supersedes the pending offers for that
  `(account, role, scope)` **and every pending offer the revokee's actor made
  that accept's re-check now refuses** (`OfferGrantorCheck`), so an offer that
  only the revoked grant authorized ends with it (`role_grant_revoked`);
- deleting or purging an account supersedes every pending offer to or from it
  (`account_deleted`; purge before its cascade, so each leaves a row), and no
  offer can be created to a deleted account or actor;
- destroying a scope — a consumer scope row, or a cell-backed scope's cell
  through `cell_delete` (`query_role_grant_revoke_for_scope`) — supersedes
  every pending offer at the scope (`scope_destroyed`), and the
  scope lock (§Row Locks) keeps an offer or grant authorized against the
  scope before the teardown from landing after it.

Net property: accepting a pending offer means the offer survived every
revoke between its creation and acceptance. An attacker cannot accept a
stale pre-revoke sibling to restore a just-revoked role_grant — any such
sibling was marked superseded when the attacker's companion role_grant was
first accepted or when the admin revoked. A fresh post-revoke grant
requires the grantor to call `query_role_grant_offer_create` again, which is
audited.

**Post-commit WS fan-out**: the role-grant-offer and `role_grant_revoked`
notifications are queued through `emit_after_commit`, so a send runs only
after the transaction commits and is discarded if it rolls back — a
rolled-back grant can't announce state that never committed. A failed send is
logged and can't corrupt the committed response or starve its siblings. Sends
carry no delivery receipt, so a flow that needs durable delivery persists the
event and hydrates on reconnect; payloads are bounded at the schema layer
(`ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX`, `ROLE_GRANT_REVOKED_REASON_LENGTH_MAX`).
The queue's contract: the module comment of `http/pending_effects.ts`.

## Fact Access Control

Facts are immutable, content-addressed bytes (blake3 hash → bytes), stored in
the optional fact layer and referenced by cells through `cell.refs` (the
string values in `cell.data` that are exactly a fact hash). Because facts are
content-addressed, identical bytes from different owners **deduplicate to one
`fact` row** — there is no per-fact owner. Authorization therefore lives on the
**cell→fact edge** (this owner references these bytes from this cell), never on
the anonymous, owner-less hash.

**Facts carry no ACL; sharing is cell sharing.** Through the cell route, a fact
is readable by the callers who can view a cell that references it; the bare-hash
route gives a global admin any fact. An app that serves facts through a route of its
own decides who reads them. An account without exactly one active actor reads as
an anonymous caller on the cell route, which takes no `acting`. To share a fact
through a cell, share a cell that refs it — public visibility, an actor grant,
or a role-scoped grant; to share one file, put it in a cell of its own. There is no per-fact
permission to set, and none is planned.

**Refs are possession-gated.** A cell's refs derive from its `data`, which
any writer of the cell controls. If any writer could name any hash, a hash
seen once — in a serve URL, a referer, a screenshot, an audit row — would be a
permanent bearer read capability (put it in a public cell you own), and the
serve answer would say whether a fact exists. So `cell_create`, `cell_update`,
and `cell_clone` admit a **new** ref, in the `data` the write stores, only to a
fact the acting actor **holds** — one it has put the bytes of (every put that
names a holder records a `fact_holder` row, a put of bytes already stored
included). An unheld ref is refused `403` `cell_ref_not_held` with nothing
written, read from holder rows alone, so the answer is the same for a stored
hash and an unstored one. Admission runs last, after the `404` masks, the
validator and the create authorizer (`auth/cell_ref_admission.ts`).

- **New means not already carried.** An update checks only refs the cell
  doesn't already carry; a clone checks each row against its source's refs,
  so only refs a `with_data_patch` adds need possession. A clone made public
  republishes nothing its viewer couldn't already download and upload again.
- **Global admins are not gated**: one may reference, and so read, any stored
  fact. A scoped `admin` grant is gated.
- **Holding is per actor**, and cascades with the actor and the fact.
- **A system put holds nothing**: seeded facts are referenced by cells an
  admin or a trusted writer outside the cell verbs creates. A schema without
  the fact chain has no holders, so every new ref from anyone but a global
  admin is refused there.

**Reads are a snapshot of the edges.** A serve checks the edge as it is at
read time. Revoking someone's access to a cell stops their reads through that
cell, but does not withdraw refs they already wrote into cells of their own
while they could read it — they could equally have downloaded the bytes.
Possession-gating bounds who can create an edge; it does not make a past read
revocable.

**Ref grammar is exact.** A ref is a whole string value matching
`blake3:` + 64 lowercase hex. A hash inside prose or markup, an uppercase
digest, or a `blake3:` string of another length is not a ref — it neither
serves nor needs holding. Both spines derive refs by this grammar.

**Cell-scoped, per-reference reads.** Fact bytes are served through a named
referencing cell:

```
GET /api/cells/:cell_id/facts/:hash
```

The check is "the caller views the cell AND `cell.refs` includes the hash" — scoped
to _that one reference_, **never unioned across the fact's other referrers**.
A caller who can view a cell that references the bytes reads them through that
cell; a caller who cannot view a given cell cannot read the fact through it,
regardless of who else references the same bytes.

**Dedup has zero authorization consequence.** If owner A references bytes
from a **private** cell and owner B identical bytes from a **public** cell,
they are one `fact` row, but a viewer reads them only _through B's cell_;
naming A's cell fails the view check and returns 404. Content-dedup is a pure
storage optimization and can never widen a fact's visibility — the
cross-owner leak a bare-hash, union-of-referrers read model would create.

**Served bytes are inert as documents.** Fact bytes are caller-supplied content served back
over the app's own origin, so every fact response — on all three serve paths —
carries `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: default-src 'none'; sandbox`
(`server/serve_fact_route.ts`). The CSP denies every fetch and puts the
response in a unique opaque origin, so a stored HTML/SVG payload cannot execute
as same-origin script or reach back into the app. The headers don't stop a page
of the app from loading a fact with a `<script src>` or a
`<link rel="stylesheet">` when its type is a script's or a style sheet's, so
those types are served as `text/plain`, which `nosniff` keeps from running or
applying: every JavaScript MIME type, `application/wasm` and `text/css`, whatever
the case of the stored type or the text after it. The stored type isn't
changed. It is the one the fact's first put gave, so an app that serves facts by
a route of its own has to apply the same rule there. Fact responses also carry
`Cache-Control: private, max-age=300` — a deliberate 5-minute window in which a
client may reuse bytes whose authorizing cell grant has since been revoked.

**404-mask.** An unviewable cell, a missing cell, and a cell that doesn't
reference the requested hash all return the **same 404** — never 403, never a
response that distinguishes "this fact exists elsewhere" from "no such edge."
Neither the existence of a fact nor the existence of a cell→fact edge leaks
through the public surface. The view check runs before the edge check, so an
unviewable cell does the same work whether or not it references the hash —
the edge doesn't leak through response timing either. This is the same
404-over-403 mask the cell surface uses (see Authorization, "404-over-403 is
the general mask").

**The bare-hash endpoint is admin-only.**

```
GET /api/facts/:hash    # admin only
```

It serves any stored fact, including one no cell references. Non-admin callers
are refused before any fact is read. On the TS spine, whose guard refuses them
ahead of the handler, the handler re-checks the admin role as fail-closed
defense-in-depth. No fact is world-readable by hash.

**External-fact paths are re-validated and bound to the hash.** External
(filesystem-backed) facts are served by an `X-Accel-Redirect` into nginx's
internal facts location (production) or a disk stream (dev, tests). The
stored `external_url` must match the canonical `file:<shard>/<rest>` shape
**and** spell the requested hash's own address (`file_fact_url_addresses`)
before it addresses the filesystem: neither serve path re-hashes what it
hands out, so a row whose URL named another fact's file would serve those
bytes behind this hash's admission. A row failing either is a logged error
and the masked 404, `PgFactStore.get` refuses it the same way, and the Rust
spine applies the same checks.

**X-Accel facts location must be `internal;` and carry the fact headers
(fail-loud at boot).** The `X-Accel-Redirect` path's confidentiality depends on
the nginx facts `location` being marked `internal;` — only the authz'd
handler's internal redirect may reach it. A _public_ facts location would serve
any fact's bytes to anyone who guesses the `<shard>/<rest>` path, bypassing
every cell-visibility check. A location with its own `add_header` also stops
the server-level headers from applying, so the facts location must carry the
fact hardening pair itself, as the lines `fact_security_header_directives`
(`server/fact_security_headers.ts`) renders from `FACT_SECURITY_HEADERS`. A
direct child of the `server` block:

```nginx
location ^~ /_facts/ {
	internal;
	alias /srv/app/facts/;
	add_header X-Content-Type-Options "nosniff" always;
	add_header Content-Security-Policy "default-src 'none'; sandbox" always;
}
```

The redirect prefix comes from an `XAccelConfig` (`server/x_accel.ts`). Build it
with `create_x_accel_config`, never by parsing the schema, which checks nothing:
the function runs `validate_facts_internal_location` and **fails boot** unless every
location serving the prefix is shaped like the block above — `^~` at server
level (which keeps regex locations out), `internal;`, both header lines and no
competing `add_header` for those names — and nothing else in the config can
redirect into the prefix or strip the headers (an `ssi`, a `rewrite` naming
it, headers-more). The full rule list is `server/x_accel.ts`'s TSDoc. The
config is tokenized as nginx reads it, but files named by `include` are not
followed, so keep facts-related locations out of included files.

The threat model is operator mistakes, not an adversarial config author: the
prefix check is textual, so a value assembled from pieces (`/_fac$1`) evades
it. Beyond the config text:

- The validator checks URL paths only — another `root` or `alias` that maps
  onto the facts directory would serve its files publicly, so keep the facts
  directory outside every other location's root.
- nginx honours `X-Accel-Redirect` from any proxied upstream (`proxy_pass`,
  `fastcgi_pass`, `uwsgi_pass`, `scgi_pass`, `grpc_pass`), so every upstream in
  the server is trusted to point into the prefix; an untrusted one needs
  `proxy_ignore_headers X-Accel-Redirect;` (or the `fastcgi_` / `uwsgi_` /
  `scgi_` equivalent).
- Other module code can redirect internally too (njs `internalRedirect`, perl,
  echo), or strip the hardening headers (njs `js_header_filter`,
  lua-nginx-module `header_filter_by_lua*`), and the check sees none of it, so
  run trusted modules and content only.

It is the only nginx property fuz_app validates — see §Config Validation.

## Signup

Account creation is invite-gated by default. When `open_signup` is enabled
(via `app_settings`), anyone can create an account without an invite. App
settings are admin-only: both reading (`app_settings_get`) and changing the
toggle (`app_settings_update`) require the admin role, and a change is
audit-logged as `app_settings_update`. The signup handler reads the toggle
fresh from the database on every request, so the value stays consistent
across multiple server processes. Existing per-IP and per-account rate
limiters apply to open signup — no additional rate limiting configuration is
needed.

When invite-gated, admins create invites; signups are matched
against unclaimed invites before account creation proceeds. Signup conflicts
(username or email already taken) return a single generic `signup_conflict` error
to prevent account enumeration — the response does not reveal which field collided.

**Atomic find + claim under row lock**: The unclaimed-invite lookup runs
inside the signup transaction via `query_invite_find_unclaimed_match_for_update`
(`SELECT … FOR UPDATE`). Concurrent signups whose oldest match is the same
invite serialize on the row lock; the loser skips the claimed invite, and gets
`ERROR_NO_MATCHING_INVITE` unless another unclaimed invite matches it. There is no race window between find and
claim — the win is architectural, not dependent on the
case-insensitive account uniques shadowing a TOCTOU.

**Constant-time floor on denial paths**: 403 (`no_match`) and 409
(`signup_conflict`) responses elapse at least
`DEFAULT_SIGNUP_FAIL_FLOOR_MS` (250ms) ± `DEFAULT_SIGNUP_FAIL_JITTER_MS`
(25ms) via the same `start_fail_floor` login uses — the timer starts before
the work and is awaited after it, so response time is `max(work, delay)`.
Without the floor, `no_match` and `signup_conflict` do different transaction
work, which response time could tell apart as a username-enumeration oracle. The
Argon2id hash runs before the tx so legitimate denial paths
unconditionally pay the hash cost (bounded per address by the signup IP
limiter, which every classified failure and every open-signup success
records), which
also flattens the timing budget the floor has to cover. 429 (rate
limit) stays fast — same precedent as login.

Under `open_signup: true`, success (Argon2id + tx + session create)
is still measurably faster than `signup_conflict`
(`max(work, 250ms)`), so a username-existence oracle survives in
open-signup mode. Considered acceptable because open-signup defeats
invite-gated enumeration anyway — an attacker can sign up under any
free username to confirm a target is _not_ taken, and the conflict
response confirms the rest.

**Fallback failure audit on internal errors**: an unclassified failure —
before the transaction (the settings load, the hash, a refused `BEGIN`) or
inside it (a session-create error, a DB outage) — starts a `signup` failure
row with `reason: 'internal_error'`, which the answer doesn't wait for, so an
operator investigating "why did signup 500 for user X at time Y" has a row to
start from, or the log's `audit row dropped` line when that write fails too. A
503 from the hash writes none.

**Case-insensitive username uniqueness**: A `LOWER()` unique index on
`account.username` prevents case-variant duplicates (`alice` vs `Alice`).
`query_account_by_username` matches case-insensitively. The original `TEXT UNIQUE`
column constraint coexists — the `LOWER()` index is strictly more restrictive.

**Three-mode invite matching**: `query_invite_find_unclaimed_match_for_update` uses a single SQL query
with three disjoint modes based on which fields the invite has:

- **Email-only invite** (email set, username NULL) — matches only if signup
  provides matching email. Cannot be claimed by username match alone.
- **Username-only invite** (username set, email NULL) — matches by username.
- **Both-field invite** (both set) — requires BOTH email and username to match.
  Opt-in stricter defense for admins who want to pin an invite to a specific
  person.

**Invite creation guards**: Creating an invite for a username or email that
already has an account returns 409 with per-field errors
(`invite_account_exists_username`, `invite_account_exists_email`). This
prevents dead-on-arrival invites, and both checks are case-insensitive.

**Username validation**: The `Username` schema (3-39 chars: ASCII letters,
digits, dash, underscore; starts with a letter, ends with a letter or digit; so
no `@` or `.`) is enforced on both signup and invite creation inputs. `Email`
uses a custom regex (`EMAIL_REGEX` in `primitive_schemas.ts`) that requires `@`
— the two namespaces are disjoint.

**No email ownership verification at signup**: Signup does not verify that the
user controls the email they provide. An email-only invite for `alice@example.com`
can be claimed by anyone who knows the address. The invite proves the admin's
intent, not the claimant's identity. Username-only invites have the same
property — they reserve a name, not a person. Both-field invites are strictly
stronger (require knowing both values) but still don't prove ownership.
No step verifies email ownership.

## CSRF Protection

Three layers, because no one of them covers every page:

**`SameSite=Strict` session cookies** — the browser won't send the session
cookie on a **cross-site** request. Cross-site is not cross-origin: a site is
the scheme plus the registrable domain, and the port doesn't count, so a page
on `http://localhost:8000` is same-site with a server on
`http://localhost:4460` and its requests carry that server's cookie. On most
hosts, a page on a sibling subdomain is same-site too. For a locally-running
server, that means every other local dev server, notebook, or
`python -m http.server` page.

**JSON-only `POST`s** (`http/simple_request.ts`) — every `POST` route that
isn't `raw_body` requires `Content-Type: application/json`, bodyless or not
(logout), and a `raw_body` route refuses a `POST` with no `Content-Type` or a
CORS-safelisted one (`text/plain`, form-encoded, multipart) — 415
`unsupported_content_type`, before the route's auth check. A
`Content-Type` sent twice, empty, or off the grammar is refused the same way,
read from the lines the client sent. Those are the requests a browser sends
cross-origin without a preflight, cookie attached; any other type is
preflighted, and fuz_app answers no preflight with CORS headers, so the
request is never sent. `PUT`, `PATCH`, and `DELETE` are always preflighted. A
consumer that adds CORS middleware granting cross-origin requests reopens
this. The Rust spine checks the same in each JSON handler; for routes that take
other bodies, a server opts their group in
(`RouteGroup::refuse_simple_requests`).

**Origin verification** (`origin.ts`) — an allowlist that refuses a
disallowed `Origin` with 403 before any handler runs, and the only layer that
stops a same-site page's WebSocket upgrade, which is never preflighted. So
list exact origins: a port wildcard (`http://localhost:*`) admits every
same-site local page to the socket, cookie included — which is why a wildcard boots only with
`FUZ_ALLOW_ORIGIN_WILDCARDS=true` and is warned of on every boot that admits
it. It reads `Origin` only, never `Referer` (the Fetch spec mandates `Origin`
on every unsafe method, and a `Referer` fallback would only widen what's
accepted). The allowlist is parsed strictly, failing boot on any bad entry;
an `Origin` that is unreadable, empty, or sent twice is refused, on a
WebSocket upgrade as on any request. A request with no `Origin` (curl, CLI,
server-to-server) passes: it carries no auto-attached cookie, and token auth
is its control.

The check covers every path — `/api`, the probes, the static fallback — on
both spines. A path leaves it only by a named carve-out that states its
reason (`origin_carve_outs` on `create_app_server`, `origin_carve_out` on a
Rust route group), for a route that refuses browser callers by other means.
The spines bound carve-outs differently:

- **TS** refuses at assembly a carve-out overlapping the auth middleware's
  scope (`/api/*`), and refuses any route that reads or mints a credential
  (`auth` reading an account, `reads_credential`, `mints_credential`) mounted
  outside it, so no prefix can put one where a carve-out reaches. A carve-out
  skips every path it matches, so with `/hooks/*` carved out an unrouted
  `/hooks/x` reaches the static fallback unchecked.
- **Rust** has no such refusal: its credentialed entry points check the
  origin again in the handler (`fuz_auth::AuthGate`), and an unrouted path
  goes to its fallback group, which is checked whatever a carve-out names.

So a same-site page, which does get the cookie sent, still can't drive the
server: its `POST`s are refused for their content type or never sent, and its
socket upgrade for its origin.

**Browser/CLI split**: Bearer and daemon tokens are silently discarded — not
rejected — when the request carries any `Origin` or `Referer` line, an empty
one included. Browsers attach one of them to every unsafe-method request and
to every cross-origin request that can carry the credential, and CLI tools don't,
so browser code is expected to use cookie auth. The middleware calls `next()`
without setting a context, so public actions still work, and a token held by
browser-side code authenticates no request the browser marks. A same-origin
`GET` can carry neither header, so the guard is defense in depth, not proof that
the caller is no browser. A
daemon token is
loopback-only and never legitimately carries an `Origin`, so a header-bearing
one is dropped the same way and the request falls through to
`credential_type_required` downstream.

The credential legs run daemon token, then session cookie, then bearer, and
the first that authenticates wins: a bearer sent beside a winning session or
daemon token is never looked up (its `last_used_at` does not move), and the
request acts as the winning credential's account.

**One spelling per path.** The server routes on the raw request path: nothing
is percent-decoded before the router, so `/%61pi/x` is not `/api/x` — it is an
unmatched path outside the auth scope — and every path-keyed scope (the auth
middleware, the origin check's carve-outs, the invalid-cookie clear) reads
that same raw path, as the Rust spine's do. Dot segments are the one
difference that remains, and it is the runtime's: Node and Bun resolve
`/api/../health` to `/health` before the app sees the request, while the Rust
spine matches the path as sent and answers 404. Written with a `%2e`, Bun
resolves the segment too, and `@hono/node-server` answers a bodiless 400 of its
own. No reading crosses a scope, since each spine routes and scopes on
the one path it has.

The query and path params decode the same way on both spines: every read
goes through the strict readers (`http/request_target.ts`, twin of
`fuz_http::request_target`), and an escape that doesn't decode (`%` without
two hex digits, bytes that aren't UTF-8) is refused — 400
`invalid_query_params` / `invalid_route_params`, `invalid_request` on the RPC
`GET` — never left literal or replaced with U+FFFD, so one target never reads
as two values on two spines.

When static serving doesn't answer first, a method a routed path doesn't serve
answers 405 with `Allow`, and a path no route serves answers 404 —
`{"error": "route_not_found"}` under `/api/`, plain text elsewhere — after
the host gate and the origin check and ahead of any authentication refusal (an
anonymous `PUT` on the RPC path is the 405, not a 401), on both spines.

## DNS Rebinding (Host Gate)

A page on an attacker's domain can re-resolve that domain to `127.0.0.1` and
talk to a local server same-origin: its GETs carry no `Origin`, so the origin
check never sees them. The `Host` header still names the attacker's domain.

The host gate (`http/host.ts`, the Rust spine's `fuz_http::host`) refuses a
request whose `Host` is neither a loopback name (`localhost`, `127.0.0.0/8`,
`[::1]`, any port) nor a host an `FUZ_ALLOWED_ORIGINS` entry names, with 403
`{"error": "forbidden_host"}`. A request with no `Host` passes (over
HTTP/1.1 a browser always sends one); an empty `Host`, and more than one, is
refused. It runs on every path, after the body cap and ahead of the origin
check, and is **on by default** on both spines —
`host_gate: false` (`AppServerOptions`, `StackOptions`, `BrowserGateSpec`)
turns it off for a server reached by names its allowlist doesn't hold.

The allowlist doubles as the server's names, so a deploy lists the origin it
is served from (zap's `FUZ_ALLOWED_ORIGINS=https://{{domain}}`), and nginx must
forward `Host $host`. A name the list misses — a LAN IP, a second domain, a
container name a health check uses — gets the 403, browser or not (`curl` and
`git` send `Host` too); add its origin to the list.

A refusal is logged at `warn`, at most once per minute: the refused `Host`,
quoted ASCII-only and truncated, the env var to add it to, and the count of
refusals held back since the last line. The response carries neither, so a
client learns nothing about the allowlist, and a flood of foreign names
writes one line a minute and holds no per-host state.

## External Bearer Auth Is Enabled

External traffic reaches the API over **both** cookie and bearer auth. The
reference deployment recipes forward `Authorization` on the general `/api`
block. This section describes that posture and names what it costs.

**What is actually in force:**

- **Browser callers** — cookie auth. A bearer or daemon-token credential
  presented alongside an `Origin`/`Referer` header is silently discarded by the
  browser-context guard, which covers every unsafe-method request and is defense
  in depth on reads (see Browser/CLI split above).
- **Non-browser callers** — bearer auth works through the proxy. This is load
  bearing: `fuzf`'s repo commands, and any server-to-server client, authenticate
  this way.

**What that costs.** The browser-context guard narrows replay from browser code.
It does **not** close replay of a token stolen from CI, an env var, a config
file, or a backup — that attacker uses curl, sends no `Origin`, and is admitted.
An API token is account-wide and lives until its minted `lifetime` says
otherwise (`{kind:'eternal'}` is a legitimate choice a caller must spell), so
a leaked eternal
`full`-scoped token reaches every action whose spec accepts the bearer channel,
plus any role-gated action whose role the compromised account holds. A narrowed
token is bounded by its scope instead (§Token scoping), which is the second
compensating control below.

**Compensating controls**, in the order they bite:

1. **Credential-channel gating on the sensitive specs.** An action spec names
   which credential types admit, and one naming none admits any. The
   credential-lifecycle and privilege-pivot mutations are `['session']` on both
   spines, so a leaked token cannot mint another token, revoke one of its
   account's, or end one of its sessions through the self-service verbs; the
   endpoints are in §Credential-channel gating. Consumers should extend the same
   treatment to their own high-consequence mutations rather than leaving them at
   "any authenticated credential".
2. **Per-token scoping.** A token minted with a narrowed scope calls only the
   RPC methods it names and reaches no non-RPC spine surface that reads
   account data or carries authority (see §Token scoping for the
   anonymous-answer reads and the server status read). This is
   the strongest available control and the right one to reach for when issuing
   a token to automation. See §Token scoping.
3. **Revocation**, which bounds the window but not the reach. (Bearer auth is
   deliberately not rate limited — see §Why bearer auth is not rate limited —
   so revocation and the two controls above are the whole set.)

Per-token IP binding is not available, which is why this is a stated tradeoff
rather than a solved problem.

**If you want the replay surface closed** and your clients don't need bearer
through the proxy, strip the header at nginx:

```nginx
proxy_set_header Authorization "";
```

This is a per-deployment decision, not a fuz_app default. Note that a consumer
serving git smart-HTTP or a bearer-authenticated file store needs carve-out
`location` blocks for those routes, as fuz_forge does.

## nginx Static File Serving

nginx should serve static files directly — only proxy `/api` and `/health` to
the app server. This reduces the attack surface (fewer requests hit the app) and
enables nginx-level caching for immutable SvelteKit assets (`/_app`).

### Config Validation

There is no general nginx-config validator: the recipes, not a checker, own
the rest of the config.

The one nginx property that *is* checked is the facts location, because
confidentiality depends on it: `create_x_accel_config` (`server/x_accel.ts`)
throws unless the facts location is `internal;` and carries the fact hardening
headers. See §Fact Access Control.

Recommended locations:

```nginx
location /api { proxy_pass ...; }
location = /health { proxy_pass ...; }
location /_app {
	expires 1y;
	add_header Cache-Control "public, immutable";
	# repeat the server's security headers here (§Security Headers)
	try_files $uri =404;
}
location / { try_files $uri $uri/index.html $uri.html =404; }
```

Include `server_tokens off` to suppress nginx version disclosure and
`limit_req` for global rate limiting at the proxy layer. Define the zone in the
http context (e.g., `/etc/nginx/conf.d/rate_limit.conf`):

```nginx
limit_req_zone $binary_remote_addr zone=global:10m rate=10r/s;
```

Apply in the server block:

```nginx
limit_req zone=global burst=20 nodelay;
```

This complements fuz_app's per-route in-memory rate limiters and provides
shared IP-based limiting even in multi-process deployments.

The app server's static serving middleware remains useful for dev mode (no nginx)
and local preview. In production, nginx handles all static requests.

**`try_files` / `trailingSlash` coupling**: The fallback chain
`$uri $uri/index.html $uri.html` matches adapter-static's default
`trailingSlash: 'never'`. If `trailingSlash` changes in SvelteKit config, the
nginx pattern must be updated to match.

### Security Headers

Recommended security headers in the nginx `server` block:

```nginx
add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
```

Because `add_header` in a child `location` block replaces (not extends)
inherited headers from the parent `server` block, any location that adds its
own headers (e.g., `/_app` with `Cache-Control`) must repeat these security
headers.

## Process Hardening (systemd)

When running behind nginx on a dedicated server, systemd hardening directives
limit what the server process can do if compromised:

```ini
[Service]
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=/var/lib/{app}
```

- `NoNewPrivileges` — Process cannot gain new privileges (no setuid, no capability escalation)
- `ProtectSystem=strict` — Entire filesystem read-only except `/dev`, `/proc`, `/sys` and explicitly allowed paths
- `ProtectHome=read-only` — Home directories read-only (use `ReadWritePaths` for app data)
- `PrivateTmp` — Isolated `/tmp` — other services cannot read the app's temp files
- `ReadWritePaths` — Allowlist for writable directories (DB sockets, the bootstrap token's directory, logs)

These are defense-in-depth: if an attacker achieves code execution through the
server process, the unit limits its file writes to the declared paths, its
private `/tmp` and `/var/tmp`, and what its user can write under `/dev`, `/proc`
and `/sys`, as long as no process of the same user runs outside the unit.
Combined with a dedicated non-root service user, this limits blast radius
significantly.

**Dedicated service user**: Create a non-root user for the app process. Copy
SSH keys from root, verify access, then disable root login. The service user
should own the app data directory and have no other privileges.

## Trusted Proxy / Client IP

Client IP is resolved from `X-Forwarded-For` before auth and rate limiting:

- The proxy list is always stated: a required option on the TS spine, a required
  env var on the Rust one, which refuses to boot without it. An empty list is
  an explicit choice (`[]`, or `,` in the Rust var) and trusts no header
- Only `X-Forwarded-For` is read; RFC 7239 `Forwarded` is not, so behind a proxy
  that sends it alone every client keys on that proxy's address
- Rightmost-first XFF walk — strip known trusted proxy entries (CIDR-aware)
- A malformed entry (anything but a bare IP: `ip:port`, `[v6]:port`,
  `unknown`, `unix:`) **stops** the walk, and the request keys on the
  connection IP. Everything left of it was written before any trusted hop
  vouched for it, so skipping it and walking on would let a client pick its
  own rate-limit bucket behind a trusted proxy that appends such a token. Entries
  are trimmed with JS `trim` on both spines (U+0085 is not trimmed)
- Every `X-Forwarded-For` line is walked: repeated lines join with `", "` in
  order, their bytes read as Latin-1, so a proxy that appends a line of its own
  after the client's keeps the last word (Node joins them so; the Rust spine
  joins them the same way, and a non-ASCII byte makes one malformed entry
  rather than dropping the header)
- Untrusted connection with an XFF header → header is ignored (spoofed XFF)
- `normalize_ip` writes every spelling of an address one way (RFC 5952 for
  IPv6, plain IPv4 for an IPv4-mapped one) for consistent key comparisons
- CIDR prefixes validated at parse time (NaN, negative, over-range rejected),
  and a `/0` entry (`0.0.0.0/0`, `::/0`) is refused naming the entry: it would
  trust every client as a proxy, letting any caller's `X-Forwarded-For` pick
  the IP every per-IP limiter keys on
- An entry that is not a bare IP or a range of one is refused at parse time: a
  port, brackets, or a zone. So is a range of IPv4-mapped addresses
  (`::ffff:10.0.0.0/104`), which is written as IPv4

**Cross-impl parity**: the `login_security` cross-backend suite pins XFF
resolution end-to-end on both spines — distinct `X-Forwarded-For` IPs get
independent rate-limit buckets (a fresh forwarded IP is unaffected by another's
exhausted bucket), proving the limiter keys on the resolved client IP rather than
the loopback TCP peer the request actually arrives on — over a raw socket,
that a spoofed first line ahead of the proxy's own picks no bucket, and that a
malformed hop stops the walk rather than handing the bucket to the entry left
of it.

### Deployment: nginx XFF Header

For single-proxy setups (nginx colocated with app), use `$remote_addr`:

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
```

`$proxy_add_x_forwarded_for` appends to client-injected XFF headers. The
rightmost-first walk handles this safely, but `$remote_addr` eliminates
injected data entirely. For multi-proxy chains, `$proxy_add_x_forwarded_for`
is required and each intermediate proxy must be in `trusted_proxies`.

## Audit Logging

- **No committed change goes unaudited.** A **success** row is written in the
  transaction of the change it reports — every mutating RPC action, a route
  with `transaction: true` such as `/logout` and the db-admin row delete, and
  the transaction `/login`, `/password`, signup and bootstrap each open around
  their writes. A failed insert fails the request and rolls the change back,
  and on the TS spine `emit` refuses a success row with no transaction open.
  The Rust spine writes the same rows in the same transactions, but
  `route_audit_emit` doesn't check that one is open.
- **Failure rows are best-effort.** They are pool writes outside the
  request's transaction, so they survive its rollback; in production no
  response waits for one, and `AppServer.close` waits for those in flight,
  bounded (`shutdown_drain_timeout_ms`). A failed insert is logged (and
  counted, on the TS spine), not retried: the request's answer is unchanged and
  no row exists for that attempt.
- **The listener path is not enforcement.** Listeners (the audit SSE stream,
  the revocation guard) hear a failure row once it's written and a success
  row only after its transaction commits, so an audit outage also suppresses
  the reactions chained off it — which is why every revocation handler closes
  connections itself ([Closing on Revocation](#closing-on-revocation)).
- **`seq` follows INSERT order, not commit order**, so a gap fill
  (`since_seq`) can miss a row that commits while the stream is down; a
  success row is visible exactly when its change is.

Where each row is written and when listeners hear it: `auth/audit_emitter.ts`'s
module TSDoc.

A failed sign-in or signup stores nothing the caller typed. A `login` failure
row has no metadata, and names the account by `account_id` when the identifier
matched one. A `signup` failure row holds its `reason`, the invite it matched,
and whether signup was open. So a password typed into the username or email
box reaches neither `audit_log` nor the line logged for a row that couldn't be
written, which is the row itself. A row an earlier version stored keeps what
was typed until the retention deletes it.

The audit log's identity columns (`actor_id`, `account_id`, `target_account_id`,
`target_actor_id`) carry **no foreign key**: a historical record
keeps a purged account's raw id for forensic correlation rather than nulling
it, and a delete or purge snapshots the account's `username` / `email` and
each actor's `name` into the event's metadata, so the identity behind an
orphaned id survives. The db-admin browser can't delete from it:
`audit_log` is one of its `NON_DELETABLE_TABLES` (the trail, and part of how
revocation propagates, since the revocation guard listens to audit events),
and its reads stop at the `NON_BROWSABLE_TABLES` credential floor — `account`
above all, which it would otherwise serve as the password-hash corpus in
bulk. Direct DB access remains out of scope.
Each event records an `outcome` (`success` or `failure`), so login/bootstrap/password
change failures are tracked without needing separate event types.

**Retention.** The auth cleanup deletes audit rows past their outcome's
retention (`AuditRetention`, `default_audit_retention`: failures 90 days,
successes 365). Failure rows go sooner: an unauthenticated caller can write
them, and their worth is recent. The cutoff is the database's clock, and a
pass deletes in bounded batches, leaving a backlog past its cap to the next
pass. Deletes write no audit row. It runs only where the cleanup is scheduled
(`auth_cleanup` on `create_app_server`); with `'off'` the log grows until
something else prunes it. A deployment that must keep a longer trail sets a
longer retention or exports rows before the cutoff.

Instrumented event types:

`login`, `logout`, `bootstrap`, `signup`, `password_change`, `session_revoke`,
`session_revoke_all`, `token_create`, `token_revoke`, `token_revoke_all`,
`role_grant_create`, `role_grant_revoke`, `account_delete`, `account_purge`,
`account_undelete`, `actor_delete`, `actor_purge`, `actor_undelete`,
`invite_create`, `invite_delete`, `app_settings_update`, `db_admin_row_delete`,
`account_lockout_clear`, `role_snapshot_refused` (plus the `role_grant_offer_*` consent-flow events)

The cell verbs that write emit `cell_*` events. A TS server registers those by
spreading `cell_audit_events` (`auth/cell_audit_events.ts`) into its audit
config's `extra_events`; the Rust spine's registry holds them already.

Admin read surface: `audit_log_find` RPC action (filterable by event type,
outcome, account, or gap-fill cursor), `audit_log_role_grant_history` RPC
action, `admin_session_find` RPC action (all active sessions with
usernames, paged by keyset cursor), `cell_audit_find` RPC action (the events
that name one cell), and the optional `GET /audit/stream` SSE endpoint for
realtime feeds.

## Row Locks

Transactions take rows in one class order — accounts, then offers,
then grants and actors — and within a class in id order, so that they meet
the same rows in one order. A scope lock, where one is taken, comes before
them all. Where the order can't hold, as at the
pre-commit reconfirm (§Authorization, "What it costs" and "What it does not
cover") and in the last-admin guard (below), two transactions can deadlock:
Postgres ends one (`40P01`), answered 503 with nothing of it committed.

These rules assume READ COMMITTED, where a read after a lock sees what
committed during the wait. `create_app_backend` refuses to boot, before any
migration, over a database whose `default_transaction_isolation` is anything
but `read committed` (`ensure_read_committed`, twin of the Rust spine's
guard).

- **The scope lock first.** A transaction-scoped advisory lock per scope
  (`scope_advisory_lock_key`) orders a scope's teardown against the writes
  that bring a grant or an offer into it. `query_role_grant_revoke_for_scope`
  takes it exclusive as its first statement, and `cell_delete` before it
  soft-deletes a cell (a cell may be a scope) and, for a cell-backed scope,
  runs that teardown. The scoped writes take it
  shared before any row: `role_grant_offer_create` and `role_grant_assign`
  before the consumer's `authorize` callback reads the scope,
  `query_role_grant_offer_create` and `query_create_role_grant` first thing,
  and `query_accept_offer` after its unlocked head read. The lock is
  re-entrant, so a later take in the same transaction is free; a direct
  caller of these queries takes it before any row too, unless its
  transaction already holds it; a transaction that created the scope itself
  and has not committed is exempt, since no teardown can reach the scope yet
  (a create verb that inserts its scope row and grants its creator), but an
  insert at an existing scope is not: its foreign key holds the scope row a
  teardown deletes. A write whose callback reads the scope after a teardown
  committed is refused (403 `role_grant_offer_not_authorized`); a teardown
  after a write waits for it and then ends what it wrote. The teardown takes
  no row a writer holds while waiting on it, so the lock adds no cycle; the
  accept takes it before its claim, since a teardown holding it waits on the
  claimed offer. A consumer's own path takes `query_scope_lock_shared`
  before it reads its scope row and then brings something into the scope,
  and before it writes a row its scope delete cascades into on the way to a
  scoped grant or offer write; a consumer teardown calls the cascade before
  it touches its scope row (or takes `query_scope_lock_exclusive` first). No
  path here takes two scope locks.
- **Accounts first.** These take an account's row before the rows that hang
  off it: a login through its re-check (`query_account_lock_verified`) and a
  token creation through `create_capped_api_token` (both `FOR NO KEY UPDATE`,
  so two mints of one account take turns and a cap never counts stale), a
  password change through `query_account_lock_live`,
  a delete through it too (`FOR NO KEY UPDATE`, its tombstone's strength)
  after its last-admin guard — an admin target's row is then
  already held among every admin's, a non-admin's is the first row the
  delete takes — then the guards again (§Last-admin guard), a
  `self_service_role_set` through `query_account_lock_live` too (refused on a
  removed account as the dead credential), a revoke through its revokee's
  row (`query_account_lock_for_revoke`), an offer, invite, assign or cell
  grant create through `query_account_lock_live_parties` (`FOR SHARE`, its
  parties' account rows in one statement, then their actors read under it)
  — `query_role_grant_offer_create` and `query_create_invite` take it
  themselves (a caller that locks an actor or grant row first takes the
  account row before it, `query_account_lock_live_many`),
  `invite_delete` on its caller's (`query_account_lock_live_many`), since a
  revoke of the caller's own `admin` grant holds that grant while it deletes the
  caller's invites,
  `role_grant_assign` takes it on its recipient and its caller, refusing
  either one removed, and `cell_grant_create` on an actor grantee's account,
  refusing a missing or removed actor — and an accept
  through both parties' rows, lower id first
  (`query_account_lock_for_offer_accept`). A purge first takes the advisory
  lock only purges take (`query_account_purge_advisory_lock`, holding no
  row): two purges' cascades cross at offers between their accounts that no
  row lock ahead of them covers, so purges take turns. Then an admin target's
  last-admin guard, then its own row `FOR UPDATE`
  (`query_account_lock_for_purge`), then the guards again (§Last-admin
  guard). An app's own verb that mints a token for a signed-in user calls
  `create_capped_api_token` (`auth/api_token_queries.ts`) too, not the lock and
  the insert by hand: under the lock it also re-reads the session, applies the
  token cap, queues the evicted tokens' closes, and writes the `token_create`
  audit row.
- **Provenance stamps carry no foreign key.** `role_grant.granted_by`,
  `revoked_by` and `source_offer_id`, `actor.updated_by` and `deleted_by`,
  `invite.created_by` and `claimed_by`,
  `role_grant_offer.resulting_role_grant_id`, `cell.created_by` and
  `updated_by`, and `cell_grant.granted_by` record who did a thing or what came
  of it, so they keep the id of an actor, account, offer or grant that is gone,
  as `audit_log`'s identity columns do. A purge's cascade therefore writes no
  other account's row through a stamp, and a write stamping an actor being
  purged takes no lock on that actor: neither waits on the other, and a
  `cell_create` whose caller is purged meanwhile commits (§Authorization, "What
  it does not cover"). With
  `ON DELETE SET NULL` on these columns, a write that stamped a purged actor
  — an admin revoking a grant they granted, an owner's first edit of their
  own cell — deadlocked with the purge, and a cell grant by a purged granter
  failed. The references a purge must follow keep theirs: every `actor_id`
  and `account_id`, and an offer's parties. `cell.created_by` is also the owner
  (§Authorization, "Who reaches a cell"), and an id is never given to another
  actor, so nobody comes to own a purged actor's cells.
  Two authorizations read the others: the self-service toggle's admin-revoke check
  (`query_account_global_role_revoke_stands`) reads `revoked_by` and
  `granted_by`, and treats a stamp whose actor is gone as not the account's, so
  a purged admin's revoke still sticks; and the pre-commit role snapshot
  reconfirm (`query_role_grant_lock_active`) counts a grant the acting actor
  revoked in its own transaction as standing.
- **Multi-row writes lock first, in id order.** Every multi-row delete of
  `auth_session` or `api_token` rows (the revoke-alls, the cap evictions,
  the expiry sweep), every transaction writing more than one pending offer row
  (an accept's claim, a delete, a purge, a revoke, a scope teardown, the
  expiry sweep), and a scope teardown's revoke of the grants at its scope
  locks those rows in one id-ordered statement first and,
  of those rows, writes only the ones it holds: a scope teardown supersedes
  only the offers it locked, and a purge revokes the account's credentials before its
  `DELETE`, so the cascade finds none to lock.
- **A grantor's authority is read under its account row.** An accept reads
  the grantor's current grants under the grantor's `FOR SHARE`, which every
  revoke of a grantor's grant and every removal of the grantor takes first —
  except a scope teardown, which ends the grants at its scope under the scope
  lock exclusive; an accept of an offer at that scope holds it shared, and the
  teardown supersedes every offer at its scope — and a revoke re-checks its revokee's offers under the `FOR NO KEY UPDATE` it
  took. The revoke-time re-check runs without the scope lock — the revoke
  already holds the offer rows, and a teardown takes the scope lock before
  them — and converges: a teardown in flight waits on those rows and then
  supersedes what the revoke left pending.
- **A cell's row before what hangs off it.** A cell write (every
  `cell_update`, a field or item write) gates the caller on edit on an
  unlocked read, so a refused caller takes no lock (were it to wait on a row
  another transaction holds, it would wait only when the row exists, a timing
  oracle on a hidden cell's existence), then takes the cell's row
  `FOR NO KEY UPDATE` (`query_cell_lock_for_write`), then reads the caller's
  level again as its own statement, so a grant change that committed during
  the wait refuses it (`lock_editable_cell`). Every later check reads the
  locked row and that level. A link write (`cell_field_set`,
  `cell_item_insert`) reads the caller's view of the far end after the lock,
  so a far end revoked, made private or deleted during the wait refuses the
  link; the far end itself is not locked, so a change to it that commits
  between that read and the link's commit lands after a link that answered.
  Closing that window would take the far end's row `FOR SHARE`, grant changes
  `FOR NO KEY UPDATE` so they conflict with it, and the two cells in id order,
  serializing every edit that links a popular target. A cell grant change
  (`cell_grant_create`, `cell_grant_revoke`) decides who may change the cell's
  grants on an unlocked read, so a caller without that authority takes no lock
  (a share locker doesn't queue behind a waiting write, so refused callers
  holding the row could starve its writes), then takes the row `FOR SHARE`
  (`query_cell_lock_for_grant`), after the grantee's account row on a create
  and before the grant row, and reads manage again under it: a write that read
  its level first commits before the change answers, and two grant changes
  share the row. `cell_delete` takes the scope lock exclusive, then the row
  `FOR NO KEY UPDATE`, then a cell-backed scope's teardown, since a cell write
  holds the row and then takes its role grants. The relation rows
  (`cell_field`, `cell_item`) come after their cell's row.
- **A request's grants are locked last.** The pre-commit role snapshot
  reconfirm (`query_role_grant_lock_active`) takes the snapshot's grant rows
  `FOR SHARE`, in one id-ordered statement, after every lock its handler
  took.

### Last-admin guard

The last-admin guards (`ERROR_CANNOT_DELETE_LAST_ADMIN` on `account_delete` /
`account_purge`, `ERROR_CANNOT_REVOKE_LAST_ADMIN` on `role_grant_revoke`) count
the active admins inside the removal's transaction in two statements: the first
locks every active admin's account row `FOR NO KEY UPDATE` in id order, the
second counts. Two concurrent removals targeting the last two active admins
serialize: the second waits for the first to commit, no longer counts the one
removed, and is refused. The count is a statement of its own because a revoke
writes the grant and not the account: the statement that waited would still
return the grant as it was before the wait. No web path grants admin back once
the last active admin is gone, so the guard holds as an invariant rather than a
recoverable foot-gun stop.

The account rows are enough because every write that can lower the count holds
its target's account row before the count it is judged by: a delete and a purge
through their own lock of the row, a revoke through
`query_account_lock_for_revoke`. The guard takes no actor or grant row, so an
admin's mutation, which holds rows of another admin's and then locks its own
grants at its commit, commits beside that admin's removal. A consumer's own path
that ends an `admin` grant, an actor or an account takes the account row first
too, then runs the count.

Whether a delete's or purge's target is an admin — what decides that the
count runs — is read unlocked. A removal holds no row of a non-admin target before its own, so an
accept making the target an admin can commit while the removal waits at that
row, and a revoke the new admin let pass can end every other admin. So a
delete or purge runs the guards again once it holds the target's row — a purge's
`query_account_lock_for_purge`, a delete's `query_account_lock_live`, both
taken after the first guard, never before it: taken first, an admin target's
row would sit ahead of the lower admins' rows the guard then locks, and two
deletes of two admins would deadlock. For a target that was an admin, the
second count re-locks only rows the first holds, unless an admin was made in
between — the target or another — whose row it then takes out of id order.
A deadlock error then rolls one of the two transactions back whole, removing
nothing: the removal, or the other transaction — which may be a removal that
would have committed, and answers 503 (`database unavailable`).

A revoke of a global `admin` grant reads whether its revokee is an active
admin under the revokee's account row (`query_account_lock_for_revoke`): read
unlocked, a tombstoned revokee would skip the guard, and an undelete
committing before the revoke's write would leave it the last admin with its
grant gone. So the count runs first, its value unused, locking the active
admins' account rows in id order; then the revoke takes the revokee's row, and the read
and a second count run under it. A revokee undeleted between the first count
and the row lock is taken out of id order, and a deadlock then rolls one of the
two transactions back, as above.

## Investigated and Ruled Out

- **CSRF** — covered by `SameSite=Strict`, JSON-only `POST`s, and Origin
  verification (see CSRF Protection). No additional tokens needed.
- **Session fixation** — sessions are server-generated via `crypto.getRandomValues`,
  never accepted from client input.
- **Session binding (IP/user-agent)** — not implemented. IP binding breaks mobile
  users whose IP changes on network switch. User-agent binding is easily spoofed
  and creates false-positive lockouts on browser updates. The real defenses are
  `HttpOnly`+`Secure`+`SameSite` (prevents exfiltration) and session limits (bounds
  blast radius of a stolen cookie).
- **Password complexity rules** — NIST 800-63B guidance: complexity requirements
  push users toward predictable patterns. Length-only validation is used
  (`PASSWORD_LENGTH_MIN`–`PASSWORD_LENGTH_MAX`).
- **Timing attacks on token validation** — bearer token and session validation
  resolve by an indexed database lookup of the blake3 hash. Recovering a 64-char
  hex hash from lookup timing, then reversing blake3, against 32 bytes of token entropy
  is not a practical attack. `timingSafeEqual` (from `node:crypto`) is used where
  it matters: daemon token validation and bootstrap token comparison. Cookie
  signature verification is constant-time too, but via a different primitive —
  WebCrypto `subtle.verify` HMAC-SHA256 (`keyring.ts`), whose comparison the
  spec requires be constant-time.
  Password-path timing defense is separate: `verify_dummy()` equalizes Argon2id
  timing across found/not-found login paths, and an additional 250ms ±25ms
  floor on login's 401 responses hides the other path differences, such as the
  DB lookup, unless the work outruns it. See Account Enumeration Prevention above.

## Known Limitations

What the Rust spine's network surfaces leave open, and when to revisit each, is
fuz's
[docs/deferred_security.md](https://github.com/fuzdev/fuz/blob/main/docs/deferred_security.md)
§Spine and network surfaces.

### Single-Process Architecture

The in-memory rate limiter and the live-connection registries are designed
for **single-process deployments**:

- Rate limit counters are not shared across processes. In a horizontally-scaled
  deployment, an attacker distributing requests across N instances can attempt
  N × max_attempts per window.
- Live connections are registered in the process that accepted them. A
  revocation closes the WebSockets and SSE streams of its own process only
  (`deps.connection_closer` and the audit listeners are both in-memory), and
  the per-account connection cap and per-session stream cap count per process.
  The expired-session sweep closes the same way: a second process keeps the
  connections it holds on a session this one swept, and its own pass finds
  the row already gone.
- A notification (an offer received, a grant revoked) reaches only the
  sockets of the process that sent it.
- Bootstrap availability and the daemon token's keeper are read at boot: a
  process started before another's bootstrap keeps advertising bootstrap on
  `/status` until it restarts or a bootstrap attempt on it with a valid token
  is refused by the database's lock (which closes its window), and resolves
  no keeper for its daemon token until it restarts.

A TS spine and a Rust spine serving one database are two processes: each
limitation above applies between them as between any two instances.
`describe_backend_both_live_tests` pins the socket, notification and
boot-time limits by test name (./testing.md §Both spines live), so a
cross-process channel that lifts one fails its test.

For multi-process deployments, rate limiters would need Redis or a shared DB table
(or, for IP-keyed limits, nginx `limit_req`, which every backend instance
shares; tightening each instance's windows limits the multiplier meanwhile);
revocation closes would need a cross-process channel (a shared pub/sub, or
`LISTEN`/`NOTIFY`).

### Rate Limiter Restart Behavior

In-memory rate limiter state resets on server restart. An attacker can resume
brute-forcing immediately after a restart without waiting for the previous
window to expire. Use nginx-level `limit_req` as a complementary defense —
nginx rate limit state persists across app restarts and provides IP-based
protection independent of the application.

### A Taken Username or Email in PostgreSQL's Log

A unique violation's detail quotes the value (`Key (username)=(…) already
exists.`), and PostgreSQL logs it at its default verbosity. So the inserts of an
account and of an invite are `ON CONFLICT DO NOTHING`, and no row back is the
refusal (`AccountTakenError`, `InviteDuplicateError`).

### PostgreSQL Error Code Detection

A constraint violation is told by its PostgreSQL error code, `23505`
(`unique_violation`) for one, rather than by string matching on error messages.
This is robust across PostgreSQL versions and locales. `http/db_routes.ts` detects
foreign key violations the same way, through `is_pg_foreign_key_violation`
(`db/pg_error.ts`), which is true for both `23503` (`foreign_key_violation`) and
`23001` (`restrict_violation`).
