---
"asana-gate": minor
---

Asana's `POST /teams/{gid}/addUser` now takes `is_admin`, which makes the user an admin of the team or not and changes that for one who is a member already, so a request that names it needs the new action `team:manage_admins` besides `team:manage_members`, whatever the value.
`admin`, `*` and `team:*` grant the new action, and `modify` covers it in a `deny`; a policy that grants `team:manage_members` by name lets an agent add and remove members as before, and no more.
