---
'@fuzdev/fuz_app': patch
---

fix: `RtcPeer` sets `ice_connection_state` to `closed` on `close`, leaves a slot's `remote_tracks` entry `null` when the offer's media section is of another kind, and doesn't send the empty candidate that ends an ICE generation
