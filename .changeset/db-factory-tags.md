---
'@fuzdev/fuz_app': minor
---

feat: tag a test database factory's suites with vitest tags

- `DbFactory` takes an optional `tags` (vitest's `TestOptions['tags']`), and `create_describe_db` and `describe_sse_route_tests` pass it as each of the factory's describe blocks' options, so every test built on the factory carries the tags and a run can select or drop one driver's suites with `--tags-filter`
- a factory without `tags` builds the same suites as before; a tag must be declared in the vitest config's `test.tags`, since under `strictTags` (vitest's default) an undeclared one fails the test file at collection
