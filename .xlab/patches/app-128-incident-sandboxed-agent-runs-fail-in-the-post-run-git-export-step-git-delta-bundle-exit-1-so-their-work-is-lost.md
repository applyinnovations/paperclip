# Sandbox `/tmp` 8Gi; exec failures without an exit code keep the Kubernetes status

- Branch: `APP-128-incident-sandboxed-agent-runs-fail-in-the-post-run-git-export-step-git-delta-bundle-exit-1-so-their-work-is-lost`
- Upstream status: Not yet offered
- Disposition: upstream-pr — generic post-run export bug fix

A run puts HOME, XDG dirs and provider homes under `/tmp`, so package stores and build caches filled the 2Gi emptyDir and the kubelet evicted the pod mid-run; the post-run git export then failed with a bare "exit code 1" because `execInPod` dropped the status message of an exec that had no `ExitCode` cause. `/tmp` is now 8Gi (same as `/workspace`), and that status goes into stderr
