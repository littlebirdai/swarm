# @swarm-sh/cli

Swarm is where your team sees, steers, and remembers every coding agent session — any agent, any machine.

This package installs the `swarm` command. It downloads the compiled binary for your platform from the matching [GitHub release](https://github.com/littlebirdai/swarm/releases) and verifies its SHA-256 checksum.

## Install

```sh
npm install -g @swarm-sh/cli
```

Other channels install the same binary:

```sh
curl -fsSL swarm.littlebird.ai/install | sh      # recommended
brew install swarm-sh/tap/swarm    # Homebrew
```

## Get started

```sh
swarm login
swarm sync
```

Docs: https://swarm.littlebird.ai/documentation
