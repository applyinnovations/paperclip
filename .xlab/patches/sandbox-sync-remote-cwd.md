# Native sandbox sync uses the realized directory

- Branch: `fix/sandbox-sync-remote-cwd` ([#6](https://github.com/applyinnovations/paperclip/pull/6)), `fix/sandbox-test-lease-remote-cwd` ([#39](https://github.com/applyinnovations/paperclip/pull/39))
- Upstream status: Not yet offered
- Disposition: upstream-pr — generic native sync bug fix

Native file sync reads `remoteCwd` from the lease; without this a fresh or resumed lease can carry a stale sync root, and an environment Test lease carries none, so the Test's asset upload (the managed Claude config) fails on the Kubernetes provider
