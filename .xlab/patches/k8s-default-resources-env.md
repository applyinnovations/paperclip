# Sandbox pod requests and limits from env (`PAPERCLIP_K8S_DEFAULT_RESOURCES`)

- Branch: `feat/k8s-default-resources-env`
- Upstream status: Not yet offered
- Disposition: upstream-pr — a layer-1 env seam, off by default

The forced Kubernetes environment is built from `PAPERCLIP_K8S_*` env, with no way to set the plugin's `defaultResources`, so every agent pod got 512Mi requests and 4Gi limits; packed onto a small node they ran it out of memory (rigel, 2026-11-23). JSON env, validated at boot
