# Recovering the keeper's account

NOTE: AI-generated

What to do when the keeper's password is lost, or someone else has it. For
whoever runs a server built on fuz_app or on its Rust twin, the spine crates in
[fuz](https://github.com/fuzdev/fuz), with PostgreSQL.

The keeper is the account that bootstrap made. No page or action of the app
resets its password without the current one, and no other admin can delete it or
take away its `admin` role (./security.md §Removing accounts and admins). So
someone who has the password can change it, lock you out, and remove every other
admin. What you have and they don't is the machine.

These steps set a new password, end the account's sessions and API tokens, and
record it in the audit log. You need a shell on the machine and the database
role the server uses. The server is down from step 2 to step 5.

In the commands, the service, its system user, its database role and its
database are all called `myapp`: put your own names in, and your service
manager's commands if it isn't systemd. If PostgreSQL is on another host, or its
role isn't the service's user, use `psql -X -h <host> -U <role> -d <database>`
in place of `sudo -u myapp psql -X -d myapp`, and give `pg_dump` the same
options. If they ask for a password, it is the one in the server's
`DATABASE_URL`.

## 1. Make the new password's hash

The server only accepts a hash made its own way, so have it make one: create a
spare account with the new password, and copy its hash in step 3. If the app has
no signup page, do [this](#an-app-with-no-signup-page) instead.

If signup is closed, let the spare account in:

```sh
sudo -u myapp psql -X -d myapp -c "INSERT INTO invite (username) VALUES ('spare')"
```

Then sign up in the app as `spare`, with the new password. If the name is taken,
pick another and use it below too. **The account must be one you just made**:
step 3 gives the keeper whatever password it has, then deletes it.

## 2. Stop the server and back up

```sh
sudo systemctl stop myapp
(umask 077; sudo -u myapp pg_dump -Fc -d myapp > myapp_before_recovery.dump)
```

Don't skip the stop. A WebSocket or event stream is checked when it opens and
not again, so on a running server one that is already open keeps the keeper's
full power after its session is deleted.

The backup is the way back if a later step goes wrong. It holds every password
hash, and the sessions and tokens you are about to end: delete it once you're
done.

## 3. Set the password

Save this as `recover_keeper.sql`:

```sql
\set ON_ERROR_STOP on
BEGIN;

SELECT count(*) > 0 AS others_connected
FROM pg_stat_activity
WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
\gset
\if :others_connected
  \echo Nothing was changed: something else is connected to the database. Is the server stopped?
  \quit
\endif

SELECT account.id AS keeper_id, account.username AS keeper_username
FROM role_grant
JOIN actor ON actor.id = role_grant.actor_id
JOIN account ON account.id = actor.account_id
WHERE role_grant.role = 'keeper' AND role_grant.revoked_at IS NULL
\gset
\echo the keeper is :keeper_username

-- the spare account: made in the last hour, not the keeper's own, and never an admin
SELECT id AS spare_id, password_hash AS new_hash
FROM account
WHERE username = lower(:'spare') AND id <> :'keeper_id'
  AND created_at > now() - interval '1 hour'
  AND NOT EXISTS (
    SELECT 1
    FROM role_grant
    JOIN actor ON actor.id = role_grant.actor_id
    WHERE actor.account_id = account.id AND role_grant.role = 'admin'
  )
\gset

UPDATE account SET password_hash = :'new_hash', updated_at = now() WHERE id = :'keeper_id';

WITH
  sessions AS (DELETE FROM auth_session WHERE account_id = :'keeper_id' RETURNING 1),
  tokens AS (DELETE FROM api_token WHERE account_id = :'keeper_id' RETURNING 1)
INSERT INTO audit_log (event_type, target_account_id, metadata)
SELECT 'password_change', :'keeper_id', jsonb_build_object(
  'sessions_revoked', (SELECT count(*) FROM sessions),
  'tokens_revoked', (SELECT count(*) FROM tokens)
);

DELETE FROM account WHERE id = :'spare_id';

COMMIT;
```

Run it, with the spare account's name after `spare=`, not the keeper's:

```sh
sudo -u myapp psql -X -v spare=spare -d myapp < recover_keeper.sql
```

It prints the keeper's username and ends with `COMMIT`. If it ends any other
way, nothing has changed. `no rows returned for \gset` after the keeper's name
means that `spare` isn't an account made in the last hour: check the name, or
start the server and make another. The audit row names the keeper as its target
and nobody as its author.

## 4. See what was done with the account

If the password was only forgotten, go to step 5. Otherwise save this as
`review_keeper.sql`:

```sql
-- the admins, and who made them one
SELECT account.username, role_grant.created_at, granter.name AS granted_by
FROM role_grant
JOIN actor ON actor.id = role_grant.actor_id
JOIN account ON account.id = actor.account_id
LEFT JOIN actor AS granter ON granter.id = role_grant.granted_by
WHERE role_grant.role = 'admin' AND role_grant.scope_id IS NULL
  AND role_grant.revoked_at IS NULL
ORDER BY role_grant.created_at;

-- the ways in that are open: signup, invites, and roles offered
SELECT open_signup FROM app_settings;
SELECT username, email, created_at FROM invite WHERE claimed_at IS NULL;
SELECT account.username, role_grant_offer.role, role_grant_offer.created_at
FROM role_grant_offer
JOIN account ON account.id = role_grant_offer.to_account_id
WHERE accepted_at IS NULL AND declined_at IS NULL AND retracted_at IS NULL
  AND superseded_at IS NULL AND expires_at > now();

-- what each account that is or was an admin did, newest first
SELECT audit_log.created_at, account.username, event_type, ip, target.username AS target, metadata
FROM audit_log
JOIN account ON account.id = audit_log.account_id
LEFT JOIN account AS target ON target.id = audit_log.target_account_id
WHERE audit_log.outcome = 'success' AND account.id IN (
  SELECT actor.account_id
  FROM actor
  JOIN role_grant ON role_grant.actor_id = actor.id
  WHERE role_grant.role = 'admin' AND role_grant.scope_id IS NULL
)
ORDER BY audit_log.seq DESC;
```

Keep what it prints, since the next script changes the list of admins:

```sh
sudo -u myapp psql -X -d myapp < review_keeper.sql > keeper_review.txt
```

Then take `admin` from every account but the keeper, before the server starts.
An admin that the thief made can't remove the keeper, but can end its sessions
as fast as you sign in. Save this as `take_admins.sql`:

```sql
\set ON_ERROR_STOP on
BEGIN;

SELECT actor.account_id AS keeper_id
FROM role_grant
JOIN actor ON actor.id = role_grant.actor_id
WHERE role_grant.role = 'keeper' AND role_grant.revoked_at IS NULL
\gset

WITH taken AS (
  UPDATE role_grant SET revoked_at = now()
  FROM actor
  WHERE actor.id = role_grant.actor_id AND actor.account_id <> :'keeper_id'
    AND role_grant.role = 'admin' AND role_grant.scope_id IS NULL
    AND role_grant.revoked_at IS NULL
  RETURNING role_grant.id, role_grant.actor_id, actor.account_id
)
INSERT INTO audit_log (event_type, target_account_id, target_actor_id, metadata)
SELECT 'role_grant_revoke', account_id, actor_id, jsonb_build_object(
  'role', 'admin', 'role_grant_id', id, 'scope_kind', NULL, 'scope_id', NULL
)
FROM taken;

-- an offer of `admin` that nobody has accepted yet
WITH retracted AS (
  UPDATE role_grant_offer SET retracted_at = now()
  WHERE role = 'admin' AND accepted_at IS NULL AND declined_at IS NULL
    AND retracted_at IS NULL AND superseded_at IS NULL
  RETURNING id, to_account_id, to_actor_id
)
INSERT INTO audit_log (event_type, target_account_id, target_actor_id, metadata)
SELECT 'role_grant_offer_retract', to_account_id, to_actor_id, jsonb_build_object(
  'offer_id', id, 'role', 'admin', 'scope_id', NULL
)
FROM retracted;

UPDATE app_settings SET open_signup = false, updated_at = now() WHERE open_signup;

COMMIT;
```

```sh
sudo -u myapp psql -X -d myapp < take_admins.sql
```

It closes signup too. Open it again in step 5 if it was yours.

## 5. Start the server and undo the rest

```sh
sudo systemctl start myapp
```

Sign in with the new password. If it answers that there were too many attempts,
someone is guessing at the account: restart the server, which clears the count,
and sign in at once.

Then, with `keeper_review.txt` beside you, in the app's admin pages: delete the
accounts and invites that the thief made, retract the roles they offered,
restore the accounts they deleted, and give `admin` back to the people who
should have it. Do this in the app and not in SQL, so that each change is logged
and closes the connections it should.

Some of what an admin can do is the app's own, such as shares and invite links.
Look for it in the review, and in the app, which may not log all of it. If the
app runs commands on the machine, a new password isn't enough: treat the machine
as compromised.

Last, delete the backup, the review and the scripts.

## An app with no signup page

Bootstrap a second, empty database with the new password, and copy the hash from
there. Do step 2 first. Then make the database:

```sh
sudo -u postgres createdb -O myapp myapp_spare
```

Run the server on it by hand, as its own user and with its usual environment,
except for two variables: `DATABASE_URL`, which names `myapp_spare`, and
`FUZ_BOOTSTRAP_TOKEN_PATH`, which names a new file that holds a token of at
least 32 characters. If the app keeps files on disk, give it an empty directory
for those too. Bootstrap it in the browser with the new password, stop it, and
read the hash:

```sh
sudo -u myapp psql -X -At -d myapp_spare -c 'SELECT password_hash FROM account'
```

In step 3's script, put this line in place of the `SELECT` under "the spare
account", its `\gset` included, and leave out `DELETE FROM account`:

```
\set new_hash '<the hash>'
```

Afterwards, delete the token file and drop the database with `sudo -u postgres
dropdb myapp_spare`.
