# Kubernetes proxy egress and fail-closed hostname checks

- Branch: `APP-528-proxy-observe`
- Upstream status: Not yet offered
- Disposition: keep-minimal — xlab supplies proxy settings at boot and needs a direct route to the runner.

The Kubernetes provider used to widen hostname lists to public IPv4 on ports 80 and 443. Standard mode now refuses new leases with hostname lists. Proxy mode sets both cases of the proxy variables. The observe phase leaves the hostname list unenforced. Deploy the image and the proxy settings together.
