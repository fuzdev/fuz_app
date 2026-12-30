# Identity Design

NOTE: AI-generated

Design rationale for the fuz identity system implemented in `auth/account_schema.ts`,
`auth/account_queries.ts`, and `auth/role_grant_queries.ts`. See ../CLAUDE.md for implementation
details, middleware ordering, and API surface. See ./security.md for security
properties, rate limiting, and known limitations.

## Three Primitives

```
Account  — who you are (authentication)
Actor    — what acts in the system (ownership, actions, audit)
Role grant — what you can do (revocable role assignment, optional expiry)
```

### Why account and actor are separate

Actors are the universal interface for everything that acts — humans, AI agents,
personas. Cell ownership, SAES actions, and audit trails all reference actor_id.
The account is just the auth boundary (credentials, sessions, password hashes).

An account may host one or more actors, for personas and AI agents. Bootstrap and
signup each create one. No production action creates another yet, though a
consumer can with `query_create_actor`. The
dispatcher's authorization phase resolves the acting actor per-request via the
optional `acting?: ActingActor` field on action / route inputs (omit on
single-actor accounts; supply on multi-actor).

### Why role_grants, not flags

The system uses role_grants instead of flags like `is_admin`. Every role is held through a
revocable role_grant with an optional expiry and a `granted_by` field tracking who granted it.

- No role_grant = no role (safe by default)
- Role grants are tangible UI objects users can see and manage
- `granted_by` names who granted a role, and is null when no actor did, as at bootstrap
- Time-bounded role_grants reduce blast radius of mistakes
- Revocation is explicit and auditable. No action revokes the keeper's `keeper` and
  `admin` grants, or the last admin's `admin`

## The Keep

The keep is the core no web credential reaches: `account_purge` and, as mounted by
default, the db-admin browser. The keeper role opens it, on a daemon token
(./security.md §Daemon Token).

**Key property: keeper role_grants come only from bootstrap**
(`grant_paths: ['bootstrap']`), which needs the filesystem token. Compromising
the web layer does not compromise the keep. Admin cannot escalate to keeper.
A keeper whose password is lost or stolen is recovered at the database
(./recovery.md).

This creates a clean trust boundary:

| Role        | Scope        | Granted how                                             | Controls                                              |
| ----------- | ------------ | ------------------------------------------------------- | ----------------------------------------------------- |
| **keeper**  | System-level | Bootstrap only (filesystem token)                       | `account_purge` and, by default, the db-admin browser |
| **admin**   | App-level    | Bootstrap, or web (by admin)                            | Users, role_grants, audit, config                     |
| App-defined | Per-app      | Web (by admin, a consumer `authorize`, or self-service) | App-specific (`teacher`, `approved`, etc.)            |

Roles are declared at server init via `create_role_registry()`, not stored
in a DB table; a `role` input is held to the `RoleName` grammar. Builtins
(`keeper`, `admin`) are fixed; consumers extend with app-defined roles at
server init — names of lowercase letters and underscores, no leading, trailing
or consecutive underscores, at most 64 characters (`RoleName`). Intentionally
coarse. Access to a cell is the cell layer's rule: a global admin, its owner,
its visibility, and grants to an actor or to a role. Other resources are the
app's to check.

## Bootstrap

First-user setup uses a one-shot filesystem token, not first-signup-wins.

```
1. Operator's setup step or deploy recipe writes secret_bootstrap_token to a local file
2. Operator enters token at /bootstrap
3. Server compares it with the file's token and hashes the password
4. In one transaction: takes the bootstrap lock; creates account + actor + keeper and
   admin role_grants (no expiry, granted_by=null); mints the session; writes the audit
   row; then deletes the token file, last before the commit
5. The endpoint is permanently inactive: a later attempt answers already_bootstrapped
```

This avoids the race condition where a network attacker creates the admin account
before the legitimate operator. The bootstrap role_grants have no expiry because
they're the root of trust: no web path grants keeper again.

A failure inside the transaction, before the deletion, rolls all of it back and
leaves the token in place. The other failure cases are in ./security.md §Bootstrap.

## Three Auth Transports

Browser, CLI/API, and the test harness's keeper channel use different
credentials by design:

- **Cookie sessions** — for browsers (same-origin, HttpOnly, SameSite=Strict).
  Max privilege: admin.
- **Bearer tokens** — for CLI/API (`secret_fuz_token_` prefix, blake3-hashed
  server-side). Max privilege: admin.
- **Daemon token** — the keeper's loopback credential (`X-Daemon-Token`). Max
  privilege: keeper. No production assembly mints one; it serves the
  cross-process test harness (./security.md §Daemon Token).

**Bearer and daemon tokens are discarded when `Origin` or `Referer` is
present**, so a token held by browser-side code authenticates no request the
browser marks (defense in depth: a same-origin `GET` can carry neither), while
bearer tokens from external non-browser traffic are accepted:
./security.md §CSRF Protection ("Browser/CLI split") and
§External Bearer Auth Is Enabled.

**The daemon token is the only path to keeper.** Session cookies and API tokens
have a privilege ceiling of admin even if the account holds a keeper role_grant. Both
the REST guard composition (`require_credential_types(['daemon_token'])` +
`require_role(['keeper'])`, wired by `fuz_auth_guard_resolver`) and the RPC
dispatcher's post-authorization auth gate (`check_action_auth_post_authorization`,
JSON-RPC endpoints) check the credential type (must be daemon token) and an
active keeper role_grant.

**Cookies are the only path to credential-minting / lockout / privilege-pivot
operations.** The same `credential_types` axis runs the other way:
credential-minting, lockout and privilege-pivot operations take
`credential_types: ['session']`, so API-token and daemon-token callers are
refused. The endpoint list and each one's threat are in ./security.md
§Credential-channel gating.

Sessions reference accounts, not actors. Authentication middleware sets only
account-grain identity (one `ResolvedAuth`, `get_resolved_auth`, whose account
is `AccountRow` — `{id, username}`, no hash or audit columns); the acting
actor is resolved by the route-spec wrapper / RPC dispatcher's authorization
phase against the request's `acting` value (or transparently when the account
has a single actor). Account-grain operations (logout, password change,
account verify) skip resolution and run with `RequestContext.actor: null`.

## Key Decisions

The choices that most affect consumers:

1. **Table name `account`**, not `users` — matches the identity model
2. **Sessions reference accounts** — actor resolved per-request by the
   dispatcher's authorization phase (not auth middleware); multi-actor accounts
   pass `acting?: ActingActor` to pick a persona, single-actor resolves transparently
3. **Role grants target actors** — not accounts. All ownership and authorization
   goes through actors
4. **Role grants can be resource-scoped** — `role_grant.scope_id` (nullable)
   attaches a grant to a specific resource (classroom, team, workspace),
   paired with `role_grant.scope_kind` (also nullable) tagging the
   polymorphic id with a machine-readable kind. Both null = global,
   both non-null = scoped, mismatch rejected by the
   `role_grant_scope_kind_paired` CHECK at the DB layer. Consumers declare
   their kinds via `create_scope_kind_registry(...)` (open string
   registry). Authorization reads stay uniform regardless of path —
   request-actor checks go through the in-memory
   `has_scoped_role` / `has_any_scoped_role` helpers on the
   `RequestContext` snapshot (scope-only: the grant verbs have already
   refused a scope kind the role doesn't list); arbitrary-actor checks read
   `query_role_grant_find_active_for_actor(actor)`
5. **Username immutable, case-insensitive unique** — username is identity (logs, URLs,
   mental models). Stored lowercase, the form `Username` canonicalizes every
   new name to, held there by the `account_username_lowercase` CHECK, and a
   `LOWER()` unique index prevents case-variant duplicates. An actor's `name`
   starts as the username, and nothing renames one yet
6. **Password hashing: Argon2id** with OWASP-recommended parameters
7. **Token/session hashing: blake3** — fast, tokens are high-entropy

## Direct grant vs offer flow

Every role_grant is written by one query, `query_create_role_grant`. The
paths to it differ in who consented, and so in how recipients learn they
have a new role: the write follows the recipient's own act directly, the
recipient accepts an offer, or an admin assigns the role.

### Direct grant

`query_create_role_grant` writes a role_grant row immediately. The recipient
receives no prompt; the role is active the moment the transaction
commits. The query asks nobody, so its caller answers for the consent.
What makes a call legitimate is one of:

- **The recipient's own act** — toggling a role with `self_service_role_set`, or
  in an app's own verbs redeeming an invite link or creating the scope. The act
  is the consent, so an offer would ask twice. (An accepted offer is written by
  the same query: §Offer flow.)
- **An admin's assign** — `role_grant_assign`, for a capability rather than a
  membership.
- **Keeper bootstrap** — the first account created through
  `bootstrap_account` grants itself keeper + admin with `granted_by = null`
  (root of trust).
- **Dev seeding and test fixtures** — role_grants that represent "already
  accepted" state.

A verb that brings someone into a scope they did nothing to join, and isn't an
admin's assign, goes through an offer. Changing the role of someone already in
it is the app's own rule.

### Offer flow

`role_grant_offer` is the consentful path. The grantor issues an offer
(`role_grant_offer_create`), the recipient sees it in their inbox
(`role_grant_offer_find` / `RoleGrantOfferInbox`), and a role_grant only exists
after `role_grant_offer_accept` runs atomically: one transaction inserts
the role_grant, stamps the offer with `resulting_role_grant_id`, supersedes
any sibling pending offers for the same `(account, role, scope)`, and
emits the audit events. Until the offer expires the recipient can decline
it (`role_grant_offer_decline`; an actor-targeted offer only as its target
actor, as with accept), or let it expire — by default 30 days
(`ROLE_GRANT_OFFER_DEFAULT_TTL_MS`).

An offer is the path wherever the recipient would be surprised
to acquire a role without having agreed to it. Rule of thumb: if someone
else confers a role that models membership, collaboration, or social
attachment, it's an offer; if an admin unilaterally confers a capability,
it's an assign.

| Path             | How                                | Consent model                 | Typical use                                                     |
| ---------------- | ---------------------------------- | ----------------------------- | --------------------------------------------------------------- |
| Direct grant     | `query_create_role_grant`          | The recipient's own act       | a self-service toggle, an invite link, a new scope's creator    |
| Offer            | `role_grant_offer_create` + accept | Recipient accepts or declines | role_grants the recipient should opt into, classroom membership |
| Immediate assign | `role_grant_assign`                | None — admin confers directly | unlocking a capability for a known account ("you may now post") |

`role_grant_assign` requires a global admin. `role_grant_offer_create` requires
one by default; a consumer `authorize` may admit other holders for app roles,
never for a builtin. Both run the admin-grantability gate first (the role's
`RoleSpec.grant_paths` must include `'admin'`). The opt-in
`self_service_role_set` lets a caller grant itself an eligible app role.
**Keeper has no web path** (internal `query_create_role_grant` at bootstrap). The
admin UI drives `role_grant_offer_create` via RPC (there is no REST
grant/revoke route); the recipient's UI gets a
`role_grant_offer_received` WS notification, the admin sees a "pending —
awaiting acceptance" state until the recipient responds. For a capability
_unlock_ the admin reaches for `role_grant_assign` instead — same admin gate
and idempotent `query_create_role_grant` write, no offer for the grantee to
accept (no WS notification; the grantee picks the capability up on its next
authenticated request). Admin revoke
runs through the `role_grant_revoke` RPC action, which also supersedes the
pending offers for the same `(account, role, scope)`, and any pending offer the
revokee's actor made whose accept would now be refused
(./security.md §Granting roles: offers and assigns). An app-level
social role that someone else confers (adding an account to a classroom or a
workspace) goes through the offer flow; one the recipient takes by their own
act, such as redeeming an invite link, is written directly.

`role_grant.source_offer_id` preserves provenance: direct-grant rows have
`source_offer_id IS NULL`, offer-accepted rows point back at the offer
that produced them. It is a provenance stamp, like `granted_by` and
`revoked_by`, with no foreign key: a purge that deletes the offer, or the
actor a stamp names, leaves the id as written. The offer's
`resulting_role_grant_id` is one too. Authorization reads (the
in-memory `has_*` helpers on `RequestContext`, and the SQL
`query_role_grant_find_active_for_actor` for arbitrary-actor checks) do not
discriminate between the paths — a role_grant is a role_grant. The offer
table stores the "how we got here" story; the role_grant table stores the
live capability.

Every offer lifecycle event emits an audit event
(`role_grant_offer_create` / `_accept` / `_decline` / `_retract` /
`_expire` / `_supersede`). Accept emits two — one for the offer, one
for the resulting role_grant (`role_grant_create`) — so the audit log captures
both the consent transition and the capability transition. The
consumer-facing UI state (`RoleGrantOffersState`) stays live by
subscribing to the offer-lifecycle WebSocket notifications
(`role_grant_offer_received` / `_accepted` / `_declined` / `_retracted` /
`_supersede`, plus `role_grant_revoked`).

## Role grant history

`AdminRoleGrantHistory.svelte` lists the newest `role_grant_create` and
`role_grant_revoke` audit events, across all accounts. A refused attempt that
wrote one is listed too, with nothing to mark it as refused. It's an
admin-facing component — typically mounted on an admin page alongside
`AdminAccounts.svelte`. The data comes from the `audit_log_role_grant_history`
RPC action (admin-only — there is no REST equivalent). The component consumes
`audit_log_rpc_context` to reach the adapter — see ./usage.md §Admin UI for the
provisioner shape.

It shows the role and its scope, if any, who acted, the target, and the time of
each event. For an accepted offer, who acted is the recipient.

## Consumer Patterns

Typical consumer usage of the identity system:

- **Full-stack web app** — bootstrap, keeper/admin roles, API tokens, admin routes, request context
- **Local daemon** — PGlite, bootstrap, session cookies, API tokens. See ./local-daemon.md
- **Action-oriented app** — action specs, served over JSON-RPC and WebSocket
