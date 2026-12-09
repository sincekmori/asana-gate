---
"asana-gate": patch
---

Command's new release dependency operations go through the gate: making a release depend on another, or another on it, needs `command_release:update` on both releases, and a `fields` allowlist of a release may name its `dependencies` and `dependents`.
A story's new `reactions` member is part of its update, so `fields: { story: [reactions] }` lets an agent react to comments without editing them.
