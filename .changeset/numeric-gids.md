---
"asana-gate": patch
---

A request that names an object by a gid sent as a JSON number rather than a string, such as `projects: [1200000000000123]` or `tickets: [1200000000000456]`, is now judged as the gid its digits spell, wherever its body names objects (a batch action's included).
Such a gid used to reach Asana unchecked; Asana refuses it with a 400 (`projects: Not a valid GID type: "number".`, verified live), so no hidden object could be named that way, and the gate no longer depends on that.
