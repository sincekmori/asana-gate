---
"asana-gate": patch
---

The values of an event's `change` are now shown like every other object an answer nests: a hidden object is still `null`, and an object that lives at workspace level, such as the user an assignee change names, now stays as it does wherever a visible object names it, where it used to be cleared when the policy did not allow reading it at workspace level.
A value of no type the gate models, such as an enum option, is no longer probed as five types and cleared.
