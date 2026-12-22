#!/usr/bin/env bash
# Generate the comment-only canary from the actual merge/check script so
# there is no second implementation of test selection or merge simulation.
set -euo pipefail
cd "$(dirname "$0")/.."
yq -e '
  select(.metadata.generateName == "test-affected-" and
    (.spec.pipelineSpec.tasks | length) == 1 and
    .spec.pipelineSpec.tasks[0].name == "checks" and
    .spec.pipelineSpec.tasks[0].taskRef.params[1].value == "nix-v1") |
  ... comments = "" |
  .metadata.generateName = "check-io-" |
  .metadata.annotations = {
    "pipelinesascode.tekton.dev/on-comment": "^/check-io$",
    "pipelinesascode.tekton.dev/on-target-branch": "[xlab]",
    "pipelinesascode.tekton.dev/target-namespace": "tekton-buildkit",
    "pipelinesascode.tekton.dev/cancel-in-progress": "true",
    "pipelinesascode.tekton.dev/max-keep-runs": "2"
  } |
  .spec.taskRunTemplate.podTemplate.runtimeClassName = "runc-no-host-devices" |
  .spec.pipelineSpec.tasks[0].taskRef.params[1].value = "nix-check-v1" |
  del(.spec.taskRunSpecs[0].stepSpecs)
' .tekton/pull-request.yaml
