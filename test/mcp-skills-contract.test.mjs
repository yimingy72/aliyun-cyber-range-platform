import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('Cyber Range MultiSkill suite satisfies all DWS budgets, byte-identical contract, links, and 100% MCP_TOOL_CATALOG homology', () => {
  const result = checkSkillContracts(REPO_ROOT);
  assert.deepEqual(result.errors, [], `Unexpected contract errors:\n${result.errors.join('\n')}`);
  assert.equal(result.summary.length, 6);
  assert.equal(result.totalCatalogTools, 117);
  assert.equal(result.coveredCatalogTools, 117);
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
