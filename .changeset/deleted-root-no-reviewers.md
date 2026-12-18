---
'@fuzdev/fuz_app': minor
---

break: a deleted root has no reviewers

- `root_reviewer_sql` answers NULL on a deleted root, to its owner and to admins as to anyone; every reader already asked for a live root, so `query_cell_list`'s steward arm and the one read answer as before
- `query_cell_proposal_list` (and `cell_proposal_list`) no longer lists a global admin every proposal: an admin lists those under live roots, through the reviewer like any manager, so the proposals under a deleted root list to their authors alone
