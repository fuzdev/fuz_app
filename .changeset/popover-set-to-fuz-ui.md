---
'@fuzdev/fuz_app': minor
---

break: `ui/popover.svelte.ts`, `ui/position_helpers.ts`, `ui/PopoverButton.svelte`, and `ui/ConfirmButton.svelte` move to fuz_ui, with their `confirm` and `confirm_action` texts; requires `@fuzdev/fuz_ui` 0.240.0 and `@fuzdev/fuz_css` 0.84.0. `AdminInvites`' create button, `RoleGrantOfferInbox`'s accept and decline, the auth forms' buttons and `RoleGrantOfferForm`'s send are now `aria-disabled` (focusable) while their own request runs, not natively disabled. To migrate: import the four from `@fuzdev/fuz_ui/…`; an app translating fuz_app's texts moves `confirm` and `confirm_action` into its `FUZ_UI_TEXT_SET` extension (left behind, they're excess keys); and see fuz_ui 0.240.0's changelog for the moved components' differences (`ConfirmButton`'s trigger is a `PendingButton` whose `disabled` no longer falls back to `pending`, the container is an inline-flex `<span>` taking span attributes in `popover_container_attrs`, and neither takes `onclick`)
