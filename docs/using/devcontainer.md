---
title: devcontainer.json
description: How a repository's devcontainer.json configures the machine an agent works on, as GitHub Codespaces reads it, and what githost doesn't honor yet.
order: 72
---

# devcontainer.json

An agent githost runs works on a machine of its own, its codespace. A repository configures that machine the
way it configures a GitHub codespace, with a `devcontainer.json`. When an agent's goal is in a repository
that has one, and belongs to the agent's owner, githost sets the machine up from it as the agent starts. A repository without one
gets githost's own image: Claude Code, git, gh, Node, Python, Rust, pnpm and a headless Chrome, much as
GitHub's default image is the universal one.

## Whose repositories it's applied from

githost applies the file only when the repository belongs to the agent's owner and isn't a fork. Its commands
run as the agent, before the agent has read anything. From anyone else's repository, or a fork that brought
someone else's file with it, they would have the agent's access to its owner's other work, and could choose a
larger machine at the owner's cost. There the machine starts on githost's image, and the creation log says the
file was found and not applied. The agent can read it and run what it needs.

In a repository the agent's owner does own, whoever can write the default branch decides what runs on the
agent's machine, as on Codespaces.

Two cases are left out that shouldn't have to be: a person's agent working in their organization's repository,
and a fork of the owner's own repository. A way for a person to approve a repository once, as Codespaces asks
before it gives a codespace more access, is missing.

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
| `containerEnv`, `remoteEnv`                                             | Set in the agent's environment and its shells. Names githost and Claude Code set themselves are dropped: `PATH`, `HOME` and the like, and names starting `GITHOST`, `CLAUDE` or `ANTHROPIC_`. |
| `features`                                                              | Each feature is installed, in the spec's order.                                                       |
| `onCreateCommand`, `updateContentCommand`, `postCreateCommand`          | Run once, after the repository is cloned, as a new codespace runs them.                               |
| `postStartCommand`                                                      | Run each time the machine starts.                                                                     |
| `postAttachCommand`                                                     | Run each time someone opens the machine's shell.                                                      |
| `waitFor`                                                               | When the machine counts as available. By default, after `updateContentCommand`.                      |
| `hostRequirements` (`cpus`, `memory`, `storage`)                        | The smallest machine type that meets it. It raises the agent's size, and never lowers one chosen for it. |

The machine types are standard-1 to standard-4, the same list `gh codespace create` offers. A larger machine
costs more, so `hostRequirements` lets a repository's maintainers set a floor on what an agent working there
spends, as it does for a GitHub codespace, in the repositories the agent's owner owns.

To add to `PATH`, do it in a lifecycle command or a shell profile, such as a `postCreateCommand` that appends
to `~/.bashrc`: githost's own processes keep theirs.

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
