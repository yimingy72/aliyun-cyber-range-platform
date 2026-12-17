mock_provider "openstack" {
  mock_resource "openstack_networking_port_v2" {
    defaults = {
      id            = "port-11111111-1111-1111-1111-111111111111"
      all_fixed_ips = ["10.0.1.25"]
    }
  }
  mock_resource "openstack_compute_instance_v2" {
    defaults = {
      id           = "srv-22222222-2222-2222-2222-222222222222"
      access_ip_v4 = "10.0.1.25"
    }
  }
  mock_resource "openstack_networking_floatingip_v2" {
    defaults = {
      id      = "fip-33333333-3333-3333-3333-333333333333"
      address = "203.0.113.42"
    }
  }
  mock_resource "openstack_networking_floatingip_associate_v2" {
    defaults = {
      id = "fipa-44444444-4444-4444-4444-444444444444"
    }
  }
}

variables {
  batch_id              = "batch-os-01"
  cloud_account_uid     = "project-0001"
  region                = "RegionOne"
  zone_id               = "nova"
  network_id            = "net-shared-0001"
  subnet_id             = "sub-shared-0001"
  security_group_id     = "sg-shared-0001"
  external_network_name = "public"
  member_user_data = {
    ephemeral_private = "#cloud-config\npassword: FixtureSecret123!\n"
    cinder_public     = "#cloud-config\npassword: FixtureSecret456!\n"
  }
  members = {
    ephemeral_private = {
      instance_name      = "os-lab-01"
      image_id           = "img-ubuntu-2404"
      flavor_name        = "m1.medium"
      boot_from_volume   = false
      allocate_public_ip = false
      creation_intent_id = "intent-01"
      owner_user_id      = "user-01"
    }
    cinder_public = {
      instance_name      = "os-lab-02"
      image_id           = "img-ubuntu-2404"
      flavor_id          = "flv-2c4g"
      fixed_ip           = "10.0.1.50"
      boot_from_volume   = true
      system_disk_size   = 60
      volume_type        = "ssd"
      allocate_public_ip = true
      creation_intent_id = "intent-02"
      owner_user_id      = "user-02"
    }
  }
}

run "plans_dual_boot_modes_and_optional_floating_ip" {
  command = plan

  assert {
    condition     = openstack_compute_instance_v2.members["ephemeral_private"].image_id == "img-ubuntu-2404" && length(openstack_compute_instance_v2.members["ephemeral_private"].block_device) == 0
    error_message = "Ephemeral member must boot directly from image_id without block_device."
  }

  assert {
    condition     = openstack_compute_instance_v2.members["cinder_public"].image_id != "img-ubuntu-2404" && length(openstack_compute_instance_v2.members["cinder_public"].block_device) == 1 && openstack_compute_instance_v2.members["cinder_public"].block_device[0].uuid == "img-ubuntu-2404" && openstack_compute_instance_v2.members["cinder_public"].block_device[0].destination_type == "volume" && openstack_compute_instance_v2.members["cinder_public"].block_device[0].volume_size == 60 && openstack_compute_instance_v2.members["cinder_public"].block_device[0].delete_on_termination
    error_message = "Boot-from-volume member must create a bootable Cinder volume block_device."
  }

  assert {
    condition     = length(openstack_networking_floatingip_v2.members) == 1 && contains(keys(openstack_networking_floatingip_v2.members), "cinder_public") && openstack_networking_floatingip_v2.members["cinder_public"].pool == "public"
    error_message = "Only members with allocate_public_ip = true may allocate a Floating IP."
  }

  assert {
    condition     = openstack_compute_instance_v2.members["ephemeral_private"].metadata["CreatedBy"] == "cyber-range-platform" && openstack_compute_instance_v2.members["cinder_public"].metadata["BatchId"] == "batch-os-01"
    error_message = "Nova metadata must carry tracking identifiers for orphan inspection."
  }
}

run "exports_structured_member_and_inventory_outputs" {
  command = apply

  assert {
    condition     = output.members["cinder_public"].floating_ip_address == "203.0.113.42" && output.members["ephemeral_private"].floating_ip_id == null && output.members["ephemeral_private"].public_ip == ""
    error_message = "Outputs must accurately report Floating IP assignment per member."
  }

  assert {
    condition     = length(output.resource_inventory.host_ids) == 2 && length(output.resource_inventory.port_ids) == 2 && length(output.resource_inventory.floating_ip_ids) == 1 && length(output.resource_inventory.owned_network.network_ids) == 0 && output.resource_inventory.referenced_network.network_id == "net-shared-0001"
    error_message = "Shared network must stay referenced rather than batch-owned."
  }
}

run "empty_batch_destroys_cleanly_without_touching_shared_network" {
  command = plan
  variables {
    members          = {}
    member_user_data = {}
  }

  assert {
    condition     = length(openstack_compute_instance_v2.members) == 0 && length(openstack_networking_port_v2.members) == 0 && length(openstack_networking_floatingip_v2.members) == 0
    error_message = "Empty batch must leave zero batch-owned compute or floating IP resources."
  }
}

run "rejects_member_without_flavor" {
  command = plan
  variables {
    member_user_data = {}
    members = {
      broken = {
        instance_name = "broken-host"
        image_id      = "img-ubuntu-2404"
      }
    }
  }
  expect_failures = [var.members]
}

run "rejects_public_member_without_floating_ip_pool" {
  command = plan
  variables {
    external_network_name = ""
    external_network_id   = ""
  }
  expect_failures = [openstack_networking_floatingip_v2.members]
}

run "supports_neutron_tag_degradation_and_member_scoped_floatingip_dependency" {
  command = apply
  variables {
    enable_neutron_tags = false
    member_user_data = {
      public_a = "#cloud-config\npassword: SecretA123!\n"
      public_b = "#cloud-config\npassword: SecretB123!\n"
    }
    members = {
      public_a = {
        instance_name      = "os-pub-a"
        image_id           = "img-ubuntu-2404"
        flavor_name        = "m1.medium"
        allocate_public_ip = true
        creation_intent_id = "intent-a"
        owner_user_id      = "user-a"
      }
      public_b = {
        instance_name      = "os-pub-b"
        image_id           = "img-ubuntu-2404"
        flavor_name        = "m1.medium"
        allocate_public_ip = true
        creation_intent_id = "intent-b"
        owner_user_id      = "user-b"
      }
    }
  }

  assert {
    condition     = openstack_networking_port_v2.members["public_a"].tags == null && openstack_networking_floatingip_v2.members["public_a"].tags == null && strcontains(openstack_networking_port_v2.members["public_a"].description, "RangeInstanceId=public_a")
    error_message = "enable_neutron_tags=false must omit Neutron tags and preserve RangeInstanceId in port/FIP descriptions."
  }

  assert {
    condition     = length(openstack_networking_floatingip_associate_v2.members) == 2 && openstack_networking_floatingip_associate_v2.members["public_a"].port_id == openstack_networking_port_v2.members["public_a"].id && openstack_networking_floatingip_associate_v2.members["public_b"].port_id == openstack_networking_port_v2.members["public_b"].id
    error_message = "Each public member must associate its Floating IP through its own member-scoped compute port reference."
  }
}
