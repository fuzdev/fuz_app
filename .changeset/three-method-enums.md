---
'@fuzdev/fuz_app': minor
---

break: `generate_action_method_enums` emits only `ActionMethod`, `RemoteNotificationActionMethod` and `LocalCallActionMethod`; its `emit` option and the `ActionMethodEnumKind` type are gone, and so are the generated `RequestResponseActionMethod`, `FrontendActionMethod`, `BackendActionMethod`, `FrontendRequestResponseMethod`, `BackendRequestResponseMethod` and `BroadcastActionMethod`. To migrate, call it once, without `emit`, keeping `include_protocol_actions` if the call that emitted `ActionMethod` set it: a second call emits the same enums again
