import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkSkillContracts } from '../scripts/skills/check-skill-contracts.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = resolve(REPO_ROOT, 'scripts/skills/install-skills.sh');

function runInstaller(args) {
  return execFileSync('bash', [INSTALLER, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function runInstallerRaw(args) {
  return spawnSync('bash', [INSTALLER, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

test('Cyber Range MultiSkill suite satisfies all DWS budgets, byte-identical contract, links, and 100% MCP_TOOL_CATALOG homology', () => {
  const result = checkSkillContracts(REPO_ROOT);
  assert.deepEqual(result.errors, [], `Unexpected contract errors:\n${result.errors.join('\n')}`);
  assert.equal(result.summary.length, 6);
  assert.equal(result.totalCatalogTools, 117);
  assert.equal(result.coveredCatalogTools, 117);
});

test('check-skill-contracts.mjs catches first-segment typos, call-style typos, table typos, URI typos, and fenced CLI typos', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cr-skill-contract-'));
  try {
    mkdirSync(join(tmpRoot, 'packages/scenario-runtime/src'), { recursive: true });
    cpSync(
      join(REPO_ROOT, 'packages/scenario-runtime/src/mcp-tool-catalog.ts'),
      join(tmpRoot, 'packages/scenario-runtime/src/mcp-tool-catalog.ts'),
    );
    cpSync(join(REPO_ROOT, 'skills'), join(tmpRoot, 'skills'), { recursive: true });

    const targetFile = join(tmpRoot, 'skills/multi/cyber-range-teaching/references/classes-and-learners.md');
    const original = readFileSync(targetFile, 'utf8');
    writeFileSync(
      targetFile,
      `${original}
## Typo Injection Fixtures
- First-segment typos: \`teching_class_list\` and \`openstak_account_save\`
- Call-style typo: \`range_templat_get(templateId="x")\`
- URI typo: cyber-range://schema/tools/range_instnce_get

| 意图 | 工具 | 说明 |
|---|---|---|
| 测试 | \`badToolColumnName\` | 表格列拼错 |

\`\`\`bash
mcp schema billing_sumary_get --compact
\`\`\`
`,
      'utf8',
    );

    const result = checkSkillContracts(tmpRoot);
    const joined = result.errors.join('\n');
    for (const expectedTypo of [
      'teching_class_list',
      'openstak_account_save',
      'range_templat_get',
      'range_instnce_get',
      'badToolColumnName',
      'billing_sumary_get',
    ]) {
      assert.match(joined, new RegExp(expectedTypo), `Expected verifier to catch typo "${expectedTypo}"`);
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install-skills.sh supports dry-run, fresh install, idempotent upgrade, unmanaged dir preservation, and uninstall', () => {
  const dest = mkdtempSync(join(tmpdir(), 'cr-skills-'));
  try {
    // 1. --dry-run creates nothing on disk
    const dryRunOut = runInstaller(['--dest', dest, '--dry-run']);
    assert.match(dryRunOut, /\[install\] cyber-range-shared/);
    assert.match(dryRunOut, /\[install\] cyber-range-topology/);
    assert.equal(existsSync(join(dest, 'cyber-range-shared')), false);
    assert.equal(existsSync(join(dest, '.cyber-range-skills-state.json')), false);

    // 2. Fresh install copies all 6 skills + writes manifest
    const installOut = runInstaller(['--dest', dest]);
    assert.match(installOut, /Installed 6 Cyber Range skill\(s\)/);
    const manifest = JSON.parse(readFileSync(join(dest, '.cyber-range-skills-state.json'), 'utf8'));
    assert.equal(manifest.managedBy, 'aliyun-cyber-range-platform');
    assert.equal(manifest.skills.length, 6);
    assert.equal(existsSync(join(dest, 'cyber-range-cloud/SKILL.md')), true);
    assert.equal(existsSync(join(dest, 'cyber-range-platform/references/mcp-and-audit.md')), true);

    // 3. Create an unmanaged custom skill directory (even sharing the prefix)
    const customDir = join(dest, 'cyber-range-custom-local');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, 'SKILL.md'), '# Unmanaged Custom Skill\n', 'utf8');

    // Modify a managed file to verify idempotent upgrade refreshes it cleanly
    writeFileSync(join(dest, 'cyber-range-shared/SKILL.md'), '# stale\n', 'utf8');
    const upgradeOut = runInstaller(['--dest', dest]);
    assert.match(upgradeOut, /\[upgrade\] cyber-range-shared/);
    assert.match(readFileSync(join(dest, 'cyber-range-shared/SKILL.md'), 'utf8'), /CYBER_RANGE_RUNTIME_CONTRACT_START/);
    assert.equal(existsSync(join(customDir, 'SKILL.md')), true);

    // 4. --list shows both source and installed managed skills
    const listOut = runInstaller(['--dest', dest, '--list']);
    assert.match(listOut, /cyber-range-teaching/);

    // 5. --uninstall --dry-run touches nothing
    const uninstallDry = runInstaller(['--dest', dest, '--uninstall', '--dry-run']);
    assert.match(uninstallDry, /\[remove\] cyber-range-shared/);
    assert.equal(existsSync(join(dest, 'cyber-range-shared/SKILL.md')), true);

    // 6. --uninstall removes ONLY manifest-managed skills and refuses to delete unmanaged custom dir
    const uninstallOut = runInstaller(['--dest', dest, '--uninstall']);
    assert.match(uninstallOut, /Uninstalled 6 managed Cyber Range skill\(s\)/);
    assert.equal(existsSync(join(dest, 'cyber-range-shared')), false);
    assert.equal(existsSync(join(dest, '.cyber-range-skills-state.json')), false);
    assert.equal(existsSync(join(customDir, 'SKILL.md')), true);
    assert.equal(readFileSync(join(customDir, 'SKILL.md'), 'utf8'), '# Unmanaged Custom Skill\n');
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test('install-skills.sh rejects root --dest, foreign/corrupt/tampered manifests, and protects unmanaged cyber-range-* targets unless --force', () => {
  // 1. Reject --dest / and ///
  for (const badDest of ['/', '///']) {
    const res = runInstallerRaw(['--dest', badDest, '--dry-run']);
    assert.notEqual(res.status, 0, `Expected non-zero exit for --dest ${badDest}`);
  }

  // 2. Foreign manifest must fail non-zero on both install and uninstall and NEVER be deleted
  const foreignDest = mkdtempSync(join(tmpdir(), 'cr-skills-foreign-'));
  try {
    const manifestPath = join(foreignDest, '.cyber-range-skills-state.json');
    const foreignContent = JSON.stringify({ managedBy: 'other-vendor', skills: ['cyber-range-shared'] });
    writeFileSync(manifestPath, foreignContent, 'utf8');

    const instRes = runInstallerRaw(['--dest', foreignDest]);
    assert.notEqual(instRes.status, 0);
    assert.equal(readFileSync(manifestPath, 'utf8'), foreignContent);

    const uninstRes = runInstallerRaw(['--dest', foreignDest, '--uninstall']);
    assert.notEqual(uninstRes.status, 0);
    assert.equal(readFileSync(manifestPath, 'utf8'), foreignContent);
  } finally {
    rmSync(foreignDest, { recursive: true, force: true });
  }

  // 3. Corrupt JSON manifest must fail non-zero and NEVER be deleted
  const corruptDest = mkdtempSync(join(tmpdir(), 'cr-skills-corrupt-'));
  try {
    const manifestPath = join(corruptDest, '.cyber-range-skills-state.json');
    writeFileSync(manifestPath, '{corrupt-json', 'utf8');

    assert.notEqual(runInstallerRaw(['--dest', corruptDest]).status, 0);
    assert.notEqual(runInstallerRaw(['--dest', corruptDest, '--uninstall']).status, 0);
    assert.equal(readFileSync(manifestPath, 'utf8'), '{corrupt-json');
  } finally {
    rmSync(corruptDest, { recursive: true, force: true });
  }

  // 4. Tampered manifest with non-cyber-range-* entry must be blocked and NOT delete dingtalk-doc
  const tamperedDest = mkdtempSync(join(tmpdir(), 'cr-skills-tampered-'));
  try {
    const otherSkillDir = join(tamperedDest, 'dingtalk-doc');
    mkdirSync(otherSkillDir, { recursive: true });
    writeFileSync(join(otherSkillDir, 'SKILL.md'), '# DingTalk Doc\n', 'utf8');
    const manifestPath = join(tamperedDest, '.cyber-range-skills-state.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({ managedBy: 'aliyun-cyber-range-platform', skills: ['dingtalk-doc'] }),
      'utf8',
    );

    const uninstRes = runInstallerRaw(['--dest', tamperedDest, '--uninstall']);
    assert.notEqual(uninstRes.status, 0);
    assert.equal(existsSync(join(otherSkillDir, 'SKILL.md')), true);
    assert.equal(existsSync(manifestPath), true);
  } finally {
    rmSync(tamperedDest, { recursive: true, force: true });
  }

  // 5. Unmanaged pre-existing cyber-range-shared dir: blocked without --force, preserved in backup with --force
  const unmanagedDest = mkdtempSync(join(tmpdir(), 'cr-skills-unmanaged-'));
  try {
    const existingShared = join(unmanagedDest, 'cyber-range-shared');
    mkdirSync(existingShared, { recursive: true });
    writeFileSync(join(existingShared, 'SKILL.md'), '# User Local Override\n', 'utf8');

    const blocked = runInstallerRaw(['--dest', unmanagedDest]);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /--force/);
    assert.equal(readFileSync(join(existingShared, 'SKILL.md'), 'utf8'), '# User Local Override\n');

    const forced = runInstallerRaw(['--dest', unmanagedDest, '--force']);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(readFileSync(join(existingShared, 'SKILL.md'), 'utf8'), /CYBER_RANGE_RUNTIME_CONTRACT_START/);

    const backupsRoot = join(unmanagedDest, '.cyber-range-skill-backups');
    assert.equal(existsSync(backupsRoot), true);
    const stamps = readdirSync(backupsRoot);
    assert.equal(stamps.length, 1);
    const backedUpContent = readFileSync(join(backupsRoot, stamps[0], 'cyber-range-shared/SKILL.md'), 'utf8');
    assert.equal(backedUpContent, '# User Local Override\n');
  } finally {
    rmSync(unmanagedDest, { recursive: true, force: true });
  }
});
