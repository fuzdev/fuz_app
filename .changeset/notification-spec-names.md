---
'@fuzdev/fuz_app': minor
---

feat: fuz_app's notification specs follow the `<method>_action_spec` naming every spec does

- `create_namespace_qualifier` names every spec `<method>_action_spec`, which fuz_app's own notification specs now are, so a codegen source row for them needs no hand-qualifying
- `auth/role_grant_offer_notifications.ts` exports `role_grant_offer_notification_action_specs`, the notification specs for a frontend registry or a codegen source row
- breaking: `room_member_joined_notification_spec`, `room_member_left_notification_spec`, `room_member_state_notification_spec`, `room_message_notification_spec`, `room_seat_lost_notification_spec`, and `room_watch_ended_notification_spec` (`actions/room_action_specs.ts`) are `room_member_joined_action_spec` and so on
- breaking: `role_grant_offer_received_notification_spec`, `role_grant_offer_retracted_notification_spec`, `role_grant_offer_accepted_notification_spec`, `role_grant_offer_declined_notification_spec`, `role_grant_offer_supersede_notification_spec`, and `role_grant_revoked_notification_spec` (`auth/role_grant_offer_notifications.ts`) are `role_grant_offer_received_action_spec` and so on
- breaking: `role_grant_offer_notification_specs`, the `EventSpec`s, is `role_grant_offer_notification_event_specs`, beside `audit_log_event_specs`, so it doesn't read as the action specs
