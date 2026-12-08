---
'@fuzdev/fuz_app': minor
---

feat: ICE servers for room joins, with a TURN REST credential per seat

- `actions/room_ice.ts`: `create_ice_join_extra(env)` is a `join_extra` answering `{ice_servers}`, an `RTCIceServer` list, at each join: the STUN URLs in one entry, the TURN URLs in one with a credential minted for the seat (coturn's `use-auth-secret` scheme, `turn_credential`: username `<expiry>:<member_id>`, credential `base64(HMAC-SHA1(secret, username))`)
- the env: `IceEnvVars` declares `FUZ_ICE_URLS` (comma-separated `stun:`/`turn:`/`turns:` URLs, refusing any `RTCPeerConnection` would throw on; unset lists none), `SECRET_FUZ_TURN_SECRET` (at least `TURN_SECRET_MIN_BYTES` bytes, required with a TURN URL and refused without one), and `FUZ_TURN_TTL_SECONDS` (default 12 h, `TURN_TTL_SECONDS_MIN` to `TURN_TTL_SECONDS_MAX`); `parse_ice_env` validates them, each refusal naming the var. The secret is a `TurnSecret`, which logs and serializes redacted. `ice_servers` and the hook throw on a clock reading that isn't whole Unix seconds. The Rust spine's `fuz_actions::room::IceEnv` reads the same vars by the same rules
- breaking: `RoomJoinExtraInput` drops `auth`; a `join_extra` gets the seat (`room_id`, `member_id`) only
- the reference spines' room joins answer a test ICE env (`testing/cross_backend/test_room_ice.ts`), and the `rooms_ws` cross suite pins the join's `extra` on both, the TURN credential checked against `turn_credential`
