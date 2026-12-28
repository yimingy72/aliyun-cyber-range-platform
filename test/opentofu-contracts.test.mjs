import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

describe('opentofu-bootstrap', () => {
test('iac runner package exposes build and test scripts', () => {
  const packageJson = JSON.parse(
    fs.readFileSync(new URL('../packages/iac-runner/package.json', import.meta.url), 'utf8'),
  );

  assert.equal(packageJson.name, '@aliyun-cyber-range/iac-runner');
  assert.equal(typeof packageJson.scripts.build, 'string');
  assert.equal(typeof packageJson.scripts.test, 'string');
  assert.match(packageJson.scripts.build, /\btsc\b/);
  assert.match(packageJson.scripts.test, /\bvitest run\b/);
});

test('opentofu module exposes the enterprise cyber range resources and outputs', () => {
  const providersTf = fs.readFileSync(
    new URL('../infra/opentofu/modules/alicloud-enterprise-range/providers.tf', import.meta.url),
    'utf8',
  );
  const mainTf = fs.readFileSync(
    new URL('../infra/opentofu/modules/alicloud-enterprise-range/main.tf', import.meta.url),
    'utf8',
  );
  const outputsTf = fs.readFileSync(
    new URL('../infra/opentofu/modules/alicloud-enterprise-range/outputs.tf', import.meta.url),
    'utf8',
  );

  assert.match(providersTf, /required_providers/);
  assert.match(providersTf, /aliyun\/alicloud/);
  assert.match(mainTf, /resource "alicloud_vpc"/);
  assert.match(mainTf, /resource "alicloud_vswitch" "zones"/);
  assert.match(mainTf, /resource "alicloud_security_group"/);
  assert.match(mainTf, /security_group_name/);
  assert.doesNotMatch(mainTf, /resource "alicloud_security_group" "range"[\s\S]*\n\s+name\s*=/);
  assert.match(mainTf, /resource "alicloud_security_group_rule"/);
  assert.match(mainTf, /resource "alicloud_instance" "hosts"/);
  assert.match(mainTf, /resource "alicloud_eip_address" "addresses"/);
  assert.match(mainTf, /resource "alicloud_eip_association" "host_targets"/);
  assert.match(outputsTf, /output "vpc_id"/);
  assert.match(outputsTf, /output "subnet_ids"/);
  assert.match(outputsTf, /output "host_ids"/);
  assert.match(outputsTf, /output "public_entry"/);
  assert.match(outputsTf, /output "resource_summary"/);
  assert.match(outputsTf, /resolved_image_ids/);
});

test('enterprise range module preserves each host image ID instead of using a shared image', () => {
  const mainTf = fs.readFileSync(
    new URL('../infra/opentofu/modules/alicloud-enterprise-range/main.tf', import.meta.url),
    'utf8',
  );
  const variablesTf = fs.readFileSync(
    new URL('../infra/opentofu/modules/alicloud-enterprise-range/variables.tf', import.meta.url),
    'utf8',
  );
  const rootWrapper = fs.readFileSync(
    new URL('../apps/api/src/provisioning/root-wrapper-template.ts', import.meta.url),
    'utf8',
  );

  assert.match(variablesTf, /variable "hosts"[\s\S]*image_id\s*=\s*optional\(string\)/);
  assert.match(rootWrapper, /variable "hosts"[\s\S]*image_id\s*=\s*optional\(string\)/);
  assert.match(
    mainTf,
    /resource "alicloud_instance" "hosts"[\s\S]*image_id\s*=\s*coalesce\(try\(each\.value\.image_id, null\), var\.image_id\)/,
  );
});

test('single-instance shared security group allows all inbound protocols and ports', () => {
  const mainTf = fs.readFileSync(
    new URL('../infra/opentofu/modules/alicloud-single-instance-network/main.tf', import.meta.url),
    'utf8',
  );

  assert.match(mainTf, /resource "alicloud_security_group_rule" "open_all_ingress"/);
  assert.equal([...mainTf.matchAll(/resource "alicloud_security_group_rule"/g)].length, 1);
  assert.match(mainTf, /type\s*=\s*"ingress"/);
  assert.match(mainTf, /ip_protocol\s*=\s*"all"/);
  assert.match(mainTf, /port_range\s*=\s*"-1\/-1"/);
  assert.match(mainTf, /policy\s*=\s*"accept"/);
  assert.match(mainTf, /cidr_ip\s*=\s*"0\.0\.0\.0\/0"/);
  assert.match(mainTf, /security_group_id\s*=\s*alicloud_security_group\.default\.id/);
});

test('workspace scripts and examples expose the opentofu bootstrap flow', () => {
  const rootPackageJson = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const envExample = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const validateScript = fs.readFileSync(
    new URL('../scripts/dev/validate-opentofu-example.sh', import.meta.url),
    'utf8',
  );
  const exampleMainTf = fs.readFileSync(
    new URL('../infra/opentofu/examples/alicloud-enterprise-range/main.tf', import.meta.url),
    'utf8',
  );
  const exampleVariablesTf = fs.readFileSync(
    new URL('../infra/opentofu/examples/alicloud-enterprise-range/variables.tf', import.meta.url),
    'utf8',
  );
  const exampleTfvars = fs.readFileSync(
    new URL('../infra/opentofu/examples/alicloud-enterprise-range/range.auto.tfvars.example', import.meta.url),
    'utf8',
  );

  assert.equal(typeof rootPackageJson.scripts['iac:validate'], 'string');
  assert.match(rootPackageJson.scripts['iac:validate'], /validate-opentofu-example\.sh/);
  assert.match(envExample, /^ALICLOUD_ACCESS_KEY=/m);
  assert.match(envExample, /^ALICLOUD_SECRET_KEY=/m);
  assert.match(envExample, /^ALICLOUD_REGION=/m);
  assert.match(envExample, /^ALICLOUD_ZONE_ID=/m);
  assert.match(envExample, /^ALICLOUD_PROVIDER_ZIP_PATH=/m);
  assert.match(envExample, /^ALICLOUD_IMAGE_ID=/m);
  assert.match(envExample, /^ALICLOUD_INSTANCE_TYPE=auto$/m);
  assert.match(envExample, /^ALICLOUD_INSTANCE_TYPE_PREFERENCES=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_VPC_CIDR=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_DMZ_CIDR=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_OFFICE_CIDR=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_SERVER_CIDR=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_DMZ_PRIVATE_IP=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_OFFICE_PRIVATE_IP=/m);
  assert.match(envExample, /^ALICLOUD_RANGE_SERVER_PRIVATE_IP=/m);
  assert.match(validateScript, /docker image inspect "\$TOFU_IMAGE"/);
  assert.match(validateScript, /docker create "\$TOFU_IMAGE"/);
  assert.match(validateScript, /docker cp "\$container_id:\$TOFU_IMAGE_BINARY_PATH"/);
  assert.match(validateScript, /ALICLOUD_PROVIDER_ZIP_PATH="\$\{ALICLOUD_PROVIDER_ZIP_PATH:-\}"/);
  assert.match(validateScript, /TF_CLI_CONFIG_FILE/);
  assert.match(validateScript, /provider_installation \{/);
  assert.match(validateScript, /filesystem_mirror \{/);
  assert.match(validateScript, /registry\.opentofu\.org\/aliyun\/alicloud/);
  assert.match(validateScript, /-e HTTPS_PROXY/);
  assert.match(validateScript, /-e HTTP_PROXY/);
  assert.match(validateScript, /-e ALL_PROXY/);
  assert.match(validateScript, /-e https_proxy/);
  assert.match(validateScript, /-e http_proxy/);
  assert.match(validateScript, /-e all_proxy/);
  assert.match(validateScript, /SSL_CERT_FILE=\/etc\/ssl\/certs\/ca-certificates\.crt/);
  assert.match(validateScript, /-v "\$HOST_CERT_BUNDLE_PATH:\/etc\/ssl\/certs\/ca-certificates\.crt:ro"/);
  assert.match(validateScript, /-v "\$DOCKER_TMP_DIR:\/tmp"/);
  assert.match(validateScript, /cd "\$ROOT_DIR"/);
  assert.match(validateScript, /run_tofu_root fmt -check -recursive infra\/opentofu/);
  assert.match(validateScript, /infra\/opentofu\/examples\/alicloud-enterprise-range/);
  assert.match(validateScript, /run_tofu_in_example init -backend=false/);
  assert.match(validateScript, /run_tofu_in_example validate/);
  assert.match(envExample, /^OPENTOFU_INSTANCE_TYPE=auto$/m);
  assert.match(envExample, /^OPENTOFU_INSTANCE_TYPE_PREFERENCES=/m);
  assert.match(exampleMainTf, /module "range"/);
  assert.match(exampleMainTf, /source\s*=\s*"\.\.\/\.\.\/modules\/alicloud-enterprise-range"/);
  assert.match(exampleVariablesTf, /variable "access_key"/);
  assert.match(exampleVariablesTf, /variable "secret_key"/);
  assert.match(exampleTfvars, /resource_name_prefix/);
  assert.match(exampleTfvars, /dmz_cidr/);
  assert.match(exampleTfvars, /office_cidr/);
  assert.match(exampleTfvars, /server_cidr/);
  assert.match(exampleTfvars, /dmz_private_ip/);
  assert.match(exampleTfvars, /office_private_ip/);
  assert.match(exampleTfvars, /server_private_ip/);
  assert.match(exampleTfvars, /instance_password/);
});

test('workspace exposes a real-cloud smoke test entry for the enterprise range', () => {
  const rootPackageJson = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const smokeScript = fs.readFileSync(
    new URL('../scripts/dev/smoke-opentofu-enterprise-range.sh', import.meta.url),
    'utf8',
  );

  assert.equal(typeof rootPackageJson.scripts['iac:smoke'], 'string');
  assert.match(rootPackageJson.scripts['iac:smoke'], /smoke-opentofu-enterprise-range\.sh/);
  assert.match(smokeScript, /SMOKE_TFVARS_PATH=/);
  assert.match(smokeScript, /SMOKE_EXECUTION_MODE=/);
  assert.match(smokeScript, /run_tofu_in_example init/);
  assert.match(smokeScript, /run_tofu_in_example validate/);
  assert.match(smokeScript, /run_tofu_in_example plan/);
  assert.match(smokeScript, /--plan-only/);
  assert.match(smokeScript, /plan-only/);
  assert.match(smokeScript, /run_tofu_in_example apply -auto-approve/);
  assert.match(smokeScript, /run_tofu_in_example output -json/);
  assert.match(smokeScript, /run_tofu_in_example destroy -auto-approve/);
  assert.match(smokeScript, /DescribeAvailableResource/);
  assert.match(smokeScript, /state list/);
  assert.match(smokeScript, /trap cleanup EXIT/);
  assert.match(smokeScript, /ALICLOUD_ACCESS_KEY/);
  assert.match(smokeScript, /ALICLOUD_SECRET_KEY/);
  assert.match(smokeScript, /ALICLOUD_IMAGE_ID/);
  assert.match(smokeScript, /OPENTOFU_IMAGE_ID/);
  assert.match(smokeScript, /randomBytes/);
});
});

describe('opentofu-enterprise-range-module', () => {
const mainTf = fs.readFileSync(
  new URL('../infra/opentofu/modules/alicloud-enterprise-range/main.tf', import.meta.url),
  'utf8',
);

const outputsTf = fs.readFileSync(
  new URL('../infra/opentofu/modules/alicloud-enterprise-range/outputs.tf', import.meta.url),
  'utf8',
);

const moduleVariablesTf = fs.readFileSync(
  new URL('../infra/opentofu/modules/alicloud-enterprise-range/variables.tf', import.meta.url),
  'utf8',
);

const exampleVariablesTf = fs.readFileSync(
  new URL('../infra/opentofu/examples/alicloud-enterprise-range/variables.tf', import.meta.url),
  'utf8',
);

const rootWrapperTemplateTs = fs.readFileSync(
  new URL('../apps/api/src/provisioning/root-wrapper-template.ts', import.meta.url),
  'utf8',
);

test('enterprise range module does not inject a default host eip', () => {
  assert.equal(
    mainTf.includes('key              = "entry-default"'),
    false,
    'module should not auto-create a default host EIP when the template did not define one',
  );
});

test('enterprise range module tolerates templates without a host eip', () => {
  assert.match(
    outputsTf,
    /local\.resolved_entry_eip_key\s*!=\s*""\s*\?/,
    'public entry outputs should guard host EIP dependent fields behind an explicit EIP presence check',
  );
});

test('runtime selections variable accepts mixed fixed and auto policy objects', () => {
  const expectedTypeSnippet = /variable "runtime_selections" \{\s*type = object\(\{\s*image_policies\s*=\s*any\s*instance_type_policies\s*=\s*any\b/s;

  assert.match(
    moduleVariablesTf,
    expectedTypeSnippet,
    'module variables should not constrain runtime selections with map(any), because mixed fixed/auto policy objects have different shapes',
  );
  assert.match(
    exampleVariablesTf,
    expectedTypeSnippet,
    'example root variables should use the same permissive runtime selections type as the module',
  );
  assert.match(
    rootWrapperTemplateTs,
    expectedTypeSnippet,
    'generated root wrapper should emit the same permissive runtime selections type to avoid tofu plan failures',
  );
});
});

describe('opentofu-smoke-script', () => {
const sourceScript = new URL('../scripts/dev/smoke-opentofu-enterprise-range.sh', import.meta.url);

const imageId = 'ubuntu_22_04_x64_20G_alibase_20260615.vhd';

function createSmokeFixture(t, overrides = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opentofu-smoke-script-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const repoRoot = path.join(tempRoot, 'repo');
  const binDir = path.join(tempRoot, 'bin');
  const exampleDir = path.join(repoRoot, 'infra/opentofu/examples/alicloud-enterprise-range');
  const scriptPath = path.join(repoRoot, 'scripts/dev/smoke-opentofu-enterprise-range.sh');
  const dockerLogPath = path.join(tempRoot, 'docker.log');
  const aliyunLogPath = path.join(tempRoot, 'aliyun.log');
  const capturedTfvarsPath = path.join(tempRoot, 'tfvars.json');
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.mkdirSync(exampleDir, { recursive: true });
  fs.mkdirSync(binDir);
  fs.copyFileSync(sourceScript, scriptPath);

  fs.writeFileSync(path.join(binDir, 'docker'), `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" != "run" ]; then
  echo "unexpected docker invocation: $*" >&2
  exit 1
fi
shift
while [ "$#" -gt 0 ] && [ "$1" != "fake-image" ]; do shift; done
[ "$#" -gt 0 ] || exit 1
shift
printf '%s\\n' "$*" >> "$FIXTURE_DOCKER_LOG"
for arg in "$@"; do
  case "$arg" in "$FIXTURE_REPO_ROOT"/*) echo "host path leaked into tofu command" >&2; exit 42 ;; esac
done
case "$1" in
  plan)
    previous=""
    for arg in "$@"; do
      if [ "$previous" = "-var-file" ]; then
        cp "$FIXTURE_EXAMPLE_DIR/$arg" "$FIXTURE_TFVARS"
      fi
      previous="$arg"
    done
    ;;
  apply)
    if [ "$FIXTURE_APPLY_FAILS" = "1" ]; then echo "simulated apply failure" >&2; exit 9; fi
    ;;
  state)
    if [ "$FIXTURE_APPLY_FAILS" = "1" ]; then printf 'alicloud_vpc.range\\n'; fi
    ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'aliyun'), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FIXTURE_ALIYUN_LOG"
case "$1 $2" in
  "ecs DescribeImages")
    printf '%s\\n' '{"Images":{"Image":[{"ImageId":"${imageId}","Status":"Available"}]}}'
    ;;
  "ecs DescribeAvailableResource")
    printf '%s\\n' '{"AvailableZones":{"AvailableZone":[{"AvailableResources":{"AvailableResource":[{"Type":"InstanceType","SupportedResources":{"SupportedResource":[{"Value":"ecs.c7.large","Status":"SoldOut"},{"Value":"ecs.u1-c1m2.large","Status":"Available"},{"Value":"ecs.sn1.medium","Status":"Available"}]}}]}}]}}'
    ;;
  *) echo "unexpected Aliyun invocation: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });

  return {
    dockerLogPath,
    aliyunLogPath,
    capturedTfvarsPath,
    exampleDir,
    run(mode) {
      return execFileSync('/bin/bash', [scriptPath, mode], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          TOFU_MODE: 'docker',
          TOFU_IMAGE: 'fake-image',
          TOFU_BIN: '',
          ALICLOUD_PROVIDER_ZIP_PATH: '',
          ALICLOUD_ACCESS_KEY: 'fixture-access-key',
          ALICLOUD_SECRET_KEY: 'fixture-secret-key',
          ALICLOUD_REGION: 'cn-hangzhou',
          ALICLOUD_ZONE_ID: 'cn-hangzhou-h',
          OPENTOFU_IMAGE_ID: imageId,
          OPENTOFU_INSTANCE_TYPE: 'ecs.t6-c1m2.large',
          SMOKE_KEEP_RESOURCES: '0',
          DOCKER_TMP_DIR: path.join(tempRoot, 'docker-tmp'),
          SMOKE_RUN_ID: 'fixture',
          FIXTURE_REPO_ROOT: repoRoot,
          FIXTURE_EXAMPLE_DIR: exampleDir,
          FIXTURE_DOCKER_LOG: dockerLogPath,
          FIXTURE_ALIYUN_LOG: aliyunLogPath,
          FIXTURE_TFVARS: capturedTfvarsPath,
          FIXTURE_APPLY_FAILS: '0',
          ...overrides,
        },
        stdio: 'pipe',
      });
    },
  };
}

test('plan-only smoke script uses docker-safe tofu file paths', (t) => {
  const fixture = createSmokeFixture(t);
  fixture.run('--plan-only');
  const commands = fs.readFileSync(fixture.dockerLogPath, 'utf8');
  assert.match(commands, /^init\b/m);
  assert.match(commands, /^validate\b/m);
  assert.match(commands, /^plan\b/m);
  assert.doesNotMatch(commands, /^(apply|destroy)\b/m);
  assert.equal(fs.existsSync(path.join(fixture.exampleDir, '.smoke/fixture')), false);
});

test('full smoke script destroys residual resources when apply fails after partial creation', (t) => {
  const fixture = createSmokeFixture(t, { FIXTURE_APPLY_FAILS: '1' });
  assert.throws(() => fixture.run('--full'), /Command failed/);
  const commands = fs.readFileSync(fixture.dockerLogPath, 'utf8');
  assert.match(commands, /^apply\b/m);
  assert.match(commands, /^state list\b/m);
  assert.match(commands, /^destroy\b/m);
  assert.equal(fs.existsSync(path.join(fixture.exampleDir, '.smoke/fixture')), false);
});

test('plan-only smoke script resolves auto instance type from zone-available ECS inventory', (t) => {
  const fixture = createSmokeFixture(t, { OPENTOFU_INSTANCE_TYPE: 'auto' });
  fixture.run('--plan-only');
  const tfvars = JSON.parse(fs.readFileSync(fixture.capturedTfvarsPath, 'utf8'));
  const commands = fs.readFileSync(fixture.aliyunLogPath, 'utf8');
  assert.equal(tfvars.instance_type, 'ecs.u1-c1m2.large');
  assert.equal(tfvars.image_id, imageId);
  assert.match(commands, /ecs DescribeImages/);
  assert.match(commands, /ecs DescribeAvailableResource/);
  assert.match(commands, /--ZoneId cn-hangzhou-h/);
  assert.match(commands, /--RegionId cn-hangzhou/);
  assert.match(commands, /--DestinationResource InstanceType/);
});
});
