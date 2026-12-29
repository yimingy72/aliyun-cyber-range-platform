// Upgrade old fixtures to separate disks and multi-ID queries. Production never reads BlockDeviceMappings.
export function withEcsResponseContract(implementation: typeof fetch): typeof fetch {
  const disks = new Map<string, string[]>(),
    submittedTags = new Map<string, Array<{ TagKey: string; TagValue: string }>>(),
    instanceTags = new Map<string, Array<{ TagKey: string; TagValue: string }>>();
  const parseTags = (q: URLSearchParams) =>
    [...q.keys()]
      .filter((k) => /^Tag\.\d+\.Key$/.test(k))
      .map((k) => ({ TagKey: q.get(k)!, TagValue: q.get(k.replace('.Key', '.Value'))! }));
  return async (input, init) => {
    const query = new URLSearchParams(
        init?.method === 'POST' ? String(init.body ?? '') : new URL(String(input)).search,
      ),
      action = query.get('Action');
    if (action === 'RunInstances') {
      const tags = parseTags(query),
        rangeId = tags.find((t) => t.TagKey === 'RangeInstanceId')?.TagValue;
      if (rangeId) submittedTags.set(rangeId, tags);
    }
    if (action === 'DescribeDisks') {
      const id = query.get('InstanceId'),
        requested = query.get('DiskIds') ? (JSON.parse(query.get('DiskIds')!) as string[]) : null;
      const rows = [...disks]
        .filter(([iid]) => !id || iid === id)
        .flatMap(([InstanceId, ids]) =>
          ids
            .filter((d) => !requested || requested.includes(d))
            .map((DiskId, i) => ({
              DiskId,
              InstanceId,
              Type: i === 0 ? 'system' : 'data',
              DeleteWithInstance: true,
              Tags: { Tag: instanceTags.get(InstanceId) ?? [] },
            })),
        );
      return new Response(
        JSON.stringify({
          RequestId: 'fixture-disks',
          TotalCount: rows.length,
          PageNumber: 1,
          PageSize: 100,
          Disks: { Disk: rows },
        }),
        { status: 200 },
      );
    }
    const ids =
      action === 'DescribeInstances' && query.get('InstanceIds')
        ? (JSON.parse(query.get('InstanceIds')!) as string[])
        : [];
    const responses =
      ids.length > 1
        ? await Promise.all(
            ids.map((id) => {
              const url = new URL(String(input));
              url.searchParams.set('InstanceIds', JSON.stringify([id]));
              return implementation(url.toString(), init);
            }),
          )
        : [await implementation(input, init)];
    const response = responses.find((v) => !v.ok) ?? responses[0];
    if (action === 'RunInstances' && response.ok) {
      const created = (await response.clone().json()).InstanceIdSets?.InstanceIdSet ?? [],
        tags = parseTags(query);
      for (const id of Array.isArray(created) ? created : [created]) {
        disks.set(id, [`d-${id}`]);
        instanceTags.set(id, tags);
      }
    }
    if (action === 'DeleteInstances' && response.ok)
      for (const [k, id] of query) if (/^InstanceId\.\d+$/.test(k)) disks.delete(id);
    if (action !== 'DescribeInstances' || !response.ok) return response;
    const bodies = await Promise.all(responses.map((v) => v.json()));
    const body = bodies.find((v) => v.Code) ?? {
      ...bodies[0],
      Instances: { Instance: bodies.flatMap((v) => v.Instances?.Instance ?? []) },
    };
    body.Instances ??= { Instance: [] };
    body.RequestId ??= 'synthetic-ecs-request';
    body.PageNumber ??= Number(query.get('PageNumber') ?? 1);
    body.PageSize ??= Number(query.get('PageSize') ?? 100);
    if (ids.length) {
      body.Instances.Instance = body.Instances.Instance.filter((v: { InstanceId: string }) =>
        ids.includes(v.InstanceId),
      );
      body.TotalCount = body.Instances.Instance.length;
    } else body.TotalCount ??= body.Instances.Instance.length;
    for (const inst of body.Instances.Instance ?? []) {
      if (inst.BlockDeviceMappings) {
        disks.set(
          inst.InstanceId,
          inst.BlockDeviceMappings.BlockDeviceMapping.map((d: { DiskId: string }) => d.DiskId),
        );
        delete inst.BlockDeviceMappings;
      }
      const rangeId =
        inst.Tags?.Tag?.find((t: { TagKey: string }) => t.TagKey === 'RangeInstanceId')?.TagValue ??
        (query.get('Tag.1.Key') === 'RangeInstanceId' ? query.get('Tag.1.Value') : null);
      if (rangeId && submittedTags.has(rangeId))
        instanceTags.set(inst.InstanceId, submittedTags.get(rangeId)!);
      else if (inst.Tags?.Tag?.length) instanceTags.set(inst.InstanceId, inst.Tags.Tag);
    }
    return new Response(JSON.stringify(body), { status: response.status });
  };
}
