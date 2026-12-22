---
"asana-gate": patch
---

`asana_list_tasks` now says to give exactly one of `project`, `section`, `tag` and `assignee`, and `workspace` with `assignee` only, since Asana refuses such filters together, and `asana_create_project` that a team is optional in organizations too.
