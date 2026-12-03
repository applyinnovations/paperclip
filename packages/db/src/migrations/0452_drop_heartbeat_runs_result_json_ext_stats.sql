-- ANALYZE of heartbeat_runs evaluates this statistics object's expression over
-- every sampled row and keeps each detoasted result_json until ANALYZE ends, so
-- its memory grows with the table's decompressed result_json (APP-2560). The
-- partial index heartbeat_runs_native_unpresented_response_idx still serves
-- the presentation query; only this selectivity estimate goes away.
DROP STATISTICS IF EXISTS "heartbeat_runs_native_response_selection_stats";
