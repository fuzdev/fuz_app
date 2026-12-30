---
'@fuzdev/fuz_app': minor
---

break: the fact routes serve a fact stored as a script, WebAssembly or a style sheet as `text/plain`, so no page can load an uploaded file with a `<script src>` or a `<link rel="stylesheet">`. That is every JavaScript MIME type, `application/wasm` and `text/css`, whatever the case or the text after it. An app that serves its own scripts or styles as facts has to serve them another way
