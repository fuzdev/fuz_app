---
'@fuzdev/fuz_app': minor
---

break: fuz_app's English is data, `FUZ_APP_TEXT_SET`, a fuz_util text set, and `FuzAppTexts` is derived from it (`Texts<typeof FUZ_APP_TEXT_SET>` plus the `relative_time` formatter); `FUZ_APP_TEXTS_EN` reads the set in English. An app adds its languages with `extend_texts(FUZ_APP_TEXT_SET, translations)` from fuz_util's `create_text_definers` (every key, `null` for none yet) instead of writing every text as its own function. `AdminOverview` imports `split_text` from `@fuzdev/fuz_util/texts.ts`. A `{count}` now takes the locale's digit grouping. Needs `@fuzdev/fuz_util` 0.86.0 and `@fuzdev/fuz_ui` 0.237.0 (peers `>=0.86.0`, `>=0.237.0`).
