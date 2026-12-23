# Compare PR check writes

The optional `/check-io` PR comment targets xlab and runs the same merged
revision and SCRIPT as test-affected in the central nix-check-v1 Task.
The normal required check and merge queue remain unchanged. Use only
after the Task and its digest-pinned runner have been released.

Regenerate the canary with yq v4 from the repository root whenever the
required pipeline changes.

```bash
.xlab/render-check-pilot.sh > .tekton/check-io.yaml
python3 .xlab/test_check_io.py
```

Compare the same head, base and merged tree on matched workers. Check
whole-run xlab_io samples separately from the sequential pnpm-cache,
install and preflight phases. Tests and typechecking overlap, so their
writes stay in the whole-run sample. Verify physical worker writes and
duration before changing any automatic routing.

Both PR runners log cumulative per-device run-container counters at shell
entry and exit. Compare the exit values directly for matched fresh containers.
The shell entry value includes toolchain setup. Subtracting it removes
that work from the measurement. These counters exclude image pulls, clone,
separate seed steps and cleanup after the script exits. Missing readings
and delayed writeback limit attribution. Check node counters separately.
