---
'@fuzdev/fuz_app': patch
---

fix: `SurfaceExplorer`'s event params column lists only an object schema's properties, never a schema's own keywords

- `surface_event_param_names` (`http/surface_query.ts`) reads an event's top-level param names, `[]` when its params schema isn't an object with `properties`; the column shows none for those
