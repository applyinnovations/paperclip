# paperclip-browser-sidecar, in its own bake file so the agent-runtime group
# is untouched. See README.md for building, measuring and publishing.
variable "VERSION" { default = "dev" }
variable "REGISTRY" { default = "ghcr.io/paperclipai" }

group "default" {
  targets = ["browser-sidecar"]
}

target "browser-sidecar" {
  context = "."
  dockerfile = "docker/browser-sidecar/Dockerfile"
  platforms = ["linux/amd64"]
  tags = ["${REGISTRY}/paperclip-browser-sidecar:${VERSION}"]
}
