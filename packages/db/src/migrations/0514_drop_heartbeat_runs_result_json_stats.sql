-- paperclip:migration-compat online_compatible: dropping a statistics object only changes planner estimates, no query of the previous release references it, and DROP STATISTICS takes SHARE UPDATE EXCLUSIVE, which does not block reads or writes
DROP STATISTICS IF EXISTS "heartbeat_runs_native_response_selection_stats";
