---
"asana-gate": minor
---

A policy no longer belongs to a workspace: the `workspace` key of a policy file is gone, and a rule without `where` now holds for everything the token reaches, in whatever workspace.
A rule speaks of one workspace alone with the new scope `where: { workspace: "<gid>" }`, which sits above `team` and below a rule without a scope, so every level in `check` and in the documentation is one higher than it was.
`asana-gate init` no longer asks for a workspace: the policy it writes reads everything, and lists each workspace of the token with its teams and projects to pick gids from.
Every policy file is now in force everywhere, where one that named another workspace used to be set aside: a file that is to speak of a single workspace says so in its rules.
An object in several workspaces must be allowed in each, as a task in several projects must: a user is in each workspace they share with the token's user.
A custom field, a custom type, a time period, a time tracking category or an out-of-office entry, which do not tell their workspace, is in the workspace of the list that brings it or of the request that makes it, and named by gid alone could be in any of the token's, so it must be allowed in each.
Every tool and command that works in a workspace takes its gid as `workspace` (`--workspace`): left out, it means the workspace of the token's user when the policy shows only one, and with several the request is refused until it names one.
The server's instructions name the workspaces of the user that the policy shows, and `asana-gate check` lists the token's workspaces and reports a rule that names another, or an object outside the workspace its rule names.
A request that names no workspace, such as `GET /users/{gid}`, no longer needs `workspace:read`: only a request made in a workspace needs that workspace to be visible.
In the library, `Policy` has no `workspace` and `workspaceName`, `compilePolicy` and `compilePolicies` take the token's user (`Me`, which now holds the user's `workspaces`), and each `Branch` of `Facts` holds the `workspace` it is in, where `Facts` held one `workspace`.
