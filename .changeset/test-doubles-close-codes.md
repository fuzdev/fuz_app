---
'@fuzdev/fuz_app': patch
---

fix: the test doubles match what they stand in for, and `FrontendWebsocketClient.disconnect` refuses a close code with a `RangeError`

- the mock runtime's recursive `remove` clears every entry under the path — file modes and link counts as well as files, bytes, and directories
- `MockWebSocket.close` converts its code as a browser does (WebIDL's `[Clamp] unsigned short`: `NaN` is 0, clamped to 0–65535, rounded ties-to-even), records the converted code, and refuses it when that is neither 1000 nor in 3000–4999
- `FrontendWebsocketClient.disconnect` throws a `RangeError`, still an `Error`, for a close code other than 1000 or an integer in 3000–4999
