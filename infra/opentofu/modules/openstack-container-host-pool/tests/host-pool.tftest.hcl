mock_provider "openstack" {
  mock_resource "openstack_networking_network_v2" {
    defaults = {
      id = "net-mgmt-fixture"
    }
  }

  mock_resource "openstack_networking_subnet_v2" {
    defaults = {
      id = "subnet-mgmt-fixture"
    }
  }

  mock_resource "openstack_networking_secgroup_v2" {
    defaults = {
      id = "sg-mgmt-fixture"
    }
  }

  mock_resource "openstack_compute_keypair_v2" {
    defaults = {
      id = "kp-fixture"
    }
  }

  mock_resource "openstack_compute_servergroup_v2" {
    defaults = {
      id = "srvgrp-fixture"
    }
  }
}

variables {
  pool_id                = "warm-pool-a"
  resource_name_prefix   = "cr-chost"
  availability_zone      = "nova"
  control_plane_cidrs    = ["10.10.0.0/24", "10.20.1.5/32"]
  docker_tls_port        = 2376
  golden_image_id        = "img-ubuntu-docker-golden-2404"
  default_flavor_id      = "flv-8c16g"
  bootstrap_endpoint_url = "https://control.range.internal/internal/container-hosts/bootstrap-tls"
  docker_tls_ca_cert_pem = <<-EOF
    -----BEGIN CERTIFICATE-----
    MIIBFjCBvaADAgECAgEAMAoGCCqGSM49BAMCMBIxEDAOBgNVBAMMB3Rlc3QtY2E=
    -----END CERTIFICATE-----
  EOF
  create_keypair         = true
  ssh_public_key         = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestContainerHostPoolKeyFixture platform@range"
}

run "creates_shared_pool_foundation_without_state_managed_pool_vms" {
  command = apply

  assert {
    condition     = length(openstack_networking_network_v2.management) == 1 && length(openstack_networking_subnet_v2.management) == 1
    error_message = "Expected dedicated management network and subnet."
  }

  assert {
    condition     = length(openstack_networking_secgroup_rule_v2.docker_mtls_ingress) == 2 && length(openstack_networking_secgroup_rule_v2.single_container_proxy_ingress) == 2 && length(openstack_networking_secgroup_rule_v2.ssh_ingress) == 2
    error_message = "Expected per-CIDR ingress rules for Docker mTLS, Caddy proxy high-ports, and SSH."
  }

  assert {
    condition     = openstack_networking_secgroup_rule_v2.docker_mtls_ingress["cidr-00"].port_range_min == 2376 && openstack_networking_secgroup_rule_v2.docker_mtls_ingress["cidr-00"].remote_ip_prefix == "10.10.0.0/24"
    error_message = "Docker mTLS ingress rule must restrict port 2376 strictly to control_plane_cidrs."
  }

  assert {
    condition     = length(openstack_compute_servergroup_v2.pool) == 1 && one(openstack_compute_servergroup_v2.pool[0].policies) == "soft-anti-affinity"
    error_message = "Pool foundation must provision a Nova anti-affinity server group."
  }

  assert {
    condition     = length(openstack_compute_keypair_v2.pool) == 1 && output.pool_infrastructure.keypair_name == "cr-chost-keypair"
    error_message = "Pool foundation must export created keypair name."
  }

  assert {
    condition     = output.pool_infrastructure.pool_id == "warm-pool-a" && output.pool_infrastructure.server_group_id == "srvgrp-fixture" && output.pool_infrastructure.owned_management_network == true && output.pool_infrastructure.runtime_host_defaults.golden_image_id == "img-ubuntu-docker-golden-2404"
    error_message = "pool_infrastructure output must expose full shared foundation contract for Nova runtime host manager."
  }
}

run "reuses_existing_network_sg_keypair_and_server_group" {
  command = apply

  variables {
    create_management_network             = false
    existing_management_network_id        = "net-existing-mgmt"
    existing_management_subnet_id         = "subnet-existing-mgmt"
    create_management_security_group      = false
    existing_management_security_group_id = "sg-existing-mgmt"
    create_keypair                        = false
    existing_keypair_name                 = "existing-ops-kp"
    create_server_group                   = false
    existing_server_group_id              = "srvgrp-existing"
  }

  assert {
    condition     = length(openstack_networking_network_v2.management) == 0 && length(openstack_networking_secgroup_v2.management) == 0 && length(openstack_compute_keypair_v2.pool) == 0 && length(openstack_compute_servergroup_v2.pool) == 0
    error_message = "Reuse mode must not create duplicate network, security group, keypair, or server group."
  }

  assert {
    condition     = output.pool_infrastructure.management_network_id == "net-existing-mgmt" && output.pool_infrastructure.server_group_id == "srvgrp-existing" && output.pool_infrastructure.owned_management_network == false
    error_message = "pool_infrastructure must propagate reused IDs and mark owned flags false."
  }
}

run "rejects_plaintext_docker_port_2375" {
  command = plan

  variables {
    docker_tls_port = 2375
  }

  expect_failures = [var.docker_tls_port]
}

run "rejects_wildcard_control_plane_cidr" {
  command = plan

  variables {
    control_plane_cidrs = ["0.0.0.0/0"]
  }

  expect_failures = [var.control_plane_cidrs]
}

run "rejects_private_key_in_ca_cert_variable" {
  command = plan

  variables {
    docker_tls_ca_cert_pem = <<-EOF
      -----BEGIN CERTIFICATE-----
      test
      -----END CERTIFICATE-----
      -----BEGIN PRIVATE KEY-----
      leaked
      -----END PRIVATE KEY-----
    EOF
  }

  expect_failures = [var.docker_tls_ca_cert_pem]
}

run "rejects_non_https_bootstrap_endpoint" {
  command = plan

  variables {
    bootstrap_endpoint_url = "http://control.range.internal/bootstrap"
  }

  expect_failures = [var.bootstrap_endpoint_url]
}
