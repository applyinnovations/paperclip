{
  # CI toolchain for the applyinnovations Paperclip fork. Upstream does not use
  # Nix; this flake pins the tools our Tekton pipelines run plus the compressed
  # pnpm store (pnpmDeps) published to niks3 from Tekton (APP-3404).
  description = "xlab CI toolchain for the Paperclip fork";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    # Tiny in-tree stub so `nix develop path:./.xlab` and `nix eval
    # path:./.xlab#pnpmDeps.outPath` never copy the 15,000-file parent repo.
    # Because pnpmDeps is a Fixed-Output Derivation, its output store path
    # depends only on `name` + `outputHash` (from ./pnpm-deps.json), not `src`.
    # Tekton builds pass `--override-input pnpmSrc path:<staged-manifests>`.
    pnpmSrc = {
      url = "path:./pnpm-src-stub";
      flake = false;
    };
  };

  outputs = { nixpkgs, pnpmSrc, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      pnpmDepsMeta = builtins.fromJSON (builtins.readFile ./pnpm-deps.json);

      # package.json pins pnpm@9.15.4 (lockfileVersion 9.0, store format v3).
      # nixpkgs' pnpm_10 (v10) and pnpm_11 (v11 SQLite) write incompatible store
      # layouts, so the Tekton-only pnpmDeps builder uses pnpm_9 (9.15.9, v3).
      # devShells.default keeps using corepack_24 and never includes pnpm_9.
      pnpmPkgs = import nixpkgs {
        inherit system;
        config.permittedInsecurePackages = [ "pnpm-9.15.9" ];
      };

      mkPnpmDeps =
        {
          src ? pnpmSrc,
          hash ? pnpmDepsMeta.outputHash,
        }:
        let
          hashAttrs =
            if hash != "" then
              { outputHash = hash; }
            else
              {
                outputHash = "";
                outputHashAlgo = "sha256";
              };
        in
        pnpmPkgs.stdenvNoCC.mkDerivation (
          {
            name = "paperclip-pnpm-deps";
            inherit src;

            nativeBuildInputs = [
              pnpmPkgs.cacert
              pnpmPkgs.jq
              pnpmPkgs.moreutils
              pnpmPkgs.pnpm_9
              pnpmPkgs.pnpm_9.nodejs-slim
              pnpmPkgs.writableTmpDirAsHomeHook
              pnpmPkgs.zstd
            ];

            impureEnvVars = pnpmPkgs.lib.fetchers.proxyImpureEnvVars ++ [ "NIX_NPM_REGISTRY" ];

            dontConfigure = true;
            dontBuild = true;
            outputHashMode = "recursive";

            installPhase = ''
              runHook preInstall

              if [ ! -f pnpm-lock.yaml ]; then
                echo "ERROR: pnpm-lock.yaml missing from pnpmSrc ($src)." >&2
                echo "Build pnpmDeps in Tekton via '.xlab/pnpm_cache.sh build-ci' (which passes --override-input pnpmSrc), or substitute from niks3 via '.xlab/pnpm_cache.sh restore'." >&2
                exit 1
              fi

              mkdir -p "$out"
              storePath="$(mktemp -d)"

              pushd "$HOME" >/dev/null
              pnpm config set manage-package-manager-versions false
              pnpm config set side-effects-cache false
              pnpm config set update-notifier false
              popd >/dev/null

              pnpm config set store-dir "$storePath"

              # Do not pass --force: paperclip runs on x86_64-linux only, and
              # pnpm-lock.yaml lists 900+ darwin/win32/arm64/musl optional
              # binaries (including 8 @embedded-postgres/* platforms). Keeping
              # only x86_64-linux packages keeps the compressed archive ~1 GB
              # in /nix and unpacked store ~3 GB in /tmp (within sandbox limits).
              installFlags=(
                "--frozen-lockfile"
                "--ignore-scripts"
                "--package-import-method=hardlink"
              )
              if [ -n "''${NIX_NPM_REGISTRY:-}" ]; then
                installFlags+=("--registry=$NIX_NPM_REGISTRY")
              fi

              pnpm install "''${installFlags[@]}"

              echo 3 > "$out/.fetcher-version"
              echo v3 > "$out/.store-version"

              runHook postInstall
            '';

            fixupPhase = ''
              runHook preFixup

              rm -rf "$storePath"/v3/tmp "$storePath"/v3/projects
              while IFS= read -r -d "" f; do
                jq --sort-keys 'del(.. | .checkedAt?)' "$f" | sponge "$f"
              done < <(find "$storePath" -type f -name '*.json' -print0)

              find "$storePath" -type f -name '*-exec' -print0 | xargs --no-run-if-empty -0 chmod 555
              find "$storePath" -type f ! -name '*-exec' -print0 | xargs --no-run-if-empty -0 chmod 444
              find "$storePath" -type d -print0 | xargs --no-run-if-empty -0 chmod 555

              # Reproducible zstd tarball (same convention as nixpkgs fetchPnpmDeps v3+):
              # keeps the /nix footprint ~1 GB so agent sandboxes (10 GiB /nix,
              # 8 GiB /tmp) substitute one compressed archive and stream-extract
              # directly into $npm_config_store_dir.
              tar --sort=name \
                --mtime="@$SOURCE_DATE_EPOCH" \
                --owner=0 --group=0 --numeric-owner \
                --pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime \
                --zstd -cf "$out/pnpm-store.tar.zst" -C "$storePath" .

              runHook postFixup
            '';
          }
          // hashAttrs
        );
      jsShellPackages = [
        pkgs.nodejs_24
        pkgs.corepack_24
        pkgs.git
        pkgs.gh
        pkgs.curl
        pkgs.jq
        pkgs.coreutils
        pkgs.findutils
        pkgs.gnugrep
        pkgs.gnused
        pkgs.bash
        pkgs.cacert
        # Upstream CI runs on Ubuntu, and tests use what it ships: ci.sh
        # links the toolchain into /usr/bin for tests that start children
        # with PATH=/usr/bin:/bin, finds port owners with lsof, opens PTYs
        # with python3, and drops to an unprivileged user (setpriv) under
        # a child reaper (tini).
        pkgs.getconf
        pkgs.procps
        # Ubuntu's sh; ci.sh puts it first on PATH as `sh` in CI.
        pkgs.dash
        pkgs.util-linux
        pkgs.gnutar
        pkgs.gzip
        pkgs.zstd
        pkgs.lsof
        pkgs.iproute2
        pkgs.psmisc
        pkgs.openssh
        pkgs.python3
        pkgs.tini
        pkgs.which
      ];

      commonShellEnv = {
        # corepack runs exactly the pnpm pinned in package.json (packageManager),
        # as upstream CI does; nixpkgs' pnpm 9 is marked end-of-life.
        COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
        COREPACK_ENABLE_AUTO_PIN = "0";
        # ci.sh links this glibc's loader into /lib64 on loader-less CI images,
        # and this libstdc++ beside embedded Postgres' bundled ICU, which
        # expects the distribution's.
        XLAB_GLIBC = "${pkgs.glibc}";
        XLAB_LIBSTDCXX = "${pkgs.stdenv.cc.cc.lib}/lib/libstdc++.so.6";
        # Point node-gyp at Nix's bundled Node headers so optional native builds
        # never fetch headers from nodejs.org.
        npm_config_nodedir = "${pkgs.nodejs_24}";
      };
    in
    {
      lib.mkPnpmDeps = mkPnpmDeps;

      packages.${system} = {
        pnpmDeps = mkPnpmDeps { };
        # Probe target with fakeHash for Tekton/workstation hash refresh
        # (never built in agent sandboxes).
        pnpmDepsProbe = mkPnpmDeps { hash = pkgs.lib.fakeHash; };
      };

      devShells.${system} = {
        # Full CI + Rust toolchain (default for Tekton CI and paperclip-runnerd).
        default = pkgs.mkShell (
          commonShellEnv
          // {
            packages = jsShellPackages ++ [
              # paperclip-runner's typecheck and build run cargo (fmt, check and
              # the runnerd release binary). It pins Rust 1.97.1 for rustup; plain
              # cargo ignores rust-toolchain.toml and builds it with nixpkgs' Rust.
              pkgs.cargo
              pkgs.rustc
              pkgs.rustfmt
            ];
            XLAB_DEV_SHELL = "full";
          }
        );

        # Lean JS/TS/test toolchain without the ~2.5 GiB Rust + GCC closure.
        # Used by .xlab/dev.sh for install/test/typecheck unless Rust is needed
        # (APP-3405: keeps cold fresh-sandbox /nix usage ~3.6 GiB and <60s).
        js = pkgs.mkShellNoCC (
          commonShellEnv
          // {
            packages = jsShellPackages;
            XLAB_DEV_SHELL = "js";
          }
        );
      };
    };
}
