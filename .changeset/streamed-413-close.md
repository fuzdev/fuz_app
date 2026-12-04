---
'@fuzdev/fuz_app': patch
---

fix: the body limit's streamed `413` carries `Connection: close`, as its header refusals do

- a body with no declared length (or one beside `Transfer-Encoding`) refused once past the cap answered without the close, so `@hono/node-server` drained the rest of the body and kept the connection alive when it arrived within the adapter's drain bound, and closed it only once that bound ran out otherwise
