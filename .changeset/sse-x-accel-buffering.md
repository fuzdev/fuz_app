---
'@fuzdev/fuz_app': patch
---

feat: every SSE response answers `X-Accel-Buffering: no` (`SSE_RESPONSE_HEADERS`), so an nginx in front passes events on unbuffered with no stream-specific location; `SseTransport` exposes the response `headers`, and the cross-process `sse_round_trip` suite asserts the header on every backend
