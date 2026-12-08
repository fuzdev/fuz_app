---
'@fuzdev/fuz_app': minor
---

feat: `admit_credential_types`, the credential types `room_join` and `room_watch` take

- `actions/room_action_specs.ts`: `RoomActionSpecsOptions.admit_credential_types` narrows the two verbs that admit to the credential types named (`['session']` for rooms a leaked API token must not hear or see into); leave, send, state set, and unwatch take any credential, as they act only on what the connection's own join or watch granted. `to_room_action_specs(options)` is the room verbs' specs as mounted, and `to_room_admit_action_spec(spec, options)` gates one spec
- `actions/room_actions.ts`: `RoomActionsOptions` takes `admit_credential_types`, building join and watch over the gated specs. The Rust spine's `fuz_actions::room::build_room_spec_set_admitting` (a `CredentialGate`) is its twin
