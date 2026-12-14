Stub pnpmSrc input for `.xlab/flake.nix`.

Kept tiny so `nix develop path:./.xlab` and `nix eval path:./.xlab#pnpmDeps.outPath`
never copy the parent repository into the Nix store. Tekton's `devshell-cache.yaml`
and `.xlab/pnpm_cache.sh build-ci` pass `--override-input pnpmSrc path:<staged>`
with only the workspace manifests and lockfile when building `pnpmDeps`.
