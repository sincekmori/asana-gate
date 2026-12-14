---
"asana-gate": patch
---

The files under a project's Key resources can now be listed and attached through the gate, as Asana allows with the project's gid as `parent` (`GET /attachments`, `POST /attachments`, `asana_list_attachments`, `asana_create_attachment`): they follow the project, as a task's attachments follow the task, where the gate used to answer as for an unknown task (`task: Not a recognized ID: …`).
