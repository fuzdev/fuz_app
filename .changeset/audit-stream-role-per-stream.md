---
'@fuzdev/fuz_app': minor
---

break: a revoked role closes the SSE streams whose route was gated on it. An `SseRegistry` stream carries `required_roles`, closed by the new `close_by_role` and required by `subscribe_pending` (`[]` for none); `create_sse_connection_closer` takes only the registry, and the `role` of `audit_log_sse` and `create_audit_log_sse` and `AuditLogSse.required_role` are gone. Set the role on the route (`AuditLogRouteOptions.required_role`), and have your own role-gated SSE route pass `required_roles` when it subscribes
