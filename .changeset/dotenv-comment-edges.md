---
'@fuzdev/fuz_app': patch
---

fix: `update_env_content` keeps the comment after a single-quoted value that ends in a backslash, and a line separator inside a comment no longer cuts the comment there or leaves the quotes on the value `parse_dotenv` reads; when other text follows a value's closing quote, no part of the old value is kept as a comment
