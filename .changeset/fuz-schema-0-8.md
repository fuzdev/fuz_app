---
"@fuzdev/fuz_app": minor
---

break: peer on `@fuzdev/fuz_schema` `>=0.8.0` (with `@fuzdev/fuz_util` `>=0.88.0` and `@fuzdev/fuz_css` `>=0.86.0`, the first that read it), taking up its renames (`literals`, `tagged_union`, `resolve_schema_meta`, `collect_schema_meta`, `SchemaEntriesInput`)

- breaking: a `WireIssue`'s `kind` names the renamed checks, `literals` for `one_of` and `tagged_union` for `variant`, so a client switching on the old kinds switches on the new ones
- breaking: `action_codegen`'s generated method enums are `literals(...)`, imported from `@fuzdev/fuz_schema/schema.ts`; a consumer's next `gro gen` rewrites its generated files
- the testing generators (`schema_generators.ts`, `adversarial_input_cases.ts`) report and switch on the new kinds
