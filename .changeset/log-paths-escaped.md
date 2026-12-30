---
'@fuzdev/fuz_app': patch
---

fix: escape what doesn't print in a request's path, an unknown method and a cancel's `request_id` in log lines; a path is logged decoded, so `%0A` in a URL could forge a line

- `escape_unprintable`, in the new `log_text.ts`, writes each such character as `\uXXXX`
