---
'@fuzdev/fuz_app': minor
---

fix: the RPC client's error phases, and what an invalid handler output says

- a `receive_response` handler that throws now runs the `receive_error` handler, as a `send_request` throw already ran `send_error`
- a handler output that doesn't match `spec.output` is an `internal_error` (was `validation_error`), and its `data` no longer carries `output`; answering a remote caller, the mismatch is described only in development, and logged in production
- a `send_error` handler that throws while answering a remote caller no longer sends its raw message in production; that and any other redacted throw is logged
- `create_throwing_api` leaves a sync `local_call` method synchronous: its value is returned as it is, never a promise and never unwrapped as a `Result`, and its throw is synchronous too
- an async `local_call` whose `signal` is already aborted answers `request_cancelled` (was `internal_error`)

break: remove `create_action_event_from_json` and `ActionEvent.update_progress`

- construct with `new ActionEvent(environment, spec, json)`, the spec from `environment.lookup_action_spec(json.method)`, throwing when that is `undefined`; set `progress` with `event.set_data({ ...event.data, progress } as ActionEventDataUnion)`
