# Sandbox `/tmp` 8Gi and `/workspace` 16Gi; exec failures without an exit code keep the Kubernetes status

- Branch: `APP-128-incident-sandboxed-agent-runs-fail-in-the-post-run-git-export-step-git-delta-bundle-exit-1-so-their-work-is-lost`, `APP-5734-prevent-workspace-and-nix-volume-evictions-during-supported-agent-builds` ([#447](https://github.com/applyinnovations/paperclip/pull/447))
- Upstream status: Not yet offered
- Disposition: upstream-pr — generic post-run export bug fix

A run puts HOME, XDG dirs and provider homes under `/tmp`, so package stores and build caches filled the 2Gi emptyDir and the kubelet evicted the pod mid-run; the post-run git export then failed with a bare "exit code 1" because `execInPod` dropped the status message of an exec that had no `ExitCode` cause. `/tmp` is now 8Gi, and that status goes into stderr.

APP-5734: the native runner keeps its own runtime (2.1G: provider pack and binaries) and the run's HOME and XDG dirs under `/workspace/.paperclip-runtime`, and a pnpm store on the separate `/cache` volume cannot hardlink, so `node_modules` is a full copy on `/workspace`. Measured in an agent sandbox on `applyinnovations/paperclip`: 2.4G before install, 6.1G after `.xlab/dev.sh install` (`node_modules` 3.7G), 6.5G after fetching base refs, before tests, builds, a second checkout or the post-run `.pcws` archive (also written under `/workspace`). The kubelet evicted such runs at 8Gi (`Usage of EmptyDir volume "workspace" exceeds the limit "8Gi"`), so `/workspace` is now 16Gi. `sizeLimit` is an eviction threshold, not a reservation.
