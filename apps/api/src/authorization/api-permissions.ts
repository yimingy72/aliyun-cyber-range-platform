import { WORKSPACE_SINGLE_POWER_PERMISSIONS, WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  WORKSPACE_SINGLE_RELEASE_PERMISSIONS, type PermissionKey } from './permission-catalog';

type ApiPermissionRule = { method: string; path: RegExp; all: PermissionKey[]; platform?: boolean };
// Business authorization is independent of OAuth scopes; delegated calls must pass both.
// Specific routes precede their collection/detail routes. Unknown operations fail closed.
export const API_PERMISSION_RULES: readonly ApiPermissionRule[] = [
  { method: 'GET', path: /^\/admin\/cloud-workspaces\/current$/, all: ['module.range.access'] },
  { method: 'GET', path: /^\/admin\/system-config\/instance-type-availability$/, all: ['module.range.access'] },
  { method: 'GET', path: /^\/admin\/cloud-contexts(?:\/[^/]+\/instance-type-availability)?$/, all: ['module.range.access'] },
  { method: 'GET', path: /^\/admin\/openstack\/flavors$/, all: ['module.range.access'] },
  { method: 'GET', path: /^\/admin\/platform-image-tags$/, all: ['range.image.read'] },
  { method: 'GET', path: /^\/admin\/platform-(?:container-)?images$/, all: ['range.image.read'] },
  { method: 'GET', path: /^\/admin\/openstack\/container-images$/, all: ['range.image.read'] },
  { method: 'POST', path: /^\/admin\/openstack\/container-images\/sync$/, all: ['platform.settings.manage'], platform: true },
  { method: 'POST', path: /^\/admin\/openstack\/container-images$/, all: ['range.image.write'] },
  { method: 'DELETE', path: /^\/admin\/openstack\/container-images\/[^/]+$/, all: ['range.image.delete'] },
  { method: 'GET', path: /^\/admin\/openstack\/containers\/hosts$/, all: ['platform.settings.manage'], platform: true },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/hosts\/[^/]+\/destroy$/, all: ['platform.settings.manage'], platform: true },
  { method: 'GET', path: /^\/admin\/openstack\/containers\/(?:leases|proxy-auth)$/, all: ['range.instance.read'] },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/[^/]+\/proxy-session$/, all: ['range.instance.read'] },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/single$/, all: ['range.instance.create'] },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/[^/]+\/(?:start|stop|reset)$/, all: ['range.instance.control'] },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/[^/]+\/snapshot$/, all: ['range.instance.control', 'range.image.write'] },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/[^/]+\/exec-token$/, all: ['range.instance.control', 'range.credentials.read'] },
  { method: 'POST', path: /^\/admin\/openstack\/containers\/[^/]+\/destroy$/, all: ['range.instance.destroy'] },
  { method: 'GET', path: /^\/admin\/openstack\/port-mappings$/, all: ['range.instance.read'] },
  { method: 'POST', path: /^\/admin\/openstack\/port-mappings$/, all: ['range.instance.control'] },
  { method: 'DELETE', path: /^\/admin\/openstack\/port-mappings\/[^/]+$/, all: ['range.instance.control'] },
  { method: 'GET', path: /^\/admin\/platform-images\/[^/]+\/openstack-properties$/, all: ['range.image.read'] },
  { method: 'POST', path: /^\/admin\/platform-images$/, all: ['range.image.write'] },
  { method: 'PATCH', path: /^\/admin\/platform-images\/[^/]+$/, all: ['range.image.write'] },
  { method: 'PUT', path: /^\/admin\/platform-images\/[^/]+\/tags$/, all: ['range.image.write'] },
  { method: 'POST', path: /^\/admin\/platform-images\/[^/]+\/(?:publish|unpublish)$/, all: ['range.image.publish'] },
  { method: 'DELETE', path: /^\/admin\/platform-images\/[^/]+(?:\/cloud-image)?$/, all: ['range.image.delete'] },
  { method: 'GET', path: /^\/admin\/image-catalog\/mogong$/, all: ['range.image.read'] },
  { method: 'POST', path: /^\/admin\/image-catalog\/mogong\/\d+\/collect$/, all: ['range.image.write'] },
  { method: 'DELETE', path: /^\/admin\/image-catalog\/custom\/[^/]+$/, all: ['range.image.delete'] },
  { method: 'GET', path: /^\/admin\/image-imports(?:\/[^/]+(?:\/slo\/segments)?)?$/, all: ['range.image.private.read'] },
  { method: 'POST', path: /^\/admin\/image-imports(?:\/[^/]+\/(?:complete|retry|slo\/segment-url))?$/, all: ['range.image.write'] },
  { method: 'PUT', path: /^\/admin\/image-imports\/[^/]+\/upload-stream$/, all: ['range.image.write'] },
  { method: 'GET', path: /^\/admin\/image-exports(?:\/[^/]+(?:\/download-stream)?)?$/, all: ['range.image.private.read'] },
  { method: 'POST', path: /^\/admin\/image-exports(?:\/[^/]+\/cancel)?$/, all: ['range.image.write'] },
  { method: 'GET', path: /^\/admin\/packed-images(?:\/[^/]+)?$/, all: ['range.image.private.read'] },
  { method: 'POST', path: /^\/admin\/packed-images\/[^/]+\/verify$/, all: ['range.image.write'] },
  { method: 'GET', path: /^\/admin\/scenarios\/mogong-archive(?:\/\d+)?$/, all: ['range.template.write'] },
  { method: 'GET', path: /^\/admin\/scenarios(?:\/[^/]+)?$/, all: ['range.template.read'] },
  { method: 'POST', path: /^\/admin\/scenarios(?:\/[^/]+\/(?:clone|validate-and-save))?$/, all: ['range.template.write'] },
  { method: 'PATCH', path: /^\/admin\/scenarios\/[^/]+$/, all: ['range.template.write'] },
  { method: 'POST', path: /^\/admin\/scenarios\/[^/]+\/(?:share|unshare)$/, all: ['range.template.publish'] },
  { method: 'DELETE', path: /^\/admin\/scenarios\/[^/]+$/, all: ['range.template.delete'] },
  { method: 'GET', path: /^\/admin\/provision-jobs(?:\/[^/]+(?:\/steps)?)?$/, all: ['range.job.read'] },
  { method: 'GET', path: /^\/admin\/ranges\/[^/]+\/access$/, all: ['range.orchestration.read', 'range.credentials.read'] },
  { method: 'GET', path: /^\/admin\/ranges(?:\/[^/]+(?:\/recovery\/(?:retry|destroy)|\/nodes\/[^/]+\/reset-preview)?)?$/, all: ['range.orchestration.read'] },
  { method: 'POST', path: /^\/admin\/ranges(?:\/launch|\/[^/]+\/create)?$/, all: ['range.orchestration.create'] },
  { method: 'PATCH', path: /^\/admin\/ranges\/[^/]+\/draft$/, all: ['range.orchestration.write'] },
  { method: 'DELETE', path: /^\/admin\/ranges\/[^/]+\/draft$/, all: ['range.orchestration.write'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/preview$/, all: ['range.orchestration.read'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/apply$/, all: ['range.orchestration.write', 'range.orchestration.control'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/templates$/, all: ['range.orchestration.read', 'range.template.write'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/sync-template$/, all: ['range.orchestration.write', 'range.template.write'] },
  { method: 'GET', path: /^\/admin\/ranges\/[^/]+\/delegated\/node-power$/, all: ['range.orchestration.read', 'range.orchestration.read_all', 'range.orchestration.control'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/delegated\/nodes\/[^/]+\/power$/, all: ['range.orchestration.read', 'range.orchestration.read_all', 'range.orchestration.control'] },
  { method: 'GET', path: /^\/admin\/ranges\/[^/]+\/delegated\/nodes\/[^/]+\/power\/[^/]+$/, all: ['range.orchestration.read', 'range.orchestration.read_all', 'range.orchestration.control'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/delegated-release$/, all: ['range.orchestration.read', 'range.orchestration.read_all', 'range.orchestration.destroy'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/destroy$/, all: ['range.orchestration.destroy'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/retry$/, all: ['range.orchestration.control'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/nodes\/[^/]+\/actions\/open-vnc$/, all: ['range.orchestration.read', 'range.credentials.read'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/nodes\/[^/]+\/actions\/(?:reset|start|stop|reboot|verify-dns|apply-dns)$/, all: ['range.orchestration.control'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/nodes\/[^/]+\/actions\/pack-image$/, all: ['range.orchestration.control', 'range.image.write'] },
  { method: 'POST', path: /^\/admin\/ranges\/[^/]+\/nodes\/[^/]+\/pack-image-validation$/, all: ['range.orchestration.read', 'range.image.read'] },
  { method: 'GET', path: /^\/admin\/instances\/[^/]+\/access$/, all: ['range.instance.read', 'range.credentials.read'] },
  { method: 'GET', path: /^\/admin\/instances\/networks$/, all: ['platform.settings.manage'], platform: true },
  { method: 'POST', path: /^\/admin\/instances\/networks\/(?:ensure|[^/]+\/(?:register-cleanup|destroy))$/, all: ['platform.settings.manage'], platform: true },
  { method: 'GET', path: /^\/admin\/instances(?:\/[^/]+(?:\/cloud-resource-status)?)?$/, all: ['range.instance.read'] },
  { method: 'GET', path: /^\/admin\/instances\/[^/]+\/reboot\/[^/]+$/, all: [...WORKSPACE_SINGLE_REBOOT_PERMISSIONS] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/reboot$/, all: [...WORKSPACE_SINGLE_REBOOT_PERMISSIONS] },
  { method: 'GET', path: /^\/admin\/instances\/[^/]+\/power\/[^/]+$/, all: [...WORKSPACE_SINGLE_POWER_PERMISSIONS] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/power$/, all: [...WORKSPACE_SINGLE_POWER_PERMISSIONS] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/lifecycle\/jobs\/[^/]+\/verify$/, all: [...WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/power\/jobs\/[^/]+\/verify$/, all: [...WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS] },
  { method: 'GET', path: /^\/admin\/instances\/[^/]+\/release\/[^/]+$/, all: [...WORKSPACE_SINGLE_RELEASE_PERMISSIONS] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/release$/, all: [...WORKSPACE_SINGLE_RELEASE_PERMISSIONS] },
  { method: 'POST', path: /^\/admin\/instances\/launch$/, all: ['range.instance.create'] },
  { method: 'POST', path: /^\/admin\/instances\/(?:[^/]+\/destroy|batches\/[^/]+\/destroy-all)$/, all: ['range.instance.destroy'] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/(?:retry|actions\/(?:start|stop|reboot|power))$/, all: ['range.instance.control'] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/actions\/open-vnc$/, all: ['range.instance.read', 'range.credentials.read'] },
  { method: 'POST', path: /^\/admin\/instances\/[^/]+\/actions\/pack-image$/, all: ['range.instance.control', 'range.image.write'] },
  ...(['power', 'expiry'] as const).flatMap((kind): ApiPermissionRule[] => [
    { method: 'GET', path: new RegExp(`^/admin/instance-${kind}/(?:single|single_batch)/[^/]+$`), all: ['range.instance.read'] },
    { method: 'GET', path: new RegExp(`^/admin/instance-${kind}/(?:range|range_batch)/[^/]+$`), all: ['range.orchestration.read'] },
    { method: 'GET', path: new RegExp(`^/admin/instance-${kind}/(?:single|single_batch)/[^/]+/preview$`), all: ['range.instance.control'] },
    { method: 'GET', path: new RegExp(`^/admin/instance-${kind}/(?:range|range_batch)/[^/]+/preview$`), all: ['range.orchestration.control'] },
    { method: 'POST', path: new RegExp(`^/admin/instance-${kind}/(?:single|single_batch)/[^/]+(?:/cancel|/jobs/[^/]+/verify)?$`), all: ['range.instance.control'] },
    { method: 'POST', path: new RegExp(`^/admin/instance-${kind}/(?:range|range_batch)/[^/]+(?:/cancel|/jobs/[^/]+/verify)?$`), all: ['range.orchestration.control'] },
  ]),
  { method: 'GET', path: /^\/admin\/ranges\/[^/]+\/class-hosts$/, all: ['range.orchestration.read', 'range.orchestration.read_all'] },
  ...(['instances', 'ranges'] as const).flatMap((collection): ApiPermissionRule[] => {
    const read = collection === 'instances' ? 'range.instance.read' : 'range.orchestration.read';
    return (['credentials', 'vnc'] as const).map(action => ({ method: 'POST', path: new RegExp(`^/admin/${collection}/[^/]+/class-hosts/${action}$`),
      all: [read, `${read}_all`, action === 'vnc' ? 'range.credentials.class_vnc_all' : 'range.credentials.class_read_all'] }));
  }),
  // Existing administrative services still apply their ownership and resource-state checks.
  ...['GET', 'POST', 'PATCH', 'DELETE'].map((method): ApiPermissionRule => ({ method,
    path: /^\/admin\/(?:system-config|cloud-contexts|cloud-workspaces|tencent-cloud|openstack|resource-alerts|billing|image-catalog|platform-container-images|platform-image-tags)(?:\/.*)?$/,
    all: ['platform.settings.manage'], platform: true })),
];

export function apiPermissionRule(method: string, path: string, body?: Record<string, unknown>) {
  const rule = API_PERMISSION_RULES.find((candidate) => candidate.method === method.toUpperCase() && candidate.path.test(path));
  if (!rule) return null;
  // Updating visibility through PATCH/collect must be as restricted as publish endpoints.
  if (/^\/admin\/platform-images(?:\/[^/]+)?$/.test(path) && ['POST', 'PATCH'].includes(method.toUpperCase()) && body?.visibility !== undefined) {
    return { ...rule, all: [...rule.all, 'range.image.publish' as const] };
  }
  if (path === '/admin/image-imports' && method.toUpperCase() === 'POST' && body?.visibility === 'platform') {
    return { ...rule, all: [...rule.all, 'range.image.publish' as const] };
  }
  return rule;
}

export function isWorkbenchResourceRoute(path: string) {
  return path === '/admin/workbench/home'
    || path === '/admin/workbench/instances'
    || path === '/admin/workbench/templates'
    || path === '/admin/workbench/images';
}

export function internallyAuthorizedRoute(method: string, path: string) {
  return method === 'GET' && (isWorkbenchResourceRoute(path) || path === '/admin/session' || path === '/admin/cloud-workspaces' || path === '/admin/cloud-workspaces/current')
    || method === 'POST' && path === '/admin/session/password'
    || /^\/admin\/cloud-workspaces\/[^/]+\/switch$/.test(path) && method === 'POST'
    || ['GET', 'POST'].includes(method) && /^\/admin\/instance-(?:power|expiry)\/teaching_single\/[^/]+(?:\/preview|\/cancel|\/jobs\/[^/]+\/verify)?$/.test(path)
    || /^\/admin\/learning\/theory(?:\/|$)/.test(path)
    || method === 'POST' && /^\/learner\/instances\/[^/]+\/(?:open-vnc|nodes\/[^/]+\/open-vnc|containers\/(?:proxy-session|exec-token))$/.test(path)
    || /^\/admin\/(?:authorization|teaching|identity|mcp)(?:\/|$)/.test(path);
}
