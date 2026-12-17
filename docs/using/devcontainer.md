---
title: devcontainer.json
description: How a repository's devcontainer.json configures the machine an agent works on, as GitHub Codespaces reads it, and what githost doesn't honor yet.
order: 72
---

# devcontainer.json

An agent githost runs works on a machine of its own, its codespace. A repository configures that machine the
way it configures a GitHub codespace, with a `devcontainer.json`. When an agent's goal is in a repository
that has one, githost reads it as the agent starts and sets the machine up from it. A repository without one
gets githost's own image: Claude Code, git, gh, Node, Python, Rust, pnpm and a headless Chrome, much as
GitHub's default image is the universal one.

## Where githost looks

On the repository's default branch, in Codespaces' order:

1. `.devcontainer/devcontainer.json`
2. `.devcontainer.json`
3. `.devcontainer/<name>/devcontainer.json`, the first by name. Codespaces asks you to choose among several,
   but an agent has nobody to ask.

The file is JSON with comments, as the [Dev Container specification](https://containers.dev/implementors/json_reference/)
has it. It's read when a session starts, renews or resumes, and not when a sleeping agent wakes. A change
applies at the agent's next start, as a change to a GitHub codespace applies when it's rebuilt.

## What's honored

| Property                                                                | What it does on githost                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `containerEnv`, `remoteEnv`                                             | Set in the agent's environment and its shells. Names starting `GITHOST_` are githost's own, and dropped. |
| `features`                                                              | Each feature is installed, in the spec's order.                                                       |
| `onCreateCommand`, `updateContentCommand`, `postCreateCommand`          | Run once, after the repository is cloned, as a new codespace runs them.                               |
| `postStartCommand`                                                      | Run each time the machine starts.                                                                     |
| `postAttachCommand`                                                     | Run each time someone opens the machine's shell.                                                      |
| `waitFor`                                                               | When the machine counts as available. By default, after `updateContentCommand`.                      |
| `hostRequirements` (`cpus`, `memory`, `storage`)                        | The smallest machine type that meets it. It raises the agent's size, and never lowers one chosen for it. |

The machine types are standard-1 to standard-4, the same list `gh codespace create` offers.

## What isn't honored yet, and why

The codespace's creation log names each of these when the file has it. The rest of the file still applies.

- **`build` (a Dockerfile), `dockerComposeFile`:** githost runs only images it has built, so it can't build
  yours yet. The machine runs on githost's image.
- **`image`:** githost means to honor the common devcontainers bases (`mcr.microsoft.com/devcontainers/` `base`,
  `typescript-node`, `python`, `rust` and `go`) once it has built them. Until then, and for any other image,
  the machine runs on githost's image.
- **`forwardPorts` and the port attributes:** githost doesn't forward ports yet.
- **`initializeCommand`:** it runs on the computer that creates a codespace, and here there's none of yours.
- **`mounts`, `runArgs`, `privileged`, `capAdd` and the other container options:** githost starts the container
  itself.
- **`remoteUser`, `containerUser`, `workspaceFolder`:** githost's machine runs as its own user, in the agent's
  own folder.
- **`hostRequirements.gpu`:** githost's machines have no GPU.

**A file that doesn't parse,** or that breaks the specification's shape, doesn't stop the agent. As GitHub
starts a recovery container, githost starts the machine on its own image with nothing from the file applied,
and the creation log says what was wrong.
