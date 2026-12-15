# Keep issue discovery and recovery compatible with new wake targets and artifact waits

- Branch: `fix/qualification-f415a7f`
- Upstream status: Not yet offered
- Disposition: drop-on-upstream

The merged suite exposed regressions at the boundaries of three carried changes.
A monitor timestamp is normalized during validation. Exporting the output schema
made the public MCP tool catalog fail as soon as it reached that transform.
Discovery and search now describe the inputs callers actually send. The full
issue detail fixture also records both wake target fields.

Keep the existing legacy OpenCode continuation for a terminal native launch
whose controller omitted the launch inputs. Require the original active
watchdog hold and message. The dedicated artifact policy still owns recorded
artifact waits and replay denials. The normal transaction checks for a human
decision, prior work, and a single successor remain in place.

The paused-owner test now requires one guarded wake to the manager. The Dot
test checks the final result of each original operation before moving on.
The affected-test map links the relevant sources and fixture to these suites
so a future change gets feedback before the full post-merge run.
