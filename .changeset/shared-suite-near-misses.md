---
'@fuzdev/fuz_app': minor
---

test: check more spine refusals in the shipped suites

- **breaking:** `describe_rpc_adversarial_cross_tests` requires `capabilities`; `describe_spine_cross_suites` passes them from the handle
- `generate_input_test_cases` sends `null` to every field that refuses it, UUID and pattern near-misses, a bad item in an array of such strings, and an undeclared `acting`; void RPC inputs get the undeclared-key cases; a backend that takes an explicit `null` for an absent optional field now fails
- `create_rpc_envelope_cases` sends each kind of non-object POST params, and over GET an empty `method`, an empty `id` and an unknown method
- `rpc_adversarial` sends the protocol methods over HTTP
- `ws_envelope` sends more malformed `cancel` frames, an unknown notification, and `cancel` as a request
- `generate_rpc_auth_conformance_cases` adds malformed and foreign `acting` rows
- `query_shape` checks the accepted spellings of empty params, `identity_parity` an unknown key on the password change, `transport_composition` that each refusal is JSON, and `request_target_conformance.json` an over-cap body on `/health` and unmatched paths
