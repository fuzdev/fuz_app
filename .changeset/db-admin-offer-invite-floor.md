---
'@fuzdev/fuz_app': patch
---

fix: `NON_DELETABLE_TABLES` adds `role_grant_offer` and `invite`, so the db-admin browser refuses a row delete there with 400 `table_not_deletable`; retract or delete through `role_grant_offer_retract` and `invite_delete`, which write their audit rows and notify the offer's recipient, and keep an accepted offer as the provenance of its grant
