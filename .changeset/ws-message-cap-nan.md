---
'@fuzdev/fuz_app': patch
---

fix: `register_action_ws` and a `ws_endpoints` entry refuse a `max_message_bytes` that is not a safe integer 0 or more, where `NaN` turned the message cap off
