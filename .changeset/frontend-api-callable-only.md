---
'@fuzdev/fuz_app': minor
---

fix: `generate_frontend_actions_api` leaves out specs only the backend initiates

- `actions/action_codegen.ts`: a spec with `initiator: 'backend'` (a pushed `remote_notification`, a server→client `request_response`) is no longer a `FrontendActionsApi` method, since the frontend receives it through `FrontendActionHandlers` and can't send it; `method_filter` narrows what's left
- breaking: a regenerated `FrontendActionsApi` drops its backend-only methods, so a call site naming one fails to typecheck (it failed at runtime before); a consumer filtering them by hand (`method_filter: (spec) => spec.initiator !== 'backend'`) can drop the filter
