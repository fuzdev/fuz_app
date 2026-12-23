---
'@fuzdev/fuz_app': patch
---

fix: `create_ws_test_harness`'s `on_request` answers a request started in `on_socket_open`, where the reply was dropped, and a reply that settles after the socket closed no longer rejects unhandled
