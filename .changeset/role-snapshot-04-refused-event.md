---
'@fuzdev/fuz_app': minor
---

feat: a role snapshot refusal is audited as `role_snapshot_refused`

- a refusal of the pre-commit role snapshot reconfirm (403 `role_revoked`) writes one `role_snapshot_refused` audit row on the pool — `outcome: failure`, the acting actor and its account, the client IP, and metadata `{surface: 'action' | 'route', name, revoked_grant_ids}` (the action method, or the route as `<METHOD> <path pattern>`); the refused request's own success rows roll back with its writes
- new builtin audit event type `role_snapshot_refused` (`AUDIT_EVENT_TYPES`, its metadata schema, revocation scope `none`)
- new `http/role_snapshot_refusal.ts` (`mark_role_snapshot_refusal`, `read_role_snapshot_refusal`, `RoleSnapshotRefusal`, `RoleSnapshotRefusalRecorder`) and `auth/role_snapshot_refused.ts` (`create_role_snapshot_refusal_recorder`); `create_app_server` hands the recorder to every dispatcher it mounts, and a hand mount passes `record_role_snapshot_refusal` (`create_role_snapshot_refusal_recorder(audit)`, or `null` for none)
- breaking: `record_role_snapshot_refusal` is required on `PerformActionDeps`, `CreateRpcEndpointOptions`, `RegisterActionWsOptions` and `ApplyRouteSpecsOptions`
