# Keep the GitHub recovery test clock independent of database latency

- Branch: `fix/github-recovery-deadline-test`
- Upstream status: Not yet offered
- Disposition: drop-on-upstream

The pagination test advanced the clock by a second on each poll while
the database was still writing the previous batch. On a busy worker the
first periodic scan could become due before all 106 endpoints had a
recovery window. That scan correctly read the mock webhook configuration
and broke the assertion that initialization sends no requests.

Drive the clock from the coordinator's scheduled batch deadlines. Keep
the original timeout, company fairness check and empty request logs.
Run the recovery suite on changes to its scheduling code or fixtures.
