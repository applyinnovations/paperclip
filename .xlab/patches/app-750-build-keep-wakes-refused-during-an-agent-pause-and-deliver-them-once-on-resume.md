# Wakes refused during an agent pause are saved as one intent per task and delivered once on resume; a run a manual pause stopped continues once (`heartbeat/pause-wake-intents.ts`)

- Branch: `APP-750-build-keep-wakes-refused-during-an-agent-pause-and-deliver-them-once-on-resume` ([#134](https://github.com/applyinnovations/paperclip/pull/134))
- Upstream status: Not yet offered
- Disposition: upstream-pr — generic pause semantics

A wake for a paused agent (board assignment, comment, resolved blocker, interaction answer) was refused: a user wake without a comment saved nothing, and system or agent wakes became terminal `skipped` rows the `pause_lifted` drain never reads. Nothing continued a run a manual pause stopped. Tasks sat `todo`/`in_progress` with no run after resume (APP-744). Saved refusals now log at info level, not as `failed to wake`
