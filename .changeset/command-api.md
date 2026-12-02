---
"asana-gate": minor
---

The gate now covers Asana's Command API, whose 31 operations the OpenAPI refresh added: teamspaces, releases, tickets, to-dos, labels, coding agents and coding agent sessions are resources of their own (`command_teamspace`, `command_release`, `command_ticket`, `command_todo`, `command_label`, `command_coding_agent`, `command_coding_agent_session`).
Each is judged where the Asana object underneath is: a teamspace and a release are projects, a ticket is a task in its teamspace and its releases, a to-do is a subtask of its ticket, a label lives in its teamspace and a coding agent session on the ticket or the to-do it runs on.
An action on a teamspace, a release, a ticket or a to-do needs the action of the same verb on the project or the task underneath as well, with its confirmations and limits, so Command never shows or changes what a policy hides or keeps from the object itself.
What a policy says of the object's members holds for the Command members that stand for them (a ticket's `description` for its task's `notes`, its Command fields for the task's custom fields), in redactions, `fields` allowlists and constraints; a write through Command that a constraint on the object asks for a member Command does not take is refused.
`command_coding_agent_session:create` is an explicit-only action, since a session hands a ticket or a to-do, and the repositories it names, to a third-party coding agent; a session on a to-do needs its ticket visible as well.
Where a ticket is changes as a task's projects do (`task:add_project`, `task:remove_project`, and `command_ticket:create` where it lands); linking a release to a teamspace, also as a side effect of putting a ticket into it, needs `command_teamspace:update`, and unlinking checks each ticket it takes out of the release.
An object a request names is read through Command, which alone tells a ticket from a to-do, a hidden one answers with the 404 its path or member names it by (`ticket: Not a recognized ID: …`), and of several objects a request names, the first refused in order is the one a refusal names, so its timing does not tell a hidden object from a missing one.
