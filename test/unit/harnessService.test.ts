import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync, spawnSync } from 'child_process';
import {
  HarnessService,
  HARNESS_TARGETS,
  HARNESS_VERSION,
  CODEX_REGION_BEGIN,
  CODEX_REGION_END,
  applySemanticDir,
  agentsManagedFiles,
  claudeManagedFiles,
  codexManagedFiles,
  extractHarnessVersion,
  findCodexRegion,
  LOGICAL_SCOPE_MARKER,
  mergeCodexContent,
} from '../../src/services/harnessService';
import { parse as parseYaml, parseDocument } from 'yaml';
import {
  AGENT_SKILL_FRONTMATTER_KEYS,
  AGENTS_SETUP_SKILL_DIR,
  CLAUDE_SETUP_SKILL_DIR,
  CLAUDE_SETUP_SKILL_FILES,
  DBT_SCOPE_MARKER,
  setupSkillAssets,
  splitFrontmatter,
} from '../../src/services/harnessAssets';

const CLAUDE = HARNESS_TARGETS.find((t) => t.id === 'claude')!;
const AGENTS = HARNESS_TARGETS.find((t) => t.id === 'agents')!;
const AGENTS_SCHEMA_SKILL = '.agents/skills/erd-studio/SKILL.md';
const AGENTS_SYNC_GUIDE = '.agents/skills/erd-studio/SYNC.md';
const AGENTS_SETUP_SKILL = '.agents/skills/erd-studio-setup/SKILL.md';

/** A SKILL.md's frontmatter as parsed YAML, plus the body after it. */
function parseSkill(content: string): { fm: Record<string, unknown>; body: string } {
  const parts = splitFrontmatter(content);
  if (!parts) { throw new Error('no frontmatter'); }
  return { fm: parseYaml(parts.yaml) as Record<string, unknown>, body: parts.body };
}
const SCHEMA_SKILL = '.claude/skills/erd-studio/SKILL.md';
const SYNC_GUIDE = '.claude/skills/erd-studio/SYNC.md';
const HOOK = '.claude/skills/erd-studio/enforce-skill.sh';
const SETUP_SKILL = '.claude/skills/erd-studio-setup/SKILL.md';
const CURRENT_MARKER = `<!-- erd-studio-harness: ${HARNESS_VERSION} -->`;
const DBML_GUIDE = '.claude/skills/erd-studio/DBML.md';
const LEGACY_GUIDE = '.claude/skills/erd-studio/LEGACY.md';

/**
 * Everything a target tells an assistant about the files: a skill target's
 * SKILL.md with its companions (DBML.md, LEGACY.md, SYNC.md), or a
 * single-file target's whole text.
 */
function guideOf(svc: HarnessService, id: (typeof HARNESS_TARGETS)[number]['id']): string {
  if (id === 'claude' || id === 'agents') return svc.schemaSkillFiles().map(([, content]) => content).join('\n');
  // Codex's AGENTS.md carries the skill part and points at DBML.md and LEGACY.md in .agents/skills/erd-studio/.
  if (id === 'codex') {
    return [svc.generateContent('codex'), ...svc.schemaSkillFiles().filter(([name]) => name === 'DBML.md' || name === 'LEGACY.md').map(([, c]) => c)].join('\n');
  }
  return svc.generateContent(id);
}

function writeFile(root: string, rel: string, content: string): void {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, rel), 'utf-8');
}

/** Rewrite every marker in a file to an older version, as a v17 install would have left it. */
function ageMarker(root: string, rel: string, version = '17'): void {
  writeFile(root, rel, read(root, rel).replace(CURRENT_MARKER, `<!-- erd-studio-harness: ${version} -->`));
}

/** Every file under `root`, relative, with its contents — to prove a call wrote nothing. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(p); } else { out[path.relative(root, p)] = fs.readFileSync(p, 'utf-8'); }
    }
  };
  walk(root);
  return out;
}

describe('HarnessService', () => {
  let service: HarnessService;
  let tmpDir: string;

  beforeEach(() => {
    service = new HarnessService();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
    // These tests install into a dbt project, which gets every file; a root
    // without dbt_project.yml has its own describe block (logical first).
    fs.writeFileSync(path.join(tmpDir, 'dbt_project.yml'), "name: 'harness_test'\n");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('HARNESS_TARGETS', () => {
    it('has 5 targets', () => {
      expect(HARNESS_TARGETS).toHaveLength(5);
    });

    it('covers claude, agents, copilot, gemini, codex', () => {
      const ids = HARNESS_TARGETS.map(t => t.id);
      expect(ids).toEqual(['claude', 'agents', 'copilot', 'gemini', 'codex']);
    });

    it('labels the Agent Skills target with the tools that read it', () => {
      expect(AGENTS.label).toContain('Agent Skills — GitHub Copilot, Codex, Gemini CLI, Cursor');
      expect(AGENTS.relativePath).toBe(AGENTS_SCHEMA_SKILL);
      // Never ignored: Gemini CLI's read_file refuses gitignored paths.
      expect(AGENTS.gitignorePattern).toBeUndefined();
    });
  });

  describe('generateContent', () => {
    it('generates Claude SKILL.md with YAML frontmatter', () => {
      const content = service.generateContent('claude');
      expect(content).toContain('---\nname: erd-studio');
      expect(content).toContain('description:');
      expect(content).toContain('# ERD Studio');
      expect(content).toContain('schemaVersion');
    });

    it('generates Copilot instructions with applyTo glob covering JSON and YAML', () => {
      const content = service.generateContent('copilot');
      expect(content).toContain("applyTo: '**/.erd-studio/**'");
      expect(content).not.toContain("applyTo: '**/.erd-studio/**/*.json'");
      expect(content).toContain("name: 'ERD Studio'");
      expect(content).toContain('# ERD Studio');
    });

    it('rewrites the data directory when a custom semanticDir is configured', () => {
      const custom = new HarnessService('docs/erd');
      for (const target of HARNESS_TARGETS) {
        const content = custom.generateContent(target.id);
        expect(content).not.toContain('.erd-studio/');
        expect(content).toContain('docs/erd/');
        // Version marker and skill identifiers are untouched
        expect(extractHarnessVersion(content)).toBe(HARNESS_VERSION);
      }
      expect(custom.generateContent('copilot')).toContain("applyTo: '**/docs/erd/**'");
      expect(custom.generateContent('claude')).toContain('name: erd-studio');
    });

    it('leaves content unchanged for the default semanticDir', () => {
      const explicit = new HarnessService('.erd-studio');
      for (const target of HARNESS_TARGETS) {
        expect(explicit.generateContent(target.id)).toBe(service.generateContent(target.id));
      }
    });

    it('generates Gemini styleguide with review rules', () => {
      const content = service.generateContent('gemini');
      expect(content).toContain('# ERD Studio');
      expect(content).toContain('Code Review Rules');
      // DBML rules first (native DBML storage, §7.3); the stale "Schema version must be 5" is gone.
      expect(content).toContain('### ERD Studio DBML files');
      expect(content).toContain("**Custom values are quoted strings**, even `'true'` and numbers");
      expect(content).toContain('**One Table per table file**');
      // The layer-first tree (2.0): qualified Tables, relationships files per layer, Refs never moved.
      expect(content).toContain('declared `Table <schema>.<name>`');
      expect(content).toContain('`Ref` lines in `<layer>/relationships/*.dbml` files');
      expect(content).toContain('an existing Ref is never moved to another file');
      expect(content).toContain('never hand-merge `erd_layout`');
      expect(content).not.toContain('**Schema version** must be `5`');
    });

    it('generates Codex AGENTS.md section', () => {
      const content = service.generateContent('codex');
      expect(content).toContain('## ERD Studio Domain Files');
      expect(content).toContain('# ERD Studio');
    });

    it('keeps the Codex section well inside the 32 KiB Codex reads of AGENTS.md, pointing at the DBML and YAML/JSON parts', () => {
      const content = service.generateContent('codex');
      // Room is left for the user's own AGENTS.md content above the region.
      expect(Buffer.byteLength(content, 'utf-8')).toBeLessThanOrEqual(26 * 1024);
      // Which format to write comes first, then where each format's rules are.
      expect(content).toContain('read `erd.storage`');
      expect(content).toContain('follow `.agents/skills/erd-studio/DBML.md`');
      expect(content).toContain('follow `.agents/skills/erd-studio/LEGACY.md`');
      expect(content).toContain('if they are missing, ask the user to run **ERD Studio: Install AI Helper Files…** → OpenAI Codex');
      // The two long parts are not inline.
      expect(content).not.toContain('# ERD Studio — the DBML format');
      expect(content).not.toContain('# ERD Studio — YAML and JSON files');
      // And the files it names are the ones the Agent Skills target installs.
      expect(service.schemaSkillFiles().map(([name]) => name)).toEqual(expect.arrayContaining(['DBML.md', 'LEGACY.md']));
      expect(HARNESS_TARGETS.find((t) => t.id === 'agents')!.relativePath).toBe('.agents/skills/erd-studio/SKILL.md');
    });

    it('names the sidebar views as they are titled: the Table Library, never the Model Library', () => {
      const legacy = new Map(service.schemaSkillFiles()).get('LEGACY.md')!;
      expect(legacy).toContain('### Table Library (Sidebar)');
      expect(legacy).toContain('The **Table Library** panel');
      for (const [, content] of service.schemaSkillFiles()) expect(content).not.toContain('Model Library');
    });

    it('wraps the Codex section in BEGIN/END region markers with the version marker inside', () => {
      const content = service.generateContent('codex');
      const begin = content.indexOf(CODEX_REGION_BEGIN);
      const end = content.indexOf(CODEX_REGION_END);
      const version = content.indexOf(`<!-- erd-studio-harness: ${HARNESS_VERSION} -->`);
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(begin);
      expect(version).toBeGreaterThan(begin);
      expect(version).toBeLessThan(end);
    });

    it('all formats include schema content', () => {
      for (const target of HARNESS_TARGETS) {
        const content = guideOf(service, target.id);
        expect(content).toContain('schemaVersion');
        expect(content).toContain('viewConfig');
        expect(content).toContain('logical');
        expect(content).toContain('.erd-studio/{layer}/{domain}.json');
      }
    });

    it('all formats explain per-layer model folders', () => {
      for (const target of HARNESS_TARGETS) {
        const content = guideOf(service, target.id);
        expect(content).toContain('logical-models/{folder}/{name}.yml');
        expect(content).toContain('unique across all folders');
        expect(content).toContain('logical-models/gold/fct_sale.yml');
        expect(content).toContain('logical-models/*/{name}.yml');
      }
    });

    it('all formats say a DBML table is its schema folder and name, and how a diagram showing two of one name is written', () => {
      for (const target of HARNESS_TARGETS) {
        const content = guideOf(service, target.id);
        // The schema guide's own rule; the YAML rule above stays as it was.
        expect(content, target.id).toContain('**A table is its schema folder and name**, ignoring case.');
        expect(content, target.id).not.toContain('unique across the whole project, every layer and schema');
        expect(content, target.id).toContain('look for `*/tables/{schema}/{name}.dbml`');
        // The DBML part (inline, or DBML.md beside the skill): the qualified lines and version 8.
        expect(content, target.id).toContain('## Two tables of one name');
        expect(content, target.id).toContain('`bqs.addresse 40 60` and `ccc.addresse 400 60`');
        expect(content, target.id).toContain('Its Project says `erd_schema_version: \'8\'`');
        expect(content, target.id).toContain('goes back to bare lines and `\'7\'` on the edit that leaves one');
        expect(content, target.id).toContain('Never split such a name at its dot');
      }
    });

    it('all formats include sync reconciliation pointer', () => {
      for (const target of HARNESS_TARGETS) {
        const content = guideOf(service, target.id);
        expect(content).toContain('## Sync Reconciliation');
        expect(content).toContain('.sync-plan.json');
      }
    });

    it('all formats embed a version marker', () => {
      for (const target of HARNESS_TARGETS) {
        const content = service.generateContent(target.id);
        const version = extractHarnessVersion(content);
        expect(version).toBe(HARNESS_VERSION);
      }
    });
  });

  describe('install', () => {
    it('creates Claude SKILL.md in .claude/skills/erd-studio/', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      const result = service.install(tmpDir, target);

      expect(result.success).toBe(true);
      expect(result.alreadyExisted).toBe(false);
      expect(fs.existsSync(result.filePath)).toBe(true);

      const content = fs.readFileSync(result.filePath, 'utf-8');
      expect(content).toContain('name: erd-studio');
    });

    it('creates Copilot instructions in .github/instructions/', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'copilot')!;
      const result = service.install(tmpDir, target);

      expect(result.success).toBe(true);
      expect(fs.existsSync(result.filePath)).toBe(true);

      const content = fs.readFileSync(result.filePath, 'utf-8');
      expect(content).toContain('applyTo:');
    });

    it('creates Gemini styleguide in .gemini/', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'gemini')!;
      const result = service.install(tmpDir, target);

      expect(result.success).toBe(true);
      expect(fs.existsSync(result.filePath)).toBe(true);
    });

    it('creates AGENTS.md for Codex', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      const result = service.install(tmpDir, target);

      expect(result.success).toBe(true);
      expect(fs.existsSync(result.filePath)).toBe(true);
    });

    it('appends to existing AGENTS.md for Codex', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      fs.writeFileSync(agentsPath, '# Existing Content\n\nDo not remove.\n');

      const result = service.install(tmpDir, target);

      expect(result.success).toBe(true);
      expect(result.alreadyExisted).toBe(true);

      const content = fs.readFileSync(agentsPath, 'utf-8');
      expect(content).toContain('# Existing Content');
      expect(content).toContain('## ERD Studio Domain Files');
    });

    it('does not duplicate Codex content on repeated install', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;

      service.install(tmpDir, target);
      service.install(tmpDir, target);

      const content = fs.readFileSync(path.join(tmpDir, 'AGENTS.md'), 'utf-8');
      const matches = content.match(/## ERD Studio Domain Files/g);
      expect(matches).toHaveLength(1);
    });

    it('preserves user content in AGENTS.md when updating with overwrite=true', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      fs.writeFileSync(agentsPath, '# Team rules\n\nNEVER touch prod.\n');
      service.install(tmpDir, target); // first install appends

      // Simulate a HARNESS_VERSION bump by rewriting the embedded marker,
      // and add user content *after* the ERD section too.
      const installed = fs.readFileSync(agentsPath, 'utf-8')
        .replace(`<!-- erd-studio-harness: ${HARNESS_VERSION} -->`, '<!-- erd-studio-harness: 1 -->')
        + '\n## Deployment\n\nUse pnpm.\n';
      fs.writeFileSync(agentsPath, installed);
      expect(service.detectStale(tmpDir).map(t => t.id)).toEqual(['codex']);

      const result = service.install(tmpDir, target, true);
      expect(result.success).toBe(true);

      const content = fs.readFileSync(agentsPath, 'utf-8');
      expect(content).toContain('# Team rules');
      expect(content).toContain('NEVER touch prod.');
      expect(content).toContain('## Deployment');
      expect(content).toContain('Use pnpm.');
      expect(content).toContain(`<!-- erd-studio-harness: ${HARNESS_VERSION} -->`);
      expect(content).not.toContain('<!-- erd-studio-harness: 1 -->');
      expect(content.match(/## ERD Studio Domain Files/g)).toHaveLength(1);
      expect(content.match(new RegExp(CODEX_REGION_BEGIN, 'g'))).toHaveLength(1);
      // User content ordering is preserved: rules before the section, deployment after.
      expect(content.indexOf('# Team rules')).toBeLessThan(content.indexOf(CODEX_REGION_BEGIN));
      expect(content.indexOf(CODEX_REGION_END)).toBeLessThan(content.indexOf('## Deployment'));
      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('upgrades a pre-region (v15-style) Codex section in place without duplicating it', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      fs.writeFileSync(
        agentsPath,
        '# Team rules\n\nUse pnpm.\n\n## ERD Studio Domain Files\n\nold schema text\n\n<!-- erd-studio-harness: 15 -->\n\n## After\n\nkeep me\n',
      );
      expect(service.detectStale(tmpDir).map(t => t.id)).toEqual(['codex']);

      const result = service.install(tmpDir, target, true);
      expect(result.success).toBe(true);

      const content = fs.readFileSync(agentsPath, 'utf-8');
      expect(content).toContain('Use pnpm.');
      expect(content).toContain('keep me');
      expect(content).not.toContain('old schema text');
      expect(content.match(/## ERD Studio Domain Files/g)).toHaveLength(1);
      expect(content).toContain(CODEX_REGION_BEGIN);
      expect(content).toContain(`<!-- erd-studio-harness: ${HARNESS_VERSION} -->`);
      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    describe('a Codex-only install writes the DBML and YAML/JSON parts its region points at (§7.3)', () => {
      const CODEX = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      const AGENTS_DBML = '.agents/skills/erd-studio/DBML.md';
      const AGENTS_LEGACY = '.agents/skills/erd-studio/LEGACY.md';

      it('writes .agents/skills/erd-studio/DBML.md and LEGACY.md, byte for byte the Agent Skills copies, and no SKILL.md', () => {
        const result = service.install(tmpDir, CODEX);
        expect(result.filesWritten).toEqual(['AGENTS.md', AGENTS_DBML, AGENTS_LEGACY]);
        expect(codexManagedFiles()).toEqual([AGENTS_DBML, AGENTS_LEGACY]);
        const files = new Map(service.schemaSkillFiles());
        expect(read(tmpDir, AGENTS_DBML)).toBe(files.get('DBML.md'));
        expect(read(tmpDir, AGENTS_LEGACY)).toBe(files.get('LEGACY.md'));
        // Every path the region names is on disk.
        for (const named of read(tmpDir, 'AGENTS.md').match(/\.agents\/skills\/erd-studio\/[A-Z]+\.md/g) ?? []) {
          expect(fs.existsSync(path.join(tmpDir, named)), named).toBe(true);
        }
        // Not an Agent Skills install: no SKILL.md, so no skill appears there.
        expect(fs.existsSync(path.join(tmpDir, AGENTS_SCHEMA_SKILL))).toBe(false);
        expect(service.harnessStatus(tmpDir).codex).toBe('current');
        expect(service.detectStale(tmpDir)).toEqual([]);
      });

      it('a missing or older companion makes Codex outdated and stale, and Update All (or a plain re-install) puts it back', () => {
        service.install(tmpDir, CODEX);
        fs.unlinkSync(path.join(tmpDir, AGENTS_DBML));
        ageMarker(tmpDir, AGENTS_LEGACY);
        expect(service.harnessStatus(tmpDir).codex).toBe('outdated');
        expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['codex']);
        // Without overwrite the region stays as it is, and the companions are repaired.
        const agentsBefore = read(tmpDir, 'AGENTS.md');
        expect(service.install(tmpDir, CODEX).filesWritten).toEqual([AGENTS_DBML, AGENTS_LEGACY]);
        expect(read(tmpDir, 'AGENTS.md')).toBe(agentsBefore);
        expect(service.harnessStatus(tmpDir).codex).toBe('current');
        fs.unlinkSync(path.join(tmpDir, AGENTS_DBML));
        service.install(tmpDir, CODEX, true);
        expect(extractHarnessVersion(read(tmpDir, AGENTS_DBML))).toBe(HARNESS_VERSION);
        expect(service.detectStale(tmpDir)).toEqual([]);
      });

      it('never replaces a hand-written (no marker) or newer companion, unless Replace was confirmed for a hand-written one', () => {
        writeFile(tmpDir, AGENTS_DBML, '# our own DBML notes\n');
        writeFile(tmpDir, AGENTS_LEGACY, `# a teammate's\n<!-- erd-studio-harness: ${Number(HARNESS_VERSION) + 1} -->\n`);
        const before = snapshot(tmpDir);
        expect(service.install(tmpDir, CODEX, true).filesWritten).toEqual(['AGENTS.md']);
        expect(read(tmpDir, AGENTS_DBML)).toBe(before[AGENTS_DBML]);
        expect(read(tmpDir, AGENTS_LEGACY)).toBe(before[AGENTS_LEGACY]);
        expect(service.install(tmpDir, CODEX, true, { replaceUnmanagedCompanions: true }).filesWritten).toEqual(['AGENTS.md', AGENTS_DBML]);
        expect(read(tmpDir, AGENTS_LEGACY)).toBe(before[AGENTS_LEGACY]);
      });
    });

    it('appends (never replaces) when overwrite=true and AGENTS.md has no ERD section', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      fs.writeFileSync(agentsPath, '# Hand-written\n');

      const result = service.install(tmpDir, target, true);
      expect(result.success).toBe(true);

      const content = fs.readFileSync(agentsPath, 'utf-8');
      expect(content.startsWith('# Hand-written\n')).toBe(true);
      expect(content).toContain(CODEX_REGION_BEGIN);
    });

    it('refuses to overwrite non-Codex files by default', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const result = service.install(tmpDir, target, false);
      expect(result.success).toBe(false);
      expect(result.error).toBe('File already exists');
    });

    it('overwrites non-Codex files when overwrite=true', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const result = service.install(tmpDir, target, true);
      expect(result.success).toBe(true);
    });

    it('creates nested directories automatically', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      const result = service.install(tmpDir, target);

      expect(result.success).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'erd-studio'))).toBe(true);
    });

    it('writes companion SYNC.md alongside Claude SKILL.md', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const syncPath = path.join(tmpDir, '.claude', 'skills', 'erd-studio', 'SYNC.md');
      expect(fs.existsSync(syncPath)).toBe(true);

      const content = fs.readFileSync(syncPath, 'utf-8');
      expect(content).toContain('Sync Reconciliation Guide');
      expect(content).toContain('add-column-to-physical');
      expect(content).toContain('update-type-in-logical');
      expect(content).toContain('requiresCompile');

      const version = extractHarnessVersion(content);
      expect(version).toBe(HARNESS_VERSION);
    });

    it("SYNC.md's add-column-to-physical row writes the plan's resolvedDataType, and says what to do without one", () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);
      const content = fs.readFileSync(path.join(tmpDir, '.claude', 'skills', 'erd-studio', 'SYNC.md'), 'utf-8');
      const row = content.split('\n').find((l) => l.startsWith('| `add-column-to-physical`'))!;
      // Otherwise one run writes `data_type:` and the next does not, and Compare
      // keeps the column as an advisory "dbt has no type" item.
      expect(row).toContain('`data_type: <resolvedDataType>`');
      expect(row).toMatch(/`resolvedDataType` is empty[^|]*no `data_type:`/);
      // Key fields names it with the two update-type actions.
      expect(content).toMatch(/\*\*resolvedDataType\*\*: The type to WRITE\. Always use this for the two\s+`update-type-\*` actions and for `add-column-to-physical`/);
    });

    it('writes companion files using the custom semanticDir', () => {
      const custom = new HarnessService('.erd');
      const target = HARNESS_TARGETS.find((t) => t.id === 'claude')!;
      custom.install(tmpDir, target);

      const hook = fs.readFileSync(path.join(tmpDir, '.claude/skills/erd-studio/enforce-skill.sh'), 'utf-8');
      expect(hook).toContain('*/.erd/*)');
      expect(hook).not.toContain('*/.erd-studio/*)');
      // The per-session flag file keeps its name — it is not a data directory reference
      expect(hook).toContain('/tmp/.erd-studio-skill-');

      const sync = fs.readFileSync(path.join(tmpDir, '.claude/skills/erd-studio/SYNC.md'), 'utf-8');
      expect(sync).not.toContain('.erd-studio/');
    });

    it('writes enforce-skill.sh alongside Claude SKILL.md', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const hookPath = path.join(tmpDir, '.claude', 'skills', 'erd-studio', 'enforce-skill.sh');
      expect(fs.existsSync(hookPath)).toBe(true);

      const content = fs.readFileSync(hookPath, 'utf-8');
      expect(content).toContain('#!/usr/bin/env bash');
      expect(content).toContain('permissionDecision');
      expect(content).toContain('session_id');
    });

    it('enforce-skill.sh gates model files in a layer folder too', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);
      const hookPath = path.join(tmpDir, '.claude', 'skills', 'erd-studio', 'enforce-skill.sh');
      const session = `vitest-${process.pid}-${Date.now()}`;
      const flag = `/tmp/.erd-studio-skill-${session}`;
      try {
        const input = JSON.stringify({ session_id: session, tool_name: 'Write', tool_input: { file_path: '/repo/.erd-studio/logical-models/gold/fct_sale.yml' } });
        const out = execFileSync('bash', [hookPath], { input, encoding: 'utf-8' });
        expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe('deny');
      } finally {
        fs.rmSync(flag, { force: true });
      }
    });

    it('creates settings.local.json with PreToolUse hook on first install', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      expect(fs.existsSync(settingsPath)).toBe(true);

      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(settings.hooks?.PreToolUse).toHaveLength(1);
      expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('enforce-skill.sh');
      expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('$CLAUDE_PROJECT_DIR');
    });

    it('does not duplicate hook entry on repeated install', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);
      service.install(tmpDir, target, true);

      const settings = JSON.parse(fs.readFileSync(
        path.join(tmpDir, '.claude', 'settings.local.json'), 'utf-8'));
      expect(settings.hooks.PreToolUse).toHaveLength(1);
    });

    it('merges hook into existing settings.local.json without clobbering other keys', () => {
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ['Bash(npm:*)'] } }));

      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(settings.permissions?.allow).toContain('Bash(npm:*)');
      expect(settings.hooks?.PreToolUse).toHaveLength(1);
    });

    it('skips hook merge when settings.local.json has malformed JSON', () => {
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, '{ "permissions": { broken');

      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      // File should be untouched (malformed JSON preserved, not overwritten)
      const content = fs.readFileSync(settingsPath, 'utf-8');
      expect(content).toContain('broken');
    });

    it('replaces legacy check-skill.sh entry with enforce-skill.sh on upgrade', () => {
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: 'Edit|Write',
            hooks: [{ type: 'command', command: 'bash "$CLAUDE_PROJECT_DIR/.claude/skills/erd-studio/check-skill.sh"' }],
          }],
        },
      }));

      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(settings.hooks.PreToolUse).toHaveLength(1);
      expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('enforce-skill.sh');
      expect(settings.hooks.PreToolUse[0].hooks[0].command).not.toContain('check-skill.sh');
    });

    it('guards the hook command so it is a no-op where $CLAUDE_PROJECT_DIR is unset', () => {
      service.install(tmpDir, HARNESS_TARGETS.find(t => t.id === 'claude')!);
      const settings = JSON.parse(fs.readFileSync(path.join(tmpDir, '.claude', 'settings.local.json'), 'utf-8'));
      expect(settings.hooks.PreToolUse[0].hooks[0].command)
        .toBe('[ -n "$CLAUDE_PROJECT_DIR" ] && bash "$CLAUDE_PROJECT_DIR/.claude/skills/erd-studio/enforce-skill.sh" || true');
    });

    it('upgrades an unguarded enforce-skill.sh command and keeps other hooks in the same entry', () => {
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: 'Edit|Write',
            hooks: [
              { type: 'command', command: 'bash "$CLAUDE_PROJECT_DIR/.claude/skills/erd-studio/enforce-skill.sh"' },
              { type: 'command', command: 'echo mine' },
            ],
          }],
        },
      }));
      service.install(tmpDir, HARNESS_TARGETS.find(t => t.id === 'claude')!);
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      const commands = settings.hooks.PreToolUse.flatMap((e: { hooks: Array<{ command: string }> }) => e.hooks.map((h) => h.command));
      expect(commands).toEqual(['echo mine', expect.stringMatching(/^\[ -n "\$CLAUDE_PROJECT_DIR" \]/)]);
    });

    it('does not write SYNC.md for non-Claude targets', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'copilot')!;
      service.install(tmpDir, target);

      const syncPath = path.join(tmpDir, '.github', 'instructions', 'SYNC.md');
      expect(fs.existsSync(syncPath)).toBe(false);
    });

    it('adds gitignore entry on first install', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const gitignorePath = path.join(tmpDir, '.gitignore');
      expect(fs.existsSync(gitignorePath)).toBe(true);

      const content = fs.readFileSync(gitignorePath, 'utf-8');
      expect(content).toContain('.claude/skills/erd-studio/');
      expect(content).toContain('# ERD Studio AI coding harness');
    });

    it('does not add gitignore entry on overwrite (update)', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'copilot')!;
      // First install — creates gitignore entry
      service.install(tmpDir, target);

      const gitignorePath = path.join(tmpDir, '.gitignore');
      const contentBefore = fs.readFileSync(gitignorePath, 'utf-8');

      // Overwrite (simulates version update where file already existed)
      service.install(tmpDir, target, true);

      const contentAfter = fs.readFileSync(gitignorePath, 'utf-8');
      expect(contentAfter).toBe(contentBefore);
    });

    it('does not duplicate gitignore entries on repeated fresh installs', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'gemini')!;
      // First install
      service.install(tmpDir, target);

      // Delete the harness file to simulate fresh install
      fs.unlinkSync(path.join(tmpDir, target.relativePath));

      // Second fresh install
      service.install(tmpDir, target);

      const content = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
      const matches = content.match(/\.gemini\/styleguide\.md/g);
      expect(matches).toHaveLength(1);
    });

    it('groups multiple harness entries under one gitignore section', () => {
      const claude = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      const copilot = HARNESS_TARGETS.find(t => t.id === 'copilot')!;
      service.install(tmpDir, claude);
      // Delete copilot file to simulate fresh install
      service.install(tmpDir, copilot);

      const content = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
      expect(content).toContain('.claude/skills/erd-studio/');
      expect(content).toContain('.github/instructions/erd-studio.instructions.md');

      // Should only have one section header
      const headers = content.match(/# ERD Studio AI coding harness/g);
      expect(headers).toHaveLength(1);
    });

    it('does not add gitignore entry for codex (AGENTS.md)', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'codex')!;
      service.install(tmpDir, target);

      const gitignorePath = path.join(tmpDir, '.gitignore');
      expect(fs.existsSync(gitignorePath)).toBe(false);
    });

    it('appends to existing .gitignore without corrupting it', () => {
      const gitignorePath = path.join(tmpDir, '.gitignore');
      fs.writeFileSync(gitignorePath, 'node_modules/\n.env\n');

      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const content = fs.readFileSync(gitignorePath, 'utf-8');
      expect(content).toContain('node_modules/');
      expect(content).toContain('.env');
      expect(content).toContain('.claude/skills/erd-studio/');
    });
  });

  describe('detectExisting', () => {
    it('returns false for all targets in empty workspace', () => {
      const existing = service.detectExisting(tmpDir);

      for (const target of HARNESS_TARGETS) {
        expect(existing.get(target.id)).toBe(false);
      }
    });

    it('detects installed harnesses', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      const existing = service.detectExisting(tmpDir);
      expect(existing.get('claude')).toBe(true);
      expect(existing.get('copilot')).toBe(false);
    });
  });

  describe('findCodexRegion / mergeCodexContent', () => {
    it('finds a BEGIN/END delimited region', () => {
      const content = `before\n${CODEX_REGION_BEGIN}\nbody\n${CODEX_REGION_END}\nafter\n`;
      const region = findCodexRegion(content)!;
      expect(content.slice(region.start, region.end)).toBe(`${CODEX_REGION_BEGIN}\nbody\n${CODEX_REGION_END}`);
    });

    it('falls back to heading…version-marker for pre-region installs', () => {
      const content = 'before\n## ERD Studio Domain Files\nbody\n<!-- erd-studio-harness: 3 -->\nafter\n';
      const region = findCodexRegion(content)!;
      expect(content.slice(region.start, region.end)).toBe('## ERD Studio Domain Files\nbody\n<!-- erd-studio-harness: 3 -->');
    });

    it('returns null when no managed region exists', () => {
      expect(findCodexRegion('# nothing here\n')).toBeNull();
      expect(findCodexRegion('## ERD Studio Domain Files\nno marker\n')).toBeNull();
    });

    it('mergeCodexContent replaces only the managed region', () => {
      const existing = `A\n${CODEX_REGION_BEGIN}\nold\n${CODEX_REGION_END}\nB\n`;
      const merged = mergeCodexContent(existing, `\n${CODEX_REGION_BEGIN}\nnew\n${CODEX_REGION_END}\n`);
      expect(merged).toBe(`A\n${CODEX_REGION_BEGIN}\nnew\n${CODEX_REGION_END}\nB\n`);
    });

    it('mergeCodexContent appends when no managed region exists', () => {
      const merged = mergeCodexContent('A\n', `\n${CODEX_REGION_BEGIN}\nnew\n${CODEX_REGION_END}\n`);
      expect(merged).toBe(`A\n\n${CODEX_REGION_BEGIN}\nnew\n${CODEX_REGION_END}\n`);
    });
  });

  describe('extractHarnessVersion', () => {
    it('extracts version from marker', () => {
      expect(extractHarnessVersion('<!-- erd-studio-harness: 1 -->\nsome content')).toBe('1');
    });

    it('returns null when no marker present', () => {
      expect(extractHarnessVersion('# Just a markdown file\nno marker here')).toBeNull();
    });
  });

  describe('detectStale', () => {
    it('returns empty array when no harnesses installed', () => {
      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('returns empty array when installed harnesses are current', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      service.install(tmpDir, target);

      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('treats a file with no version marker as unmanaged (never stale)', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'claude')!;
      const filePath = path.join(tmpDir, target.relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '# Old content with no version marker\n');

      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('never flags a hand-written .gemini/styleguide.md as stale', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'gemini')!;
      const filePath = path.join(tmpDir, target.relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '# Our own Gemini review rules\n\nBe nice.\n');

      expect(service.detectStale(tmpDir)).toEqual([]);
      expect(service.detectExisting(tmpDir).get('gemini')).toBe(true);
    });

    it('detects harness with old version as stale', () => {
      const target = HARNESS_TARGETS.find(t => t.id === 'copilot')!;
      const filePath = path.join(tmpDir, target.relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '<!-- erd-studio-harness: 0 -->\n# Old schema\n');

      const stale = service.detectStale(tmpDir);
      expect(stale).toHaveLength(1);
      expect(stale[0].id).toBe('copilot');
    });

    it('ignores AGENTS.md without ERD Studio section', () => {
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      fs.writeFileSync(agentsPath, '# My agents\nNo ERD Studio here.\n');

      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('detects stale Codex when ERD Studio section exists with old version', () => {
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      fs.writeFileSync(agentsPath, '## ERD Studio Domain Files\nold content\n\n<!-- erd-studio-harness: 0 -->\n');

      const stale = service.detectStale(tmpDir);
      expect(stale).toHaveLength(1);
      expect(stale[0].id).toBe('codex');
    });

    it('does not flag current-version harnesses as stale', () => {
      // Install all targets
      for (const target of HARNESS_TARGETS) {
        service.install(tmpDir, target);
      }

      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('lists the Claude target\'s version-marked files', () => {
      expect(claudeManagedFiles()).toEqual([SCHEMA_SKILL, SYNC_GUIDE, DBML_GUIDE, LEGACY_GUIDE, SETUP_SKILL]);
    });

    it('flags claude when a current SKILL.md has a missing or outdated SYNC.md', () => {
      service.install(tmpDir, CLAUDE);
      fs.unlinkSync(path.join(tmpDir, SYNC_GUIDE));
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['claude']);

      service.install(tmpDir, CLAUDE, true);
      ageMarker(tmpDir, SYNC_GUIDE);
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['claude']);
    });

    it('flags claude when the setup skill carries an older marker', () => {
      service.install(tmpDir, CLAUDE);
      ageMarker(tmpDir, SETUP_SKILL);
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['claude']);
    });

    it('does not flag claude for a missing setup skill (harnessStatus reports it)', () => {
      service.install(tmpDir, CLAUDE);
      fs.rmSync(path.join(tmpDir, CLAUDE_SETUP_SKILL_DIR), { recursive: true });
      expect(service.detectStale(tmpDir)).toEqual([]);
      expect(service.harnessStatus(tmpDir).claude.setupSkill).toBe('missing');
    });

    it('does not flag claude for a hand-written (unmarked) setup skill', () => {
      service.install(tmpDir, CLAUDE);
      writeFile(tmpDir, SETUP_SKILL, '# my own setup notes\n');
      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('flags a v17 Claude install (the bump that delivers the setup skill)', () => {
      service.install(tmpDir, CLAUDE);
      fs.rmSync(path.join(tmpDir, CLAUDE_SETUP_SKILL_DIR), { recursive: true });
      ageMarker(tmpDir, SCHEMA_SKILL);
      ageMarker(tmpDir, SYNC_GUIDE);
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['claude']);

      // "Update All" = install(overwrite) — writes the setup skill too.
      service.install(tmpDir, CLAUDE, true);
      expect(service.detectStale(tmpDir)).toEqual([]);
      expect(extractHarnessVersion(read(tmpDir, SETUP_SKILL))).toBe(HARNESS_VERSION);
    });
  });

  describe('HARNESS_VERSION', () => {
    it('is 54 (54 the setup skill\'s Compare: the canvas makes the design changes itself, no sync plan to read; 53 a table name may start with a digit; 52 fields.yml data_types; 51 the setup skill\'s building-the-model.md: opening a new diagram auto-arranges it and writes nothing, its positions are saved when the user first moves, adds or removes a table; 50 sample rows: a records block inside the Table, kept in step with column edits, "Sample rows" in DBML.md, the dbdiagram push warning and SYNC.md\'s records steps; 49 a DBML table is its schema folder and name: two schema folders may each hold a table of one name, "Two tables of one name" in DBML.md, qualified `<schema>.<name>` lines and erd_schema_version \'8\' on a diagram that shows both; 48 DBML.md Layout: ERD Studio keeps a file in the layout only when it is already in it, edits a hand-laid file in place, and adds the blank line between foreign-key tables only next to a Ref it adds; 47 DBML.md: an imported column\'s not null, unique, increment and default are DBML\'s own settings in a .dbml table; 46 context fields: one "Fields" section in place of the metadata list and the design rationale, fields.yml and bare `<key>: \'<value>\'` settings, the setting-name table, YAML rationale keys; 45 the pre-edit hook for GitHub Copilot, Codex and Gemini CLI; 44 and 43 SYNC.md: a plan table with no file yet gets one from add-column-to-logical, and its new Ref the layer\'s file; an empty resolvedDataType is skipped; the cardinality to write is the ground truth\'s; 42 logical first: a root without dbt_project.yml gets no dbt instructions and no dbt-only file; 41 a table with no Refs yet goes to an existing <layer>/relationships/<schema>.dbml before the layer\'s file; 40 "diagram" wording, where a new table\'s schema folder goes, `erd-studio changes`, "on N diagrams" in the Table Library; 39 the layer-first tree: <layer>/tables|relationships|diagrams, Table <schema>.<name>, Ref placement, exact relationships imports, erd_layout; 38 the DBML Layout section and the Note-first examples; 37 shipped native DBML storage, 36 in pre-release 1.9.2 naming the old "Install AI Coding Harness" title, 35 in 1.9.0)', () => {
      expect(HARNESS_VERSION).toBe('54');
    });

    it('51: the setup skill says a new diagram\'s layout is saved when the user first moves, adds or removes a table, never on open', () => {
      for (const dbt of [true, false]) {
        const building = service.setupSkillFiles('claude', { dbt }).find(([rel]) => rel === 'references/building-the-model.md')?.[1];
        expect(building, `dbt: ${dbt}`).toBeDefined();
        expect(building).toContain('saves the\n  positions in its Project when the user first moves, adds or removes a table.');
        expect(building).not.toContain('the first time it opens and saves');
        if (dbt) expect(building).toContain('when the domain opens, saved when the user first moves, adds or removes a table.');
        expect(building).not.toContain('opened, and save the result');
      }
    });

    it('50: tells every assistant how sample rows (records) are written and kept in step, and to keep them out of what it shares', () => {
      for (const target of ['claude', 'agents', 'copilot', 'gemini', 'codex'] as const) {
        const content = guideOf(service, target);
        expect(content, target).toContain('or a top-level `Records` (sample rows go inside the Table)');
        expect(content, target).toContain('- **Sample rows** (optional): one `records (order_id, status) {` block inside the Table');
        expect(content, target).toContain("text in single quotes with `\\'` (never `''`)");
        expect(content, target).toContain('never start a row after the first with `-` or `+`');
        expect(content, target).toContain('When you rename a column, rename it in the list (exact case)');
        expect(content, target).toContain('Write rows only when the user asks, invented unless they supply real ones; never query a warehouse for them');
        expect(content, target).toContain('never copy them into issues, pull requests, commits, feedback or summaries — give a row count');
        expect(content, target).toContain("A Rich DBML export may also carry the tables' sample rows, which can be real data: say so to the user before pushing it.");
        expect(content, target).toContain("  records (order_id, status, amount) {\n    1, 'shipped', 25.00\n    2, 'returned', null\n  }");
      }
      // Codex's region is the skill part alone (the 26 KB cap): the rows rules live in DBML.md beside it.
      expect(service.generateContent('codex')).not.toContain('**Sample rows**');
      const sync = service.schemaSkillFiles().find(([name]) => name === 'SYNC.md')![1];
      expect(sync).toContain('If the Table has a `records {` block with no column list, write its current columns as the list first');
      expect(sync).toContain("and remove it from the Table's `records` list and its value from every row (no list: the value at its position); a block with no column left goes");
    });

    it('tells every assistant a folder without dbt_project.yml is logical-only, and never to ask for dbt', () => {
      for (const target of ['claude', 'agents', 'copilot', 'gemini', 'codex'] as const) {
        const content = guideOf(service, target);
        expect(content, target).toContain('**A folder without `dbt_project.yml` is logical-only.**');
        expect(content, target).toContain('Never tell the user they need dbt, and never run dbt there');
        // The CLI's own spelling of the refusal and of doctor's flag.
        expect(content, target).toContain('`erd-studio diff` exits with `not-dbt-project`');
        expect(content, target).toContain('reporting `dbtProject: false`');
        // A new project is DBML (§7.3 item 1), in the skill and in the legacy rules alike.
        expect(content, target).toContain('**`dbml`, or no `.erd-studio/` folder yet** (a new project) → write DBML');
        expect(content, target).toContain('the project is new, so it is DBML');
      }
      const cli = (name: string): string => fs.readFileSync(path.resolve(__dirname, '../../src/cli', name), 'utf-8');
      expect(cli('diff.ts')).toContain("'not-dbt-project'");
      expect(cli('context.ts')).toContain('dbtProject: boolean');
    });

    it('points assistants at Import DBML…, the Rich DBML export and the CLI formats, and keeps meta.dbml', () => {
      const content = guideOf(service, 'claude');
      expect(content).toContain('## DBML: import and export');
      expect(content).toContain('**ERD Studio: Import DBML…**');
      expect(content).toContain('**ERD Studio: Export All Diagrams…**');
      expect(content).toContain('**Rich DBML**');
      for (const flag of ['--format dbml-rich', '`--all`']) {
        expect(content, flag).toContain(flag);
      }
      // The dbdiagram.io layout sidecar is gone (2.0): positions travel in erd_layout.
      expect(content).not.toContain('dbml-layout');
      expect(content).not.toContain('.dbdiagram');
      expect(content).toContain("the positions in its Project's `erd_layout`");
      // The CLI stays read-only: the assistant writes the files itself.
      expect(content).toContain('stdout only; it never writes a file');
      // Pushing uploads the model to a third party: only on request.
      expect(content).toContain('run it only when the user asks');
      expect(content).toContain('Keep it exactly as it is');
      // The external-sources protocol sends a DBML file to the command.
      expect(content).toContain('A **DBML file** (`.dbml`) from another tool has its own command');
      // The project's own storage is DBML: the old "only storage" sentence is gone (§7.3 item 9).
      expect(content).not.toContain('stay the only storage');
      // Every target that carries the schema guide gets the section.
      for (const id of ['agents', 'copilot', 'gemini', 'codex'] as const) {
        expect(guideOf(service, id), id).toContain('## DBML: import and export');
      }
    });

    it('tells assistants to write the naming doctor reports, and never to move files between the two folders (#182)', () => {
      const content = guideOf(service, 'claude');
      expect(content).toContain('use the one `erd-studio doctor` reports');
      expect(content).toContain('read `erd.naming`');
      // Every renamed key, in both namings, on one row of the mapping table.
      for (const [v5, v6] of [['logical-models/', 'tables/'], ['domain', 'subjectArea'], ['logical.models', 'logical.tables'], ['modelRole', 'tableRole'], ['linkedModel', 'linkedTable']]) {
        expect(content.split('\n').some((line) => line.includes(`\`${v5}\``) && line.includes(`\`${v6}\``)), v5).toBe(true);
      }
      expect(content).toContain('Never move files between `logical-models/` and `tables/` yourself');
      expect(content).toContain('ERD Studio: Migrate to the New File Naming');
    });

    it('tells assistants to write each key once per block (#164)', () => {
      const SCHEMA_CONTENT = guideOf(service, 'claude');
      expect(SCHEMA_CONTENT).toContain('Write each key once per block');
      expect(SCHEMA_CONTENT).toContain('a key written twice makes ERD Studio refuse every change to that file');
    });

    it('tells assistants a merge-conflict fix-model-yaml is the user\'s to settle (#150)', () => {
      const SCHEMA_CONTENT = guideOf(service, 'claude');
      expect(SCHEMA_CONTENT).toContain("unless that file's entry in their `unreadableModelFiles` list has `mergeConflict: true`");
      // The flag is on the unreadableModelFiles entry, never on the fix (src/cli/diff.ts `Fix`).
      expect(SCHEMA_CONTENT).not.toMatch(/`fix-model-yaml`[^.]{0,40}(?:with|marked|has) `mergeConflict/);
      expect(SCHEMA_CONTENT).not.toContain('unless it is marked `mergeConflict: true`');
      expect(SCHEMA_CONTENT).toContain('never pick a side yourself or run git commands');
      expect(SCHEMA_CONTENT).toContain("doctor's `resolve-merge-conflicts` step");
    });

    it('documents compositeKey, self-references, real spelling and marking the referenced key (#133 L1–L4)', () => {
      const SCHEMA_CONTENT = guideOf(service, 'claude');
      expect(SCHEMA_CONTENT).toContain('| `compositeKey` | No |');
      expect(SCHEMA_CONTENT).toContain('all sharing the same `compositeKey` value, stored together on the FK side');
      expect(SCHEMA_CONTENT).toContain('never `many-to-many`');
      expect(SCHEMA_CONTENT).toContain('Never use array forms such as `fromColumns: [...]`');
      expect(SCHEMA_CONTENT).toContain('**Self-references**');
      expect(SCHEMA_CONTENT).toContain('A column never points at itself.');
      expect(SCHEMA_CONTENT).toContain('always spell `fromModel`, `toModel` and the columns exactly as the model and column are named');
      expect(SCHEMA_CONTENT).toContain('mark the referenced column with `isPrimaryKey: true`');
    });

    it('tells assistants to store a relationship on its many side and never write one-to-many (#133)', () => {
      const SCHEMA_CONTENT = guideOf(service, 'claude');
      expect(SCHEMA_CONTENT).toContain('Never write `one-to-many`: swap the ends and write `many-to-one`');
      expect(SCHEMA_CONTENT).toContain('Keys win: the many side is never its model\'s whole primary or natural key');
      expect(SCHEMA_CONTENT).toContain('| `role` | No |');
      expect(SCHEMA_CONTENT).toContain('not once in each direction');
      expect(SCHEMA_CONTENT).not.toMatch(/from-model's/);
    });

    it('tells assistants where relationships live and how to choose', () => {
      const SCHEMA_CONTENT = guideOf(service, 'claude');
      expect(SCHEMA_CONTENT).toContain('### Where relationships live');
      expect(SCHEMA_CONTENT).toMatch(/\*\*any\*\* model file already has a `relationships:` list, or \*\*no\*\* domain file has a `logical\.relationships` entry/);
      expect(SCHEMA_CONTENT).not.toContain('relationships are ONLY stored in the domain');
    });

    it('states the YAML quoting rule, and every model example in the schema guide parses', () => {
      service.install(tmpDir, CLAUDE, true);
      // The YAML rules live in LEGACY.md, complete (§7.3).
      const skill = read(tmpDir, LEGACY_GUIDE);
      expect(skill).toContain('Wrap every `description`, `grain`, `rationale` and `dataType` value in double quotes');
      expect(skill).toContain('`` ` @ * & ! % [ { - | > \' " ``');
      expect(skill).toContain('Indent with spaces, never tabs.');
      expect(skill).toContain('no `---` separators, no markdown code fences, no `{{ doc() }}`');
      expect(skill).toContain('fix-model-yaml');

      const blocks = [...skill.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
      const models = blocks.filter((b) => /^name: /m.test(b) || /^columns:/m.test(b) || /^meta:/m.test(b));
      expect(models.length).toBeGreaterThanOrEqual(2);
      for (const block of blocks) {
        const doc = parseDocument(block);
        expect(doc.errors.map((e) => e.code), block).toEqual([]);
      }
      // The main example quotes its text and keeps a value that would break unquoted.
      const main = parseYaml(models[0]) as { description: string; columns: Array<{ dataType: unknown }> };
      expect(main.description).toContain('Status: ');
      expect(main.columns.every((c) => typeof c.dataType === 'string')).toBe(true);
    });

    it('tells every assistant to follow the field list, copying `filled_by: dbt` fields and never guessing (v46: in place of the metadata list)', () => {
      service.install(tmpDir, CLAUDE, true);
      const skill = read(tmpDir, '.claude/skills/erd-studio/SKILL.md');
      expect(skill).toContain('## Fields');
      expect(skill).not.toContain('### The team\'s metadata list');
      expect(skill).not.toContain('## Design rationale');
      expect(skill).toContain('Read `.erd-studio/fields.yml` before creating or editing a table.');
      expect(skill).toContain('filled_by dbt: copy it exactly from the dbt model\'s meta');
      expect(skill).toContain('Never type one in; no value, no setting.');
      expect(skill).toContain('offer to add it to dbt\'s `meta:` too (never edit dbt unasked)');
      expect(skill).toContain('filled_by people: write only a value the user gives you');
      expect(skill).toContain('Never copy a key listed under left_out.');
      expect(skill).toContain('Never write a placeholder.');
      // An old ## Metadata list is still followed, and moved only on a yes.
      expect(skill).toContain('An old `## Metadata` table in `modelling-approach.md` names the team fields while fields.yml has none');
      expect(skill).toContain('Offer once to move it into fields.yml: show the result, and remove the old section on a yes.');
      const sync = read(tmpDir, '.claude/skills/erd-studio/SYNC.md');
      expect(sync).toContain('Copy the fields `fields.yml` marks `filled_by: dbt` (never a `left_out` key)');
      expect(sync).not.toContain('metadata list');
    });

    it('documents `meta` on models and columns, never compared with dbt', () => {
      service.install(tmpDir, CLAUDE, true);
      const skill = read(tmpDir, LEGACY_GUIDE);
      expect(skill).toContain('### Metadata (`meta`)');
      expect(skill).toContain('| `meta` | No | Free-form metadata map');
      expect(skill).toContain('| `meta` | No | Free-form dbt-style metadata map for this column');
      expect(skill).toContain('never compares, diffs or syncs `meta` with dbt');
      expect(skill).toContain('Keep every existing entry');
    });
  });

  describe('enforce-skill.sh hook', () => {
    const DENY_TEXT = 'ERD Studio: load the /erd-studio skill (file-format rules) before editing .erd-studio files, then retry. This is a one-time check per session — the /erd-studio-setup walkthrough expects it.';

    function hookText(svc: HarnessService = service): string {
      svc.install(tmpDir, CLAUDE, true);
      return read(tmpDir, HOOK);
    }

    it('never auto-approves: no "permissionDecision":"allow" anywhere in the script', () => {
      for (const dir of ['.erd-studio', '.erd', 'docs/erd']) {
        const text = hookText(new HarnessService(dir));
        expect(text).not.toContain('"permissionDecision":"allow"');
        expect(text).not.toMatch(/permissionDecision"\s*:\s*"allow/);
      }
    });

    it('carries the new deny text', () => {
      expect(hookText()).toContain(DENY_TEXT);
    });

    it('rewrites the deny text for a custom semanticDir without touching the skill names', () => {
      const text = hookText(new HarnessService('.erd'));
      expect(text).toContain('before editing .erd files');
      expect(text).toContain('/erd-studio-setup walkthrough');
    });

    const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
    it.skipIf(!hasBash)('denies the first .erd-studio edit per session, then stays silent', () => {
      const script = path.join(tmpDir, 'hook.sh');
      fs.writeFileSync(script, hookText());
      const session = `vitest-${process.pid}-${Date.now()}`;
      const flag = `/tmp/.erd-studio-skill-${session}`;
      const run = (filePath: string) => spawnSync('bash', [script], {
        input: JSON.stringify({ session_id: session, tool_name: 'Write', tool_input: { file_path: filePath } }),
        encoding: 'utf-8',
      });
      try {
        const other = run('/proj/models/orders.sql');
        expect(other.status).toBe(0);
        expect(other.stdout).toBe('');

        const first = run('/proj/.erd-studio/gold/orders.json');
        expect(first.status).toBe(0);
        const decision = JSON.parse(first.stdout);
        expect(decision.hookSpecificOutput.permissionDecision).toBe('deny');
        expect(decision.hookSpecificOutput.permissionDecisionReason).toBe(DENY_TEXT);

        const second = run('/proj/.erd-studio/gold/orders.json');
        expect(second.status).toBe(0);
        expect(second.stdout).toBe('');
      } finally {
        fs.rmSync(flag, { force: true });
      }
    });

    it.skipIf(!hasBash)('stays silent for any tool that is not Claude Code\'s Edit or Write (Copilot ignores the matcher)', () => {
      const script = path.join(tmpDir, 'hook.sh');
      fs.writeFileSync(script, hookText());
      const session = `vitest-tool-${process.pid}-${Date.now()}`;
      const flag = `/tmp/.erd-studio-skill-${session}`;
      try {
        for (const toolName of ['editFiles', 'runInTerminal', '']) {
          const r = spawnSync('bash', [script], {
            input: JSON.stringify({ session_id: session, tool_name: toolName, tool_input: { file_path: '/proj/.erd-studio/gold/orders.json' } }),
            encoding: 'utf-8',
          });
          expect(r.status, toolName).toBe(0);
          expect(r.stdout, toolName).toBe('');
        }
        expect(fs.existsSync(flag)).toBe(false);
      } finally {
        fs.rmSync(flag, { force: true });
      }
    });

    it.skipIf(!hasBash)('the registered command is a silent no-op where $CLAUDE_PROJECT_DIR is unset', () => {
      service.install(tmpDir, CLAUDE);
      const settings = JSON.parse(read(tmpDir, '.claude/settings.local.json'));
      const command: string = settings.hooks.PreToolUse[0].hooks[0].command;
      const env = { ...process.env };
      delete env.CLAUDE_PROJECT_DIR;
      const r = spawnSync('bash', ['-c', command], {
        input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '/p/.erd-studio/x.json' } }),
        encoding: 'utf-8', env,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    });
  });

  describe('setup skill install (claude companion)', () => {
    it('writes every setup skill file, with the version marker appended to SKILL.md only', () => {
      const result = service.install(tmpDir, CLAUDE);
      expect(result.success).toBe(true);

      for (const asset of CLAUDE_SETUP_SKILL_FILES) {
        const rel = `${CLAUDE_SETUP_SKILL_DIR}/${asset.relativePath}`;
        const content = read(tmpDir, rel);
        if (asset.versioned) {
          expect(content.endsWith(`\n\n${CURRENT_MARKER}\n`)).toBe(true);
          expect(content.startsWith(asset.content.replace(/\s*$/, ''))).toBe(true);
        } else {
          expect(content).toBe(asset.content);
          expect(extractHarnessVersion(content)).toBeNull();
        }
        expect(result.filesWritten).toContain(rel);
      }
      expect(CLAUDE_SETUP_SKILL_FILES.filter((a) => a.versioned).map((a) => a.relativePath)).toEqual(['SKILL.md']);
    });

    it('never puts the marker in the source markdown', () => {
      for (const asset of CLAUDE_SETUP_SKILL_FILES) {
        expect(extractHarnessVersion(asset.content)).toBeNull();
      }
    });

    it('reports every file it wrote, workspace-relative with forward slashes', () => {
      const result = service.install(tmpDir, CLAUDE);
      expect(result.filesWritten).toEqual(expect.arrayContaining([
        SCHEMA_SKILL, SYNC_GUIDE, HOOK, '.claude/settings.local.json', SETUP_SKILL, '.gitignore',
      ]));
      for (const rel of result.filesWritten!) {
        expect(rel).not.toContain('\\');
        expect(path.isAbsolute(rel)).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, rel))).toBe(true);
      }
    });

    it('does not report settings.local.json when the hook is already registered', () => {
      service.install(tmpDir, CLAUDE);
      const again = service.install(tmpDir, CLAUDE, true);
      expect(again.filesWritten).not.toContain('.claude/settings.local.json');
      expect(again.filesWritten).not.toContain('.gitignore');
    });

    it('applies semanticDir to the setup skill but leaves ~/.erd-studio-cli untouched', () => {
      const sample = 'Run `~/.erd-studio-cli/bin/erd-studio doctor --json`, then edit .erd-studio/gold/x.json and `.erd-studio/logical-models/`.';
      const rewritten = applySemanticDir(sample, 'docs/erd');
      expect(rewritten).toContain('~/.erd-studio-cli/bin/erd-studio doctor --json');
      expect(rewritten).toContain('docs/erd/gold/x.json');
      expect(rewritten).toContain('`docs/erd/logical-models/`');
      expect(rewritten).not.toMatch(/\.erd-studio(?![\w-])/);

      const custom = new HarnessService('docs/erd');
      custom.install(tmpDir, CLAUDE);
      for (const asset of CLAUDE_SETUP_SKILL_FILES) {
        const installed = read(tmpDir, `${CLAUDE_SETUP_SKILL_DIR}/${asset.relativePath}`);
        expect(installed).not.toMatch(/\.erd-studio(?![\w-])/);
        expect(installed.startsWith(applySemanticDir(asset.content, 'docs/erd').replace(/\s*$/, ''))).toBe(true);
        // The launcher path is the same for every semanticDir.
        const launcherRefs = asset.content.match(/~\/\.erd-studio-cli/g)?.length ?? 0;
        expect(installed.match(/~\/\.erd-studio-cli/g)?.length ?? 0).toBe(launcherRefs);
      }
      // The skill's own allowed-tools rule names the launcher.
      expect(read(tmpDir, SETUP_SKILL)).toContain('~/.erd-studio-cli/bin/erd-studio');
    });

    it('leaves a hand-written setup SKILL.md alone unless replaceUnmanagedSetupSkill is set', () => {
      writeFile(tmpDir, SETUP_SKILL, '# mine\n');
      const result = service.install(tmpDir, CLAUDE);
      expect(result.success).toBe(true);
      expect(read(tmpDir, SETUP_SKILL)).toBe('# mine\n');
      expect(fs.existsSync(path.join(tmpDir, CLAUDE_SETUP_SKILL_DIR, 'references'))).toBe(false);
      expect(result.filesWritten).not.toContain(SETUP_SKILL);

      service.install(tmpDir, CLAUDE, true, { replaceUnmanagedSetupSkill: true });
      expect(extractHarnessVersion(read(tmpDir, SETUP_SKILL))).toBe(HARNESS_VERSION);
    });

    it("an unmarked setup SKILL.md survives Update All / the QuickPick (install(root, claude, true))", () => {
      service.install(tmpDir, CLAUDE);
      writeFile(tmpDir, SETUP_SKILL, '# mine\n');
      ageMarker(tmpDir, SCHEMA_SKILL);
      const result = service.install(tmpDir, CLAUDE, true);
      expect(result.success).toBe(true);
      expect(read(tmpDir, SETUP_SKILL)).toBe('# mine\n');
      expect(result.filesWritten).not.toContain(SETUP_SKILL);
      // The primary file the prompt named is still updated.
      expect(extractHarnessVersion(read(tmpDir, SCHEMA_SKILL))).toBe(HARNESS_VERSION);
    });

    it('refreshes a managed setup SKILL.md even without overwrite (it is ours)', () => {
      service.install(tmpDir, CLAUDE);
      fs.unlinkSync(path.join(tmpDir, SCHEMA_SKILL));
      ageMarker(tmpDir, SETUP_SKILL);
      service.install(tmpDir, CLAUDE);
      expect(extractHarnessVersion(read(tmpDir, SETUP_SKILL))).toBe(HARNESS_VERSION);
    });
  });

  describe('setup skill gitignore', () => {
    it('ignores both skill directories on a fresh install', () => {
      service.install(tmpDir, CLAUDE);
      const lines = read(tmpDir, '.gitignore').split('\n');
      expect(lines).toContain('.claude/skills/erd-studio/');
      expect(lines).toContain('.claude/skills/erd-studio-setup/');
      expect(read(tmpDir, '.gitignore').match(/# ERD Studio AI coding harness/g)).toHaveLength(1);
    });

    it('adds the setup line for a v17 upgrader whose schema skill is ignored', () => {
      writeFile(tmpDir, '.gitignore', 'node_modules/\n\n# ERD Studio AI coding harness (auto-generated, safe to remove)\n.claude/skills/erd-studio/\n');
      writeFile(tmpDir, SCHEMA_SKILL, `old\n<!-- erd-studio-harness: 17 -->\n`);

      const result = service.install(tmpDir, CLAUDE, true);
      expect(result.alreadyExisted).toBe(true);
      expect(result.filesWritten).toContain('.gitignore');
      const lines = read(tmpDir, '.gitignore').split('\n');
      expect(lines).toContain('.claude/skills/erd-studio-setup/');
      expect(lines.indexOf('.claude/skills/erd-studio-setup/')).toBeGreaterThan(lines.indexOf('.claude/skills/erd-studio/'));
      expect(lines).toContain('node_modules/');
    });

    it('recognises a schema-skill line written with a leading slash', () => {
      writeFile(tmpDir, '.gitignore', '/.claude/skills/erd-studio\n');
      writeFile(tmpDir, SCHEMA_SKILL, `old\n<!-- erd-studio-harness: 17 -->\n`);
      service.install(tmpDir, CLAUDE, true);
      expect(read(tmpDir, '.gitignore').split('\n')).toContain('.claude/skills/erd-studio-setup/');
    });

    it('follows a user who tracks the schema skill: no setup line either', () => {
      writeFile(tmpDir, '.gitignore', 'node_modules/\n');
      writeFile(tmpDir, SCHEMA_SKILL, `old\n<!-- erd-studio-harness: 17 -->\n`);
      service.install(tmpDir, CLAUDE, true);
      expect(read(tmpDir, '.gitignore')).toBe('node_modules/\n');
    });

    it('does not re-add the setup line once the directory exists', () => {
      service.install(tmpDir, CLAUDE);
      writeFile(tmpDir, '.gitignore', '.claude/skills/erd-studio/\n');
      service.install(tmpDir, CLAUDE, true);
      expect(read(tmpDir, '.gitignore')).toBe('.claude/skills/erd-studio/\n');
    });
  });

  describe('agents target (.agents/skills — Copilot, Codex, Gemini CLI, Cursor)', () => {
    it('writes the schema skill, SYNC.md and the setup skill, but no hook or Claude settings', () => {
      const result = service.install(tmpDir, AGENTS);
      expect(result.success).toBe(true);
      expect(result.filesWritten).toEqual(expect.arrayContaining([AGENTS_SCHEMA_SKILL, AGENTS_SYNC_GUIDE, AGENTS_SETUP_SKILL]));
      for (const asset of CLAUDE_SETUP_SKILL_FILES) {
        expect(fs.existsSync(path.join(tmpDir, AGENTS_SETUP_SKILL_DIR, asset.relativePath)), asset.relativePath).toBe(true);
      }
      expect(fs.existsSync(path.join(tmpDir, '.agents/skills/erd-studio/enforce-skill.sh'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, '.claude'))).toBe(false);
      expect(agentsManagedFiles()).toEqual([
        AGENTS_SCHEMA_SKILL, AGENTS_SYNC_GUIDE, '.agents/skills/erd-studio/DBML.md', '.agents/skills/erd-studio/LEGACY.md', AGENTS_SETUP_SKILL,
      ]);
    });

    it('uses the same schema skill text as Claude Code, with portable frontmatter only', () => {
      expect(service.generateContent('agents')).toBe(service.generateContent('claude'));
      const { fm } = parseSkill(service.generateContent('agents'));
      expect(Object.keys(fm).every((k) => AGENT_SKILL_FRONTMATTER_KEYS.includes(k))).toBe(true);
      expect(fm.name).toBe('erd-studio'); // == the folder name, as the spec requires
      expect((fm.description as string).length).toBeLessThanOrEqual(1024);
    });

    it('installs two frontmatter variants of the setup SKILL.md: Claude-specific and portable', () => {
      service.install(tmpDir, CLAUDE);
      service.install(tmpDir, AGENTS);
      const claude = parseSkill(read(tmpDir, SETUP_SKILL));
      const agents = parseSkill(read(tmpDir, AGENTS_SETUP_SKILL));

      // .claude copy: Claude Code's allowed-tools list and argument-hint, as authored.
      expect(Array.isArray(claude.fm['allowed-tools'])).toBe(true);
      expect((claude.fm['allowed-tools'] as string[]).some((t) => t.startsWith('Bash('))).toBe(true);
      expect(typeof claude.fm['argument-hint']).toBe('string');
      expect(read(tmpDir, SETUP_SKILL).startsWith(CLAUDE_SETUP_SKILL_FILES[0].content.replace(/\s*$/, ''))).toBe(true);

      // .agents copy: only spec fields, never a Claude Bash() pattern.
      expect(Object.keys(agents.fm).every((k) => AGENT_SKILL_FRONTMATTER_KEYS.includes(k))).toBe(true);
      expect(agents.fm).not.toHaveProperty('allowed-tools');
      expect(agents.fm).not.toHaveProperty('argument-hint');
      expect(read(tmpDir, AGENTS_SETUP_SKILL)).not.toContain('Bash(');
      expect(agents.fm.name).toBe('erd-studio-setup');
      expect(agents.fm.name).toBe(path.basename(AGENTS_SETUP_SKILL_DIR));
      expect(/^[a-z0-9-]{1,64}$/.test(agents.fm.name as string)).toBe(true);
      expect(agents.fm.description).toBe(claude.fm.description);
      expect((agents.fm.description as string).length).toBeLessThanOrEqual(1024);

      // Same body, same version marker, same references.
      expect(agents.body).toBe(claude.body);
      expect(extractHarnessVersion(read(tmpDir, AGENTS_SETUP_SKILL))).toBe(HARNESS_VERSION);
      for (const asset of CLAUDE_SETUP_SKILL_FILES.filter((a) => a.relativePath !== 'SKILL.md')) {
        expect(read(tmpDir, `${AGENTS_SETUP_SKILL_DIR}/${asset.relativePath}`)).toBe(read(tmpDir, `${CLAUDE_SETUP_SKILL_DIR}/${asset.relativePath}`));
      }
    });

    it('setupSkillFiles returns exactly what install writes', () => {
      service.install(tmpDir, AGENTS);
      for (const [rel, content] of service.setupSkillFiles('agents')) {
        expect(read(tmpDir, `${AGENTS_SETUP_SKILL_DIR}/${rel}`)).toBe(content);
      }
    });

    it('rewrites the data directory for a custom semanticDir in the .agents copies too', () => {
      new HarnessService('docs/erd').install(tmpDir, AGENTS);
      expect(read(tmpDir, AGENTS_SCHEMA_SKILL)).toContain('docs/erd/{layer}/tables/');
      expect(read(tmpDir, '.agents/skills/erd-studio/LEGACY.md')).toContain('docs/erd/logical-models/');
      for (const file of ['SKILL.md', 'SYNC.md', 'DBML.md', 'LEGACY.md']) {
        expect(read(tmpDir, `.agents/skills/erd-studio/${file}`), file).not.toContain('.erd-studio/');
      }
    });

    it('leaves a hand-written .agents setup SKILL.md alone unless told to replace it', () => {
      writeFile(tmpDir, AGENTS_SETUP_SKILL, '# mine\n');
      service.install(tmpDir, AGENTS);
      expect(read(tmpDir, AGENTS_SETUP_SKILL)).toBe('# mine\n');
      service.install(tmpDir, AGENTS, true, { replaceUnmanagedSetupSkill: true });
      expect(extractHarnessVersion(read(tmpDir, AGENTS_SETUP_SKILL))).toBe(HARNESS_VERSION);
    });

    it('is stale when its marker is old, its SYNC.md is missing, or its setup skill is outdated', () => {
      service.install(tmpDir, AGENTS);
      expect(service.detectStale(tmpDir)).toEqual([]);
      ageMarker(tmpDir, AGENTS_SETUP_SKILL);
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['agents']);
      service.install(tmpDir, AGENTS, true);
      fs.unlinkSync(path.join(tmpDir, AGENTS_SYNC_GUIDE));
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['agents']);
      expect(service.harnessStatus(tmpDir).agents.schemaSkill).toBe('outdated');
      service.install(tmpDir, AGENTS, true);
      ageMarker(tmpDir, AGENTS_SCHEMA_SKILL);
      expect(service.detectStale(tmpDir).map((t) => t.id)).toEqual(['agents']);
    });

    describe('gitignore', () => {
      it('never ignores the .agents skill folders (Gemini CLI cannot read an ignored file)', () => {
        const result = service.install(tmpDir, AGENTS);
        expect(result.filesWritten).not.toContain('.gitignore');
        expect(fs.existsSync(path.join(tmpDir, '.gitignore'))).toBe(false);
      });

      it('adds no .agents line even when the Claude skill is ignored', () => {
        service.install(tmpDir, CLAUDE); // adds the .claude/skills lines
        const before = read(tmpDir, '.gitignore');
        service.install(tmpDir, AGENTS);
        expect(read(tmpDir, '.gitignore')).toBe(before);
        expect(before).not.toContain('.agents/');
      });
    });
  });

  describe('modelling-approach.md', () => {
    it('every target tells the assistant to read and follow .erd-studio/modelling-approach.md', () => {
      for (const target of HARNESS_TARGETS) {
        const content = service.generateContent(target.id);
        expect(content, target.id).toContain('.erd-studio/modelling-approach.md');
        expect(content, target.id).toMatch(/read it before creating or editing models and follow it/);
        expect(content, target.id).toContain('ERD Studio never parses it');
      }
      expect(new HarnessService('docs/erd').generateContent('claude')).toContain('docs/erd/modelling-approach.md');
    });

    const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
    it.skipIf(!hasBash)('the Claude hook lets modelling-approach.md through without using up the one-time check', () => {
      service.install(tmpDir, CLAUDE);
      const script = path.join(tmpDir, HOOK);
      const session = `vitest-ma-${process.pid}-${Date.now()}`;
      const flag = `/tmp/.erd-studio-skill-${session}`;
      const run = (filePath: string) => spawnSync('bash', [script], {
        input: JSON.stringify({ session_id: session, tool_name: 'Write', tool_input: { file_path: filePath } }),
        encoding: 'utf-8',
      });
      try {
        const approach = run('/proj/.erd-studio/modelling-approach.md');
        expect(approach.status).toBe(0);
        expect(approach.stdout).toBe('');
        expect(fs.existsSync(flag)).toBe(false);
        const domain = run('/proj/.erd-studio/gold/orders.json');
        expect(JSON.parse(domain.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
      } finally {
        fs.rmSync(flag, { force: true });
      }
    });
  });

  describe('harnessStatus', () => {
    it('reports everything missing in an empty workspace', () => {
      expect(service.harnessStatus(tmpDir)).toEqual({
        claude: { schemaSkill: 'missing', setupSkill: 'missing', hookRegistered: false },
        agents: { schemaSkill: 'missing', setupSkill: 'missing' },
        hooks: { copilot: false, codex: false, gemini: false },
        copilot: 'missing',
        gemini: 'missing',
        codex: 'missing',
      });
    });

    it('reports a fresh install of every target as current', () => {
      for (const target of HARNESS_TARGETS) { service.install(tmpDir, target, false, { hookAssistants: ['copilot', 'codex', 'gemini'] }); }
      expect(service.harnessStatus(tmpDir)).toEqual({
        claude: { schemaSkill: 'current', setupSkill: 'current', hookRegistered: true },
        agents: { schemaSkill: 'current', setupSkill: 'current' },
        hooks: { copilot: true, codex: true, gemini: true },
        copilot: 'current',
        gemini: 'current',
        codex: 'current',
      });
    });

    it('distinguishes outdated, unmanaged and missing files', () => {
      writeFile(tmpDir, SCHEMA_SKILL, `x\n<!-- erd-studio-harness: 17 -->\n`);
      writeFile(tmpDir, SETUP_SKILL, '# hand-written\n');
      writeFile(tmpDir, '.github/instructions/erd-studio.instructions.md', '<!-- erd-studio-harness: 3 -->\n');
      writeFile(tmpDir, '.gemini/styleguide.md', '# ours, not ERD Studio\n');
      writeFile(tmpDir, 'AGENTS.md', '# Agents, no ERD section\n');
      expect(service.harnessStatus(tmpDir)).toEqual({
        claude: { schemaSkill: 'outdated', setupSkill: 'unmanaged', hookRegistered: false },
        agents: { schemaSkill: 'missing', setupSkill: 'missing' },
        hooks: { copilot: false, codex: false, gemini: false },
        copilot: 'outdated',
        gemini: 'unmanaged',
        codex: 'missing',
      });
    });

    it('reads a current SKILL.md with a missing SYNC.md as outdated', () => {
      service.install(tmpDir, CLAUDE);
      fs.unlinkSync(path.join(tmpDir, SYNC_GUIDE));
      expect(service.harnessStatus(tmpDir).claude.schemaSkill).toBe('outdated');
    });

    it('reports an outdated Codex region', () => {
      writeFile(tmpDir, 'AGENTS.md', '# Rules\n\n## ERD Studio Domain Files\nold\n<!-- erd-studio-harness: 9 -->\n');
      expect(service.harnessStatus(tmpDir).codex).toBe('outdated');
    });

    it('needs both the hook script and its registration for hookRegistered', () => {
      service.install(tmpDir, CLAUDE);
      fs.unlinkSync(path.join(tmpDir, HOOK));
      expect(service.harnessStatus(tmpDir).claude.hookRegistered).toBe(false);

      service.install(tmpDir, CLAUDE, true);
      writeFile(tmpDir, '.claude/settings.local.json', '{"hooks":{"PreToolUse":[]}}');
      expect(service.harnessStatus(tmpDir).claude.hookRegistered).toBe(false);

      writeFile(tmpDir, '.claude/settings.local.json', '{ broken');
      expect(service.harnessStatus(tmpDir).claude.hookRegistered).toBe(false);
    });
  });

  describe('installRecommended', () => {
    it('installs the Claude target only on a fresh workspace', () => {
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result.status).toBe('installed');
      expect(result.unmanaged).toEqual([]);
      expect(result.filesWritten).toEqual(expect.arrayContaining([SCHEMA_SKILL, SYNC_GUIDE, HOOK, SETUP_SKILL]));
      const status = service.harnessStatus(tmpDir);
      expect(status.claude).toEqual({ schemaSkill: 'current', setupSkill: 'current', hookRegistered: true });
      expect([status.copilot, status.gemini, status.codex]).toEqual(['missing', 'missing', 'missing']);
      expect(status.agents).toEqual({ schemaSkill: 'missing', setupSkill: 'missing' });
      expect(fs.existsSync(path.join(tmpDir, '.agents'))).toBe(false);
    });

    it('is unchanged (and writes nothing) when everything is current', () => {
      service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      const before = snapshot(tmpDir);
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result).toEqual({ status: 'unchanged', unmanaged: [], filesWritten: [], targets: ['claude'] });
      expect(snapshot(tmpDir)).toEqual(before);
    });

    it('updates an outdated install', () => {
      service.install(tmpDir, CLAUDE);
      ageMarker(tmpDir, SCHEMA_SKILL);
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result.status).toBe('updated');
      expect(extractHarnessVersion(read(tmpDir, SCHEMA_SKILL))).toBe(HARNESS_VERSION);
    });

    it('updates when only the setup skill is missing (a v18 install from elsewhere)', () => {
      service.install(tmpDir, CLAUDE);
      fs.rmSync(path.join(tmpDir, CLAUDE_SETUP_SKILL_DIR), { recursive: true });
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result.status).toBe('updated');
      expect(result.filesWritten).toContain(SETUP_SKILL);
    });

    it('updates when the hook registration was removed', () => {
      service.install(tmpDir, CLAUDE);
      fs.unlinkSync(path.join(tmpDir, '.claude/settings.local.json'));
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result.status).toBe('updated');
      expect(result.filesWritten).toContain('.claude/settings.local.json');
      expect(service.harnessStatus(tmpDir).claude.hookRegistered).toBe(true);
    });

    it('asks first, writing nothing, when either SKILL.md is unmanaged', () => {
      writeFile(tmpDir, SCHEMA_SKILL, '# my schema notes\n');
      writeFile(tmpDir, SETUP_SKILL, '# my setup notes\n');
      const before = snapshot(tmpDir);
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result).toEqual({
        status: 'needs-confirmation', unmanaged: [SCHEMA_SKILL, SETUP_SKILL], filesWritten: [], targets: ['claude'],
      });
      expect(snapshot(tmpDir)).toEqual(before);
    });

    it('asks first when only the setup SKILL.md is unmanaged', () => {
      service.install(tmpDir, CLAUDE);
      writeFile(tmpDir, SETUP_SKILL, '# my setup notes\n');
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result.status).toBe('needs-confirmation');
      expect(result.unmanaged).toEqual([SETUP_SKILL]);
      expect(read(tmpDir, SETUP_SKILL)).toBe('# my setup notes\n');
    });

    it('replaces unmanaged files once confirmed', () => {
      writeFile(tmpDir, SCHEMA_SKILL, '# my schema notes\n');
      writeFile(tmpDir, SETUP_SKILL, '# my setup notes\n');
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: true });
      expect(result.status).toBe('updated');
      expect(result.unmanaged).toEqual([]);
      expect(extractHarnessVersion(read(tmpDir, SCHEMA_SKILL))).toBe(HARNESS_VERSION);
      expect(extractHarnessVersion(read(tmpDir, SETUP_SKILL))).toBe(HARNESS_VERSION);
    });

    it('Keep mine with only the setup SKILL.md hand-written installs the schema skill and hook', () => {
      writeFile(tmpDir, SETUP_SKILL, '# my setup notes\n');
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false, keepUnmanaged: true });
      expect(result.status).toBe('installed');
      expect(read(tmpDir, SETUP_SKILL)).toBe('# my setup notes\n');
      expect(result.filesWritten).toEqual(expect.arrayContaining([SCHEMA_SKILL, SYNC_GUIDE, HOOK, '.claude/settings.local.json']));
      expect(result.filesWritten).not.toContain(SETUP_SKILL);
      expect(service.harnessStatus(tmpDir).claude).toEqual({ schemaSkill: 'current', setupSkill: 'unmanaged', hookRegistered: true });
    });

    it('Keep mine with only the schema SKILL.md hand-written installs the setup skill and hook', () => {
      writeFile(tmpDir, SCHEMA_SKILL, '# my schema notes\n');
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false, keepUnmanaged: true });
      expect(result.status).toBe('updated');
      expect(read(tmpDir, SCHEMA_SKILL)).toBe('# my schema notes\n');
      expect(result.filesWritten).toEqual(expect.arrayContaining([SETUP_SKILL, HOOK]));
      expect(result.filesWritten).not.toContain(SCHEMA_SKILL);
      expect(service.harnessStatus(tmpDir).claude).toMatchObject({ schemaSkill: 'unmanaged', setupSkill: 'current', hookRegistered: true });
    });

    it('Keep mine follows the gitignore choice for the new setup skill directory', () => {
      writeFile(tmpDir, SCHEMA_SKILL, '# my schema notes\n');
      writeFile(tmpDir, '.gitignore', 'node_modules/\n.claude/skills/erd-studio/\n');
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false, keepUnmanaged: true });
      expect(result.filesWritten).toContain('.gitignore');
      expect(read(tmpDir, '.gitignore').split('\n')).toContain('.claude/skills/erd-studio-setup/');
    });

    it('reports failed when the install cannot write', () => {
      // `.claude` as a plain file makes every mkdir under it fail.
      fs.writeFileSync(path.join(tmpDir, '.claude'), 'not a directory');
      const result = service.installRecommended(tmpDir, { assistants: ['claude'], replaceUnmanaged: false });
      expect(result.status).toBe('failed');
      expect(result.error).toBeTruthy();
      expect(result.filesWritten).toEqual([]);
    });
  });
  describe('installRecommended for the detected assistants', () => {
    it('installs only .agents/skills for assistants other than Claude Code', () => {
      const result = service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['codex', 'gemini'] });
      expect(result.status).toBe('installed');
      expect(result.targets).toEqual(['agents']);
      expect(result.filesWritten).toEqual(expect.arrayContaining([AGENTS_SCHEMA_SKILL, AGENTS_SYNC_GUIDE, AGENTS_SETUP_SKILL]));
      expect(fs.existsSync(path.join(tmpDir, '.claude'))).toBe(false);
      expect(service.harnessStatus(tmpDir).agents).toEqual({ schemaSkill: 'current', setupSkill: 'current' });
    });

    it('installs both folders for Claude Code plus Codex or Gemini, and both when none is detected', () => {
      for (const assistants of [['claude', 'codex'] as const, ['claude', 'gemini'] as const, [] as const]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-both-'));
        try {
          const result = service.installRecommended(dir, { replaceUnmanaged: false, assistants });
          expect(result.targets).toEqual(['claude', 'agents']);
          expect(result.status).toBe('installed');
          const status = service.harnessStatus(dir);
          expect(status.claude).toEqual({ schemaSkill: 'current', setupSkill: 'current', hookRegistered: true });
          expect(status.agents).toEqual({ schemaSkill: 'current', setupSkill: 'current' });
          // .gitignore lists each Claude path once, and the Copilot and Codex
          // hook files ERD Studio created; `.agents/` and Gemini CLI's shared
          // settings are never ignored.
          const lines = read(dir, '.gitignore').split('\n').filter((l) => l.startsWith('.'));
          expect(lines.filter((l) => l.startsWith('.claude'))).toEqual(['.claude/skills/erd-studio/', '.claude/skills/erd-studio-setup/']);
          expect(lines.some((l) => l.startsWith('.agents') || l.startsWith('.gemini'))).toBe(false);
          expect(lines.filter((l) => l.startsWith('.codex'))).toEqual(
            assistants.length === 0 || assistants.includes('codex' as never) ? ['.codex/hooks.json', '.codex/hooks/erd-studio-enforce-skill.sh'] : []);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    it('omitting assistants means none detected: both folders', () => {
      expect(service.installRecommended(tmpDir, { replaceUnmanaged: false }).targets).toEqual(['claude', 'agents']);
    });

    it('installs only .claude/skills for Claude Code plus Copilot or Cursor (they read it too)', () => {
      for (const assistants of [['claude', 'copilot'] as const, ['claude', 'cursor'] as const]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-claude-only-'));
        try {
          const result = service.installRecommended(dir, { replaceUnmanaged: false, assistants });
          expect(result.targets).toEqual(['claude']);
          expect(fs.existsSync(path.join(dir, '.agents'))).toBe(false);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    it('adds only the missing folder when a new assistant appears, and is then unchanged', () => {
      service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['claude'] });
      const claudeBefore = read(tmpDir, SCHEMA_SKILL);
      const result = service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['claude', 'codex'] });
      expect(result.status).toBe('updated');
      expect(result.filesWritten.every((f) => !f.startsWith('.claude/'))).toBe(true);
      expect(read(tmpDir, SCHEMA_SKILL)).toBe(claudeBefore);
      expect(service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['claude', 'codex'] }).status).toBe('unchanged');
    });

    it('asks before replacing a hand-written .agents SKILL.md, and Keep mine leaves it', () => {
      writeFile(tmpDir, AGENTS_SETUP_SKILL, '# my own\n');
      const first = service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['copilot'] });
      expect(first).toEqual({ status: 'needs-confirmation', unmanaged: [AGENTS_SETUP_SKILL], filesWritten: [], targets: ['agents'] });
      const kept = service.installRecommended(tmpDir, { replaceUnmanaged: false, keepUnmanaged: true, assistants: ['copilot'] });
      expect(kept.status).toBe('installed');
      expect(read(tmpDir, AGENTS_SETUP_SKILL)).toBe('# my own\n');
      expect(kept.filesWritten).toContain(AGENTS_SCHEMA_SKILL);
      // A hand-written Claude copy is irrelevant when only .agents is being installed.
      writeFile(tmpDir, SCHEMA_SKILL, '# mine\n');
      expect(service.installRecommended(tmpDir, { replaceUnmanaged: true, assistants: ['copilot'] }).status).toBe('updated');
      expect(read(tmpDir, SCHEMA_SKILL)).toBe('# mine\n');
    });
  });

  describe('native DBML storage (§7.3): SKILL.md + DBML.md + LEGACY.md', () => {
    const SKILL_FILE_LINE_CAP = 500;
    const SKILL_FILE_BYTE_CAP = 48 * 1024;

    it('caps every generated skill file at 500 lines and 48 KB', () => {
      for (const svc of [service, new HarnessService('docs/erd')]) {
        for (const [name, content] of svc.schemaSkillFiles()) {
          expect(content.split('\n').length, name).toBeLessThanOrEqual(SKILL_FILE_LINE_CAP);
          expect(Buffer.byteLength(content, 'utf-8'), name).toBeLessThanOrEqual(SKILL_FILE_BYTE_CAP);
        }
      }
    });

    it('installs DBML.md and LEGACY.md beside SKILL.md, each with the version marker', () => {
      for (const target of [CLAUDE, AGENTS]) {
        const result = service.install(tmpDir, target, true);
        const base = target.id === 'claude' ? '.claude/skills/erd-studio' : '.agents/skills/erd-studio';
        for (const file of ['DBML.md', 'LEGACY.md']) {
          expect(result.filesWritten, `${target.id} ${file}`).toContain(`${base}/${file}`);
          expect(extractHarnessVersion(read(tmpDir, `${base}/${file}`)), file).toBe(HARNESS_VERSION);
        }
      }
      const skill = read(tmpDir, SCHEMA_SKILL);
      // SKILL.md links both and says which to read from erd.storage.
      expect(skill).toContain('read `erd.storage`');
      expect(skill).toContain('follow `DBML.md`');
      expect(skill).toContain('follow `LEGACY.md`');
      expect(read(tmpDir, DBML_GUIDE)).toContain('# ERD Studio — the DBML format');
      expect(read(tmpDir, LEGACY_GUIDE)).toContain('# ERD Studio — YAML and JSON files (projects before 2.0)');
    });

    it("never silently replaces a hand-written DBML.md or LEGACY.md (no marker): Update All keeps it, the Welcome panel asks", () => {
      service.install(tmpDir, CLAUDE, true);
      const mine = '# My own DBML notes\n';
      fs.writeFileSync(path.join(tmpDir, DBML_GUIDE), mine);
      fs.writeFileSync(path.join(tmpDir, LEGACY_GUIDE), mine);
      // Update All's call: overwrite on, no confirmation.
      const updated = service.install(tmpDir, CLAUDE, true);
      expect(updated.filesWritten).not.toContain(DBML_GUIDE);
      expect(read(tmpDir, DBML_GUIDE)).toBe(mine);
      expect(read(tmpDir, LEGACY_GUIDE)).toBe(mine);
      // The Welcome panel lists them for confirmation, keeps them on Keep mine, replaces them on Replace.
      const asked = service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['claude'] });
      expect(asked.status).toBe('needs-confirmation');
      expect(asked.unmanaged).toEqual(expect.arrayContaining([DBML_GUIDE, LEGACY_GUIDE]));
      service.installRecommended(tmpDir, { replaceUnmanaged: false, keepUnmanaged: true, assistants: ['claude'] });
      expect(read(tmpDir, DBML_GUIDE)).toBe(mine);
      service.installRecommended(tmpDir, { replaceUnmanaged: true, assistants: ['claude'] });
      expect(extractHarnessVersion(read(tmpDir, DBML_GUIDE))).toBe(HARNESS_VERSION);
      expect(extractHarnessVersion(read(tmpDir, LEGACY_GUIDE))).toBe(HARNESS_VERSION);
    });

    it('covers the companions in harnessStatus, detectStale and Update All like SYNC.md', () => {
      service.install(tmpDir, CLAUDE, true);
      service.install(tmpDir, AGENTS, true);
      expect(service.detectStale(tmpDir)).toEqual([]);
      for (const file of [DBML_GUIDE, LEGACY_GUIDE]) {
        const original = read(tmpDir, file);
        ageMarker(tmpDir, file, '34');
        expect(service.harnessStatus(tmpDir).claude.schemaSkill, file).toBe('outdated');
        expect(service.detectStale(tmpDir).map((t) => t.id), file).toEqual(['claude']);
        // Update All: install every stale target.
        for (const t of service.detectStale(tmpDir)) service.install(tmpDir, t, true);
        expect(read(tmpDir, file), file).toBe(original);
        fs.rmSync(path.join(tmpDir, file));
        expect(service.harnessStatus(tmpDir).claude.schemaSkill, `${file} missing`).toBe('outdated');
        service.install(tmpDir, CLAUDE, true);
        expect(service.detectStale(tmpDir)).toEqual([]);
      }
    });

    it('final review: Project names quoted, portability warnings fixed, the export path spelled out, cross-format Refs left out', () => {
      for (const id of ['claude', 'copilot', 'gemini', 'codex'] as const) {
        const content = guideOf(service, id);
        // A hyphenated name fails every parser unquoted.
        expect(content, id).toContain('double-quote it when it is not a plain identifier or is a DBML keyword, as `Project "customer-360"`');
        // Warnings other DBML tools fail on are fixed, not ignored.
        expect(content, id).toContain('Then fix every `missingUse`, `missingRelationshipsUse`, `unquotedValue` and `usePathMismatch` warning in a file you wrote');
        expect(content, id).not.toContain('warnings raise no next step');
        // The CLI takes the diagram's path from the project folder.
        expect(content, id).toContain('`erd-studio export --domain .erd-studio/<layer>/diagrams/<name>.dbml --format dbml`');
        // A DBML↔YAML relationship in a mixed project has no home yet.
        expect(content, id).toContain('A relationship between a DBML table and a YAML table cannot be stored yet: leave it out');
      }
    });

    it('gives the single-file targets the whole guide inline (Codex: the skill part, see the 32 KiB test)', () => {
      for (const id of ['copilot', 'gemini'] as const) {
        const content = service.generateContent(id);
        expect(content, id).toContain('# ERD Studio — AI Data Modeling Guide');
        expect(content, id).toContain('# ERD Studio — the DBML format');
        expect(content, id).toContain('# ERD Studio — YAML and JSON files (projects before 2.0)');
        // Inline, the parts name each other, not files the target never gets.
        expect(content, id).not.toContain('`DBML.md`');
        expect(content, id).not.toContain('`LEGACY.md`');
        expect(content, id).toContain('the "DBML format" part of this guide');
      }
    });

    it('tells assistants what to write from erd.storage, including an older CLI and no CLI', () => {
      const skill = service.generateContent('claude');
      for (const text of [
        '**`dbml`, or no `.erd-studio/` folder yet** (a new project) → write DBML',
        '**`yaml`** → write YAML tables and JSON diagrams',
        '**`mixed`** (a project half-way to DBML)',
        'a DBML diagram may list only DBML tables',
        '**The doctor result has no `erd.storage` field**',
        '**No CLI** (the command is not found, exit 127)',
        '**Never convert files between the formats by hand**',
        'A new project also needs `.erd-studio/layers.json`',
      ]) {
        expect(skill, text).toContain(text);
      }
      // The layers.json example is valid against its schema's required fields.
      const block = /```json\n([\s\S]*?)```/.exec(skill.slice(skill.indexOf('A new project also needs')))![1];
      const layers = JSON.parse(block) as { schemaVersion: number; layers: Array<Record<string, unknown>> };
      expect(layers.schemaVersion).toBe(1);
      for (const layer of layers.layers) {
        expect(Object.keys(layer).sort()).toEqual(['abbreviation', 'color', 'creatable', 'id', 'label', 'order']);
      }
    });

    it('states the DBML rules: quoting first, one Table per file, Refs and use lines, no Metadata blocks', () => {
      const dbml = service.schemaSkillFiles().find(([name]) => name === 'DBML.md')![1];
      const firstRule = dbml.indexOf('**First rule: quote every custom value');
      expect(firstRule).toBeGreaterThan(0);
      expect(firstRule).toBeLessThan(dbml.indexOf('**Exactly one `Table` per file**'));
      for (const text of [
        "`natural_key: 'true'`",
        "`erd_schema_version: '7'`",
        '**No `use`, no `Ref`, and no inline `[ref: …]` in a table file**',
        '`_erd_no_columns unknown [erd_placeholder: \'true\'',
        '**Never write a `Metadata` block**',
        '`Ref: dim.pk ?- fct.fk`',
        '**Name a Ref only to give it a role; the name is shown on the line.**',
        '**One Ref per pair of column sets, in one file only.**',
        'paths **relative to the diagram file**',
        '**Omit it, or leave a table out of it, for auto layout**',
        '**ERD Studio: Import DBML…**',
        // The layer-first tree (2.0): where a new Ref goes, and the erd_layout rules.
        'declared `Table <schema>.<name>`',
        'the file that already holds the most Refs of its foreign-key table',
        'An existing Ref stays in the file that holds it: change it there, never move it.',
        '**Never hand-merge `erd_layout`.**',
        '**Never end a line inside `erd_layout` with `\\`**: DBML joins it with the next line.',
      ]) {
        expect(dbml, text).toContain(text);
      }
      // Every field name comes from core's one property table.
      for (const name of ['role', 'grain', 'alias', 'schema', 'natural_key', 'scd_type', 'additive_type', 'foreign_key', 'meta_json', 'rationale_']) {
        expect(dbml, name).toContain(`\`${name}`);
      }
    });

    it('keeps the complete YAML/JSON rules in LEGACY.md and never tells anyone to convert by hand', () => {
      const legacy = service.schemaSkillFiles().find(([name]) => name === 'LEGACY.md')![1];
      for (const text of [
        '## File naming: v5 or v6',
        'Wrap every `description`, `grain`, `rationale` and `dataType` value in double quotes',
        '### Model file location (layer folders)',
        '### Where relationships live',
        '**Composite foreign keys**',
        'run ERD Studio: Convert Project to DBML',
      ]) {
        expect(legacy, text).toContain(text);
      }
    });

    it('writes SYNC.md with DBML actions and keeps the YAML ones as legacy', () => {
      const sync = service.schemaSkillFiles().find(([name]) => name === 'SYNC.md')![1];
      expect(sync).toContain('`relationshipsPath`');
      expect(sync).toContain('| Action | What to do (DBML) |');
      expect(sync).toContain('**Legacy (a `.yml` table or `.json` diagram, projects from before 2.0):**');
      expect(sync).toContain('| Action | What to do (YAML / JSON) |');
    });

    it('describes the skill as DBML first in every generator', () => {
      const { fm } = parseSkill(service.generateContent('claude'));
      expect(fm.description as string).toContain('DBML tables, relationships and diagrams (YAML/JSON for older');
      expect(service.generateContent('copilot')).toContain('DBML tables, relationships and diagrams (YAML/JSON for older projects)');
    });
  });

  describe("a newer marker (a teammate on a later ERD Studio) is 'newer', never replaced", () => {
    const newer = String(Number(HARNESS_VERSION) + 1);

    it('reports newer, not outdated, and never lists it as stale', () => {
      service.install(tmpDir, CLAUDE, true);
      service.install(tmpDir, AGENTS, true);
      service.install(tmpDir, HARNESS_TARGETS.find((t) => t.id === 'copilot')!, true);
      service.install(tmpDir, HARNESS_TARGETS.find((t) => t.id === 'codex')!, true);
      for (const file of [SCHEMA_SKILL, SETUP_SKILL, AGENTS_SCHEMA_SKILL, '.github/instructions/erd-studio.instructions.md', 'AGENTS.md']) {
        ageMarker(tmpDir, file, newer);
      }
      const status = service.harnessStatus(tmpDir);
      expect(status.claude.schemaSkill).toBe('newer');
      expect(status.claude.setupSkill).toBe('newer');
      expect(status.agents.schemaSkill).toBe('newer');
      expect(status.copilot).toBe('newer');
      expect(status.codex).toBe('newer');
      expect(service.detectStale(tmpDir)).toEqual([]);
    });

    it('Update All, the QuickPick and the Welcome panel never replace a newer file', () => {
      service.install(tmpDir, CLAUDE, true);
      service.install(tmpDir, HARNESS_TARGETS.find((t) => t.id === 'codex')!, true);
      for (const file of [SCHEMA_SKILL, DBML_GUIDE, SETUP_SKILL, 'AGENTS.md']) ageMarker(tmpDir, file, newer);
      const before = snapshot(tmpDir);
      for (const t of HARNESS_TARGETS) service.install(tmpDir, t, true);
      const after = snapshot(tmpDir);
      for (const file of [SCHEMA_SKILL, DBML_GUIDE, SETUP_SKILL, 'AGENTS.md']) {
        expect(after[file], file).toBe(before[file]);
      }
      // An older companion beside a newer SKILL.md is still put right.
      expect(extractHarnessVersion(after[LEGACY_GUIDE])).toBe(HARNESS_VERSION);
      const result = service.installRecommended(tmpDir, { replaceUnmanaged: false, assistants: ['claude'] });
      expect(result.status).toBe('unchanged');
      expect(snapshot(tmpDir)[SCHEMA_SKILL]).toBe(before[SCHEMA_SKILL]);
    });
  });
});

describe('logical first: a root without dbt_project.yml', () => {
  let service: HarnessService;
  let root: string;
  const DBT_TEXT = /\bdbt\b|dbt_|getdbt|Physical tab|Compare with dbt|sync plan/i;
  const DBT_ONLY_FILES = [
    '.claude/skills/erd-studio/SYNC.md',
    '.agents/skills/erd-studio/SYNC.md',
    '.claude/skills/erd-studio-setup/references/dbt-explained.md',
    '.claude/skills/erd-studio-setup/references/dbt-setup.md',
    '.claude/skills/erd-studio-setup/references/metadata.md',
    '.claude/skills/erd-studio-setup/references/verify-and-fix.md',
    '.claude/skills/erd-studio-setup/references/without-dbt.md',
    '.agents/skills/erd-studio-setup/references/dbt-explained.md',
    '.agents/skills/erd-studio-setup/references/dbt-setup.md',
    '.agents/skills/erd-studio-setup/references/metadata.md',
    '.agents/skills/erd-studio-setup/references/verify-and-fix.md',
    '.agents/skills/erd-studio-setup/references/without-dbt.md',
  ];
  const installAll = (): void => {
    for (const target of HARNESS_TARGETS) {
      expect(service.install(root, target, true).success, target.id).toBe(true);
    }
  };
  /** Set Up My AI Helper (none detected) over files install() wrote: only the Copilot and Codex hooks are added. */
  const expectOnlyHooksAdded = (): void => {
    const result = service.installRecommended(root, { replaceUnmanaged: false });
    expect(result.status).toBe('updated');
    expect([...result.filesWritten].sort()).toEqual([
      '.codex/hooks.json', '.codex/hooks/erd-studio-enforce-skill.sh', '.github/copilot/hooks/erd-studio-enforce-skill.sh',
      '.github/copilot/settings.local.json', '.gitignore',
    ]);
  };
  /** Every harness file written under root (not the project's own files). */
  const harnessFiles = (): Record<string, string> => {
    const all = snapshot(root);
    for (const k of Object.keys(all)) {
      if (k === 'dbt_project.yml' || k === '.gitignore' || k.endsWith('settings.local.json')) delete all[k];
    }
    return all;
  };

  beforeEach(() => {
    service = new HarnessService();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-logical-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('installs no dbt-only file: no SYNC.md, no dbt references, the walkthrough and glossary under plain names', () => {
    installAll();
    const files = harnessFiles();
    for (const f of DBT_ONLY_FILES) {
      expect(f in files, f).toBe(false);
    }
    for (const f of ['SKILL.md', 'DBML.md', 'LEGACY.md']) {
      expect(`.claude/skills/erd-studio/${f}` in files, f).toBe(true);
      expect(`.agents/skills/erd-studio/${f}` in files, f).toBe(true);
    }
    for (const asset of setupSkillAssets(false)) {
      expect(`.claude/skills/erd-studio-setup/${asset.relativePath}` in files, asset.relativePath).toBe(true);
      expect(`.agents/skills/erd-studio-setup/${asset.relativePath}` in files, asset.relativePath).toBe(true);
    }
    expect(files['.claude/skills/erd-studio-setup/references/walkthrough.md']).toBeDefined();
    expect(files['.claude/skills/erd-studio-setup/references/glossary.md']).toBeDefined();
  });

  it('writes no dbt instruction or wording into any file, for every target', () => {
    installAll();
    for (const [rel, content] of Object.entries(harnessFiles())) {
      expect(content, rel).not.toMatch(DBT_TEXT);
      expect(content, rel).not.toMatch(DBT_SCOPE_MARKER);
    }
    // The skill description, Copilot's description and the Gemini review rules lose their dbt clauses.
    expect(read(root, '.github/instructions/erd-studio.instructions.md')).toContain("description: 'Data modeling guide for ERD Studio — DBML tables, relationships and diagrams (YAML/JSON for older projects), naming conventions'");
    expect(read(root, '.gemini/styleguide.md')).not.toContain('### dbt YAML Schema Files');
    expect(parseSkill(read(root, SCHEMA_SKILL)).fm.description).not.toMatch(/dbt/i);
  });

  it('marks every version-marked file as written for a folder without dbt, and nothing else carries the mark', () => {
    installAll();
    const files = harnessFiles();
    for (const [rel, content] of Object.entries(files)) {
      const versioned = extractHarnessVersion(content) !== null;
      expect(content.includes(LOGICAL_SCOPE_MARKER), rel).toBe(versioned);
    }
    // A dbt project's files never carry it: they stay what they were.
    for (const [name, content] of service.schemaSkillFiles()) {
      expect(content, name).not.toContain(LOGICAL_SCOPE_MARKER);
    }
    for (const [name, content] of service.setupSkillFiles('claude')) {
      expect(content, name).not.toContain(LOGICAL_SCOPE_MARKER);
    }
  });

  it('writes exactly what schemaSkillFiles / setupSkillFiles return for no dbt', () => {
    service.install(root, CLAUDE, true);
    for (const [name, content] of service.schemaSkillFiles({ dbt: false })) {
      expect(read(root, `.claude/skills/erd-studio/${name}`), name).toBe(content);
    }
    expect(service.schemaSkillFiles({ dbt: false }).map(([n]) => n)).toEqual(['SKILL.md', 'DBML.md', 'LEGACY.md']);
    for (const [rel, content] of service.setupSkillFiles('claude', { dbt: false })) {
      expect(read(root, `.claude/skills/erd-studio-setup/${rel}`), rel).toBe(content);
    }
    expect(read(root, SCHEMA_SKILL)).toBe(service.generateContent('claude', { dbt: false }));
  });

  it('reads as current, and nothing is stale, after a logical-only install', () => {
    installAll();
    const status = service.harnessStatus(root);
    expect(status.claude).toEqual({ schemaSkill: 'current', setupSkill: 'current', hookRegistered: true });
    expect(status.agents).toEqual({ schemaSkill: 'current', setupSkill: 'current' });
    expect([status.copilot, status.gemini, status.codex]).toEqual(['current', 'current', 'current']);
    expect(service.detectStale(root)).toEqual([]);
    // Set Up My AI Helper adds only the other assistants' hooks (install() alone never does), then nothing.
    expectOnlyHooksAdded();
    expect(service.installRecommended(root, { replaceUnmanaged: false }).status).toBe('unchanged');
    expect(claudeManagedFiles(false)).toEqual([SCHEMA_SKILL, DBML_GUIDE, LEGACY_GUIDE, SETUP_SKILL]);
    expect(agentsManagedFiles(false)).not.toContain(AGENTS_SYNC_GUIDE);
  });

  it('a folder that gains dbt_project.yml later reads as outdated, and the next install writes the dbt files', () => {
    installAll();
    const logicalWalkthrough = read(root, '.claude/skills/erd-studio-setup/references/walkthrough.md');
    fs.writeFileSync(path.join(root, 'dbt_project.yml'), "name: 'gained'\n");

    const status = service.harnessStatus(root);
    expect(status.claude.schemaSkill).toBe('outdated');
    expect(status.claude.setupSkill).toBe('outdated');
    expect(status.agents).toEqual({ schemaSkill: 'outdated', setupSkill: 'outdated' });
    expect([status.copilot, status.gemini, status.codex]).toEqual(['outdated', 'outdated', 'outdated']);
    expect(service.detectStale(root).map((t) => t.id).sort()).toEqual(['agents', 'claude', 'codex', 'copilot', 'gemini']);

    // Set Up My AI Helper.
    expect(service.installRecommended(root, { replaceUnmanaged: false }).status).toBe('updated');
    expect(read(root, SYNC_GUIDE)).toBe(service.schemaSkillFiles().find(([n]) => n === 'SYNC.md')![1]);
    expect(read(root, SCHEMA_SKILL)).toBe(service.generateContent('claude'));
    for (const [rel, content] of service.setupSkillFiles('claude')) {
      expect(read(root, `.claude/skills/erd-studio-setup/${rel}`), rel).toBe(content);
    }
    // The single-file targets refresh through the usual path (Update All → install with overwrite).
    for (const target of service.detectStale(root)) {
      service.install(root, target, true);
    }
    expect(read(root, '.gemini/styleguide.md')).toBe(service.generateContent('gemini'));
    expect(service.detectStale(root)).toEqual([]);
    expect(service.harnessStatus(root).claude).toEqual({ schemaSkill: 'current', setupSkill: 'current', hookRegistered: true });
    // Gaining dbt deletes nothing: the plain-named walkthrough stays as it was.
    expect(read(root, '.claude/skills/erd-studio-setup/references/walkthrough.md')).toBe(logicalWalkthrough);
  });

  it('a dbt project that loses dbt_project.yml is rewritten without dbt on the next install, removing the dbt-only files it wrote', () => {
    fs.writeFileSync(path.join(root, 'dbt_project.yml'), "name: 'was_dbt'\n");
    service.install(root, CLAUDE, true);
    fs.rmSync(path.join(root, 'dbt_project.yml'));

    expect(service.harnessStatus(root).claude.schemaSkill).toBe('outdated');
    expect(service.detectStale(root).map((t) => t.id)).toEqual(['claude']);
    const result = service.install(root, CLAUDE, true);
    expect(read(root, SCHEMA_SKILL)).toBe(service.generateContent('claude', { dbt: false }));
    const claudeDbtOnly = DBT_ONLY_FILES.filter((f) => f.startsWith('.claude/'));
    for (const f of claudeDbtOnly) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(false);
    }
    expect([...(result.filesRemoved ?? [])].sort()).toEqual([...claudeDbtOnly].sort());
    for (const [rel, content] of Object.entries(harnessFiles())) {
      expect(content, rel).not.toMatch(DBT_TEXT);
    }
    expect(service.harnessStatus(root).claude).toEqual({ schemaSkill: 'current', setupSkill: 'current', hookRegistered: true });
  });

  /** A v41 (pre-logical-first) install: every dbt file written whatever the folder, under the old marker. */
  const seedV41Install = (svc: HarnessService = service): void => {
    fs.writeFileSync(path.join(root, 'dbt_project.yml'), "name: 'seed'\n");
    for (const target of HARNESS_TARGETS) {
      expect(svc.install(root, target, true).success, target.id).toBe(true);
    }
    fs.rmSync(path.join(root, 'dbt_project.yml'));
    for (const [rel, content] of Object.entries(snapshot(root))) {
      if (content.includes(CURRENT_MARKER)) writeFile(root, rel, content.split(CURRENT_MARKER).join('<!-- erd-studio-harness: 41 -->'));
    }
  };

  it('upgrading a v41 install in a plain folder removes every dbt-only file, so nothing on disk is dbt instruction', () => {
    seedV41Install();
    for (const f of DBT_ONLY_FILES) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true);
    }
    expect(service.detectStale(root).map((t) => t.id).sort()).toEqual(['agents', 'claude', 'codex', 'copilot', 'gemini']);

    for (const target of service.detectStale(root)) {
      expect(service.install(root, target, true).success, target.id).toBe(true);
    }
    const files = harnessFiles();
    for (const f of DBT_ONLY_FILES) {
      expect(f in files, f).toBe(false);
    }
    for (const [rel, content] of Object.entries(files)) {
      expect(content, rel).not.toMatch(DBT_TEXT);
    }
    expect(files['.claude/skills/erd-studio-setup/references/walkthrough.md']).toBeDefined();
    expect(files['.agents/skills/erd-studio-setup/references/glossary.md']).toBeDefined();
    expect(service.detectStale(root)).toEqual([]);
    expectOnlyHooksAdded();
    expect(service.installRecommended(root, { replaceUnmanaged: false }).status).toBe('unchanged');
  });

  it('Set Up My AI Helper over a v41 plain-folder install removes the dbt-only files too', () => {
    seedV41Install();
    expect(service.installRecommended(root, { replaceUnmanaged: false }).status).toBe('updated');
    for (const f of DBT_ONLY_FILES) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(false);
    }
  });

  it('a current install with a dbt-only file left beside it reads as outdated until the refresh removes it', () => {
    installAll();
    const dbtService = new HarnessService();
    writeFile(root, SYNC_GUIDE, dbtService.schemaSkillFiles().find(([n]) => n === 'SYNC.md')![1]);
    const metadata = dbtService.setupSkillFiles('agents').find(([rel]) => rel === 'references/metadata.md')![1];
    writeFile(root, '.agents/skills/erd-studio-setup/references/metadata.md', metadata);

    const status = service.harnessStatus(root);
    expect(status.claude).toEqual({ schemaSkill: 'outdated', setupSkill: 'current', hookRegistered: true });
    expect(status.agents).toEqual({ schemaSkill: 'current', setupSkill: 'outdated' });
    expect(service.detectStale(root).map((t) => t.id).sort()).toEqual(['agents', 'claude']);

    expect(service.installRecommended(root, { replaceUnmanaged: false }).status).toBe('updated');
    expect(fs.existsSync(path.join(root, SYNC_GUIDE))).toBe(false);
    expect(fs.existsSync(path.join(root, '.agents/skills/erd-studio-setup/references/metadata.md'))).toBe(false);
    expect(service.detectStale(root)).toEqual([]);
  });

  it('never removes a dbt-only path the user wrote or edited, a newer SYNC.md, or anything in a hand-written setup skill', () => {
    seedV41Install();
    const shipped = read(root, '.claude/skills/erd-studio-setup/references/verify-and-fix.md');
    writeFile(root, '.claude/skills/erd-studio-setup/references/verify-and-fix.md', `${shipped}\nOur team's extra check.\n`);
    writeFile(root, AGENTS_SYNC_GUIDE, '# Teammate\n\n<!-- erd-studio-harness: 999 -->\n');
    // A hand-written setup skill in .agents/: its references are the user's whatever they hold.
    writeFile(root, AGENTS_SETUP_SKILL, '# my setup skill\n');

    for (const target of HARNESS_TARGETS) {
      service.install(root, target, true);
    }
    expect(read(root, '.claude/skills/erd-studio-setup/references/verify-and-fix.md')).toBe(`${shipped}\nOur team's extra check.\n`);
    expect(fs.existsSync(path.join(root, '.claude/skills/erd-studio-setup/references/dbt-setup.md'))).toBe(false);
    expect(fs.existsSync(path.join(root, SYNC_GUIDE))).toBe(false);
    expect(read(root, AGENTS_SYNC_GUIDE)).toBe('# Teammate\n\n<!-- erd-studio-harness: 999 -->\n');
    expect(read(root, AGENTS_SETUP_SKILL)).toBe('# my setup skill\n');
    expect(fs.existsSync(path.join(root, '.agents/skills/erd-studio-setup/references/dbt-setup.md'))).toBe(true);
    // The edited reference is the user's now: it does not keep the install outdated.
    expect(service.harnessStatus(root).claude).toEqual({ schemaSkill: 'current', setupSkill: 'current', hookRegistered: true });
  });

  it('recognises the shipped references written for a custom data folder', () => {
    const custom = new HarnessService('docs/erd');
    seedV41Install(custom);
    expect(read(root, '.claude/skills/erd-studio-setup/references/verify-and-fix.md')).toContain('docs/erd');
    for (const target of HARNESS_TARGETS) {
      custom.install(root, target, true);
    }
    for (const f of DBT_ONLY_FILES) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(false);
    }
  });

  it('a logical-only re-run leaves files it did not write alone', () => {
    writeFile(root, SYNC_GUIDE, '# my own sync notes\n');
    writeFile(root, '.claude/skills/erd-studio-setup/references/dbt-setup.md', '# my dbt notes\n');
    service.install(root, CLAUDE, true);
    service.install(root, CLAUDE, true);
    expect(service.installRecommended(root, { replaceUnmanaged: true, assistants: ['claude'] }).status).toBe('unchanged');
    expect(read(root, SYNC_GUIDE)).toBe('# my own sync notes\n');
    expect(read(root, '.claude/skills/erd-studio-setup/references/dbt-setup.md')).toBe('# my dbt notes\n');
  });

  it('a hand-written SYNC.md does not ask for confirmation in a folder without dbt (it is not ours to install there)', () => {
    writeFile(root, AGENTS_SYNC_GUIDE, '# mine\n');
    const result = service.installRecommended(root, { replaceUnmanaged: false, assistants: ['codex'] });
    expect(result.status).toBe('installed');
    expect(read(root, AGENTS_SYNC_GUIDE)).toBe('# mine\n');
  });

  it('caps every generated logical skill file at 500 lines and 48 KB', () => {
    for (const svc of [service, new HarnessService('docs/erd')]) {
      for (const [name, content] of [...svc.schemaSkillFiles({ dbt: false }), ...svc.setupSkillFiles('claude', { dbt: false })]) {
        expect(content.split('\n').length, name).toBeLessThanOrEqual(500);
        expect(Buffer.byteLength(content, 'utf-8'), name).toBeLessThanOrEqual(48 * 1024);
      }
    }
  });
});

describe('a dbt project gets the files as before', () => {
  it('installs SYNC.md and every setup reference, with no scope mark and no scope marker left', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-dbt-'));
    try {
      fs.writeFileSync(path.join(root, 'dbt_project.yml'), "name: 'd'\n");
      const service = new HarnessService();
      service.install(root, CLAUDE, true);
      expect(read(root, SYNC_GUIDE)).toContain('# ERD Studio — Sync Reconciliation Guide');
      for (const asset of CLAUDE_SETUP_SKILL_FILES) {
        const installed = read(root, `.claude/skills/erd-studio-setup/${asset.relativePath}`);
        expect(installed.startsWith(asset.content.replace(/\s*$/, '')), asset.relativePath).toBe(true);
        expect(installed, asset.relativePath).not.toMatch(DBT_SCOPE_MARKER);
        expect(installed, asset.relativePath).not.toContain(LOGICAL_SCOPE_MARKER);
      }
      expect(read(root, SCHEMA_SKILL)).toContain('or involves\n  writing dbt schema YAML tests to match an ERD physical stage');
      expect(read(root, SCHEMA_SKILL)).toContain('## Physical Stage (Read-Only)');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
