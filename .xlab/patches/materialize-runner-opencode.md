# Verify the pinned OpenCode executable in the deployed Runner pack

- Branch: `fix/materialize-runner-opencode`
- Upstream status: Not yet offered
- Disposition: upstream-pr

`pnpm deploy` can restore the OpenCode postinstall placeholder in a fresh
provider pack. The manifest then authenticates a command that exits with
an error. Remote verification runs this command even for other providers,
so failed launches can consume sandbox capacity while waiting for cleanup.

On Linux x64 with glibc, the builder installs the lockfile-pinned baseline
executable in the deployed tree and verifies its version before hashing the
pack. Other targets retain their platform-specific executables.
