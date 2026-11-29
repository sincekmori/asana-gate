---
"asana-gate": patch
---

The gate now asks Asana less for the same answers, judging each object as before.
An object a list or an answer brought is no longer asked for again within the request to place what it shows, and a project's latest status update and its brief are placed by the project that holds them, so a page of projects with their status updates takes one request where it took two per project.
A project's team is judged by the project that names it, and a project or a section a task's answer names without its name by the task, unless a rule names a name.
The parts a tool call includes (a task's comments and subtasks, a project's sections) share what its request read, where each used to read the task or the project again.
A portfolio held by several of the portfolios a policy names is listed once per request, and `asana-gate check` reads each custom field once, together with what tells the values it can hold.
