---
"asana-gate": minor
---

Command's new membership operations go through the gate as the resource `command_membership`: a membership lives in the teamspace, the release or the ticket it is on, and Asana answers it as a membership, so each action needs the action of the same verb on `membership` as well (`command_membership:create` needs `membership:create`), and what a policy says of a membership's members holds for it.
A ticket's members are its task's followers too, so adding or removing one needs `task:update` on the ticket as well, as adding or removing a follower does.
