---
'@fuzdev/fuz_app': minor
---

break: `describe_spine_cross_suites` requires `id_seeders` and `id_seeding_skips` and runs the seeded-foreign id runner (`testing/cross_backend/id_seeding.ts`): each masked id field must answer a real row the caller can't reach exactly as it answers a nil id; the spine's seeders (`SPINE_ID_SEEDERS`) are inherited, and the `actor_search` reach suite reads its scopes from a backend's own `actor_search` seeder's world
