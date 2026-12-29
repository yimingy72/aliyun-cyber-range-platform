import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenTofuRunner } from '@aliyun-cyber-range/iac-runner';
import {
  APPLY_PENDING_FILE,
  assertDestroyComplete,
  assertWorkspaceCanApply,
  completeApply,
  hasUnresolvedApply,
  readPendingApplyEvidence,
  readWorkspaceState,
  recordApplyPlan,
} from '../src/provisioning/opentofu-state-evidence';
import { fixturePlan, fixtureState } from './opentofu-state-fixture';

describe('persisted apply evidence', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tofu-evidence-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const write = (d: string, state: unknown) =>
    fs.writeFile(path.join(d, 'terraform.tfstate'), JSON.stringify(state));
  const pendingPath = () => path.join(dir, APPLY_PENDING_FILE);
  const fresh = async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
  };
  const runPlanApply = async (
    runner: OpenTofuRunner,
    opts: { workspaceDir: string; planFilePath: string },
    jobId?: string,
  ) => {
    await runner.plan(opts);
    await recordApplyPlan(dir, await runner.showPlan(opts), jobId);
    await runner.apply(opts);
    await completeApply(dir);
  };

  it('tracks ancestor serials, permits fresh generations after destroy, completes recovered/replaced applies & enforces DB/empty-marker guards', async () => {
    await write(dir, { ...fixtureState, serial: 7 });
    await recordApplyPlan(dir, fixturePlan, 'source-job');
    expect(JSON.parse(await fs.readFile(pendingPath(), 'utf8'))).toMatchObject({
      priorLineage: 'test-lineage',
      priorSerial: 7,
    });
    await write(dir, { ...fixtureState, serial: 6 });
    await expect(assertWorkspaceCanApply(dir, true)).rejects.toThrow('recovery');

    for (const invalid of [-1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1]) {
      await fresh();
      await write(dir, { ...fixtureState, serial: 7 });
      await recordApplyPlan(dir, fixturePlan, 'source-job');
      await fs.writeFile(
        pendingPath(),
        JSON.stringify({ ...JSON.parse(await fs.readFile(pendingPath(), 'utf8')), priorSerial: invalid }),
      );
      await expect(readPendingApplyEvidence(dir)).rejects.toThrow('pending creation evidence is malformed');
    }

    // Completed apply -> verified destroy -> new generation
    await fresh();
    await recordApplyPlan(dir, fixturePlan);
    await write(dir, fixtureState);
    await expect(assertWorkspaceCanApply(dir)).resolves.toMatchObject({ lineage: 'test-lineage' });
    await completeApply(dir);
    await expect(fs.stat(pendingPath())).rejects.toThrow();
    const prior = (await readWorkspaceState(dir, true))!;
    await write(dir, { ...fixtureState, serial: prior.serial + 1, resources: [] });
    await assertDestroyComplete(dir, prior, false);
    await expect(assertWorkspaceCanApply(dir)).resolves.toMatchObject({ instances: [] });
    await expect(recordApplyPlan(dir, fixturePlan, 'new-create-job')).resolves.toBeUndefined();
    expect(await fs.readFile(pendingPath(), 'utf8')).toContain('new-create-job');

    // Replacement old ID refused until new ID appears; targeted drift retains evidence
    await fresh();
    await write(dir, fixtureState);
    await recordApplyPlan(dir, fixturePlan);
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
    const replaced = structuredClone(fixtureState);
    replaced.resources[0].instances[0].attributes.id = 'new-fixture-id';
    await write(dir, replaced);
    await expect(completeApply(dir)).resolves.toBeUndefined();

    await fresh();
    const tPlan = {
      planned_values: {
        root_module: { resources: [{ mode: 'managed', address: 'terraform_data.network' }] },
      },
      resource_changes: [
        { mode: 'managed', address: 'terraform_data.network', change: { actions: ['create'] } },
      ],
    };
    await write(dir, fixtureState);
    await recordApplyPlan(dir, tPlan, 'update-job', 'targeted');
    const drifted = structuredClone(fixtureState);
    drifted.serial += 1;
    drifted.resources.push({
      mode: 'managed',
      type: 'terraform_data',
      name: 'network',
      instances: [{ attributes: { id: 'network-id' } }],
    });
    drifted.resources[0].instances[0].attributes.id = 'unexpected-fixture-id';
    await write(dir, drifted);
    await expect(completeApply(dir)).rejects.toThrow('recovery is required');
    expect(await hasUnresolvedApply(dir, await readWorkspaceState(dir, true))).toBe(true);

    // Unresolved apply after destroy, legacy empty marker, and missing workspace DB flag
    await write(dir, { ...fixtureState, resources: [] });
    const emptyPrior = (await readWorkspaceState(dir))!;
    expect(await hasUnresolvedApply(dir, emptyPrior)).toBe(true);
    await expect(assertDestroyComplete(dir, emptyPrior, true)).rejects.toThrow('outcome is unknown');
    await expect(fs.stat(pendingPath())).resolves.toBeDefined();

    await fresh();
    await write(dir, fixtureState);
    await fs.writeFile(pendingPath(), '');
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
    await fresh();
    await expect(readWorkspaceState(dir, true)).rejects.toThrow('recovery is required');
    await expect(assertWorkspaceCanApply(dir, true)).rejects.toThrow('recovery is required');
  });

  it.each(['no-state', 'empty', 'partial', 'tainted', 'deposed'])(
    'blocks retry after an unknown apply with %s state',
    async (scenario) => {
      await recordApplyPlan(dir, {
        planned_values: {
          root_module: {
            resources: [
              ...fixturePlan.planned_values.root_module.resources,
              { mode: 'managed', address: 'terraform_data.second' },
            ],
          },
        },
      });
      if (scenario !== 'no-state') {
        const state = structuredClone(fixtureState) as any;
        if (scenario === 'empty') state.resources = [];
        if (scenario === 'tainted') state.resources[0].instances[0].status = 'tainted';
        if (scenario === 'deposed') state.resources[0].instances[0].deposed = 'old';
        await write(dir, state);
      }
      await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
      await expect(completeApply(dir)).rejects.toThrow('recovery is required');
      expect(await fs.readFile(pendingPath(), 'utf8')).toContain('terraform_data.second');
    },
  );

  it.each(['empty', 'invalid', 'wrong-lineage', 'retained-resource', 'serial-backward'])(
    'refuses false destroy success for %s state',
    async (scenario) => {
      await write(dir, fixtureState);
      const prior = (await readWorkspaceState(dir))!,
        state = { ...fixtureState, serial: 2, resources: [] } as any;
      if (scenario === 'empty') await fs.writeFile(path.join(dir, 'terraform.tfstate'), '');
      else if (scenario === 'invalid') await write(dir, { version: 4 });
      else {
        if (scenario === 'wrong-lineage') state.lineage = 'other';
        if (scenario === 'retained-resource') state.resources = fixtureState.resources;
        if (scenario === 'serial-backward') state.serial = 0;
        await write(dir, state);
      }
      await expect(assertDestroyComplete(dir, prior, false)).rejects.toThrow();
    },
  );

  // Real OpenTofu CLI tests (kept intact for CI where `tofu` binary is installed)
  it('reads actual OpenTofu plan/state and verifies a destroy using only local terraform_data', async () => {
    await fs.writeFile(
      path.join(dir, 'main.tf'),
      'resource "terraform_data" "one" { input = "local-only" }\nresource "terraform_data" "two" { input = "local-only" }\n',
    );
    const runner = new OpenTofuRunner(),
      opts = { workspaceDir: dir, planFilePath: path.join(dir, 'plan') };
    await runner.init(opts);
    await runPlanApply(runner, opts);
    const prior = (await readWorkspaceState(dir, true))!;
    expect(prior.instances).toHaveLength(2);
    await runner.destroy(opts);
    await expect(assertDestroyComplete(dir, prior, false)).resolves.toBeUndefined();
  }, 30000);

  it('completes a targeted network apply with existing resources outside the plan, then verifies the full apply', async () => {
    const main = path.join(dir, 'main.tf'),
      existing = 'resource "terraform_data" "existing" { input = "existing host" }\n';
    await fs.writeFile(main, existing);
    const runner = new OpenTofuRunner(),
      opts = { workspaceDir: dir, planFilePath: path.join(dir, 'plan') };
    await runner.init(opts);
    await runPlanApply(runner, opts);
    const before = (await readWorkspaceState(dir, true))!;
    await fs.writeFile(
      main,
      `${existing}\nresource "terraform_data" "network" { input = "new network" }\nresource "terraform_data" "host" { input = terraform_data.network.id }\n`,
    );
    await runner.plan({ ...opts, targets: ['terraform_data.network'] });
    const netPlan = await runner.showPlan<{
      planned_values: { root_module: { resources: { address: string }[] } };
    }>(opts);
    expect(netPlan.planned_values.root_module.resources.map((i) => i.address)).toEqual([
      'terraform_data.network',
    ]);
    await recordApplyPlan(dir, netPlan, 'update-job', 'targeted');
    await runner.apply(opts);
    await completeApply(dir);
    const withNet = (await assertWorkspaceCanApply(dir, true))!;
    expect(withNet.instances.map((i) => i.address).sort()).toEqual([
      'terraform_data.existing',
      'terraform_data.network',
    ]);
    expect(withNet.instances.find((i) => i.address === 'terraform_data.existing')?.attributes.id).toBe(
      before.instances[0].attributes.id,
    );
    await runPlanApply(runner, opts, 'update-job');
    expect((await assertWorkspaceCanApply(dir, true))!.instances.map((i) => i.address).sort()).toEqual([
      'terraform_data.existing',
      'terraform_data.host',
      'terraform_data.network',
    ]);
  }, 30000);

  it('blocks blind retry after a real failed provisioner, destroys tracked local resources and retains uncertainty', async () => {
    await fs.writeFile(
      path.join(dir, 'main.tf'),
      'resource "terraform_data" "broken" {\n  provisioner "local-exec" { command = "exit 1" }\n}\n',
    );
    const runner = new OpenTofuRunner(),
      opts = { workspaceDir: dir, planFilePath: path.join(dir, 'plan') };
    await runner.init(opts);
    await runner.plan(opts);
    await recordApplyPlan(dir, await runner.showPlan(opts));
    await expect(runner.apply(opts)).rejects.toThrow();
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
    const prior = (await readWorkspaceState(dir, true))!;
    expect(prior.instances.some((i) => i.tainted)).toBe(true);
    await runner.destroy(opts);
    await expect(assertDestroyComplete(dir, prior, true)).rejects.toThrow('outcome is unknown');
    expect((await readWorkspaceState(dir, true))!.instances).toEqual([]);
    await expect(fs.stat(pendingPath())).resolves.toBeDefined();
  }, 30000);
});
