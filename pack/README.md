# The shared pack

Extensions of the lobby bridge that **both players** get: tools that the page carries out, what
the lobby says, spoken commands, prompts, recipes, behaviors, and sandboxed scripts for
conversation actions. The layout is that of a bridge's own `extensions/` folder
([docs/BRIDGE-EXTENSIONS.md](../docs/BRIDGE-EXTENSIONS.md)): `extensions.toml` lists the folders
in use.

A push to `main` that changes this folder publishes it, signed, beside the lobby page
(`/bridge-pack/v1/`), and each bridge fetches it within about a minute while its page is open.
No bridge release is involved. How it is checked, signed, fetched and what it may not do:
[docs/BRIDGE-EXTENSIONS.md, "The shared pack"](../docs/BRIDGE-EXTENSIONS.md#the-shared-pack).

Before pushing a change here:

```sh
cd bridge && cargo run -p vr-lobby-bridge -- pack check ../pack
```

Rules that the check enforces:

- Every file is one an extension reads. This file is the one exception, and is not published.
- A pack is used whole or not at all: one broken file and both bridges keep the pack they had.
- What needs a newer bridge goes into an extension of its own with a higher `api`; older bridges
  leave that one out and take the rest.

To take a bad pack back, revert the commit. Bridges keep the last good pack until the next one
checks out.
