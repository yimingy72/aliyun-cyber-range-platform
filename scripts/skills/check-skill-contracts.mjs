import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_SKILLS = [
  { name: 'cyber-range-shared', category: 'shared' },
  { name: 'cyber-range-cloud', category: 'product' },
  { name: 'cyber-range-instances', category: 'product' },
  { name: 'cyber-range-topology', category: 'product' },
  { name: 'cyber-range-teaching', category: 'product' },
  { name: 'cyber-range-platform', category: 'product' },
];

const MAX_ROOT_SKILL_BYTES = 8192;
const MAX_REFERENCE_BYTES = 16384;
const MAX_DESCRIPTION_CHARS = 1024;
const CONTRACT_START = '<!-- CYBER_RANGE_RUNTIME_CONTRACT_START -->';
const CONTRACT_END = '<!-- CYBER_RANGE_RUNTIME_CONTRACT_END -->';

// Explicit allowlist of non-tool snake_case enum/config/prefix literals used in skill docs.
// Every other lowercase snake_case identifier in backticks, table tool columns, function calls,
// schema URIs, or CLI schema examples MUST exist in MCP_TOOL_CATALOG.
const NON_TOOL_IDENTIFIERS = new Set([
  'alibaba_cloud',
  'application_credential',
  'billing_patrol',
  'change_expiry',
  'confirmation_required',
  'direct_fip',
  'dry_run',
  'economical_stop',
  'internal_estimate',
  'multiple_choice',
  'not_applicable',
  'not_found',
  'not_required',
  'oci_registry',
  'platform_port_mapping',
  'platform_resources',
  'range_instance',
  'rate_limit',
  'single_choice',
  'single_instance',
  'single_instances',
  'true_false',
  'user_required',
  'workspace_settings',
]);

const SCHEMA_CLI_NON_TOOL_TARGETS = new Set([
  'cloud',
  'instances',
  'topology',
  'teaching',
  'platform',
  'openstack',
  'billing',
  'workspace_settings',
  'images',
  'templates',
  'single_instances',
  'ranges',
  'billing_patrol',
  'range_instance',
  'single_instance',
]);

const SNAKE_CASE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

function walkMarkdown(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function toPosix(rootDir, fullPath) {
  return relative(rootDir, fullPath).replaceAll('\\', '/');
}

function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return null;
  const raw = match[1];
  const name = /^name:\s*(.+)$/m.exec(raw)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const description = /^description:\s*(.+)$/m.exec(raw)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const category = /^\s+category:\s*(.+)$/m.exec(raw)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const domain = /^\s+domain:\s*(.+)$/m.exec(raw)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  return { name, description, category, domain };
}

function extractContractBlock(content) {
  const start = content.indexOf(CONTRACT_START);
  const end = content.indexOf(CONTRACT_END);
  if (start === -1 || end === -1 || end < start) return null;
  return content.slice(start, end + CONTRACT_END.length);
}

function loadCatalogEntries(rootDir) {
  const catalogPath = resolve(rootDir, 'packages/scenario-runtime/src/mcp-tool-catalog.ts');
  const source = readFileSync(catalogPath, 'utf8');

  const platformToolsMatch = /const PLATFORM_DOMAIN_TOOLS = new Set\(\[([\s\S]*?)\]\);/.exec(source);
  const platformToolSet = new Set(
    platformToolsMatch
      ? [...platformToolsMatch[1].matchAll(/['"]([a-z0-9_]+)['"]/g)].map((m) => m[1])
      : [],
  );

  const entries = [];
  const toolRe = /tool\(\s*"([a-z0-9_]+)"\s*,\s*"[^"]*"\s*,\s*"[^"]*"\s*,\s*"([a-z_]+)"/g;
  for (const match of source.matchAll(toolRe)) {
    const [, name, group] = match;
    let domain = 'cloud';
    if (platformToolSet.has(name)) domain = 'platform';
    else if (group === 'single_instances') domain = 'instances';
    else if (group === 'templates' || group === 'ranges') domain = 'topology';
    else if (group === 'teaching') domain = 'teaching';
    entries.push({ name, group, domain, skill: `cyber-range-${domain}` });
  }
  return entries;
}

function splitMarkdownTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

export function extractReferencedTools(markdown) {
  const noComments = markdown.replace(/<!--[\s\S]*?-->/g, '');
  const found = new Set();

  // 1. All lowercase snake_case backticked identifiers (including call-style `tool_name(...)` and key=value)
  for (const match of noComments.matchAll(/`([^`\r\n]+)`/g)) {
    const inner = match[1].trim();
    // Direct identifier or call expression: `tool_name` or `tool_name(...)`
    const callHead = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?:\s*\(|$)/.exec(inner);
    if (callHead && !NON_TOOL_IDENTIFIERS.has(callHead[1])) {
      found.add(callHead[1]);
      continue;
    }
    // Check snake_case tokens inside inline snippets like `status=not_required` or `schema <tool>`
    for (const tokenMatch of inner.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g)) {
      const token = tokenMatch[1];
      if (!NON_TOOL_IDENTIFIERS.has(token)) {
        found.add(token);
      }
    }
  }

  // 2. Markdown table tool columns (catches even non-snake-case typos in tool columns!)
  const lines = noComments.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].includes('|') || !/^\s*\|?[\s:-]+\|/.test(lines[i + 1])) continue;
    const headers = splitMarkdownTableCells(lines[i]);
    const toolCols = headers
      .map((h, idx) => ({ h, idx }))
      .filter(({ h }) => /(?:^工具$|唯一推荐工具|预览工具|提交工具)/.test(h))
      .map(({ idx }) => idx);
    if (toolCols.length === 0) continue;

    for (let r = i + 2; r < lines.length && lines[r].includes('|'); r += 1) {
      const cells = splitMarkdownTableCells(lines[r]);
      for (const colIdx of toolCols) {
        const cell = cells[colIdx] ?? '';
        for (const m of cell.matchAll(/`([a-zA-Z0-9_.-]+)(?:\([^)]*\))?`/g)) {
          const candidate = m[1].trim();
          if (candidate && !NON_TOOL_IDENTIFIERS.has(candidate)) {
            found.add(candidate);
          }
        }
      }
    }
  }

  // 3. cyber-range://schema/tools/<toolName> URIs (prose + code blocks)
  for (const uriMatch of noComments.matchAll(/cyber-range:\/\/schema\/tools\/([a-zA-Z0-9_-]+)/g)) {
    const candidate = uriMatch[1];
    if (candidate && !NON_TOOL_IDENTIFIERS.has(candidate)) {
      found.add(candidate);
    }
  }

  // 4. CLI `schema <target>` invocations (prose + fenced code blocks)
  for (const cliMatch of noComments.matchAll(/\bschema\s+([a-zA-Z0-9_]+)\b/g)) {
    const candidate = cliMatch[1];
    if (
      candidate &&
      !SCHEMA_CLI_NON_TOOL_TARGETS.has(candidate) &&
      !NON_TOOL_IDENTIFIERS.has(candidate) &&
      SNAKE_CASE_RE.test(candidate)
    ) {
      found.add(candidate);
    }
  }

  return found;
}

export function checkSkillContracts(rootDir) {
  const errors = [];
  const summary = [];
  const multiDir = resolve(rootDir, 'skills/multi');
  const catalog = loadCatalogEntries(rootDir);
  const catalogByName = new Map(catalog.map((item) => [item.name, item]));

  if (catalog.length === 0) {
    errors.push('[catalog-load] Failed to parse MCP_TOOL_CATALOG entries from packages/scenario-runtime/src/mcp-tool-catalog.ts.');
    return { errors, summary, totalCatalogTools: 0, coveredCatalogTools: 0 };
  }

  let sharedContractBlock = null;
  const documentedBySkill = new Map();

  for (const spec of EXPECTED_SKILLS) {
    const skillDir = resolve(multiDir, spec.name);
    const rootSkillPath = resolve(skillDir, 'SKILL.md');
    if (!existsSync(rootSkillPath)) {
      errors.push(`[missing-skill] ${toPosix(rootDir, rootSkillPath)} does not exist.`);
      continue;
    }

    const content = readFileSync(rootSkillPath, 'utf8');
    const rootBytes = statSync(rootSkillPath).size;
    if (rootBytes > MAX_ROOT_SKILL_BYTES) {
      errors.push(`[skill-budget] ${toPosix(rootDir, rootSkillPath)} is ${rootBytes} bytes (budget <= ${MAX_ROOT_SKILL_BYTES}).`);
    }

    const fm = parseFrontmatter(content);
    if (!fm) {
      errors.push(`[frontmatter] ${toPosix(rootDir, rootSkillPath)} is missing valid YAML frontmatter.`);
    } else {
      if (fm.name !== spec.name) {
        errors.push(`[frontmatter-name] ${toPosix(rootDir, rootSkillPath)} declares name="${fm.name}", expected "${spec.name}".`);
      }
      if (!fm.description || fm.description.length > MAX_DESCRIPTION_CHARS) {
        errors.push(`[frontmatter-desc] ${toPosix(rootDir, rootSkillPath)} description missing or exceeds ${MAX_DESCRIPTION_CHARS} chars.`);
      } else if (!fm.description.includes('Use when')) {
        errors.push(`[frontmatter-trigger] ${toPosix(rootDir, rootSkillPath)} description must include "Use when" trigger boundary.`);
      }
      if (fm.category !== spec.category) {
        errors.push(`[frontmatter-category] ${toPosix(rootDir, rootSkillPath)} declares metadata.category="${fm.category}", expected "${spec.category}".`);
      }
    }

    const contract = extractContractBlock(content);
    if (!contract) {
      errors.push(`[runtime-contract] ${toPosix(rootDir, rootSkillPath)} is missing ${CONTRACT_START}...${CONTRACT_END}.`);
    } else if (spec.name === 'cyber-range-shared') {
      sharedContractBlock = contract;
    } else if (sharedContractBlock && contract !== sharedContractBlock) {
      errors.push(`[runtime-contract-drift] ${toPosix(rootDir, rootSkillPath)} runtime contract block does not match cyber-range-shared byte-for-byte.`);
    }

    const skillFiles = walkMarkdown(skillDir);
    let maxRefBytes = 0;
    const skillTools = new Set();

    for (const file of skillFiles) {
      const rel = toPosix(rootDir, file);
      const md = readFileSync(file, 'utf8');
      if (file !== rootSkillPath) {
        const bytes = statSync(file).size;
        if (bytes > maxRefBytes) maxRefBytes = bytes;
        if (bytes > MAX_REFERENCE_BYTES) {
          errors.push(`[ref-budget] ${rel} is ${bytes} bytes (budget <= ${MAX_REFERENCE_BYTES}).`);
        }
      }

      const cleanedLinks = md.replace(/```[\s\S]*?```/g, '').replace(/<!--[\s\S]*?-->/g, '');
      for (const linkMatch of cleanedLinks.matchAll(/\[[^\]]*\]\((?:<([^>]+)>|((?:[^()\s]|\([^()\r\n]*\))+))(?:\s+["'][^"']*["'])?\)/g)) {
        const rawTarget = linkMatch[1] ?? linkMatch[2];
        if (!rawTarget || /^(?:[a-z][a-z\d+.-]*:|#)/i.test(rawTarget)) continue;
        const targetPath = rawTarget.split('#')[0];
        if (!targetPath) continue;
        const resolved = resolve(dirname(file), targetPath);
        if (!existsSync(resolved)) {
          errors.push(`[dead-link] ${rel} links to missing target "${rawTarget}".`);
        }
      }

      for (const toolName of extractReferencedTools(md)) {
        if (!catalogByName.has(toolName)) {
          errors.push(`[unknown-tool-ref] ${rel} references "${toolName}" which does not exist in MCP_TOOL_CATALOG.`);
        } else {
          skillTools.add(toolName);
        }
      }
    }

    documentedBySkill.set(spec.name, skillTools);
    summary.push({
      skill: spec.name,
      category: spec.category,
      rootBytes,
      maxRefBytes,
      refCount: skillFiles.length - 1,
      ownedToolCount: catalog.filter((entry) => entry.skill === spec.name).length,
    });
  }

  const skillsReadme = resolve(rootDir, 'skills/README.md');
  if (!existsSync(skillsReadme)) {
    errors.push('[missing-readme] skills/README.md does not exist.');
  } else {
    const md = readFileSync(skillsReadme, 'utf8').replace(/```[\s\S]*?```/g, '');
    for (const linkMatch of md.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = linkMatch[1].split('#')[0];
      if (!target || /^(?:[a-z][a-z\d+.-]*:|#)/i.test(target)) continue;
      if (!existsSync(resolve(dirname(skillsReadme), target))) {
        errors.push(`[dead-link] skills/README.md links to missing target "${linkMatch[1]}".`);
      }
    }
  }

  let coveredCatalogTools = 0;
  for (const entry of catalog) {
    const ownerTools = documentedBySkill.get(entry.skill);
    if (ownerTools?.has(entry.name)) {
      coveredCatalogTools += 1;
    } else {
      errors.push(`[missing-tool-doc] MCP_TOOL_CATALOG tool "${entry.name}" is not documented in owning skill "${entry.skill}".`);
    }
  }

  return {
    errors,
    summary,
    totalCatalogTools: catalog.length,
    coveredCatalogTools,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const result = checkSkillContracts(repoRoot);
  if (result.errors.length > 0) {
    for (const err of result.errors) console.error(err);
    console.error(`\nSkill contract verification FAILED (${result.errors.length} error(s)).`);
    process.exit(1);
  }
  console.log(`Cyber Range MultiSkill contract verification PASSED (${result.summary.length} skills, ${result.coveredCatalogTools}/${result.totalCatalogTools} MCP_TOOL_CATALOG tools 100% covered):`);
  for (const row of result.summary) {
    console.log(
      `  - ${row.skill.padEnd(22)} [${row.category.padEnd(7)}] root=${String(row.rootBytes).padStart(4)}B/${MAX_ROOT_SKILL_BYTES}B | refs=${row.refCount} (max ${row.maxRefBytes}B/${MAX_REFERENCE_BYTES}B) | ownedTools=${row.ownedToolCount}`,
    );
  }
}
