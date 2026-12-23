---
'@fuzdev/fuz_app': patch
---

fix: Enter submits the invite form of `AdminInvites`, where it did nothing, its fields are `readonly` rather than `disabled` while creating, and the form stays pending through the list reload, where a second submit sent the invite again
