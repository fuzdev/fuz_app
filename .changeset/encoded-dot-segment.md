---
'@fuzdev/fuz_app': minor
---

feat: a cross-backend test backend declares `encoded_dot_segment` in `BackendCapabilities.runtime_refusals` where its runtime refuses an encoded dot segment itself, as `ts_default_capabilities` does for Node. A Node backend that writes its own list adds it, and a Bun backend's stays `['repeated_host']`
