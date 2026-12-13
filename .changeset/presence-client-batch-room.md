---
'@fuzdev/fuz_app': patch
---

fix: `PresenceClient` sizes each watch and hold batch to the room left under the connection's bound, so a page wanting more sets than the bound watches and holds the earliest-made ones up to it, and the rest are denied with the limit's refusal (`presence_watch_limit`, `presence_hold_limit` in `watch_error` and `hold_error`) without a request; before, the batch past the bound was refused whole, leaving only the sets sent ahead of it

- `PresenceClientOptions.max_watches_per_connection` and `max_holds_per_connection` tell the client the server's bounds, `DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION` and `DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION` by default; a consumer whose server sets other bounds passes them
- the `presence_ws` cross suite holds a `PresenceClient` wanting more sets than the bounds to no refused batch on either spine
