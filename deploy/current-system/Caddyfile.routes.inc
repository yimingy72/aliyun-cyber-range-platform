# Shared Caddy v2 route snippets for Cyber Range Platform.
# Imported by Caddyfile, Caddyfile.direct, Caddyfile.openstack, Caddyfile.openstack.http,
# and offline-rendered Caddyfiles from install-offline-bundle.sh.

(keycloak_and_mcp_routes) {
	handle /realms/* {
		reverse_proxy keycloak:8080 {
			header_up X-Forwarded-Proto {args[0]}
			header_up X-Forwarded-Host {http.request.hostport}
		}
	}

	handle /resources/* {
		reverse_proxy keycloak:8080 {
			header_up X-Forwarded-Proto {args[0]}
			header_up X-Forwarded-Host {http.request.hostport}
		}
	}

	handle /.well-known/oauth-protected-resource/mcp {
		reverse_proxy mcp:8787
	}

	handle /mcp/oauth/* {
		reverse_proxy mcp:8787
	}

	handle /.well-known/oauth-authorization-server {
		reverse_proxy mcp:8787
	}

	handle /mcp {
		reverse_proxy mcp:8787
	}

	handle /healthz {
		reverse_proxy mcp:8787
	}

	handle {
		reverse_proxy web:3000
	}
}

(vnc_proxy_headers) {
	flush_interval -1
	header_up -X-Vnc-Upstream
	header_up -X-Vnc-Upstream-Scheme
	header_up Host {http.request.hostport}
	header_up Origin {args[0]}://{http.request.hostport}
	header_up X-Real-IP {remote_host}
	header_up X-Forwarded-Host {http.request.hostport}
	header_up X-Forwarded-Proto {args[0]}
	header_up X-Forwarded-For {remote_host}
	header_up X-Forwarded-Prefix /vnc-proxy
}

(cyber_range_base_routes) {
	encode zstd gzip

	# Block external access to internal-only API routes, case-insensitively.
	@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)

	route {
		handle @internal_block {
			respond "Forbidden" 403
		}

		handle_path /api/* {
			reverse_proxy api:3001
		}

		import keycloak_and_mcp_routes https
	}
}

(cyber_range_openstack_routes) {
	encode zstd gzip

	# Allow container-host one-time TLS bootstrap callback strictly from allowed source IPs
	# (case-insensitive match for path /api/internal/openstack/container-hosts/bootstrap-tls).
	# All other /api/internal/* and /internal/* routes remain strictly blocked with 403.
	@bootstrap_tls {
		path_regexp (?i)^/api/internal/openstack/container-hosts/bootstrap-tls$
		remote_ip {$CADDY_BOOTSTRAP_ALLOWED_IPS:private_ranges}
	}

	# Block external access to internal-only API routes (bootstrap-tls, proxy-auth, etc.).
	# Case-insensitive regex blocks mixed-case variants as well as handle /api/internal/* and /internal/*.
	@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)

	@container_proxy path_regexp container_proxy ^/container-proxy/([A-Za-z0-9_.-]+)(/.*)?$

	route {
		# Streaming image import uploads (large qcow2/raw/vmdk bodies and extended timeouts).
		handle /api/admin/image-imports/* {
			request_body {
				max_size {$CADDY_IMAGE_IMPORT_MAX_BODY:50GB}
			}
			uri strip_prefix /api
			reverse_proxy api:3001 {
				flush_interval -1
				transport http {
					dial_timeout 30s
					read_timeout 2h
					write_timeout 2h
					response_header_timeout 2h
				}
			}
		}

		handle @bootstrap_tls {
			rewrite * /internal/openstack/container-hosts/bootstrap-tls
			reverse_proxy api:3001 {
				header_up X-Real-IP {remote_host}
				header_up X-Forwarded-Proto {http.request.scheme}
			}
		}

		handle @internal_block {
			respond "Forbidden" 403
		}

		handle_path /api/* {
			reverse_proxy api:3001
		}

		# OpenStack container interactive WebSocket exec terminal (single-use HMAC exec token).
		handle /ws/openstack/containers/* {
			reverse_proxy api:3001 {
				flush_interval -1
				transport http {
					dial_timeout 15s
					read_timeout 0
					write_timeout 0
				}
			}
		}

		# Authenticated single-container HTTP/WebSocket reverse proxy.
		# 1. Strip client-supplied internal headers before forward_auth.
		# 2. Verify short-lived HttpOnly proxy cookie or Bearer JWT via internal proxy-auth.
		# 3. Scrub Authorization & cr_cproxy/cr_vproxy cookies before forwarding upstream.
		handle @container_proxy {
			route {
				request_header -X-Container-Upstream
				request_header -X-Container-Owner-Id
				forward_auth api:3001 {
					uri /internal/openstack/containers/proxy-auth
					header_up -Upgrade
					header_up -Connection
					header_up X-Forwarded-Uri {http.request.orig_uri}
					copy_headers X-Container-Upstream X-Container-Owner-Id
				}
				request_header -Authorization
				request_header Cookie `(?:^|;\s*)(?:cr_cproxy|cr_vproxy)=[^;]*` ""
				request_header Cookie `^;\s*` ""
				@empty_cookie header_regexp Cookie `^\s*$`
				request_header @empty_cookie -Cookie
				@container_proxy_root expression `{re.container_proxy.2} == ""`
				rewrite @container_proxy_root /
				@container_proxy_sub expression `{re.container_proxy.2} != ""`
				rewrite @container_proxy_sub {re.container_proxy.2}
				reverse_proxy {http.request.header.X-Container-Upstream} {
					flush_interval -1
					header_up -Authorization
					header_up -X-Container-Upstream
					header_up -X-Container-Owner-Id
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Proto {http.request.scheme}
					header_up X-Forwarded-For {remote_host}
					transport http {
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
		}

		# OpenStack Nova noVNC dynamic multi-cloud proxy (WebSocket Upgrade + prefix strip + forward_auth).
		handle_path /vnc-proxy/* {
			route {
				request_header -X-Vnc-Upstream
				request_header -X-Vnc-Upstream-Scheme
				forward_auth api:3001 {
					uri /internal/openstack/vnc-proxy-auth
					header_up -Upgrade
					header_up -Connection
					header_up X-Forwarded-Uri {http.request.orig_uri}
					copy_headers X-Vnc-Upstream X-Vnc-Upstream-Scheme
				}
				@vnc_https {
					header X-Vnc-Upstream *
					header X-Vnc-Upstream-Scheme https
				}
				handle @vnc_https {
					reverse_proxy {http.request.header.X-Vnc-Upstream} {
						import vnc_proxy_headers https
						transport http {
							tls
							dial_timeout 15s
							read_timeout 0
							write_timeout 0
						}
					}
				}
				@vnc_http header X-Vnc-Upstream *
				handle @vnc_http {
					reverse_proxy {http.request.header.X-Vnc-Upstream} {
						import vnc_proxy_headers http
						transport http {
							dial_timeout 15s
							read_timeout 0
							write_timeout 0
						}
					}
				}
				handle {
					reverse_proxy {$OPENSTACK_NOVNC_UPSTREAM:host.docker.internal:6080} {
						import vnc_proxy_headers http
						transport http {
							dial_timeout 15s
							read_timeout 0
							write_timeout 0
						}
					}
				}
			}
		}

		import keycloak_and_mcp_routes {http.request.scheme}
	}
}
