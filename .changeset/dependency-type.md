---
"asana-gate": minor
---

Adding dependencies or dependents with Asana's new `dependency_type` passes a `fields` allowlist that names `dependencies` or `dependents`, since the type describes the new links rather than another member of the task; it used to be refused unless the allowlist named `dependency_type` too.
`asana_add_task_dependencies` and `asana_add_task_dependents` take `dependency_type` (`--dependency-type` on the command line).
