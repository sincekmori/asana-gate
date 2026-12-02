---
"asana-gate": minor
---

The gate now covers Asana's Command API, whose 31 operations the OpenAPI refresh added: teamspaces, releases, tickets, to-dos, labels, coding agents and coding agent sessions are resources of their own (`command_teamspace`, `command_release`, `command_ticket`, `command_todo`, `command_label`, `command_coding_agent`, `command_coding_agent_session`), with their own actions, `fields`, constraints and redactions.
Each is judged where the Asana object underneath is: a teamspace and a release are projects, a ticket is a task in its teamspace and its releases, a to-do is a subtask of its ticket, a label lives in its teamspace and a coding agent session on the ticket or the to-do it runs on, so a policy that hides a project or a task hides what Command shows of it as well, in answers, lists and nested references alike.
`command_coding_agent_session:create` is an explicit-only action, since a session hands a ticket or a to-do, and the repositories it names, to a third-party coding agent.
A ticket moved to another teamspace or added to a release must be creatable where it lands, linking a release to a teamspace needs `command_teamspace:update` on it, unlinking it `command_ticket:update` in it as well, and a list of tickets filtered by release must name visible releases.
A hidden object of Command's answers with the 404 its path or member names it by (`ticket: Not a recognized ID: …`).
