---
'@fuzdev/fuz_app': patch
---

fix: read a response's `Content-Type` in any case in `is_json_response`, so the dev checks and test helpers don't take `Application/JSON` for non-JSON
