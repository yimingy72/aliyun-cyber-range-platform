terraform {
  required_version = ">= 1.13.1"

  required_providers {
    openstack = {
      source  = "terraform-provider-openstack/openstack"
      version = "~> 3.0"
    }
  }
}

provider "openstack" {
  cloud    = trimspace(var.openstack_cloud) != "" ? trimspace(var.openstack_cloud) : null
  region   = trimspace(var.region) != "" ? trimspace(var.region) : null
  insecure = var.openstack_insecure
}
