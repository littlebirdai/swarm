# @swarm-sh/cli

Codecast is where your team sees, steers, and remembers every coding agent session — any agent, any machine.

This package installs the `codecast` and `swarm` commands. It downloads the compiled binary for your platform from the matching [GitHub release](https://github.com/codecast-sh/codecast/releases) and verifies its SHA-256 checksum.

## Install

```sh
npm install -g @swarm-sh/cli
```

Other channels install the same binary:

```sh
curl -fsSL swarm.littlebird.ai/install | sh      # recommended
brew install codecast-sh/tap/codecast    # Homebrew
```

## Get started

```sh
swarm login
swarm sync
```

Docs: https://swarm.littlebird.ai/documentation
