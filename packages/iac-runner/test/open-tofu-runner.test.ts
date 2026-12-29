import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { OpenTofuRunner } from '../src/open-tofu-runner';
import {
  createOpenTofuWorkspaceLayout,
  ensureOpenTofuWorkspace,
  writeOpenTofuAutoVariablesFile,
} from '../src/workspace-layout';

const SLOW_TF = `
resource "terraform_data" "ready" { input = "ready" }
resource "terraform_data" "slow" {
  depends_on = [terraform_data.ready]
  provisioner "local-exec" { command = "sleep 60" }
}
`;

async function withTempWorkspace<T>(prefix: string, fn: (workspaceDir: string) => Promise<T>): Promise<T> {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(workspaceDir);
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}

async function readStateResources(workspaceDir: string) {
  return JSON.parse(await fs.readFile(path.join(workspaceDir, 'terraform.tfstate'), 'utf8')).resources as Array<{
    name: string;
    instances: Array<{ index_key: number; attributes: { id: string } }>;
  }>;
}

describe('createOpenTofuWorkspaceLayout', () => {
  it('builds deterministic workspace file paths for a job', () => {
    const layout = createOpenTofuWorkspaceLayout({ jobId: 'job-123', workspacesRootDir: '/tmp/opentofu-workspaces' });
    expect(layout.workspaceDir).toBe(path.join('/tmp/opentofu-workspaces', 'job-123'));
    expect(layout.planFilePath).toBe(path.join('/tmp/opentofu-workspaces', 'job-123', 'range.tfplan'));
    expect(layout.outputsFilePath).toBe(path.join('/tmp/opentofu-workspaces', 'job-123', 'outputs.json'));
    expect(layout.varsFilePath).toBe(path.join('/tmp/opentofu-workspaces', 'job-123', 'range.auto.tfvars.json'));
  });

  it('creates the workspace directory and writes a JSON auto tfvars file', () =>
    withTempWorkspace('iac-runner-', async (tempRootDir) => {
      const layout = createOpenTofuWorkspaceLayout({ jobId: 'job-456', workspacesRootDir: tempRootDir });
      await ensureOpenTofuWorkspace(layout);
      await writeOpenTofuAutoVariablesFile(layout, { region: 'cn-hangzhou', resource_name_prefix: 'range-team-1' });
      expect(JSON.parse(await fs.readFile(layout.varsFilePath, 'utf8'))).toEqual({
        region: 'cn-hangzhou',
        resource_name_prefix: 'range-team-1',
      });
    }));
});

describe('OpenTofuRunner', () => {
  it('opts into structured progress and explicit locked-provider upgrades', async () => {
    const executor = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const runner = new OpenTofuRunner({ executor });
    const onResourceApplied = vi.fn();
    await runner.init({ workspaceDir: '/tmp/fixture', upgrade: true });
    await runner.apply({ workspaceDir: '/tmp/fixture', planFilePath: 'saved.tfplan', onResourceApplied });
    expect(executor.mock.calls[0][1]).toContain('-upgrade');
    expect(executor.mock.calls[1][1]).toContain('-json');
    expect(executor.mock.calls[1][2]).toHaveProperty('onResourceApplied', onResourceApplied);
  });

  it('streams fragmented completion identities without exposing diagnostics or sensitive outputs', () =>
    withTempWorkspace('iac-progress-', async (workspaceDir) => {
      const binaryPath = path.join(workspaceDir, 'events');
      const completion = {
        type: 'apply_complete',
        hook: { resource: { addr: 'module.single_batch.alicloud_instance.members["member-1"]', resource_type: 'alicloud_instance' }, action: 'create', id_key: 'id', id_value: 'i-verified' },
        '@message': 'secret-must-not-be-forwarded',
      };
      const lines = [
        completion,
        { type: 'version', ui: '1.2' },
        { type: 'outputs', outputs: { password: { sensitive: true, value: 'secret-must-not-be-forwarded' } } },
        { type: 'diagnostic', diagnostic: { detail: 'secret-must-not-be-forwarded' } },
        { ...completion, type: 'apply_start' },
        { ...completion, hook: { ...completion.hook, id_key: 'password' } },
        { ...completion, hook: { ...completion.hook, id_value: 'invalid\nidentity' } },
        { type: 'log', '@message': 'x'.repeat(70 * 1024) },
        completion,
        { type: 'version', ui: '2.0' },
        completion,
        { type: 'version', ui: '1.2' },
        { ...completion, hook: { ...completion.hook, id_value: 'i-last-no-newline' } },
      ];
      const body = lines.map((line) => JSON.stringify(line)).join('\n');
      await fs.writeFile(
        binaryPath,
        `#!/usr/bin/env node\nconst body = ${JSON.stringify(body)};\nlet offset = 0;\n(function send() { if (offset >= body.length) return; process.stdout.write(body.slice(offset, offset + 317)); offset += 317; setImmediate(send); })();\n`,
        { mode: 0o755 },
      );
      const seen: unknown[] = [];
      await new OpenTofuRunner({ binaryPath }).apply({
        workspaceDir,
        planFilePath: 'fixture.tfplan',
        onResourceApplied: (event) => {
          seen.push(event);
          if (seen.length === 1) throw new Error('advisory observer failed');
        },
      });
      expect(seen).toEqual([
        { address: completion.hook.resource.addr, resourceType: 'alicloud_instance', action: 'create', resourceId: 'i-verified' },
        { address: completion.hook.resource.addr, resourceType: 'alicloud_instance', action: 'create', resourceId: 'i-last-no-newline' },
      ]);
      expect(JSON.stringify(seen)).not.toContain('secret');
    }));

  it.skipIf(!existsSync('/usr/local/bin/tofu'))('reports 50 real CLI resource completions before the full apply returns', () =>
    withTempWorkspace('iac-progress-tofu-', async (workspaceDir) => {
      const runner = new OpenTofuRunner({ binaryPath: '/usr/local/bin/tofu', parallelism: 20 });
      const planFilePath = path.join(workspaceDir, 'batch.tfplan');
      await fs.writeFile(
        path.join(workspaceDir, 'main.tf'),
        'resource "terraform_data" "members" {\n  for_each = toset([for i in range(50) : tostring(i)])\n  input = each.key\n}\nresource "terraform_data" "finish" {\n  depends_on = [terraform_data.members]\n  provisioner "local-exec" { command = "sleep 0.3; touch finished" }\n}\n',
      );
      const seen = new Set<string>();
      let finished = false;
      let observedBeforeFinish = false;
      await runner.init({ workspaceDir });
      await runner.plan({ workspaceDir, planFilePath });
      await runner.apply({
        workspaceDir,
        planFilePath,
        onResourceApplied: (event) => {
          if (event.address.startsWith('terraform_data.members[') && event.action === 'create') {
            expect(event.resourceType).toBe('terraform_data');
            expect(event.resourceId).toBeTruthy();
            seen.add(event.address);
            observedBeforeFinish ||= !finished && !existsSync(path.join(workspaceDir, 'finished'));
          }
        },
      });
      finished = true;
      expect(seen.size).toBe(50);
      expect(observedBeforeFinish).toBe(true);
      await runner.destroy({ workspaceDir });
      expect(await readStateResources(workspaceDir)).toEqual([]);
    }), 20_000);

  it('runs init, validate, plan, apply, output, and destroy with stable CLI arguments', async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'init ok', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'validate ok', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'plan ok', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'apply ok', stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ instance_id: { sensitive: false, type: 'string', value: 'i-1234567890' } }), stderr: '' })
      .mockResolvedValueOnce({ stdout: 'destroy ok', stderr: '' });
    const runner = new OpenTofuRunner({ binaryPath: 'tofu', executor });
    const workspaceDir = '/tmp/opentofu-workspaces/job-789';
    const planFilePath = path.join(workspaceDir, 'range.tfplan');
    const varsFilePath = path.join(workspaceDir, 'range.auto.tfvars.json');

    await runner.init({ workspaceDir });
    await runner.validate({ workspaceDir, varsFilePath });
    await runner.plan({ workspaceDir, planFilePath, varsFilePath });
    await runner.apply({ workspaceDir, planFilePath });
    const outputs = await runner.output<{ instance_id: { value: string } }>({ workspaceDir });
    await runner.destroy({ workspaceDir, varsFilePath });

    expect(outputs.instance_id.value).toBe('i-1234567890');
    const expectedCalls = [
      ['init', '-input=false', '-no-color'],
      ['validate', '-no-color', '-var-file', varsFilePath],
      ['plan', '-input=false', '-no-color', '-parallelism=10', '-out', planFilePath, '-var-file', varsFilePath],
      ['apply', '-input=false', '-no-color', '-auto-approve', '-parallelism=10', planFilePath],
      ['output', '-json'],
      ['destroy', '-input=false', '-no-color', '-auto-approve', '-parallelism=10', '-var-file', varsFilePath],
    ];
    expectedCalls.forEach((args, index) => {
      expect(executor).toHaveBeenNthCalledWith(
        index + 1,
        'tofu',
        args,
        expect.objectContaining({ cwd: workspaceDir, ...(index === 0 ? { timeout: 600_000 } : {}) }),
      );
    });
  });

  it('keeps stdio open and waits for graceful state persistence before reporting a timeout', () =>
    withTempWorkspace('iac-runner-interrupt-', async (workspaceDir) => {
      const binaryPath = path.join(workspaceDir, 'graceful-runner');
      await fs.writeFile(
        binaryPath,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nprocess.on('SIGTERM', () => { console.log('Graceful shutdown'); setTimeout(() => { fs.writeFileSync('persisted-state', 'complete'); process.exit(0); }, 100); });\nsetInterval(() => {}, 1000);\n`,
        { mode: 0o755 },
      );
      const error = await new OpenTofuRunner({ binaryPath, commandTimeoutMs: 500 }).init({ workspaceDir }).catch((e) => e);
      expect(error.message).toContain('timed out after 500 ms');
      expect(error.stdout).toContain('Graceful shutdown');
      expect(await fs.readFile(path.join(workspaceDir, 'persisted-state'), 'utf8')).toBe('complete');
    }));

  it.skipIf(!existsSync('/usr/local/bin/tofu'))('soft-interrupts real OpenTofu and destroys its persisted partial state without a cloud provider', () =>
    withTempWorkspace('iac-runner-tofu-interrupt-', async (workspaceDir) => {
      await fs.writeFile(path.join(workspaceDir, 'main.tf'), SLOW_TF);
      const runner = new OpenTofuRunner({ binaryPath: '/usr/local/bin/tofu', commandTimeoutMs: 3000 });
      const planFilePath = path.join(workspaceDir, 'local.tfplan');
      await runner.init({ workspaceDir });
      await runner.plan({ workspaceDir, planFilePath });
      await expect(runner.apply({ workspaceDir, planFilePath })).rejects.toThrow('timed out after 3000 ms');
      expect((await readStateResources(workspaceDir)).map((r) => r.name)).toEqual(expect.arrayContaining(['ready', 'slow']));
      await runner.destroy({ workspaceDir });
      expect(await readStateResources(workspaceDir)).toEqual([]);
    }), 20_000);

  it.skipIf(!existsSync('/usr/local/bin/tofu'))('reads a 1.12.3 state without replacement, applies changes, and destroys it with the current binary', () =>
    withTempWorkspace('iac-runner-upgrade-', async (workspaceDir) => {
      const configuration = (value: string) =>
        `resource "terraform_data" "compatibility" { input = "${value}" }\noutput "compatibility" { value = terraform_data.compatibility.output }\n`;
      const runner = new OpenTofuRunner({ binaryPath: '/usr/local/bin/tofu' });
      const planFilePath = path.join(workspaceDir, 'upgrade.tfplan');
      await fs.copyFile(new URL('./fixtures/opentofu-1.12.3.tfstate.json', import.meta.url), path.join(workspaceDir, 'terraform.tfstate'));
      await fs.writeFile(path.join(workspaceDir, 'main.tf'), configuration('upgrade-fixture'));
      await runner.init({ workspaceDir });
      await runner.validate({ workspaceDir });
      await runner.plan({ workspaceDir, planFilePath });
      const { stdout } = await promisify(execFile)('/usr/local/bin/tofu', ['show', '-json', planFilePath], { cwd: workspaceDir });
      expect(JSON.parse(stdout).resource_changes.map((c: { change: { actions: string[] } }) => c.change.actions)).toEqual([['no-op']]);
      await fs.writeFile(path.join(workspaceDir, 'main.tf'), configuration('upgraded-fixture'));
      await runner.plan({ workspaceDir, planFilePath });
      await runner.apply({ workspaceDir, planFilePath });
      expect(await runner.output({ workspaceDir })).toMatchObject({ compatibility: { value: 'upgraded-fixture' } });
      await runner.destroy({ workspaceDir });
      expect(await readStateResources(workspaceDir)).toEqual([]);
    }), 20_000);

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])('rejects invalid command timeout %s', (commandTimeoutMs) => {
    expect(() => new OpenTofuRunner({ commandTimeoutMs })).toThrow('timeout must be a positive number');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 33])('rejects invalid parallelism %s', (parallelism) => {
    expect(() => new OpenTofuRunner({ parallelism })).toThrow('parallelism must be an integer');
  });

  it('forwards cancellation, respects default parallelism on blank env, and refuses already-aborted commands', async () => {
    const signal = new AbortController().signal;
    const executor = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    await new OpenTofuRunner({ executor, parallelism: 2 }).plan({ workspaceDir: '/tmp/fixture', planFilePath: 'fixture.tfplan', signal });
    expect(executor).toHaveBeenCalledWith('tofu', expect.arrayContaining(['-parallelism=2']), expect.objectContaining({ signal }));

    vi.stubEnv('OPENTOFU_PARALLELISM', ' ');
    try {
      await new OpenTofuRunner({ executor }).destroy({ workspaceDir: '/tmp/fixture' });
      expect(executor.mock.calls[1][1]).toContain('-parallelism=10');
    } finally {
      vi.unstubAllEnvs();
    }

    const aborted = new AbortController();
    aborted.abort();
    const idleExecutor = vi.fn();
    await expect(new OpenTofuRunner({ executor: idleExecutor }).init({ workspaceDir: '/tmp/fixture', signal: aborted.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(idleExecutor).not.toHaveBeenCalled();
  });

  it('uses stable targeted destroy-plan, JSON inspection and import arguments', async () => {
    const executor = vi.fn().mockResolvedValue({ stdout: JSON.stringify({ resource_changes: [] }), stderr: '' });
    const runner = new OpenTofuRunner({ executor });
    const base = { workspaceDir: '/tmp/fixture', planFilePath: 'fixture.tfplan' };
    const address = 'module.batch.alicloud_instance.member["member-1"]';
    await runner.plan({ ...base, targets: [address], destroy: true, varsFilePath: 'fixture.tfvars.json' });
    expect(executor.mock.calls[0][1]).toEqual(['plan', '-input=false', '-no-color', '-parallelism=10', '-out', 'fixture.tfplan', '-destroy', `-target=${address}`, '-var-file', 'fixture.tfvars.json']);
    await runner.plan({ ...base, refresh: false, varsFilePath: 'fixture.tfvars.json' });
    expect(executor.mock.calls[1][1]).toEqual(['plan', '-input=false', '-no-color', '-parallelism=10', '-out', 'fixture.tfplan', '-refresh=false', '-var-file', 'fixture.tfvars.json']);
    await expect(runner.showPlan(base)).resolves.toEqual({ resource_changes: [] });
    expect(executor.mock.calls[2][1]).toEqual(['show', '-json', 'fixture.tfplan']);
    await expect(runner.showPlanJson(base)).resolves.toEqual({ resource_changes: [] });
    await runner.importResource({ workspaceDir: base.workspaceDir, address, resourceId: 'i-owned', varsFilePath: 'fixture.tfvars.json' });
    expect(executor.mock.calls[4][1]).toEqual(['import', '-input=false', '-no-color', '-var-file', 'fixture.tfvars.json', address, 'i-owned']);
    await runner.destroy({ workspaceDir: base.workspaceDir, targets: [address] });
    expect(executor.mock.calls[5][1]).toEqual(['destroy', '-input=false', '-no-color', '-auto-approve', '-parallelism=10', `-target=${address}`]);
    await expect(runner.plan({ ...base, targets: [''] })).rejects.toThrow('target address');
    await expect(runner.importResource({ workspaceDir: base.workspaceDir, address, resourceId: '-lock=false' })).rejects.toThrow('exact resource');
    expect(executor).toHaveBeenCalledTimes(6);
  });

  it.skipIf(!existsSync('/usr/local/bin/tofu'))('imports a lost builtin member, inspects a targeted destroy plan and preserves the healthy sibling', () =>
    withTempWorkspace('iac-runner-targeted-import-', async (workspaceDir) => {
      const runner = new OpenTofuRunner({ binaryPath: '/usr/local/bin/tofu' });
      const planFilePath = path.join(workspaceDir, 'fixture.tfplan');
      const stateFile = path.join(workspaceDir, 'terraform.tfstate');
      const address = 'terraform_data.fixture[1]';
      await fs.writeFile(path.join(workspaceDir, 'main.tf'), 'resource "terraform_data" "fixture" {\n count = 2\n input = count.index\n}\n');
      await runner.init({ workspaceDir });
      await runner.plan({ workspaceDir, planFilePath });
      await runner.apply({ workspaceDir, planFilePath });
      const original = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      const members = original.resources[0].instances;
      const ownedId = members.find((item: { index_key: number }) => item.index_key === 1).attributes.id;
      const healthy = structuredClone(members.find((item: { index_key: number }) => item.index_key === 0));
      original.resources[0].instances = members.filter((item: { index_key: number }) => item.index_key !== 1);
      original.serial++;
      await fs.writeFile(stateFile, JSON.stringify(original));
      await runner.importResource({ workspaceDir, address, resourceId: ownedId });
      await runner.plan({ workspaceDir, planFilePath });
      const recoveryPlan = await runner.showPlan<{ resource_changes: Array<{ address: string; change: { actions: string[] } }> }>({ workspaceDir, planFilePath });
      expect(recoveryPlan.resource_changes.find((c) => c.address === 'terraform_data.fixture[0]')?.change.actions).toEqual(['no-op']);
      await runner.plan({ workspaceDir, planFilePath, destroy: true, targets: [address] });
      const targeted = await runner.showPlanJson<{ resource_changes: Array<{ address: string; change: { actions: string[] } }> }>({ workspaceDir, planFilePath });
      expect(targeted.resource_changes.filter((c) => c.change.actions.some((a) => a !== 'no-op')).map((c) => [c.address, c.change.actions])).toEqual([[address, ['delete']]]);
      await runner.apply({ workspaceDir, planFilePath });
      expect((await readStateResources(workspaceDir))[0].instances).toEqual([healthy]);
      await runner.destroy({ workspaceDir });
      expect(await readStateResources(workspaceDir)).toEqual([]);
    }), 20_000);

  it('keeps stdio open until graceful state persistence after an external abort', () =>
    withTempWorkspace('iac-runner-abort-', async (workspaceDir) => {
      const binaryPath = path.join(workspaceDir, 'graceful-runner');
      await fs.writeFile(
        binaryPath,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nlet n = 0;\nprocess.on('SIGTERM', () => { if (++n > 1) process.exit(3); console.log('Graceful abort'); setTimeout(() => { fs.writeFileSync('persisted-state', 'complete'); process.exit(0); }, 250); });\nsetInterval(() => {}, 1000);\n`,
        { mode: 0o755 },
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      try {
        const error = await new OpenTofuRunner({ binaryPath, commandTimeoutMs: 600 }).init({ workspaceDir, signal: controller.signal }).catch((e) => e);
        expect(error.name).toBe('AbortError');
        expect(error.stdout).toContain('Graceful abort');
        expect(await fs.readFile(path.join(workspaceDir, 'persisted-state'), 'utf8')).toBe('complete');
      } finally {
        clearTimeout(timer);
      }
    }));

  it.skipIf(!existsSync('/usr/local/bin/tofu'))('externally aborts real OpenTofu and retains partial state for subsequent destroy', () =>
    withTempWorkspace('iac-runner-tofu-abort-', async (workspaceDir) => {
      await fs.writeFile(path.join(workspaceDir, 'main.tf'), SLOW_TF);
      const runner = new OpenTofuRunner({ binaryPath: '/usr/local/bin/tofu' });
      const planFilePath = path.join(workspaceDir, 'local.tfplan');
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await runner.init({ workspaceDir });
        await runner.plan({ workspaceDir, planFilePath });
        timer = setTimeout(() => controller.abort(), 1500);
        await expect(runner.apply({ workspaceDir, planFilePath, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
        expect((await readStateResources(workspaceDir)).map((r) => r.name)).toEqual(expect.arrayContaining(['ready', 'slow']));
        await runner.destroy({ workspaceDir });
        expect(await readStateResources(workspaceDir)).toEqual([]);
      } finally {
        clearTimeout(timer);
      }
    }), 20_000);

  it.skipIf(!existsSync('/usr/local/bin/tofu'))('plan still rejects invalid input without a standalone validate command', () =>
    withTempWorkspace('iac-runner-plan-validation-', async (workspaceDir) => {
      await fs.writeFile(path.join(workspaceDir, 'main.tf'), 'variable "value" { type = number }\nresource "terraform_data" "fixture" { input = var.value }\n');
      const varsFilePath = path.join(workspaceDir, 'fixture.tfvars.json');
      await fs.writeFile(varsFilePath, JSON.stringify({ value: 'invalid-number' }));
      const runner = new OpenTofuRunner({ binaryPath: '/usr/local/bin/tofu' });
      await runner.init({ workspaceDir });
      await expect(runner.plan({ workspaceDir, varsFilePath, planFilePath: path.join(workspaceDir, 'fixture.tfplan') })).rejects.toThrow();
      expect(existsSync(path.join(workspaceDir, 'terraform.tfstate'))).toBe(false);
    }));
});
