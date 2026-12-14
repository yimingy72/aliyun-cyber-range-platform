mock_provider "openstack" {
  mock_resource "openstack_networking_network_v2" {
    defaults = {
      id = "net-platform-0001"
    }
  }
  mock_resource "openstack_networking_subnet_v2" {
    defaults = {
      id = "sub-platform-0001"
    }
  }
  mock_resource "openstack_networking_router_v2" {
    defaults = {
      id = "rtr-platform-0001"
    }
  }
  mock_resource "openstack_networking_router_interface_v2" {
    defaults = {
      id = "rif-platform-0001"
    }
  }
  mock_resource "openstack_networking_secgroup_v2" {
    defaults = {
      id = "sg-platform-0001"
    }
  }
  mock_resource "openstack_networking_port_v2" {
    defaults = {
      id            = "port-platform-0001"
      all_fixed_ips = ["10.200.0.10"]
    }
  }
  mock_resource "openstack_blockstorage_volume_v3" {
    defaults = {
      id = "vol-platform-0001"
    }
  }
  mock_resource "openstack_compute_instance_v2" {
    defaults = {
      id           = "srv-platform-0001"
      access_ip_v4 = "10.200.0.10"
    }
  }
  mock_resource "openstack_compute_volume_attach_v2" {
    defaults = {
      id = "va-platform-0001"
    }
  }
  mock_resource "openstack_networking_floatingip_v2" {
    defaults = {
      id      = "fip-platform-0001"
      address = "198.51.100.88"
    }
  }
  mock_resource "openstack_networking_floatingip_associate_v2" {
    defaults = {
      id = "fipa-platform-0001"
    }
  }
}

variables {
  region                = "RegionOne"
  availability_zone     = "nova"
  external_network_id   = "ext-platform-9999"
  external_network_name = "public"
  image_id              = "img-ubuntu-2404"
  flavor_name           = "8c16g"
  ssh_allowed_cidrs     = ["203.0.113.0/24"]
  data_volume_size_gb   = 150
}

run "provisions_dedicated_network_host_volume_and_floating_ip" {
  command = apply

  assert {
    condition     = length(openstack_networking_network_v2.platform) == 1 && length(openstack_networking_router_v2.platform) == 1 && length(openstack_blockstorage_volume_v3.data) == 1
    error_message = "Default deployment must provision dedicated network, router, and Cinder data volume."
  }

  assert {
    condition     = openstack_blockstorage_volume_v3.data[0].size == 150 && openstack_compute_volume_attach_v2.data.device == "/dev/vdb"
    error_message = "Cinder data volume must match configured size and device path."
  }

  assert {
    condition     = output.floating_ip == "198.51.100.88" && output.ssh_command == "ssh ubuntu@198.51.100.88" && output.public_url == "https://198.51.100.88"
    error_message = "Outputs must report Floating IP, ssh_command, and public_url."
  }

  assert {
    condition     = strcontains(openstack_compute_instance_v2.platform.user_data, "blkid -o value -s TYPE") && strcontains(openstack_compute_instance_v2.platform.user_data, "opentofu-workspaces") && strcontains(openstack_compute_instance_v2.platform.user_data, "nofail")
    error_message = "Rendered cloud-init must safely check blkid before formatting, persist nofail fstab mount, and initialize platform directories."
  }
}

run "reuses_existing_network_and_data_volume_offline_mode" {
  command = plan
  variables {
    create_network          = false
    existing_network_id     = "net-existing-0001"
    existing_subnet_id      = "sub-existing-0001"
    existing_data_volume_id = "vol-existing-0001"
    install_docker          = false
    public_hostname         = "range.example.edu.cn"
  }

  assert {
    condition     = length(openstack_networking_network_v2.platform) == 0 && length(openstack_networking_router_v2.platform) == 0 && length(openstack_blockstorage_volume_v3.data) == 0
    error_message = "Reuse mode must not create duplicate network, router, or Cinder data volume."
  }

  assert {
    condition     = strcontains(openstack_compute_instance_v2.platform.user_data, "INSTALL_DOCKER=\"false\"")
    error_message = "Offline mode must disable online Docker package installation in cloud-init."
  }
}

run "rejects_reuse_network_without_existing_ids" {
  command = plan
  variables {
    create_network = false
  }
  expect_failures = [openstack_networking_port_v2.platform]
}
