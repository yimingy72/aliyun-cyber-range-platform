// Test-only preload. Bind a private shared directory into the isolated API and worker.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const dir = process.env.TEACHING_FIXTURE_STATE;
assert(dir && process.env.TEACHING_FIXTURE_REGION && process.env.TEACHING_FIXTURE_KEY);
fs.mkdirSync(dir, { recursive: true });
const region = process.env.TEACHING_FIXTURE_REGION;
const key = process.env.TEACHING_FIXTURE_KEY;
const original = globalThis.fetch;
const tagRows = (tags) => ({ Tag: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) });
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 15);
const file = (rangeId) => path.join(dir, `${digest(rangeId)}.json`);
const read = (rangeId) =>
  fs.existsSync(file(rangeId)) ? JSON.parse(fs.readFileSync(file(rangeId), 'utf8')) : null;
const save = (rangeId, data) => {
  const tmp = `${file(rangeId)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file(rangeId));
};
const all = () =>
  fs
    .readdirSync(dir)
    .filter((name) => /^[a-f0-9]+\.json$/.test(name))
    .flatMap((name) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))];
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    });
const possible = () => all().flatMap((row) => row.hosts);
const page = (query, rows, container, item) =>
  Response.json({
    RequestId: 'isolated-range',
    TotalCount: rows.length,
    PageNumber: Number(query.get('PageNumber') || 1),
    PageSize: Number(query.get('PageSize') || 100),
    [container]: { [item]: rows },
  });
if (process.env.TEACHING_FIXTURE_REPLACE_TOFU === '1') {
  assert.equal(process.env.RANGE_PROVISIONER_MODE, 'opentofu');
  const {
    OpenTofuRangeProvisioner,
  } = require('/app/apps/api/dist/apps/api/src/provisioning/open-tofu-range-provisioner.js');
  OpenTofuRangeProvisioner.prototype.create = async function (input) {
    assert.equal(input.runtimeConfig.defaultRegion, region);
    assert.equal(input.runtimeConfig.accessKeyId, key);
    const definitions = input.topologySpec?.hosts ?? input.compiledProvisionSpec?.hosts;
    assert(definitions?.length);
    await input.onExecutionZoneSelected?.(input.runtimeConfig.defaultZoneId);
    await input.onApplyStart?.();
    const hosts = definitions.map(({ key: hostKey, name }, index) => {
      const suffix = digest(`${input.rangeInstanceId}:${input.billingTags.PlatformCreateJobId}:${hostKey}`);
      const InstanceId = `i-${suffix}`;
      const publicIp = `203.0.113.${11 + index}`;
      const tags = { ...input.billingTags, CreatedBy: 'cyber-range-platform', PlatformHostKey: hostKey };
      return {
        key: hostKey,
        instance: {
          InstanceId,
          InstanceName: name,
          RegionId: region,
          Status: 'Running',
          PublicIpAddress: { IpAddress: [publicIp] },
          VpcAttributes: { PrivateIpAddress: { IpAddress: [`10.233.1.${11 + index}`] } },
          Tags: tagRows(tags),
        },
        disk: {
          DiskId: `d-${suffix}`,
          InstanceId,
          Type: 'system',
          DeleteWithInstance: true,
          Tags: tagRows(tags),
        },
      };
    });
    const summary = {
      mode: 'opentofu',
      hostIds: Object.fromEntries(hosts.map((row) => [row.key, row.instance.InstanceId])),
      systemDiskIds: Object.fromEntries(hosts.map((row) => [row.key, row.disk.DiskId])),
    };
    save(input.rangeInstanceId, { rangeId: input.rangeInstanceId, hosts, summary });
    for (const row of hosts)
      await input.onResourceCreated?.({
        address: `module.range.alicloud_instance.hosts[${JSON.stringify(row.key)}]`,
        providerResourceType: 'alicloud_instance',
        id: row.instance.InstanceId,
        type: 'ecs',
      });
    if (globalThis.rangeFixtureFailAfterCreate) {
      globalThis.rangeFixtureFailAfterCreate = false;
      throw new Error('Isolated temporary response after confirmed resource creation');
    }
    return {
      accessEntry: {
        hostRole: hosts[0].key,
        publicIp: '203.0.113.11',
        privateIp: '10.233.1.11',
        ssh: 'fixture-private',
      },
      resourceSummary: summary,
    };
  };
  OpenTofuRangeProvisioner.prototype.inspectResources = async function (input) {
    return read(input.rangeInstanceId)?.summary ?? null;
  };
  OpenTofuRangeProvisioner.prototype.destroy = async function (input) {
    assert.equal(input.runtimeConfig.defaultRegion, region);
    assert.equal(input.runtimeConfig.accessKeyId, key);
    await input.assertRecoveryClaim?.();
    try {
      fs.unlinkSync(file(input.rangeInstanceId));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
}
globalThis.fetch = async function (input, ...args) {
  const url = new URL(String(input?.url || input));
  if (url.hostname !== `ecs.${region}.aliyuncs.com`) {
    if (
      !new Set(
        (
          process.env.TEACHING_FIXTURE_LOCAL_HOSTS ??
          'localhost,127.0.0.1,r12-keycloak,training-login-keycloak,host.docker.internal,r12-api'
        ).split(','),
      ).has(url.hostname)
    )
      throw new Error('Unexpected external request in isolated range verification');
    return original(input, ...args);
  }
  const query = url.searchParams;
  assert.equal(query.get('AccessKeyId'), key);
  switch (query.get('Action')) {
    case 'DescribeInstances': {
      const ids = JSON.parse(query.get('InstanceIds') || '[]');
      return page(
        query,
        possible()
          .map((row) => row.instance)
          .filter((row) => ids.includes(row.InstanceId)),
        'Instances',
        'Instance',
      );
    }
    case 'DescribeDisks': {
      const id = query.get('InstanceId');
      const ids = JSON.parse(query.get('DiskIds') || '[]');
      return page(
        query,
        possible()
          .map((row) => row.disk)
          .filter((row) => row.InstanceId === id || ids.includes(row.DiskId)),
        'Disks',
        'Disk',
      );
    }
    case 'StartInstance':
    case 'StopInstance':
    case 'RebootInstance': {
      const id = query.get('InstanceId');
      const state = all().find((item) => item.hosts.some((row) => row.instance.InstanceId === id));
      assert(state);
      const host = state.hosts.find((row) => row.instance.InstanceId === id);
      host.instance.Status = query.get('Action') === 'StopInstance' ? 'Stopped' : 'Running';
      save(state.rangeId, state);
      return Response.json({ RequestId: 'isolated-power' });
    }
    case 'DescribeImages': {
      const ImageId = query.get('ImageId');
      return page(query, ImageId ? [{ ImageId, Status: 'Available', Size: 40 }] : [], 'Images', 'Image');
    }
    default:
      throw new Error(`Unexpected provider operation ${query.get('Action')}`);
  }
};
