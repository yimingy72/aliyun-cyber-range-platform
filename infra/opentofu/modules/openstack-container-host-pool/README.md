# OpenStack Container Host Pool Foundation Module

Provisions the **durable shared infrastructure foundation** for an OpenStack container host pool without managing ephemeral pool VMs in OpenTofu state.

## Architecture & Security Redlines Enforced

- **Zero State Drift (Redline #7)**: Manages only durable shared resources — protected management Neutron network/subnet (create or reuse), control-plane-restricted management security group, SSH keypair, and Nova `soft-anti-affinity`/`anti-affinity` Server Group. Ephemeral warm, leased, and shared container host VMs are dynamically created, reconciled, leased, and destroyed by `ContainerHostPoolService` via the Nova API.
- **No Private Keys in `user_data` (Redline #4)**: `docker_tls_ca_cert_pem` accepts only a public X.509 certificate and rejects any `PRIVATE KEY` block. `templates/container-host-cloud-init.yaml.tftpl` fetches host server TLS cert/key once using a short-lived single-use bootstrap token (or shreds a config-drive bundle) and installs persistent `nftables` + `DOCKER-USER` rules blocking `169.254.169.254/32`, the management CIDR, and platform control-plane CIDRs.
- **Hardened Golden Image Bootstrap (Redlines #5, #9, #10, #13)**: Zero `apt-get install` at boot; expects images built by `scripts/openstack/build-container-host-image.sh` with pre-installed Docker/containerd, `ipvlan`, XFS `pquota`, `nftables`, `userns-remap` (enabled for `shared_single` hosts), and MAC-pinned management NIC rules so hot-attached range NICs never run DHCP or inject default routes.
- **Single-Container Proxy Port Range (Addition #11)**: Optionally opens control-plane-only ingress to `single_container_proxy_port_min..single_container_proxy_port_max` (default `30000..59999`) for authenticated Caddy HTTP/WebSocket reverse proxying.
