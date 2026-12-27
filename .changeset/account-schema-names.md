---
'@fuzdev/fuz_app': minor
---

break: the schemas of the account actions are named for their method, as the other auth registries' are: `VerifyInput`, `SessionFindInput`, `SessionFindOutput`, `SessionRevokeInput`, `SessionRevokeOutput`, `SessionRevokeAllInput`, `SessionRevokeAllOutput`, `TokenCreateInput`, `TokenCreateOutput`, `TokenFindInput`, `TokenFindOutput`, `TokenRevokeInput` and `TokenRevokeOutput` each take an `Account` prefix, and `AdminSessionFindCursorSchema` and `InviteFindCursorSchema` are `AdminSessionFindCursor` and `InviteFindCursor`
