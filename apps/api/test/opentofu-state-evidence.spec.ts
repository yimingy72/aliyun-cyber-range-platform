import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenTofuRunner } from '@aliyun-cyber-range/iac-runner';
import { APPLY_PENDING_FILE, assertWorkspaceCanApply, readWorkspaceState, readPendingApplyEvidence, recordApplyPlan, completeApply, hasUnresolvedApply, assertDestroyComplete } from '../src/provisioning/opentofu-state-evidence';
import { fixturePlan, fixtureState } from './opentofu-state-fixture';

describe('persisted apply evidence', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tofu-evidence-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const write = (dir: string, state: unknown) => fs.writeFile(path.join(dir, 'terraform.tfstate'), JSON.stringify(state));
  it('records the existing ancestor serial and refuses to apply from a restored older state',async()=>{
    await write(dir,{...fixtureState,serial:7});
    await recordApplyPlan(dir,fixturePlan,'source-job');
    expect(JSON.parse(await fs.readFile(path.join(dir,APPLY_PENDING_FILE),'utf8'))).toMatchObject({priorLineage:'test-lineage',priorSerial:7});
    await write(dir,{...fixtureState,serial:6});
    await expect(assertWorkspaceCanApply(dir,true)).rejects.toThrow('recovery');
  });
  it.each([-1,1.5,'7',Number.MAX_SAFE_INTEGER+1])('rejects malformed ancestor serial metadata %s',async invalid=>{
    await write(dir,{...fixtureState,serial:7});await recordApplyPlan(dir,fixturePlan,'source-job');
    const file=path.join(dir,APPLY_PENDING_FILE);const pending=JSON.parse(await fs.readFile(file,'utf8'));
    pending.priorSerial=invalid;await fs.writeFile(file,JSON.stringify(pending));
    await expect(readPendingApplyEvidence(dir)).rejects.toThrow('pending creation evidence is malformed');
  });

  it('ends completed apply evidence after verified destruction and permits a new generation', async () => {
    await recordApplyPlan(dir, fixturePlan);
    await write(dir, fixtureState);
    await completeApply(dir);
    const prior = (await readWorkspaceState(dir, true))!;
    await write(dir, { ...fixtureState, serial: prior.serial + 1, resources: [] });
    await assertDestroyComplete(dir, prior, false);
    await expect(assertWorkspaceCanApply(dir)).resolves.toMatchObject({ instances: [] });
    await expect(recordApplyPlan(dir, fixturePlan, 'new-create-job')).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(dir, APPLY_PENDING_FILE), 'utf8')).toContain('new-create-job');
  });

  it.each(['no-state', 'empty', 'partial', 'tainted', 'deposed'])('blocks retry after an unknown apply with %s state', async scenario => {
    await recordApplyPlan(dir, { planned_values: { root_module: { resources: [
      ...fixturePlan.planned_values.root_module.resources, { mode: 'managed', address: 'terraform_data.second' },
    ] } } });
    if (scenario !== 'no-state') {
      const state = structuredClone(fixtureState) as any;
      if (scenario === 'empty') state.resources = [];
      if (scenario === 'tainted') state.resources[0].instances[0].status = 'tainted';
      if (scenario === 'deposed') state.resources[0].instances[0].deposed = 'old';
      await write(dir, state);
    }
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
    await expect(completeApply(dir)).rejects.toThrow('recovery is required');
    expect(await fs.readFile(path.join(dir, APPLY_PENDING_FILE), 'utf8')).toContain('terraform_data.second');
  });

  it('allows a failed command with fully persisted final resources to recover without discarding state', async () => {
    await recordApplyPlan(dir, fixturePlan);
    await write(dir, fixtureState);
    await expect(assertWorkspaceCanApply(dir)).resolves.toMatchObject({ lineage: 'test-lineage' });
    await completeApply(dir);
    await expect(fs.stat(path.join(dir, APPLY_PENDING_FILE))).rejects.toThrow();
    await fs.rm(path.join(dir, 'terraform.tfstate'));
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
  });

  it('does not mistake a replacement old ID for a completed replacement when the new create response was lost', async () => {
    await write(dir, fixtureState);
    await recordApplyPlan(dir, fixturePlan);
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
    const replaced = structuredClone(fixtureState);
    replaced.resources[0].instances[0].attributes.id = 'new-fixture-id';
    await write(dir, replaced);
    await expect(completeApply(dir)).resolves.toBeUndefined();
  });

  it('uses the database apply flag when the whole workspace was lost', async () => {
    await expect(readWorkspaceState(dir, true)).rejects.toThrow('recovery is required');
    await expect(assertWorkspaceCanApply(dir, true)).rejects.toThrow('recovery is required');
  });

  it.each(['empty', 'invalid', 'wrong-lineage', 'retained-resource', 'serial-backward'])('refuses false destroy success for %s state', async scenario => {
    await write(dir, fixtureState);
    const prior = (await readWorkspaceState(dir))!;
    const state = { ...fixtureState, serial: 2, resources: [] } as any;
    if (scenario === 'empty') await fs.writeFile(path.join(dir, 'terraform.tfstate'), '');
    else if (scenario === 'invalid') await write(dir, { version: 4 });
    else {
      if (scenario === 'wrong-lineage') state.lineage = 'other';
      if (scenario === 'retained-resource') state.resources = fixtureState.resources;
      if (scenario === 'serial-backward') state.serial = 0;
      await write(dir, state);
    }
    await expect(assertDestroyComplete(dir, prior, false)).rejects.toThrow();
  });

  it('retains unresolved apply evidence after known resources have been destroyed', async () => {
    await recordApplyPlan(dir, fixturePlan);
    await write(dir, { ...fixtureState, resources: [] });
    const prior = (await readWorkspaceState(dir))!;
    expect(await hasUnresolvedApply(dir, prior)).toBe(true);
    await expect(assertDestroyComplete(dir, prior, true)).rejects.toThrow('outcome is unknown');
    await expect(fs.stat(path.join(dir, APPLY_PENDING_FILE))).resolves.toBeDefined();
  });

  it('treats the old empty apply marker as unresolved', async () => {
    await write(dir, fixtureState);
    await fs.writeFile(path.join(dir, APPLY_PENDING_FILE), '');
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
  });

  it('reads actual OpenTofu plan/state and verifies a destroy using only local terraform_data', async () => {
    await fs.writeFile(path.join(dir, 'main.tf'), 'resource "terraform_data" "one" { input = "local-only" }\nresource "terraform_data" "two" { input = "local-only" }\n');
    const runner = new OpenTofuRunner();
    const options = { workspaceDir: dir };
    await runner.init(options);
    const planFilePath = path.join(dir, 'plan');
    await runner.plan({ ...options, planFilePath });
    await recordApplyPlan(dir, await runner.showPlan({ ...options, planFilePath }));
    await runner.apply({ ...options, planFilePath });
    await completeApply(dir);
    const prior = (await readWorkspaceState(dir, true))!;
    expect(prior.instances).toHaveLength(2);
    await runner.destroy(options);
    await expect(assertDestroyComplete(dir, prior, false)).resolves.toBeUndefined();
  }, 30000);

  it('completes a targeted network apply with existing resources outside the plan, then verifies the full apply', async () => {
    const main = path.join(dir, 'main.tf');
    const existing = 'resource "terraform_data" "existing" { input = "existing host" }\n';
    await fs.writeFile(main, existing);
    const runner = new OpenTofuRunner();
    const options = { workspaceDir: dir, planFilePath: path.join(dir, 'plan') };
    await runner.init(options);
    await runner.plan(options);
    await recordApplyPlan(dir, await runner.showPlan(options));
    await runner.apply(options);
    await completeApply(dir);
    const before = (await readWorkspaceState(dir, true))!;

    await fs.writeFile(main, `${existing}
resource "terraform_data" "network" { input = "new network" }
resource "terraform_data" "host" { input = terraform_data.network.id }
`);
    await runner.plan({ ...options, targets: ['terraform_data.network'] });
    const networkPlan = await runner.showPlan<{ planned_values: { root_module: { resources: { address: string }[] } } }>(options);
    expect(networkPlan.planned_values.root_module.resources.map(item => item.address))
      .toEqual(['terraform_data.network']);
    await recordApplyPlan(dir, networkPlan, 'update-job', 'targeted');
    await runner.apply(options);
    await completeApply(dir);
    const withNetwork = (await assertWorkspaceCanApply(dir, true))!;
    expect(withNetwork.instances.map(item => item.address).sort())
      .toEqual(['terraform_data.existing', 'terraform_data.network']);
    expect(withNetwork.instances.find(item => item.address === 'terraform_data.existing')?.attributes.id)
      .toBe(before.instances[0].attributes.id);

    await runner.plan(options);
    await recordApplyPlan(dir, await runner.showPlan(options), 'update-job');
    await runner.apply(options);
    await completeApply(dir);
    expect((await assertWorkspaceCanApply(dir, true))!.instances.map(item => item.address).sort())
      .toEqual(['terraform_data.existing', 'terraform_data.host', 'terraform_data.network']);
  }, 30000);

  it('retains recovery evidence when a targeted apply changes the identity of a resource outside its plan', async () => {
    const plan = {
      planned_values: { root_module: { resources: [{ mode: 'managed', address: 'terraform_data.network' }] } },
      resource_changes: [{ mode: 'managed', address: 'terraform_data.network', change: { actions: ['create'] } }],
    };
    await write(dir, fixtureState);
    await recordApplyPlan(dir, plan, 'update-job', 'targeted');
    const state = structuredClone(fixtureState);
    state.serial += 1;
    state.resources.push({
      mode: 'managed', type: 'terraform_data', name: 'network', instances: [{ attributes: { id: 'network-id' } }],
    });
    state.resources[0].instances[0].attributes.id = 'unexpected-fixture-id';
    await write(dir, state);

    await expect(completeApply(dir)).rejects.toThrow('recovery is required');
    expect(await hasUnresolvedApply(dir, await readWorkspaceState(dir, true))).toBe(true);
  });

  it('blocks blind retry after a real failed provisioner, destroys tracked local resources and retains uncertainty', async () => {
    await fs.writeFile(path.join(dir, 'main.tf'), `resource "terraform_data" "broken" {
  provisioner "local-exec" { command = "exit 1" }
}
`);
    const runner = new OpenTofuRunner();
    const options = { workspaceDir: dir };
    const planFilePath = path.join(dir, 'plan');
    await runner.init(options);
    await runner.plan({ ...options, planFilePath });
    await recordApplyPlan(dir, await runner.showPlan({ ...options, planFilePath }));
    await expect(runner.apply({ ...options, planFilePath })).rejects.toThrow();
    await expect(assertWorkspaceCanApply(dir)).rejects.toThrow('recovery is required');
    const prior = (await readWorkspaceState(dir, true))!;
    expect(prior.instances.some(instance => instance.tainted)).toBe(true);
    await runner.destroy(options);
    await expect(assertDestroyComplete(dir, prior, true)).rejects.toThrow('outcome is unknown');
    expect((await readWorkspaceState(dir, true))!.instances).toEqual([]);
    await expect(fs.stat(path.join(dir, APPLY_PENDING_FILE))).resolves.toBeDefined();
  }, 30000);

});
