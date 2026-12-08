---
'@fuzdev/fuz_app': minor
---

feat: `admit_credential_types`, the credential types `room_join` and `room_watch` take

- breaking: `create_room_actions(deps, options)` and `to_room_action_specs(options)` take their options as required, and `admit_credential_types` is required in them: `null` for any credential, as before; a consumer now names its choice
- `actions/room_action_specs.ts`: `RoomActionSpecsOptions.admit_credential_types` (`ReadonlyArray<BuiltinCredentialType> | null`) narrows the two verbs that admit to the credential types named (`['session']` for rooms a leaked API token must not hear or see into); leave, send, state set, and unwatch take any credential, as they act only on what the connection's own join or watch granted. `to_room_action_specs(options)` is the room verbs' specs as mounted, and `to_room_admit_action_spec(spec, options)` gates one spec
- `actions/room_actions.ts`: `RoomActionsOptions` takes `admit_credential_types`, building join and watch over the gated specs. The Rust spine's required `fuz_actions::room::RoomSpecSetOptions::admit_credentials` (a `CredentialGate`) is its twin
