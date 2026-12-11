/**
 * HarnessService — generates AI coding assistant configuration files.
 *
 * Supports installing ERD Studio schema reference into:
 *   - Claude Code (.claude/skills/erd-studio/SKILL.md, plus the
 *     /erd-studio-setup onboarding skill in .claude/skills/erd-studio-setup/)
 *   - Agent Skills (.agents/skills/erd-studio/SKILL.md + .agents/skills/erd-studio-setup/),
 *     the open-standard folder GitHub Copilot, Codex, Gemini CLI and Cursor read
 *   - GitHub Copilot (.github/instructions/erd-studio.instructions.md)
 *   - Google Gemini (.gemini/styleguide.md)
 *   - OpenAI Codex (AGENTS.md)
 *
 * Each harness uses a different file format and location, but the core
 * content (ERD Studio schema reference) is the same across all.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { FileState, HarnessStatus, RecommendedInstallResult, SkippedAssistantHook } from '../types/harness';
import { recommendedSkillTargets, type AiAssistantId, type SkillHarnessTarget } from '../types/aiAssistants';
import { DBT_SCOPE_SETUP_PATHS, SETUP_SKILL_DIRS, applyDbtScope, setupSkillAssets, skillForTarget } from './harnessAssets';
import { isShippedSetupReference } from './harnessShippedReferences';
import { hasDbtProjectFile } from './projectDiscovery';
import {
  ASSISTANT_HOOKS,
  HOOKED_ASSISTANTS,
  generateAssistantHookScript,
  isAssistantHookRegistered,
  isHookedAssistant,
  mergeAssistantHookConfig,
  type HookedAssistantId,
} from './assistantHooks';

export type { FileState, HarnessStatus, RecommendedInstallResult } from '../types/harness';

// ---------------------------------------------------------------------------
// Version marker — embedded in every generated harness file
// ---------------------------------------------------------------------------

/** Version of the harness content. Bump when SCHEMA_CONTENT or generators change. */
export const HARNESS_VERSION = '52';

const VERSION_MARKER_PREFIX = '<!-- erd-studio-harness:';
const VERSION_MARKER_SUFFIX = ' -->';

/**
 * Region markers wrapping the ERD Studio section inside shared files that
 * may also hold user content (currently only Codex's AGENTS.md). Updates
 * replace only the text between these markers so everything else the user
 * wrote in the file survives a HARNESS_VERSION bump.
 */
export const CODEX_REGION_BEGIN = '<!-- BEGIN erd-studio-harness -->';
export const CODEX_REGION_END = '<!-- END erd-studio-harness -->';

/** Heading of the Codex section — used to recognise pre-region installs. */
const CODEX_SECTION_HEADING = '## ERD Studio Domain Files';

function buildVersionMarker(): string {
  return `${VERSION_MARKER_PREFIX} ${HARNESS_VERSION}${VERSION_MARKER_SUFFIX}`;
}

/**
 * Logical first, dbt as an add-on: a root without `dbt_project.yml` gets
 * harness text with no dbt instruction in it (`applyDbtScope()`, and no
 * dbt-only file), and every version-marked file written there carries this
 * second marker after the version one. A dbt project's files carry none, so
 * they stay byte for byte what they were. A current file whose scope does
 * not match its root — a folder that gained (or lost) `dbt_project.yml`
 * after the install — reads as `outdated`, so the usual refresh rewrites it
 * for the folder it is in now.
 */
export const LOGICAL_SCOPE_MARKER = '<!-- erd-studio-harness-scope: logical -->';

/** The version marker, plus the logical scope marker in a root without dbt. */
function versionFooter(dbt: boolean): string {
  return dbt ? buildVersionMarker() : `${buildVersionMarker()}\n${LOGICAL_SCOPE_MARKER}`;
}

/** Whether harness text was written for a root with (`dbt` true) or without `dbt_project.yml`, as asked. */
function scopeMatches(content: string, dbt: boolean): boolean {
  return content.includes(LOGICAL_SCOPE_MARKER) !== dbt;
}

/**
 * Whether marker `version` comes from a later ERD Studio than this one (a
 * teammate's): such a file is `newer`, never `outdated`, and is never
 * replaced, so an older build cannot put older text back over it. Markers
 * are whole numbers; anything else that differs counts as older.
 */
export function isNewerHarnessVersion(version: string): boolean {
  return /^\d+$/.test(version) && /^\d+$/.test(HARNESS_VERSION) && Number(version) > Number(HARNESS_VERSION);
}

/** The state a file carrying marker `version` is in. */
function stateOfVersion(version: string): FileState {
  return version === HARNESS_VERSION ? 'current' : isNewerHarnessVersion(version) ? 'newer' : 'outdated';
}

/**
 * Extract the harness version from file content, or `null` if no marker found.
 */
export function extractHarnessVersion(content: string): string | null {
  const match = content.match(/<!-- erd-studio-harness: (.+?) -->/);
  return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HarnessTarget {
  /** Display label shown in QuickPick. */
  label: string;
  /** Internal identifier. */
  id: 'claude' | 'agents' | 'copilot' | 'gemini' | 'codex';
  /** Brief description shown in QuickPick. */
  description: string;
  /** Relative path from workspace root where the file will be written. */
  relativePath: string;
  /** Pattern to add to .gitignore on first install. Omit if the file may contain non-ERD-Studio content. */
  gitignorePattern?: string;
}

export interface HarnessInstallResult {
  target: HarnessTarget;
  success: boolean;
  filePath: string;
  alreadyExisted: boolean;
  error?: string;
  /** The failure's errno (`EACCES`, `ENOSPC`, …) when it had one: usage telemetry's write class, never a path. */
  errno?: string;
  /**
   * On failure: the file or folder the write was refused at (`err.path`, an
   * absolute path), when the error named one. What the failure message names
   * (project-relative) and Show Folder reveals (#388).
   */
  failedPath?: string;
  /**
   * On failure: whether this install had already written or removed some of
   * the target's files before it failed, so the target is left part-updated
   * (#388). Never set on success.
   */
  partial?: boolean;
  /**
   * Workspace-relative (POSIX) paths this install wrote, set on success only:
   * a failure says whether it left some written (`partial`), so the Welcome
   * panel never lists a failed install's files as installed.
   */
  filesWritten?: string[];
  /**
   * Workspace-relative (POSIX) paths this install removed: in a root without
   * `dbt_project.yml`, the dbt-only files an earlier install left there
   * (`dbtLeftovers()`). Set on success.
   */
  filesRemoved?: string[];
}

// ---------------------------------------------------------------------------
// Harness targets
// ---------------------------------------------------------------------------

export const HARNESS_TARGETS: HarnessTarget[] = [
  {
    label: '$(hubot) Claude Code',
    id: 'claude',
    description: '.claude/skills/erd-studio/SKILL.md',
    relativePath: '.claude/skills/erd-studio/SKILL.md',
    gitignorePattern: '.claude/skills/erd-studio/',
  },
  {
    label: '$(folder-library) Agent Skills — GitHub Copilot, Codex, Gemini CLI, Cursor',
    id: 'agents',
    description: '.agents/skills/erd-studio/SKILL.md',
    relativePath: '.agents/skills/erd-studio/SKILL.md',
    // No gitignorePattern, deliberately: Gemini CLI's read_file refuses any
    // path .gitignore matches (`respectGitIgnore` defaults to true), so an
    // ignored `.agents/skills/` would let the guide start (skill activation
    // does not go through read_file) and then stall at its first reference
    // file. See install().
  },
  {
    label: '$(github) GitHub Copilot',
    id: 'copilot',
    description: '.github/instructions/erd-studio.instructions.md',
    relativePath: '.github/instructions/erd-studio.instructions.md',
    gitignorePattern: '.github/instructions/erd-studio.instructions.md',
  },
  {
    label: '$(sparkle) Google Gemini',
    id: 'gemini',
    description: '.gemini/styleguide.md',
    relativePath: '.gemini/styleguide.md',
    gitignorePattern: '.gemini/styleguide.md',
  },
  {
    label: '$(code) OpenAI Codex',
    id: 'codex',
    description: 'AGENTS.md section, with .agents/skills/erd-studio/DBML.md and LEGACY.md',
    relativePath: 'AGENTS.md',
    // No gitignorePattern — AGENTS.md may contain non-ERD-Studio content
  },
];

// ---------------------------------------------------------------------------
// Core schema content (shared across all harnesses)
// ---------------------------------------------------------------------------

/**
 * The schema guide is three parts (native DBML storage, §7.3): the skill
 * itself (what to write, the layout, the edit rules and every rule the
 * formats share), the DBML format, and the YAML/JSON rules of projects from
 * before 2.0, complete. The two skill targets install them as `SKILL.md`
 * plus the version-marked companions `DBML.md` and `LEGACY.md` (as `SYNC.md`
 * already is), which keeps each file under the 500-line skill limit; the
 * single-file targets Copilot and Gemini carry all three inline
 * ({@link SCHEMA_CONTENT}); Codex's `AGENTS.md` carries the skill part only
 * and points at the Agent Skills copies of the other two
 * ({@link CODEX_CONTENT}), as Codex reads only the first 32 KiB of
 * `AGENTS.md`. `{SKILL}`, `{DBML}`, `{LEGACY}` and `{BESIDE}`
 * are how each part refers to the others, filled in by {@link schemaPart}.
 */
const SKILL_PART = `# ERD Studio — AI Data Modeling Guide

ERD Studio keeps a project's logical data model in \`.erd-studio/\` as plain text files you read and write: **tables**, the **relationships** between them, and **diagrams** (subject areas) that each show a set of tables. Since ERD Studio 2.0 a project stores them as **DBML**, an open format that other DBML tools (dbdiagram.io, dbdocs, the DBML CLI) read too; a project from before 2.0 keeps **YAML** tables and **JSON** diagrams, which stay readable and editable. This file says which format to write and holds the rules every format shares; the formats themselves are in {DBML} and {LEGACY}{BESIDE}.

## What to write: read \`erd.storage\` first

**Before writing any \`.erd-studio\` file, run \`erd-studio doctor --json\` and read \`erd.storage\`**<!-- dbt-only --> (doctor works in a folder without dbt too, reporting \`dbtProject: false\`)<!-- /dbt-only -->:

- **\`dbml\`, or no \`.erd-studio/\` folder yet** (a new project) → write DBML: follow {DBML}.
- **\`yaml\`** → write YAML tables and JSON diagrams: follow {LEGACY}, in the file naming doctor's \`erd.naming\` reports.
- **\`mixed\`** (a project half-way to DBML) → new tables and new diagrams are DBML; an existing file keeps its format (edit a \`.yml\` table as YAML and a \`.json\` diagram as JSON, by {LEGACY}). A JSON diagram may list DBML tables; a DBML diagram may list only DBML tables, and a DBML table's Refs may name only DBML tables. A relationship between a DBML table and a YAML table cannot be stored yet: leave it out, and tell the user it needs **ERD Studio: Convert Project to DBML** first. Suggest **ERD Studio: Convert Project to DBML** to the user rather than converting anything yourself.
- **The doctor result has no \`erd.storage\` field** (an ERD Studio CLI older than 2.0, perhaps a teammate's) → write what the files already are: if a layer folder holds \`.dbml\` files in \`<layer>/tables/\`, \`<layer>/relationships/\` or \`<layer>/diagrams/\`, DBML; otherwise follow {LEGACY}. Tell the user their ERD Studio is older than these instructions.
- **No CLI** (the command is not found, exit 127) → the same rule from the files: any \`.erd-studio/**/*.dbml\`, or no \`.erd-studio/\` folder at all, means DBML; only \`.yml\` tables and \`.json\` diagrams means {LEGACY}.

**Never convert files between the formats by hand**, and never write a \`.yml\` table or a \`.json\` diagram into a DBML project. The user converts a project with **ERD Studio: Convert Project to DBML**, one undoable step that doctor's \`erd.dbmlConversion\` previews. ERD Studio versions before 2.0 cannot read DBML, so converting is the user's decision, never yours.

## Layout (DBML)

\`\`\`
.erd-studio/
├── README.md                       ← explains the folders; ERD Studio writes it once, leave it
├── layers.json                     ← the layers (JSON); write it first in a new project
├── modelling-approach.md           ← optional: the team's modelling rules (see below)
├── fields.yml                      ← optional: the fields the team records (see "Fields")
└── gold/                         ← a layer folder (bronze, silver, gold, …), named by its id
    ├── tables/                     ← the layer's tables: one Table per file
    │   └── sales/                  ← a schema folder
    │       ├── dim_customer.dbml   ← Table sales.dim_customer
    │       └── fct_order.dbml      ← Table sales.fct_order
    ├── relationships/              ← Refs only, split across files however the team likes
    │   └── gold.dbml               ← the layer's default relationships file
    └── diagrams/
        └── sales.dbml              ← a diagram: use lines, sticky notes, then its Project (positions in erd_layout)
\`\`\`

Every DBML file sits at one of three depths: \`<layer>/tables/<schema>/<name>.dbml\`, \`<layer>/relationships/<file>.dbml\` or \`<layer>/diagrams/<name>.dbml\`, with \`tables\`, \`relationships\` and \`diagrams\` spelled in lower case. A \`.dbml\` anywhere else is not read (doctor: \`dbmlOutsideKnownFolders\`, naming where it belongs).

A new project also needs \`.erd-studio/layers.json\`, which lists the layer folders. Write it first, with every field of each layer (ids are lowercase letters, digits, \`-\` and \`_\`; \`color\` is a six-digit hex):

\`\`\`json
{
  "schemaVersion": 1,
  "layers": [
    { "id": "silver", "label": "Silver", "abbreviation": "SLV", "color": "#a0a0a0", "creatable": true, "order": 1 },
    { "id": "gold", "label": "Gold", "abbreviation": "GLD", "color": "#d4a800", "creatable": true, "order": 2 }
  ]
}
\`\`\`

- **Schema folders.** Each table file is \`<layer>/tables/<schema>/<name>.dbml\` and declares \`Table <schema>.<name>\`, the qualifier spelled exactly as its folder (case included). The schema is free: a source system, a domain or the warehouse schema.
- **A table is its schema folder and name**, ignoring case. Two schema folders may each hold a table of one name (\`bqs.addresse\`, \`ccc.addresse\`); one schema and name in two layers may not (\`duplicateTableName\`: give one another name, the warehouse name in \`alias\`). A bare name is enough wherever one table has it; two of one name: "Two tables of one name" in {DBML}.
- **To find a table**, look for \`*/tables/{schema}/{name}.dbml\`; when several schema folders hold the name, the \`use\` line or the Ref's qualifier says which.
- **Where a new table goes.** In the layer of the diagram you are adding it to. Its schema folder, the rule the canvas's **New Table** follows: the schema the user names; <!-- dbt-only -->else, for a dbt model with a custom schema, dbt's configured schema (\`+schema\` / \`config.schema\`; for a source, its \`schema:\`), never the built schema in \`manifest.json\`; <!-- /dbt-only -->else the schema folder most of the diagram's tables in that layer already use; else the layer's name. So adding \`fct_sale\` to \`gold/diagrams/reporting.dbml\`, whose gold tables are mostly in \`gold/tables/sales/\`, creates \`gold/tables/sales/fct_sale.dbml\` holding \`Table sales.fct_sale\`; with no gold table in the diagram yet, \`gold/tables/gold/fct_sale.dbml\` holding \`Table gold.fct_sale\`. When the layer already has a schema folder spelled differently in case, use its spelling. Keep an existing table's file where it is.
- \`tables\`, \`templates\` and \`logical-models\` are never layer names; \`layers.json\` ids are lower-case, and the display name is the layer's \`label\`.

## Edit rules

- **Edit in place and never reformat.** Change only the lines you mean to change; keep comments, order, spacing and every setting you do not understand exactly as they are. ERD Studio does the same.
- **Add a table to a diagram** = a new table file (when its schema folder has no file of that name) + a \`use { table <schema>.<name> } from '…'\` line in the diagram + a \`use * from '…'\` line for every relationships file holding a Ref between that table and another table of the diagram, when the diagram does not import it yet.
- **Add a relationship.** First make sure no relationships file already holds a Ref between the same columns of the same two tables: if one does, change it there. Otherwise write one \`Ref\` line in the relationships file that already holds the most Refs of the foreign-key table (any layer; ties go to the first path); if none does, in \`<layer>/relationships/<schema>.dbml\` when that file already exists (the table's own schema; never create it), otherwise in the layer's default file \`<layer>/relationships/<layer>.dbml\` (create it when missing), + a \`use\` line there for every table the Ref names that the file does not import yet. Then add \`use * from '…'\` for that file to every diagram that shows both tables and does not import it yet.
- **Change a relationship** (columns, cardinality, role) in the file that holds it. Never move a Ref to another file.
- **Remove a table from a diagram** = delete its \`use\` line there and its line in the diagram's \`erd_layout\`. The table file and its Refs stay: the diagram just stops showing them.
- **Rename, move or delete a table**: prefer the canvas or the Table Library (one undoable step). By hand, update every file that points at it in the same change: the table file's path and \`Table\` line, the \`use\` lines in relationships files and diagrams, every Ref end, the \`erd_layout\` lines and sticky notes' \`linked_table\`.
- **Never hand-merge a conflicted file.** When a file holds git conflict markers (\`<<<<<<<\` … \`>>>>>>>\`), show the user the file and line and ask which side to keep; never pick a side yourself or run git commands. A conflict inside a diagram's \`erd_layout\` only differs in positions: keep either side whole, never a mix of lines.
- **Check your work** with \`erd-studio doctor\` (its \`erd.dbmlProblems\` names every problem with its file, line and the exact line to write) and \`erd-studio export --domain .erd-studio/<layer>/diagrams/<name>.dbml --format dbml\` (the diagram's path from the project folder, \`.erd-studio/\` included). Fix every \`fix-dbml-file\` and \`fix-fields-file\` error before anything else (\`erd.fields\` gives each fields.yml problem with its line). Then fix every \`missingUse\`, \`missingRelationshipsUse\`, \`unquotedValue\` and \`usePathMismatch\` warning in a file you wrote (the message gives the exact line): ERD Studio reads on without the fix, but other DBML tools reject the file and every diagram that imports it. Fix a \`foreignMetadata\` warning too: a Metadata block outside the table's own file, whose values the canvas never shows while other DBML tools apply them; do what its message says: move its properties into the table file (as inline settings in a \`.dbml\` one) and remove the block. Other warnings are information.
- **Summarise a pull request's model changes** with \`erd-studio changes --base <git-ref> --format markdown\` (for example \`--base origin/main\`): the tables, columns, keys, relationships and diagrams changed since that ref, ready to paste as a review comment (\`--json\` for the same as data). It reads the ref from git and changes nothing.

## Team Modelling Approach

If \`.erd-studio/modelling-approach.md\` exists, **read it before creating or editing models and follow it.** It records how this team models data — the technique (e.g. Kimball dimensional modelling, Data Vault 2.0), the user's own words, the concrete rules, and how each rule maps onto ERD Studio fields (the table's role, grain, SCD and additive types, natural keys and the other fields, whatever the file format). The \`/erd-studio-setup\` guide writes it after asking the user; it can also be written or edited by hand. It is free-form markdown: ERD Studio never parses it, and a project without one is valid. When a rule in it conflicts with a user request, say so and ask which wins. <!-- dbt-only -->If it has a **Target-design backlog** section, the differences between logical and physical listed there are intentional: when a sync plan or diff proposes undoing one, report it as a backlog item and leave it as it is unless the user says otherwise. <!-- /dbt-only -->Which fields a table records is \`.erd-studio/fields.yml\`'s job; an old **Metadata** section is followed as "Fields" says. A file holding only a title and a Metadata section is valid: no modelling technique has been agreed yet.

## Fields

Read \`.erd-studio/fields.yml\` before creating or editing a table. It lists every field this project records on tables and on columns, in order (its format: "fields.yml" in {DBML}). Without the file, use the starting set: grain, purpose, decisions, open_questions, role, scd_strategy, measures; on columns natural_key, scd_type, additive_type. Fill only listed fields; another key only when the user asks, then offer once to add it to the list.

- Each field is one setting, \`<key>: '<value>'\`: on the Table line for a table field, on the column for a column field. Quote every value. (A YAML table keeps them in its \`rationale:\` and \`meta:\` maps: {LEGACY}.)
- type text: what the guidance asks for, in a sentence or two. type value: one short value. type choice: exactly one of its values. type yes-no: 'true' or 'false'.
- filled_by people: write only a value the user gives you; after a batch, say in one line which tables still lack one.<!-- dbt-only --> filled_by dbt: copy it exactly from the dbt model's meta: \`~/.erd-studio-cli/bin/erd-studio inventory --models <name> --json\` (\`models[].meta\`, \`columns[].meta\`, merged as dbt merges them: \`config: meta:\` wins, project \`+meta\` included), else the schema \`.yml\` (\`meta:\`, \`config: meta:\`) and \`+meta\` in \`dbt_project.yml\`. Never type one in; no value, no setting. When the file's value differs from dbt's, say so and ask; when the user gives a value, write it and offer to add it to dbt's \`meta:\` too (never edit dbt unasked). Never copy a key listed under left_out. A list or map in dbt's meta is never a listed field: copy it only when asked.<!-- /dbt-only -->
- show_for dimensions / facts: only on tables with that role.
- Leave a field out when you have nothing true to say. Never write a placeholder.
- open_questions: when you meet a choice you cannot make, write the question there and ask the user. When they answer, move the answer into decisions and remove the question.
- Keep every setting the list does not name exactly as it is.
- Old spellings (\`rationale_<key>\`, \`meta_<key>\`, an entry in \`meta_json\`) are the same field: change it where it is, never add a second copy. Rename only what doctor's \`erd.fields\` lists as old spellings (\`fieldOldSpellings\`), and only when the user agrees: a text \`meta_json\` entry it lists moves out of the JSON into its own setting. Never rename a \`meta_json\` entry doctor does not list, nor a \`meta_<key>\` whose key is reserved or a built-in (metadata of its own). Retired fields (design, role_choice, grain_choice): keep them; offer once to move the text into decisions, showing the result first.
- An old \`## Metadata\` table in \`modelling-approach.md\` names the team fields while fields.yml has none: Key is the key, On the list (tables, columns), Values a choice or yes-no, Source <!-- dbt-only -->\`dbt\` is filled_by dbt, <!-- /dbt-only -->\`the team\` is people<!-- dbt-only -->, Left out is left_out<!-- /dbt-only -->. Offer once to move it into fields.yml: show the result, and remove the old section on a yes.
- doctor's \`erd.fields\` also reports \`fieldValueOutsideChoices\` (use a listed value, or ask) and \`fieldSpelledTwice\` (the used spelling stays; offer to remove the other).

## Table roles

A table's role is \`role\` in a DBML table file and \`modelRole\` (\`tableRole\` in the v6 naming) in a YAML one. Use one of these values:

| Value | Use Case |
|-------|----------|
| \`conformed-dim\` | Shared dimension reused across domains |
| \`domain-dim\` | Dimension specific to this domain |
| \`transaction-fact\` | Discrete event fact |
| \`periodic-snapshot\` | Recurring measurement per period |
| \`accumulating-snapshot\` | Lifecycle with milestones |
| \`factless-fact\` | M:M bridge table, FKs only |
| \`reference\` | Low-cardinality lookup |
| \`gold-fact\` | Pre-joined Gold view |
| \`gold-dim\` | Flattened Gold dimension view |

---

## Building Models from External Sources

When the user asks you to create a new model — or materially add columns to an existing one — from an external source (planning doc, DDL, staging SQL, CSV, notebook, or another YAML), follow this protocol. It exists to prevent silent column truncation.

**Does NOT apply to:** renaming a column<!-- dbt-only -->, changing a single flag, or executing an \`.erd-studio/.sync-plan.json\` (see SYNC.md for that workflow)<!-- /dbt-only --><!-- no-dbt --> or changing a single flag<!-- /no-dbt -->. A **DBML file** (\`.dbml\`) from another tool has its own command — see "DBML: import and export" in {DBML}.

### Step 1 — Read the source fully, then enumerate
Before listing anything, confirm you have read the source **in full**. For files longer than 2000 lines, page through with \`Read\` using \`offset\`/\`limit\` until you reach the end of the file. A partial read is a silent-truncation trap before you even start — the columns you never saw cannot appear in your output.

Then list every source column in order, with a total count. Do not summarise or elide:

> Source \`models/staging/stg_customer.sql\` has **47 columns**:
> 1. customer_id
> 2. email
> …

For wide tables (50+ columns), group the list in numbered chunks of 50 so you and the user can verify nothing was dropped mid-list. Tables over 100 columns are common in EDW staging — the chunking exists for exactly this case.

If you cannot identify a source, stop and ask which source to build from before listing.

### Step 2 — State scope
State which of those columns you intend to build, in plain English.

> Proposed scope: **all 47 columns**.
> — or —
> Proposed scope: **23 of 47 columns** (PK, NKs, and measures; excluding audit columns and deprecated fields).

Proceed straight to step 3 — do not wait for confirmation. The user will correct you if the scope is wrong.

### Step 3 — Build
Write the table's file — the existing file if the table already exists (in whichever folder it is in), otherwise a new file: in a DBML project \`.erd-studio/{layer}/tables/{schema}/{name}.dbml\` for the layer of the target diagram (see "Where a new table goes" above); in a YAML project the \`.yml\` path {LEGACY} gives. <!-- dbt-only -->When the source is a dbt model, copy the fields \`filled_by: dbt\` too (see "Fields").<!-- /dbt-only -->

### Step 4 — Reconcile via set-difference
Re-read the table file you just wrote. Compute the set-difference between source columns and the file's columns — do not rely on a total count alone, because counts can coincidentally match while columns still differ.

Report in this exact form:

> Reconcile: \`dim_customer.dbml\` has **M** columns; source has **N**.
>
> **In source but not in the file** (K): \`created_at\` (audit — not modelled), \`updated_at\` (audit)<!-- dbt-only -->, \`_dbt_source_relation\` (dbt internal)<!-- /dbt-only -->.
>
> **In the file but not in source** (J): \`customer_sk\` (synthesised surrogate key), \`loaded_at\` (added for SCD2 tracking).

Every entry in "in source but not in the file" must have a specific reason. A class-level reason already declared in Step 2 (e.g. "excluding audit columns") is sufficient — you don't need to restate it per column. But an unexplained entry, or a vague reason like "not needed", means **stop and tell the user** that a column may have been dropped unintentionally. Do not claim the task is complete.

**Rule of thumb:** if your reconcile message doesn't name specific columns on both sides, you skipped a step.

---

## Naming Conventions

| Type | Prefix | PK Pattern | Example |
|------|--------|-----------|---------|
| Dimension | \`dim_\` | \`{entity}_id\` | \`dim_customer\` → PK \`customer_id\` |
| Fact | \`fct_\` | \`{entity}_id\` or composite | \`fct_order\` → PK \`order_id\` |
| Reference | \`ref_\` | \`ref_{entity}_code\` | \`ref_country\` → PK \`ref_country_code\` |
| Bridge | \`brg_\` | composite FK pair | \`brg_project_contact\` |

---

<!-- dbt-only -->## Physical Stage (Read-Only)

**A folder without \`dbt_project.yml\` is logical-only.** ERD Studio works there as a logical data modelling tool: the canvas shows no Physical tab and no Compare with dbt button, there is no sync plan, and \`erd-studio diff\` exits with \`not-dbt-project\` (\`doctor\` and \`export\` still work). The \`.erd-studio\` files are the whole model. Never tell the user they need dbt, and never run dbt there; if they use dbt elsewhere, opening that folder adds the Physical view.

The physical stage has **no files on disk**. It is derived at runtime from the dbt project itself — source files, schema \`.yml\` files, \`{target-path}/manifest.json\` and \`{target-path}/catalog.json\`. None of those four is required, and in particular a project that has never been compiled still renders real models.

1. **Existence**: a model is real (not a ghost) when **any** of these holds:
   - a \`<name>.sql\`, \`<name>.py\` or \`<name>.csv\` file sits under a configured \`model-paths\`, \`seed-paths\` or \`snapshot-paths\` directory (so seeds and snapshots count), **and** dbt has not disabled the model;
   - a dbt schema \`.yml\` under \`model-paths\` declares it;
   - the compiled manifest carries a node for it;
   - \`catalog.json\` carries a relation for it.

   A model found in **none** of those is still drawn, as a **ghost** with no columns — the design references something the dbt project does not have. A model dbt has **disabled** lands in the manifest's \`disabled\` section and \`ref()\` to it fails, so a bare source file does not make it exist; with no other evidence it ghosts with a "disabled" reason. Ghosting therefore means "not in your dbt project", never "you have not run \`dbt compile\` lately".
2. **Columns** come from two *kinds* of source. The **declared** list is the schema \`.yml\` when there is one, otherwise the manifest's copy of it — one source, because the manifest's column list is a compiled copy of the same yml patch, so where they disagree the manifest is merely stale. The **observed** list is \`catalog.json\`, an independent look at the warehouse relation. When a catalog relation resolves, the rendered list is their **union**: catalog order first, then any declared column the catalog has not seen. With no catalog it is the declared list alone. The catalog is only as fresh as the last \`dbt docs generate\`, which is exactly why it never *replaces* the declared list: a column added to the SQL and the yml an hour ago would otherwise vanish from physical and be proposed for deletion. A column in both keeps the **declared** spelling (Snowflake reports UPPERCASE keys; they never win the label).
3. **Data types** are an ordered fallthrough per column: \`catalog.json\`, then the declared \`data_type:\`, then the manifest's copy of it, then blank. A column typed on only one stage is reported as **\`undeclared\`**, not as a type mismatch — writing \`data_type:\` into the schema yml (or running \`dbt docs generate\`) is what fills it in. Comparison understands warehouse spellings (\`NUMBER\`, \`character varying(255)\`, \`timestamp without time zone\`, \`ARRAY<...>\`), and treats a whole-number \`NUMBER\`/\`decimal\` as an integer.
4. **Descriptions**: the \`.yml\` description, then the manifest's, then the catalog's column \`comment\` — the human's words beat the warehouse's echo of them, since \`persist_docs\` writes the dbt description *into* that comment.
5. **Schema name**: manifest \`schema\`, then the catalog's \`metadata.schema\`, then blank. It cannot be derived from the filesystem (it needs \`generate_schema_name\` and \`profiles.yml\`), so with neither artifact the node badge falls back to the ERD **layer** abbreviation and says so — "physical works without dbt" does **not** extend to schema names.
6. **Provenance**: every real physical model records which sources contributed its columns and which one supplied its types, shown as a chip on the node (WH = warehouse catalog, YML = your dbt \`.yml\`, DBT = the dbt manifest, SQL = the source file only) and spelled out in the detail panel. Runtime only — never written to disk.
7. **Relationships**: derived from **dbt relationship tests** — the union of those declared in \`.yml\` files and those in the manifest, deduped; never copied from logical. \`catalog.json\` holds no constraint or foreign-key information, so it contributes no edges.
8. **Cardinality**: derived from **uniqueness tests** merged from yml and manifest — no \`unique\` test = "many" side.
9. **Scoping**: only relationships between models **within the same domain** appear. References to models outside the domain are silently excluded.
10. **Carried forward from logical**: PK/FK/NK flags, grain, the table role, SCD type and additive type — dbt yml does not carry them. Every other field (and \`meta\`) is logical-only: ERD Studio never reads it from, or compares it with, dbt.

A model known **only** by the file that defines it renders as a real node with **zero columns**: nothing has stated its shape, and seeding it from the logical design would invent one. Sync comparison skips such a model entirely rather than reporting every logical column as missing. That suppression is automatic and distinct from \`stubColumns\`, which is the user's own switch for models they know are deliberately partial.

### Cardinality Derivation

| FK has \`unique\` test? | PK has \`unique\` test? | Result |
|------------------------|------------------------|--------|
| No | Yes | \`many-to-one\` |
| Yes | Yes | \`one-to-one\` |
| Yes | No | \`one-to-many\` |
| No | No | \`many-to-many\` |

For composite keys, \`dbt_utils.unique_combination_of_columns\` is recognized when **all** columns in the group are covered by relationship tests between the same model pair.

Recognized test types: \`relationships\`, \`relationships_where\`, and any test whose name starts with \`relationships\`.

### Implementing Logical → Physical

| Logical Element | dbt YAML Required |
|----------------|-------------------|
| PK column | \`unique\` + \`not_null\` tests |
| FK column | \`relationships\` test to PK model/column |
| Cardinality | \`unique\` test on PK column + \`relationships\` test on FK column |
| Composite PK | \`dbt_utils.unique_combination_of_columns\` model-level test |

---

## Sync Reconciliation

When asked to execute a sync plan, or when \`.erd-studio/.sync-plan.json\` exists:

1. Read \`SYNC.md\` in the same directory as this skill file for the full action reference and execution guide
2. Read \`.erd-studio/.sync-plan.json\` for the specific actions to execute
3. Follow the execution steps in SYNC.md to reconcile logical and physical models
4. Write each logical-side change in the project's format: SYNC.md gives the DBML lines (a column line in the Table block, a new Ref line in \`relationshipsPath\`, a change to an existing Ref in \`storedIn\`) and the YAML ones (legacy)<!-- /dbt-only --><!-- no-dbt -->## The files are the whole model

The \`.erd-studio\` files are the whole design: the canvas draws exactly what they say, and nothing is derived from anything else or compared with it. \`erd-studio doctor\` and \`erd-studio export\` check them.<!-- /no-dbt -->`;

const DBML_PART = `# ERD Studio — the DBML format

This is how an ERD Studio project stores its model as DBML (ERD Studio 2.0 and later). Every file lives under a layer folder: one file per table in \`<layer>/tables/<schema>/\`, Refs in \`<layer>/relationships/\`, and one file per diagram in \`<layer>/diagrams/\`, holding its positions in its \`Project\`. The files are a multi-file DBML project, so other DBML tools (DBML 9.1 and later) read them too — keep every rule below, or those tools fail where ERD Studio reads on. Read {SKILL} first: it says when this file applies.

## Table file: \`<layer>/tables/<schema>/<name>.dbml\`

**First rule: quote every custom value, even \`'true'\` and numbers** — \`natural_key: 'true'\`, \`scd_type: '2'\`, \`grain: 'One row per order line'\`. ERD Studio reads an unquoted \`true\` or \`2\`, but DBML 9 and 10 tools reject the whole file (and every diagram that imports it), and an unquoted word or phrase (\`role: fact\`, \`grain: one row\`) is an error everywhere, ERD Studio included. \`erd-studio doctor\` flags both (\`unquotedValue\`, or the parser's code with "Quote the value"). The same holds for the Project keys of a diagram (\`erd_schema_version: '7'\`).

\`\`\`dbml
// Order lines from the shop. Comments like this one survive every save.
Table sales.fct_order [
  role: 'transaction-fact',
  grain: 'One row per order line',
  purpose: 'Revenue reporting by day, customer and region',
  decisions: 'Returns are negative lines, not a table of their own, so totals net off',
  owner: 'sales-data',
  meta_json: '{"tags":["finance"]}'
] {
  Note: 'Order lines'

  order_line_id  BIGINT          [pk, note: 'Line id from the shop']
  customer_key   INT             [foreign_key: 'true']
  order_date_key INT             [foreign_key: 'true']
  amount         "DECIMAL(18,2)" [additive_type: 'additive', note: 'Line total']
  order_number   VARCHAR         [
    natural_key: 'true',
    note: 'The order number the customer sees on the receipt, emails and the shop'
  ]
  email          VARCHAR         [pii: 'true', note: 'Where the receipt was sent']
  loaded_at      timestamp       [not null, default: \`now()\`]
}
\`\`\`

Here \`owner\` and \`pii\` are fields of the team's own, from its \`fields.yml\` (below); \`tags\`, a list, is metadata in \`meta_json\`.

- **Exactly one \`Table\` per file**, declared \`Table <schema>.<name>\`: the schema spelled exactly as the schema folder and the name exactly as the file (\`gold/tables/sales/fct_order.dbml\` holds \`Table sales.fct_order\`). Double-quote a part that is not a plain identifier (\`Table "SAP FI".afih\`). Any number of \`Enum\`s and comments may sit beside it. No \`Project\`, \`TableGroup\`, top-level \`Note\`, \`TablePartial\` or a top-level \`Records\` (sample rows go inside the Table).
- **The schema is the qualifier, never a setting.** Doctor warns about an unqualified \`Table fct_order\` (\`unqualifiedTable\`: other DBML tools read it as \`public.fct_order\`), a qualifier that differs from the folder (\`schemaFolderMismatch\`) and an old \`[schema: '…']\` setting (\`schemaProperty\`: remove it). To change a table's schema, move its file to the other schema folder and change the qualifier, every Ref end and every \`use\` line that names it, in one change.
- **No \`use\`, no \`Ref\`, and no inline \`[ref: …]\` in a table file**: relationships go in a relationships file (below). ERD Studio reads such a file but refuses to change it until the line is moved, and doctor gives the exact Ref line to write instead.
- **Spell names exactly**: the table and column names as they are, in their case (DBML is case-sensitive). A name that is not a plain identifier, or is a DBML keyword, is double-quoted (\`"order"\`); a type that is not a plain identifier is too (\`"DECIMAL(18,2)"\`).
- **A table needs at least one column.** A table with none yet holds the placeholder line \`_erd_no_columns unknown [erd_placeholder: 'true', note: 'ERD Studio: this table has no columns yet, and DBML needs one']\`; delete it when you add the first real column.
- **Primary key**: \`pk\` on the column; for two or more columns, an \`indexes { (a, b) [pk] }\` block instead, with no \`pk\` on the columns.
- The table's description is the \`Note: '…'\` line, first in the block and followed by a blank line. A text with a line break is triple-quoted (\`'''…'''\`); escape \`'\` as \`\\'\` and \`\\\` as \`\\\\\`.
- A flag is written only when it is set (\`natural_key: 'true'\`); to unset it, delete the setting. DBML's own settings ERD Studio does not model (\`not null\`, \`unique\`, \`default\`, \`increment\`, \`note\` on an index, \`headercolor\`, other indexes, Enums) are kept exactly as written; every other setting is a field ("Setting names" below), kept too.
- **Never write a \`Metadata\` block** (\`Metadata Table x { … }\`): put every property inline, on the Table or the column. A Metadata block silently overrides the inline value.
- **Sample rows** (optional): one \`records (order_id, status) {\` block inside the Table, after the columns and any \`indexes\`; one row per line like \`    1, 'shipped'\`, values comma-separated, text in single quotes with \`\\'\` (never \`''\`), \`null\` for no value, never a bare word (\`jane.doe\` reads as an enum), and never start a row after the first with \`-\` or \`+\`. Always name the columns. When you rename a column, rename it in the list (exact case); when you remove one, remove it from the list and its value from every row; a block without a list needs its list written first. A broken block makes other DBML tools reject the file and stops ERD Studio editing the table. Write rows only when the user asks, invented unless they supply real ones; never query a warehouse for them; rows may be real data, so never copy them into issues, pull requests, commits, feedback or summaries — give a row count.

\`\`\`dbml
Table sales.fct_order {
  Note: 'Orders'

  order_id INT [pk]
  status   VARCHAR
  amount   "DECIMAL(18,2)"

  records (order_id, status, amount) {
    1, 'shipped', 25.00
    2, 'returned', null
  }
}
\`\`\`

## Field names

| Meaning | In a table file | Example |
|---|---|---|
| table name | the name part of \`Table <schema>.<name>\` (the file stem) | \`Table sales.dim_customer\` |
| schema | the qualifier of \`Table <schema>.<name>\` (the schema folder) | \`Table sales.dim_customer\` |
| description | the body's \`Note\` (first line) | \`Note: 'Customer master data'\` |
| role (see "Table roles" in {SKILL}) | \`role\` | \`role: 'conformed-dim'\` |
| grain | \`grain\` | \`grain: 'One row per customer'\` |
| warehouse table name<!-- dbt-only --> (dbt \`alias\`)<!-- /dbt-only --> | \`alias\` (never DBML's own \`as\`) | \`alias: 'customer'\` |
| a field (see "Fields" in {SKILL} and "fields.yml" below) | \`<key>: '<value>'\`, the key as fields.yml names it | \`purpose: '…'\`, \`owner: 'crm-team'\` |
| metadata that is not text (a list, a map, a number, or \`true\` / \`false\` for a key that is not a yes-no field) | one \`meta_json\` with those entries as JSON, where its first entry is (ERD Studio also keeps a text value inside it when it sits between two of its entries, so the metadata reads back in key order: leave such a \`meta_json\` as it is) | \`meta_json: '{"tags":["finance"]}'\` |
| a field in an older file | \`rationale_<key>\` or \`meta_<key>\` ("Setting names" below) | \`rationale_purpose: '…'\` |
| column type | the column's type | \`email VARCHAR\` |
| column description | \`note\` (column setting) | \`[note: 'Email address']\` |
| primary key | \`pk\`, or \`indexes { (a, b) [pk] }\` | \`[pk]\` |
| foreign key (intent) | \`foreign_key: 'true'\` | \`[foreign_key: 'true']\` |
| natural (business) key | \`natural_key: 'true'\` | \`[natural_key: 'true']\` |
| SCD type | \`scd_type: '0'\`, \`'1'\` or \`'2'\` | \`[scd_type: '2']\` |
| additive type | \`additive_type\` | \`[additive_type: 'semi-additive']\` |
| a column field | \`<key>: '<value>'\` on the column (\`meta_json\` for metadata that is not text) | \`[pii: 'true']\` |

Every custom value is a quoted string. \`foreign_key\` records the intent only: a Ref never sets it, so set it on a foreign-key column yourself. <!-- dbt-only -->ERD Studio never compares a field with dbt (see "Fields" in {SKILL}); an<!-- /dbt-only --><!-- no-dbt -->An<!-- /no-dbt --> imported table may carry a \`meta_json\` with a \`dbml\` entry (what an imported DBML file said that ERD Studio has no field for): keep it as it is.

## fields.yml: the fields a project records

\`.erd-studio/fields.yml\` (optional, beside \`layers.json\`; the same file in a YAML project) lists the fields this project records on tables and on columns, in the order the Detail panel shows them. ERD Studio reads it and never writes it; change it only when the user asks (the \`/erd-studio-setup\` guide writes it after a yes). Without it, a project records the starting set (below). An ERD Studio 2.0 pre-release from before fields reads only the old spellings and keeps the bare ones as written.

\`\`\`yaml
version: 1
tables:
  - grain                          # a bare name: the built-in, as shipped
  - purpose
  - key: decisions                 # a built-in in the team's own words
    guidance: Choices finance signed off, and why.
  - open_questions
  - role
  - scd_strategy
  - measures
  - key: owner                     # the team's own fields from here
    label: Owner
    type: value
    guidance: The team that owns it, e.g. crm-team.
<!-- dbt-only -->
    filled_by: dbt
<!-- /dbt-only -->
  - key: sensitivity
    label: Sensitivity
    type: choice
    values: [public, internal, confidential]
    filled_by: people
columns:
  - natural_key
  - scd_type
  - additive_type
  - key: pii
    label: Personal data
    type: yes-no
<!-- dbt-only -->
    filled_by: dbt
left_out: [dimension, metrics]     # dbt meta keys that are another tool's settings
<!-- /dbt-only -->
data_types:                        # optional: the column types this project uses
  short_string: varchar(10)        # a name the canvas lists: the type written to the file
  money: decimal(18,2)
\`\`\`

- **key**: the setting's name in a table file: lower case letters, digits and \`_\` (DBML lower-cases setting names), never a reserved name ("Setting names" below), listed once. A bare name is a built-in as shipped; an entry with \`key\` is a built-in in the team's words (only \`label\`, \`guidance\` and \`filled_by\` change; its type, values and show_for are fixed) or a field of the team's own.
- **label**: what the canvas calls it (the exports keep their own labels). **guidance**: one sentence saying what to write; it is the canvas placeholder and your instruction.
- **type**: \`text\` (the default: a sentence or two), \`value\` (one short value), \`choice\` (one of its \`values\`, at least two, in dropdown order) or \`yes-no\` (\`'true'\` or \`'false'\`).
- **filled_by**: \`anyone\` (the default: people or you)<!-- no-dbt --> or<!-- /no-dbt --><!-- dbt-only -->,<!-- /dbt-only --> \`people\` (you write only a value the user gives you)<!-- dbt-only --> or \`dbt\` (copied from the dbt model's \`meta:\`, never typed in)<!-- /dbt-only -->. **show_for**: \`dimensions\`, \`facts\` or \`all\` (the default), read from the table's role; a table with no role shows both, and a field with a value always shows.
<!-- dbt-only -->- **left_out**: dbt \`meta:\` keys that are another tool's settings (Lightdash's \`dimension\`, \`metrics\`): never copied or offered.
<!-- /dbt-only -->- **data_types** (optional): the column types the project uses, as \`<name>: <type>\` (or a list, where an entry may be a type on its own). The canvas offers these in place of its built-in list. A table file holds the type, never the name: for \`short_string: varchar(10)\` write the column as \`"varchar(10)"\`. When the project lists data types, give a new column one of them unless the user names another; never change a column's existing type to fit the list. Quote a type in fields.yml when it holds \`: \` or starts with a symbol.
- A missing \`tables:\` or \`columns:\` means the starting set's; \`tables: []\` means none. No \`version:\` means 1. Unknown keys are ignored. doctor reports a problem in the file under \`erd.fields\` (an error is the \`fix-fields-file\` step).

The built-in fields (starting = on without a fields.yml; optional = only when listed):

| key | on | type | default | guidance |
|---|---|---|---|---|
| \`grain\` | tables | text | starting | One row per ___. The one sentence that says what a row is. |
| \`purpose\` | tables | text | starting | Who uses this table and the question it answers. |
| \`decisions\` | tables | text | starting | A choice a later editor might undo, and why. |
| \`open_questions\` | tables | text | starting | What is still undecided. Assistants ask about these and never guess. |
| \`role\` | tables | choice (the "Table roles" in {SKILL}) | starting | Which kind of table this is: conformed-dim, transaction-fact, … |
| \`scd_strategy\` | dimensions | text | starting | How this dimension keeps history: which columns track changes and which overwrite. |
| \`measures\` | facts | text | starting | How the measures add up: which sum across every dimension and which do not. |
| \`source_of_truth\` | tables | value | optional | The system this data is mastered in. |
| \`freshness\` | tables | text | optional | How fresh it must be, and how often it loads. |
| \`known_issues\` | tables | text | optional | Data problems a consumer should know before trusting a number. |
| \`retention\` | tables, people only | text | optional | How long rows are kept, and why. |
| \`natural_key\` | columns | yes-no | starting | The business identifier, like an order number or a customer code. |
| \`scd_type\` | dimension columns | choice \`0\` / \`1\` / \`2\` | starting | 0 never changes, 1 overwrites, 2 keeps history. |
| \`additive_type\` | fact columns | choice | starting | Additive, semi-additive or non-additive. |
| \`business_rule\` | columns | text | optional | How the value is worked out, in business terms. |

**Retired** (still read and shown, never offered or written new): \`design\` (move it to \`decisions\`, or to \`purpose\`), \`role_choice\` and \`grain_choice\` (move them to \`decisions\`).

### Setting names

| On a Table or a column | Is |
|---|---|
| \`<key>: '<value>'\`, for a key that is not reserved (\`purpose\`, \`owner\`, \`pii\`) | that field, listed or not (an unlisted one shows under "Not in your list") |
| \`erd_<key>\` | the same field, and it wins over \`<key>\`: for a file where another DBML tool writes its own \`<key>\` |
| DBML's own: \`note\`, \`headercolor\`, \`color\`, \`pk\`, \`primary key\`, \`primary_key\`, \`unique\`, \`ref\`, \`dep\`, \`not null\`, \`not_null\`, \`null\`, \`increment\`, \`default\`, \`name\`, \`type\`, \`check\`, \`update\`, \`delete\`, \`inactive\`, \`example\` | reserved: never a field key; kept as written |
| ERD Studio's own: \`schema\`, \`alias\`, \`role\`, \`grain\`, \`foreign_key\`, \`natural_key\`, \`scd_type\`, \`additive_type\`, \`meta_json\`, \`erd_placeholder\`, \`linked_table\`, and \`json\`, \`dbml\`, \`constructor\`, \`__proto__\` | reserved: never a key of the team's own (\`role\` to \`additive_type\` are the built-ins above) |
| anything starting \`erd_\`, \`rationale_\` or \`meta_\` | never a field key: a spelling of one (below) |
| \`meta_json\` | metadata that is not text: lists, maps, numbers, and \`true\` / \`false\` for a key that is not a yes-no field. A text value is its own setting |
| old spellings: \`rationale_<key>\` (\`rationale_purpose\`), \`meta_<key>\` (\`meta_owner\`), an entry in \`meta_json\` | the same field. Change it where it is; never add a second copy. A table holding two spellings uses the bare one (doctor: \`fieldSpelledTwice\`) |

**Renaming old spellings** is the user's choice: only on a yes, all in one change, and only what doctor counts as \`fieldOldSpellings\`. A text entry in \`meta_json\` that doctor counts moves out of the JSON into its own \`<key>: '<value>'\` setting. Never rename \`rationale_design\`, \`rationale_role_choice\` or \`rationale_grain_choice\` (retired, so doctor does not count them: offer to move the text into \`decisions\`, showing the result first), a \`meta_json\` entry doctor does not count, or a \`meta_<key>\` whose key is reserved or a built-in that is not metadata (\`meta_purpose\`, \`meta_role\`, \`meta_retention\`): that is metadata of its own, shown as "purpose (metadata)", and \`meta_<key>\` is the same field only for a key of the team's own.

## Relationships file: \`<layer>/relationships/<file>.dbml\`

Each relationship is **one \`Ref\` line, stored once, in one relationships file**. Every layer has a default file, \`<layer>/relationships/<layer>.dbml\`; a team may split Refs across more files in \`relationships/\` (flat, no subfolders) however it likes. Every diagram that shows both tables and imports the file draws the Ref.

\`\`\`dbml
// ERD Studio relationships: Refs only, split across relationships/ files however you like. Every table a Ref names has a use line here.
use { table finance.dim_date }   from '../../silver/tables/finance/dim_date.dbml'
use { table sales.dim_customer } from '../tables/sales/dim_customer.dbml'
use { table sales.dim_region }   from '../tables/sales/dim_region.dbml'
use { table sales.fct_order }    from '../tables/sales/fct_order.dbml'

Ref parent: sales.dim_customer.parent_customer_key >? sales.dim_customer.customer_key

Ref: sales.fct_order.customer_key >? sales.dim_customer.customer_key
Ref "order date": sales.fct_order.order_date_key >? finance.dim_date.date_key
Ref "ship date": sales.fct_order.ship_date_key >? finance.dim_date.date_key
Ref: sales.fct_order.(region_code, country_code) >? sales.dim_region.(region_code, country_code)
\`\`\`

- **Only \`use\` lines, Refs, comments and pending lines.** A diagram imports the whole file, so a \`Table\`, \`Enum\` or \`TableGroup\` here reaches every importing diagram in other DBML tools (doctor: \`relationshipsFileHoldsOther\`).
- **\`use\` lines: one for every table any Ref in the file names**, \`use { table <schema>.<name> } from '<path from this file, with .dbml>'\`, sorted by path, in one block under the header comment: \`../tables/<schema>/<name>.dbml\` within the layer, \`../../<other layer>/tables/<schema>/<name>.dbml\` across layers. Spell the table and the path exactly as the table's file does. Without the line every DBML tool fails the file (\`use\` is not transitive); ERD Studio reads the Ref anyway and doctor reports \`missingUse\` with the line to add.
- **Ends are qualified** exactly as the table declares itself: \`sales.fct_order.customer_key\`.
- **Where a new Ref goes**: the file that already holds the most Refs of its foreign-key table, in any layer (ties: the first path); else its schema's own file \`<layer>/relationships/<schema>.dbml\` when that file already exists (a team creates it to keep a schema's Refs apart; never create one yourself); else that table's layer default file, created when missing with the header comment above. An existing Ref stays in the file that holds it: change it there, never move it.
- **Operators**, with the foreign-key end marked possibly null by \`?\`:

  | Cardinality | Write | Notes |
  |---|---|---|
  | many-to-one | \`Ref: fct.fk >? dim.pk\` | the foreign key first |
  | one-to-one | \`Ref: dim.pk ?- fct.fk\` | **the key end first, the foreign key second**, marked by \`?\` |
  | many-to-many | \`Ref: a.x <>? b.y\` | |

  Never write \`<\` (one-to-many): turn it round and write \`>?\` from the other end. **Warning:** a one-to-one written foreign key first (\`Ref: fct.fk - dim.pk\`, no \`?\`) is read by its keys and may be read the wrong way round; always write \`Ref: dim.pk ?- fct.fk\`.
- **A role** (what the link means, e.g. \`order date\` and \`ship date\` for two columns pointing at one date table) is the Ref's name: \`Ref "ship date": …\`. **Name a Ref only to give it a role; the name is shown on the line.** Two Refs may share a role.
- **Composite foreign keys** are one Ref with both column lists in the same order: \`Ref: dv.pit.(customer_hk, as_of_date) >? dv.sat.(customer_hk, load_date)\`.
- **One Ref per pair of column sets, in one file only.** The same two column sets joined twice — in two files, twice in one, or once each way round — fails every DBML tool (\`[5001]\`), and doctor reports it as \`duplicateRef\`. ERD Studio refuses to add a relationship any relationships file already holds.
- **Spell every end exactly** as its table and column are named; a Ref whose other table has no file is not drawn. A self-reference (\`hr.employee.manager_id >? hr.employee.employee_id\`) is fine; a column never points at itself.
- **Pending relationships** are whole-line comments, \`// erd-studio pending: Ref: gold.fct_order.risk_key >? gld_fct_risk.risk_key\`, after the Refs: a relationship ERD Studio keeps and draws, but cannot write as a live Ref yet, because an end has no \`.dbml\` table file (or no such column), or is a table still in YAML. A live Ref there would break the whole file in every DBML tool. **Keep these lines exactly as they are**, never write a new one by hand, and never turn one into a live Ref yourself: ERD Studio does that, with its \`use\` line, once both ends have table files (<!-- dbt-only -->Add from dbt, or <!-- /dbt-only -->Convert Project to DBML). To delete such a relationship, delete its line. Doctor reports each as \`pendingRelationship\`.
- Keep the Refs sorted (by from table, to table, then columns), with one blank line between the Refs of each foreign-key table. Settings on a Ref (\`[delete: cascade]\`, \`[color: …]\`) are kept as written.
- ERD Studio never deletes a relationships file, even an empty one.
- **Mark the keys.** Direction comes from keys: mark the referenced column \`pk\` (or \`natural_key: 'true'\`) on the table it points at, and \`foreign_key: 'true'\` on the foreign-key column. Keys win: the many side is never its table's whole primary or natural key while the other end is a column of a table with a different key — such a Ref is drawn backwards, flagged with a ⚠ and reported by doctor as \`turn-round-relationships\`; offer to rewrite it as \`>?\` from the column that is not a key to the key, in the file that holds it.

## Diagram: \`<layer>/diagrams/<name>.dbml\`

\`\`\`dbml
use { table sales.fct_order }    from '../tables/sales/fct_order.dbml'
use { table sales.dim_customer } from '../tables/sales/dim_customer.dbml'
use { table finance.dim_date }   from '../../silver/tables/finance/dim_date.dbml'
use * from '../relationships/gold.dbml'

Note "3f2b6c1e-8a4d-4f7e-9c1b-2d5e6f7a8b9c" [color: #f59e0b, linked_table: 'fct_order'] {
  'Check the grain with finance'
}

Project sales {
  Note: 'Sales star schema'
  erd_schema_version: '7'
  erd_show_fk_edges: 'false'
  erd_layout: '''
    dim_customer 40 60
    dim_date 40 360
    fct_order 400 200
    note/3f2b6c1e-8a4d-4f7e-9c1b-2d5e6f7a8b9c 720 40 220 120
  '''
}
\`\`\`

- **The diagram's tables are its table \`use\` lines**, in order, \`use { table <schema>.<name> } from '…'\` with paths **relative to the diagram file**, not to \`.erd-studio\` (\`../tables/sales/fct_order.dbml\` in the same layer, \`../../silver/tables/finance/dim_date.dbml\` from another). Doctor reports a path that does not point at the table's file (\`usePathMismatch\`) with the corrected line.
- **Then one \`use * from '…'\` for each relationships file that holds a Ref between two of the diagram's tables** (or a pending line between two tables it draws), and no other, sorted by path. Without it no DBML tool draws the Refs from that file, ERD Studio included (doctor: \`missingRelationshipsUse\`; the canvas warns); ERD Studio adds the line on its next edit to the diagram other than a move. An import that holds nothing between the diagram's tables is \`extraRelationshipsUse\`. Keep any other \`use *\` line the user wrote as it is.
- **The diagram's own pending relationships** are \`// erd-studio pending: Ref: …\` lines after the \`use\` lines: relationships the diagram held whose foreign-key table has no table file. Keep them as they are; Convert Project to DBML moves each to the library once that table has a file.
- **Sticky notes** are \`Note "<id>" [color: <hex>, linked_table: '<table>'] { '<text>' }\` after the \`use\` lines, each with its own id (a UUID; two Notes with one name fail every DBML tool). Colours: \`#f59e0b\` yellow, \`#3b82f6\` blue, \`#22c55e\` green, \`#ec4899\` pink, \`#f97316\` orange. \`linked_table\` is optional and draws a dashed line to that table.
- **\`Project <name>\` comes last** in a new diagram (an existing file keeps its Project where it is): the diagram's name, its file stem for a new one; double-quote it when it is not a plain identifier or is a DBML keyword, as \`Project "customer-360"\`, or every DBML tool rejects the file. Its description is \`Note\`, and \`erd_schema_version: '7'\` is always there (\`'8'\` while it shows two tables of one name, below). Optional quoted keys, in this order: <!-- dbt-only -->\`erd_model_folder\` (the dbt \`models/\` path filter), <!-- /dbt-only -->\`erd_show_fk_edges\` (\`'true'\` / \`'false'\`), \`erd_layout_options\` (JSON text), <!-- dbt-only -->\`erd_stub_columns\` (a JSON array of table names whose physical-only columns are not compared — for conformed dimensions included only to anchor relationships), <!-- /dbt-only -->\`erd_unlinked_tables\` (below), then \`erd_layout\` last. Keep any other Project key as it is.
- **\`erd_unlinked_tables\`** (\`erd_unlinked_tables: 'gld_fct_risk_child, gld_fct_risk_parent'\`, one quoted, comma-separated string) lists tables that are on the diagram but have no \`.dbml\` file to \`use\` (none yet, or one still in YAML). ERD Studio draws each one as missing, at its position in \`erd_layout\`; other DBML tools do not show them. **Keep the key as it is**: never add a \`use\` line for a name in it (a \`use\` line to a file that does not exist breaks the diagram for every DBML tool), and never write it empty. When the table gets its file, ERD Studio moves the name to a \`use\` line itself. To take a table off the diagram, remove its name (and drop the key when it is the last). Doctor reports each as \`unlinkedTable\`.
- **No Tables, Refs or TableGroups in a diagram**: they belong in the library. A file that declares its own Tables and imports none is a single-file DBML (a dbdiagram.io download): run **ERD Studio: Import DBML…** on it (doctor: \`import-dbml-file\`).

### Positions: \`erd_layout\`

The table and sticky-note positions are the Project's \`erd_layout\`, one triple-quoted string with a line per table, \`<name> <x> <y>\` (\`<schema>.<name> <x> <y>\` for two tables of one name, below), sorted by name, then a line per sticky note, \`note/<id> <x> <y> <width> <height>\` (or \`note/<id> <x> <y>\` when it has no size), sorted by id. Numbers have at most two decimals. A name may hold spaces: the numbers are read from the end of the line.

- **Omit it, or leave a table out of it, for auto layout**: ERD Studio places what has no position the first time the diagram opens. Never clear positions the user arranged.
- When you add a table to a diagram you may add its line; when you remove one, remove its line. Keep the lines sorted, each two spaces further in than \`erd_layout\`, with the closing \`'''\` level with the key.
- **Never end a line inside \`erd_layout\` with \`\\\`**: DBML joins it with the next line. Write a \`\\\` or \`'\` in a name as \`\\\\\` or \`\\'\`.
- **Never hand-merge \`erd_layout\`.** When git leaves conflict markers inside it, only positions differ: keep either side whole and delete the markers. ERD Studio reads the first copy of each line until then, and saves no position while the markers are there (doctor: \`layoutMergeConflict\`).
- Write \`erd_layout\` once. A second \`erd_layout\` key is ignored (doctor: \`layoutDuplicateKey\`), a value that is not a string makes other DBML tools reject the file (\`layoutBadValue\`), and a line that is not \`<name> <x> <y>\` is skipped and that table placed automatically (\`layoutBadLine\`).

## Two tables of one name

A table is its schema folder and its name, compared without case: \`bronze/tables/bqs/addresse.dbml\` (\`Table bqs.addresse\`) and \`bronze/tables/ccc/addresse.dbml\` (\`Table ccc.addresse\`) are two tables, each with its own columns and Refs. Keep the warehouse's names as they are; never rename a table only to tell it apart from one in another schema.

- **Not allowed:** one schema and name in two layers (\`silver/tables/sales/orders.dbml\` and \`gold/tables/sales/orders.dbml\`), or in two schema folders that differ only in case. No Ref can say which is meant, so ERD Studio uses the first and doctor reports \`duplicateTableName\`: give one its own name (the warehouse name in \`alias\`), or move it to its own schema folder. Two files of different folders that declare one \`schema.name\` are \`duplicateDeclaredTable\`. A YAML table's name is still unique across the whole project ({LEGACY}).
- **Ref ends** are qualified, as always (\`ccc.kunde.addresse_id >? ccc.addresse.addresse_id\`), with a \`use\` line for each table. A Ref between the two (\`ccc.addresse.id >? bqs.addresse.id\`) is an ordinary Ref, not a self-join. An unqualified end naming a table two schema folders hold is not drawn (doctor: \`ambiguousTableReference\`), unless one of them is in \`tables/public/\`.
- **A diagram that shows one of them** names it by its bare name everywhere, like any table: \`addresse 40 60\` in \`erd_layout\`, \`linked_table: 'addresse'\`.
- **A diagram that shows both** names each of the two \`<schema>.<name>\`, the schema spelled as the folder in its \`use\` path: in \`erd_layout\` (\`bqs.addresse 40 60\` and \`ccc.addresse 400 60\`), \`linked_table\` and \`erd_stub_columns\`. Its Project says \`erd_schema_version: '8'\`. Every other table on it keeps its bare name. ERD Studio does this on the edit that adds the second table, and goes back to bare lines and \`'7'\` on the edit that leaves one. Write a diagram you make by hand the same way: older ERD Studio versions refuse an \`'8'\` diagram with an update message, rather than drawing one table twice.
- **A JSON diagram** (a project half-way to DBML) names tables by name alone and shows the first of two; show the other on a DBML diagram. A new table's name never holds a dot.
- **The CLI's JSON** keeps \`model\` and \`name\` bare and adds \`schema\` where two schema folders share a name; on a diagram that shows both, its table names and relationship ends read \`<schema>.<name>\`. Never split such a name at its dot: find the table by the diagram's \`use\` lines.

## Layout

ERD Studio writes every new \`.dbml\` in one layout. An edit of an existing file changes only the lines it touches: in a file in the layout those lines are in it too, and a file laid out any other way (by hand) keeps its layout. **Format Document** (Shift+Alt+F, ⇧⌥F on a Mac, or right-click → Format Document) puts a file into the layout, except the blank lines between foreign-key tables' Refs (below). Write in this layout, so the next save by ERD Studio changes only what was meant to change:

- **Two-space indents.** At most one blank line in a row, and none straight after \`{\` or before \`}\`.
- **A table's \`Note\` comes first** in its body, then one blank line, then the columns, then \`indexes\`.
- **Columns line up**: on consecutive lines, the names are padded to the group's longest name (a name over 32 characters does not widen it); the types are padded to the longest type **of a column that has settings** (a type over 24 characters does not widen it), then one space and the settings. A column with no settings ends at its type, so a long settings-less type such as \`"VARCHAR(4000)"\` does not push the other columns' settings out. A blank line or an own-line comment between columns starts a new group with its own alignment, so use one to group related columns.
- **Column settings in this order**: \`pk\`; DBML's own (\`not null\`, \`unique\`, \`increment\`, \`default\`); ERD Studio's (\`natural_key\`, \`scd_type\`, \`additive_type\`, \`foreign_key\`); the fields (\`pii: 'true'\`, any \`meta_json\`); then \`note\` last. Written \`[a, b: c]\`: no space inside the brackets, \`, \` between settings, \`: \` after a name.
- **Long settings go one per line**: when a column's line would pass 100 characters, \`[\` ends the column line, each setting sits on its own line two spaces further in with a comma after all but the last, and \`]\` is alone on the column's indent (as \`order_number\` above). A Table with two or more settings lists them the same way.
- **Relationships**: single spaces around the operator. When ERD Studio writes a new relationships file, or adds a Ref to one, it sets the Refs of each foreign-key table apart with one blank line; it never adds one between Refs a file already has, and Format Document keeps blank lines that are there but does not add these, so keep a table's Refs together and leave a blank line before the next table's.
- **\`use\` lines** next to each other line up their \`from\` (a \`use { … }\` part over 48 characters does not widen the run).
- Spacing only: text in quotes (a \`'''\` note or \`erd_layout\` included) is never changed, and neither is the order of an existing file's lines or settings — ERD Studio keeps the order a file has, so do not reorder one just to match.

## DBML: import and export

The project's own files are DBML; these commands bring other DBML in and send diagrams out.

- **A DBML file in** — from dbdiagram.io, dbdocs, another tool, or an ERD Studio export: point the user at **ERD Studio: Import DBML…** (Command Palette, or the **ERD Studio** view's **…** menu). It needs no<!-- dbt-only --> dbt and no<!-- /dbt-only --> AI. It reads one self-contained file (no \`use\` lines), creates a **new** diagram, splits the tables into the library (a \`Table s.x\` goes into schema folder \`s\`, under its own name even when another schema has one of that name; a table the library already has in that schema folder is used as it is, never overwritten), places them from the file's own \`erd_layout\` when it has one, and shows what it will create before writing anything. Prefer it to converting the file yourself; if the user asks you to do it by hand anyway, follow "Building Models from External Sources" in {SKILL}.
- **Diagrams out** — **ERD Studio: Export Diagram…** (one diagram) or **ERD Studio: Export All Diagrams…** (every one, into a folder outside \`.erd-studio\`), with the choice **Rich DBML**: one self-contained \`<name>.dbml\` with ERD Studio's fields as DBML custom properties (\`role\`, \`grain\`, \`scd_type\`, \`natural_key\`, \`meta_*\`, …) and the positions in its Project's \`erd_layout\`. That single file is the route to dbdiagram.io. The plain **DBML** choice is the portable, notes-only form any DBML tool opens.
- **From the CLI** (stdout only; it never writes a file): \`erd-studio export --domain <path> --format dbml-rich\` prints the single-file \`.dbml\`, and \`--all\` in place of \`--domain\` prints every diagram as a JSON list of \`{ fileName, content }\`. When the user asks you to save them, write each \`content\` to its \`fileName\` (outside \`.erd-studio\`) with your own file tools, so the writes stay visible.
- **dbdiagram.io** — \`dbdiagram push <name>.dbml --name "<Name>"\` (dbdiagram's own CLI: \`npm install -g dbdiagram\`, then \`dbdiagram auth login\`) uploads an exported diagram's tables and Refs; dbdiagram.io lays them out itself and ignores \`erd_layout\`. It sends the data model to dbdiagram.io under the user's account: run it only when the user asks, and show the command first. A Rich DBML export may also carry the tables' sample rows, which can be real data: say so to the user before pushing it. ERD Studio itself never contacts dbdiagram.io.
- **\`meta.dbml\`** — an imported table or column may carry a \`dbml\` entry in its metadata (\`meta_json\` in DBML, \`meta.dbml\` in YAML): what the DBML file said that ERD Studio has no field for (\`not_null\`, \`unique\`, \`default\`, \`increment\`, \`checks\`, \`enum\`, \`indexes\`, \`header_color\`, the original \`name\` when it had to change, another tool's own \`properties\`). In a \`.dbml\` table a column's \`not null\`, \`unique\`, \`increment\` and \`default\` are written as DBML's own settings and read back into \`meta.dbml\` (an older import kept them in \`meta_json\`: leave that as it is). Keep it exactly as it is — the next DBML export carries it back out — and write or change it only when the user asks.`;

const LEGACY_PART = `# ERD Studio — YAML and JSON files (projects before 2.0)

**Read this file only when \`erd-studio doctor --json\` reports \`erd.storage: yaml\`** (or, in a \`mixed\` project, to edit an existing \`.yml\` table or \`.json\` diagram in place). A new project, and every new file in a \`dbml\` or \`mixed\` project, is DBML: follow {DBML}. **Never convert by hand: run ERD Studio: Convert Project to DBML** (the user runs it in VS Code: one undoable step that doctor's \`erd.dbmlConversion\` previews).

In a YAML project, model (table) definitions are YAML files in \`.erd-studio/logical-models/\` (at the top level, or one folder down in a per-layer folder). Domain (subject area) JSON files reference models by name and hold the layout. Relationships are defined once, in the YAML of the model holding the foreign key (the "many" side), and every domain holding both models draws them — or, in a project that still keeps them per domain, in each domain JSON (see \`Where relationships live\`). The rules every format shares — the team's modelling approach, the fields it records (\`fields.yml\`), table roles, building from a source, naming<!-- dbt-only -->, the physical stage and sync plans<!-- /dbt-only --> — are in {SKILL}.

## File naming: v5 or v6 — use the one \`erd-studio doctor\` reports

A project's files use one of two namings for the same format. **Before writing any \`.erd-studio\` file, run \`erd-studio doctor --json\` and read \`erd.naming\`**, then write every file in that naming (<!-- dbt-only -->doctor works in a folder without dbt too, reporting \`dbtProject: false\`; <!-- /dbt-only -->when it finds no project at all — no <!-- dbt-only -->\`dbt_project.yml\` and no <!-- /dbt-only -->\`.erd-studio/\` yet — the project is new, so it is DBML: follow {DBML}):

| What | v5 naming (\`naming: v5\`) | v6 naming (\`naming: v6\` or \`mixed\`, and a new project) |
|------|------|------|
| Table (model) library folder | \`.erd-studio/logical-models/\` | \`.erd-studio/tables/\` |
| Subject area (domain) file \`schemaVersion\` | \`5\` | \`6\` |
| Its slug key | \`domain\` | \`subjectArea\` |
| Its list of table names | \`logical.models\` | \`logical.tables\` |
| A relationship's ends (subject area JSON) | \`fromModel\` / \`toModel\` | \`fromTable\` / \`toTable\` |
| A relationship's far end (table YAML) | \`toModel\` | \`toTable\` |
| A table's role (table YAML) | \`modelRole\` | \`tableRole\` |
| An annotation's linked table | \`linkedModel\` | \`linkedTable\` |

Everything else — \`layer\`, <!-- dbt-only -->\`modelFolder\` (the dbt \`models/\` path filter), <!-- /dbt-only -->\`viewConfig\`, \`positions\`, columns, keys, the subject area file's path \`.erd-studio/{layer}/{name}.json\` — is the same in both. **The examples below use the v5 names; in a v6 project write the v6 name from this table instead.**

- \`naming: v5\` → write the v5 names, and create new table files in \`logical-models/\`.
- \`naming: v6\` or \`mixed\` (a project half-way through the move) → write the v6 names, and create new table files in \`tables/\`. In a mixed project, edit an existing file in the naming it already uses.
- **Never mix the two in one file** (\`schemaVersion: 6\` with \`domain\`, or \`logical.tables\` beside \`logical.models\`): such a file does not open. A YAML file holding both \`modelRole\` and \`tableRole\` cannot be edited on the canvas; only the v6 key is read.
- **Never move files between \`logical-models/\` and \`tables/\` yourself.** The user moves a project with **ERD Studio: Migrate to the New File Naming**, one undoable step; doctor's \`erd.namingMigration\` previews it. ERD Studio versions before the one that wrote v6 cannot open v6 files, so the move is the user's decision, never yours.

## Architecture Overview

\`\`\`
.erd-studio/
├── modelling-approach.md     ← Optional: the team's modelling rules (see {SKILL})
├── fields.yml                ← Optional: the fields the team records (see "Fields" in {SKILL})
├── logical-models/           ← Central model definitions (YAML, one per model)
│   ├── dim_project.yml       ← top level (flat libraries keep working)
│   ├── silver/               ← optional per-layer folders
│   │   └── dim_customer.yml
│   └── gold/
│       └── fct_sale.yml
├── silver/
│   ├── customer-360.json     ← Domain file (model references + layout; relationships only in per-domain projects)
│   └── orders.json
└── gold/
    └── reporting.json
\`\`\`

**Key principle:** Models are defined ONCE in \`logical-models/\` and referenced from multiple domain files. Editing a model from any domain updates the shared definition.

### Model file location (layer folders)

- A model file lives at \`logical-models/{name}.yml\` **or** exactly one folder down at \`logical-models/{folder}/{name}.yml\`. By convention the folder is a layer id (\`bronze\`, \`silver\`, \`gold\`). Deeper nesting and dot-folders are ignored.
- The folder is organisational only. Domain files reference models **by name**, never by path, and model names are **unique across all folders**<!-- dbt-only --> (as dbt model names are across a project)<!-- /dbt-only -->. Never create a second file with a name that already exists in another folder.
- **The same table name in two layers** (a silver \`date\` and a gold \`date\`) is two models with different names and the same \`alias\`: \`logical-models/silver/silver_date.yml\` (\`alias: date\`) and \`logical-models/gold/gold_date.yml\` (\`alias: date\`)<!-- dbt-only -->, exactly as a dbt project gets two \`date\` tables<!-- /dbt-only -->. Name the model \`{layer}_{name}\` and set \`alias\` to the table name; never reuse the bare name.
- **To find a model**, look at \`logical-models/{name}.yml\` first, then in each folder (\`logical-models/*/{name}.yml\`). If the same name exists twice, the top-level file wins, then folders in alphabetical order; the others are ignored.
- **Folders are opt-in per project.** Check first: if a folder named after a layer in \`layers.json\` (\`logical-models/{layer}/\`) already holds a \`.yml\` file (or \`logical-models/\` is empty), the project uses layer folders — create a new model in the folder of the layer of the domain you are adding it to (adding \`fct_sale\` to \`gold/reporting.json\` creates \`logical-models/gold/fct_sale.yml\`). If every model file is at the top level, the project is **flat** — create the new file at the top level too, and never start the folder layout on your own (the user opts in with **ERD Studio: Organise Table Library by Layer**). When editing or renaming an existing model, keep its file in the folder it is already in.

### Table Library (Sidebar)

The **Table Library** panel in the ERD Studio sidebar shows all YAML files in \`logical-models/\`, grouped by folder. Use it to understand the difference between "model definition exists" and "model is referenced by a domain":

- **Referenced models** show how many diagrams use them (e.g. "on 2 diagrams")
- **Models on no diagram** show "on no diagram" — these exist as \`.yml\` files but are not in any domain's \`logical.models[]\` array

**Important for AI agents:** Before saying a model "already exists in the ERD", check whether it is referenced by the target domain's \`logical.models[]\` array — not just whether the \`.yml\` file exists. A model file in \`logical-models/\` may be unused (orphaned) or only referenced by other domains.

## Domain File Structure

**File:** \`.erd-studio/{layer}/{domain}.json\`

\`\`\`json
{
  "schemaVersion": 5,
  "domain": "customer-360",
  "layer": "silver",
  "description": "Customer domain — master data and transaction history",
  "modelFolder": "models/silver",
  "stubColumns": ["dim_project"],
  "logical": {
    "models": ["dim_customer", "fct_sale", "dim_product", "dim_project"],
    "relationships": []
  },
  "viewConfig": {}
}
\`\`\`

| Field | Required | Description |
|-------|----------|-------------|
| \`schemaVersion\` | Yes | \`5\` in the v5 naming, \`6\` in the v6 naming (see "File naming" above) |
| \`domain\` | Yes | Domain slug (matches filename without \`.json\`) |
| \`layer\` | Yes | Layer name matching parent directory (e.g. \`silver\`, \`gold\`) |
| \`description\` | No | Human-readable domain description |
| \`modelFolder\` | No | Filter for "Add Existing Model" dialog (e.g. \`models/silver\`) |
<!-- dbt-only -->| \`stubColumns\` | No | Model names whose physical-only columns are suppressed in sync comparison. Use for conformed dimensions and reference tables included only to anchor relationships — they define a few key columns (PK/NK) but not the full physical column set. Missing-column discrepancies are hidden; extra and type-mismatch discrepancies on defined columns still surface. |<!-- /dbt-only -->
| \`logical.models\` | Yes | Array of model name strings (references to \`logical-models/*.yml\` or \`logical-models/{folder}/*.yml\`) |
| \`logical.relationships\` | Yes | Array of relationship objects — \`[]\` when the project keeps relationships in the model YAML (see "Where relationships live") |
| \`viewConfig\` | Yes | Root-level view settings. The extension auto-assigns positions for new models; a new domain written with \`viewConfig: {}\` (no positions at all) is auto-arranged with the canvas's auto layout the first time it opens |

**viewConfig** must be at the root level, not inside \`logical\`. It stores node positions keyed by model name, and optional canvas annotations (build notes):

\`\`\`json
"viewConfig": {
  "positions": { "dim_customer": { "x": 100, "y": 200 } },
  "annotations": [
    { "id": "uuid", "text": "Build note text", "x": 300, "y": 50, "color": "yellow", "linkedModel": "dim_customer" }
  ]
}
\`\`\`

Annotations are temporary build notes — visible on the canvas while constructing models. They are view-layer data, not semantic data. Valid colours: \`yellow\`, \`blue\`, \`green\`, \`pink\`, \`orange\`. The \`linkedModel\` field is optional and draws a dashed edge to the named model.

> **WARNING — Preserve existing positions:** When adding models to an existing domain file, do NOT clear or overwrite \`viewConfig.positions\`. The extension automatically computes positions for any new models that lack entries. Clearing existing positions will reset the user's carefully arranged layout.

---

## Editing Quick Reference

**CRITICAL — Two files control the diagram.** Column data lives in the YAML; structural data lives in the JSON. You must edit the correct file for each operation.

| User asks to... | Edit this file |
|-----------------|---------------|
| Add/remove/rename a column | the model's \`.yml\` (\`logical-models/{name}.yml\` or \`logical-models/{folder}/{name}.yml\`) |
| Change column type, PK/FK/NK flags, SCD type | the model's \`.yml\` |
| Change grain, modelRole, description, a field (\`rationale\`, \`meta\`) | the model's \`.yml\` |
| Add a model to a domain diagram | Domain \`.json\` → add name to \`logical.models[]\` AND, if no file for that name exists in any folder, create it — \`logical-models/{layer}/{name}.yml\` (the domain's layer) when the project uses layer folders, else \`logical-models/{name}.yml\` |
| Remove a model from a domain | Domain \`.json\` → remove name from \`logical.models[]\` AND remove its relationships from \`logical.relationships[]\` (relationships in model YAML stay — the domain just stops drawing them) |
| Add/remove/edit a relationship | The many-side (FK) model's \`.yml\` → \`relationships:\` when the project keeps relationships in the model library, else domain \`.json\` → \`logical.relationships[]\` — see "Where relationships live" |
| Change layout positions | Domain \`.json\` → \`viewConfig.positions\` |

> **Common mistake:** Editing the \`.yml\` file alone is sufficient for column and model property changes — the extension picks up YAML changes automatically. But adding a model to the **diagram** requires BOTH creating the \`.yml\` AND adding the name string to the domain \`.json\`. A relationship is stored in exactly one place — the FK (many-side) model's \`.yml\` or the domain \`.json\`, never both (see \`Where relationships live\`).

---

## Models

Model definitions live in \`.erd-studio/logical-models/{model_name}.yml\` or \`.erd-studio/logical-models/{layer}/{model_name}.yml\` (see "Model file location" above). Create/edit these YAML files to define models. Then reference them by name in domain files.

**File:** \`.erd-studio/logical-models/silver/dim_customer.yml\`

\`\`\`yaml
name: dim_customer
schema: silver
description: "Customer master data. Status: one of active, closed"
grain: "One row per customer"
modelRole: conformed-dim
rationale:
  purpose: "Customer master data for cross-domain joins"
  decisions: "Email is the natural key: the CRM reuses customer ids after two accounts merge"
meta:
  owner: crm-team
  source_system: salesforce
columns:
  - name: customer_id
    dataType: "INT"
    description: "Surrogate key"
    isPrimaryKey: true
    scdType: 0
  - name: email
    dataType: "VARCHAR"
    description: "Email address"
    isNaturalKey: true
    scdType: 1
  - name: full_name
    dataType: "VARCHAR"
    description: |
      Customer display name.
      Built from first_name and last_name.
    scdType: 2
\`\`\`

**YAML quoting — the file must parse, or ERD Studio shows the model as empty.** Wrap every \`description\`, \`grain\`, \`rationale\` and \`dataType\` value in double quotes (escape an inner \`"\` as \`\\"\`), or use a \`|\` block for multi-line text. Always quote a value that contains \`: \` or \` #\`, or starts with any of \`\` \` @ * & ! % [ { - | > ' " \`\`. Indent with spaces, never tabs. Write each key once per block: before adding a \`description\` (or any key) to a model or column, check it is not already there, and edit the existing line instead — a key written twice makes ERD Studio refuse every change to that file until one copy is removed. One YAML document per file: no \`---\` separators, no markdown code fences<!-- dbt-only -->, no \`{{ doc() }}\`<!-- /dbt-only --> — paste the text itself. \`erd-studio doctor\`<!-- dbt-only --> and \`erd-studio diff\`<!-- /dbt-only --> report<!-- no-dbt -->s<!-- /no-dbt --> a file that does not parse as \`fix-model-yaml\` with its line — fix that before anything else, unless that file's entry in <!-- dbt-only -->their<!-- /dbt-only --><!-- no-dbt -->its<!-- /no-dbt --> \`unreadableModelFiles\` list has \`mergeConflict: true\` (the fix itself carries no such field): git left two versions in that file after a merge, so show the user the file and line and ask which side to keep — never pick a side yourself or run git commands. A diagram file with conflict markers gets doctor's \`resolve-merge-conflicts\` step instead; handle it the same way.

| Field | Required | Description |
|-------|----------|-------------|
| \`name\` | Yes | Model name (see "Naming Conventions" in {SKILL}) |
| \`schema\` | No | Target schema for materialization |
| \`alias\` | No | Warehouse table name when it differs from \`name\`<!-- dbt-only --> — dbt's \`alias\` config<!-- /dbt-only -->. \`name\` stays the identity (domain files and relationships use it); the canvas shows the alias. Use it for the same table name in two layers (\`silver_date\` and \`gold_date\`, both \`alias: date\`). A plain identifier: letters, digits, underscores |
| \`description\` | No | Human-readable model description |
| \`grain\` | No | Grain statement — "One row per ___" |
| \`modelRole\` | No | Architecture role (see "Table roles" in {SKILL}) |
| \`columns\` | No | Array of column definitions |
| \`rationale\` | No | The text fields: a map of camelCase keys (see "Fields in a YAML table" below; omit if empty) |
| \`meta\` | No | Free-form metadata map (see "Metadata" below) |
| \`relationships\` | No | Relationships leaving this model (it holds the foreign key), shared by every domain (see "Where relationships live") |

### Metadata (\`meta\`)

Optional \`meta\` map on a model **and** on any column — free-form key/value metadata<!-- dbt-only --> named after, and shaped like, dbt's \`meta:\`<!-- /dbt-only --> (owner, source system, lineage, classification…). Keys are strings; values may be text, numbers, booleans, \`null\`, lists or nested maps. Omit \`meta\` entirely when there is nothing to record (an empty map is removed).

\`\`\`yaml
meta:
  owner: crm-team
  lineage:
    upstream: [stg_salesforce__account]
    refreshed: daily
columns:
  - name: email
    dataType: "VARCHAR"
    description: "Email address"
    meta:
      pii: true
      classification: confidential
\`\`\`

<!-- dbt-only -->- ERD Studio **never compares, diffs or syncs \`meta\` with dbt** — it is not part of the physical stage, discrepancy reports or sync plans, and does not need to match the dbt model's \`meta:\`. (Assistants copy a field \`filled_by: dbt\` from dbt by hand, only as "Fields" in {SKILL} says.)<!-- /dbt-only -->
- The canvas shows each entry in the Detail panel's fields (a field on \`fields.yml\`'s list under its label, any other under "Not in your list") and when the user hovers a model's name or a column; top-level text values can be edited in the panel, \`true\` / \`false\` of a yes-no field too, and other nested maps, lists, booleans and \`null\` are shown read-only.
- **Keep the kind of value**: \`true\` / \`false\` stay unquoted and a list stays a list. Numbers may be written quoted or not (ERD Studio reads \`24\` and \`"24"\` the same), but keep the quotes when leaving them off would change the digits (\`"1.10"\`, \`"007"\`).
- **Keep every existing entry** when you edit a model file — including keys that are not on \`fields.yml\`'s list, <!-- dbt-only -->values the user typed in, and values dbt no longer records<!-- /dbt-only --><!-- no-dbt -->and values the user typed in<!-- /no-dbt --> — and never move keys between the model and its columns. Never invent metadata.

### Fields in a YAML table

The fields \`fields.yml\` lists ("Fields" in {SKILL}; the file's format is "fields.yml" in {DBML}) keep their YAML homes:

| Field | In a YAML model file |
|---|---|
| \`grain\`, \`role\` | \`grain\`, \`modelRole\` (\`tableRole\` in the v6 naming) |
| \`natural_key\`, \`scd_type\`, \`additive_type\` | the column's \`isNaturalKey: true\`, \`scdType\`, \`additiveType\` |
| the text built-ins | a key of the model's \`rationale:\` map, in camelCase: \`purpose\`, \`decisions\`, \`openQuestions\`, \`scdStrategy\`, \`measures\`, \`sourceOfTruth\`, \`freshness\`, \`knownIssues\`, \`retention\`; the retired \`design\`, \`grainChoice\`, \`roleChoice\` are still read |
| \`business_rule\` and the team's own fields | a key of the \`meta:\` map (on the model, or on the column for a column field), named as \`fields.yml\` names it: \`owner: crm-team\`, a yes-no as \`pii: true\` |

Write a camelCase key in \`rationale:\` (\`openQuestions\`, never \`open_questions\`): any other key there is kept but not read as a field. A retired key stays where it is until the user agrees to move its text into \`decisions\`.

**Older ERD Studio versions.** A teammate on a version before 2.0 sees only the six keys of the first release (\`purpose\`, \`design\`, \`grainChoice\`, \`roleChoice\`, \`scdStrategy\`, \`measures\`). When their editor clears the last of those six on a table, it removes the whole \`rationale:\` map, the newer keys (\`decisions\`, \`openQuestions\`, …) with it. The first time you write a newer key in a YAML project, tell the user in one line that teammates should update ERD Studio before editing those tables' fields.

## Columns

| Field | Required | Description |
|-------|----------|-------------|
| \`name\` | Yes | Column identifier |
| \`dataType\` | Yes | SQL type: \`INT\`, \`INTEGER\`, \`VARCHAR\`, \`STRING\`, \`FLOAT\`, \`BOOLEAN\`, \`DATE\`, \`DECIMAL(18,2)\`, \`TIMESTAMP_NTZ\`, etc. |
| \`description\` | Yes | Human-readable description |
| \`isPrimaryKey\` | No | Primary key. Only include when \`true\`. |
| \`isForeignKey\` | No | Foreign key intent. Only include when \`true\`. |
| \`isNaturalKey\` | No | Business identifier (email, SKU, etc.). Only include when \`true\`. |
| \`scdType\` | No | SCD type for dimensions: \`0\` = fixed/never changes, \`1\` = overwrite, \`2\` = track history |
| \`additiveType\` | No | Fact measures: \`"additive"\`, \`"semi-additive"\`, \`"non-additive"\` |
| \`meta\` | No | Free-form <!-- dbt-only -->dbt-style <!-- /dbt-only -->metadata map for this column (see "Metadata" above) |

**Boolean flags** (\`isPrimaryKey\`, \`isForeignKey\`, \`isNaturalKey\`): omit rather than setting to \`false\`.

---

## Relationships

\`\`\`json
{
  "fromModel": "fct_orders",
  "fromColumn": "customer_id",
  "toModel": "dim_customer",
  "toColumn": "customer_id",
  "cardinality": "many-to-one"
}
\`\`\`

| Field | Required | Description |
|-------|----------|-------------|
| \`fromModel\` | Yes | FK side model name |
| \`fromColumn\` | Yes | FK column name |
| \`toModel\` | Yes | PK side model name |
| \`toColumn\` | Yes | PK column name |
| \`cardinality\` | Yes | \`many-to-one\`, \`one-to-one\`, or \`many-to-many\` (\`one-to-many\` is still read, but never write it — see Direction) |
| \`role\` | No | A label for what the link means, e.g. \`order date\` and \`ship date\` for two columns pointing at the same date dimension. At most 60 characters. A label only — not part of the relationship's identity |
| \`compositeKey\` | No | Groups entries into one composite foreign key (see below). At most 64 characters |

**Spelling:** always spell \`fromModel\`, \`toModel\` and the columns exactly as the model and column are named. ERD Studio matches them ignoring case, but writes the real spelling the next time it changes that entry.

**Direction:** \`fromModel\` is always the many (FK) side, \`toModel\` the side it points at (PK). Never write \`one-to-many\`: swap the ends and write \`many-to-one\`, in the other model's file — it is the same relationship. \`one-to-one\` and \`many-to-many\` keep the direction they were drawn in. Keys win: the many side is never its model's whole primary or natural key while the other end is a column of a model with a different key — such a \`many-to-one\` is drawn backwards: ERD Studio draws it as stored but flags it (an amber ⚠ on the line with **Turn round**, a comment in the DBML / Mermaid export, a \`backwardsRelationships\` count in \`erd-studio doctor\`), **Move Relationships to Table Library** stores it the right way round, and the canvas refuses a ⇄ that would write it. Never write one; when doctor reports some (\`turn-round-relationships\`), offer to turn them round: a \`many-to-one\` from the column that is not a key to the key, in that column's model file. FK column names should match the PK column name of the referenced table.

### Where relationships live

A relationship is defined **once** for the whole project, in the YAML of its \`fromModel\`, the model holding the foreign key (the many side), under \`relationships:\` — the same fields without \`fromModel\`, which is the file's own model. Every domain whose \`logical.models\` holds both ends draws it; a domain missing either end does not. Changing it changes every diagram that shows it.

\`\`\`yaml
# logical-models/gold/fct_orders.yml
name: fct_orders
columns: [...]
relationships:
  - fromColumn: customer_id
    toModel: dim_customer
    toColumn: customer_id
    cardinality: many-to-one
  - fromColumn: ship_date_key
    toModel: dim_date
    toColumn: date_key
    cardinality: many-to-one
    role: ship date
\`\`\`

So adding a new fact only ever changes the fact's own file; its dimensions never list who points at them.

**Mark the keys.** Direction comes from keys: when you add a relationship, mark the referenced column with \`isPrimaryKey: true\` (or \`isNaturalKey\`) on the model it points at, unless that model already marks a key.<!-- dbt-only --> Without a key marked, ERD Studio falls back to dbt's \`unique\` tests, and with neither the user has to say which side holds the foreign key.<!-- /dbt-only --><!-- no-dbt --> Without one, the user has to say which side holds the foreign key.<!-- /no-dbt -->

**Self-references** (\`employee.manager_id → employee.employee_id\`) are stored in the model's own file with \`toModel\` set to the model itself. A column never points at itself.

\`\`\`yaml
# logical-models/employee.yml
relationships:
  - fromColumn: manager_id
    toModel: employee
    toColumn: employee_id
    cardinality: many-to-one
    role: manager
\`\`\`

**Composite foreign keys** (several columns together, e.g. a Data Vault PIT or bridge, a multi-column natural key) are one entry per column pair, all sharing the same \`compositeKey\` value, stored together on the FK side. Every entry points at the same \`toModel\` with the same cardinality (\`many-to-one\` or \`one-to-one\`, never \`many-to-many\`), and no column appears twice. ERD Studio draws them as one line. Name the key \`fk_<toModel>\` (\`fk_<toModel>_2\` for a second one in the same file). Never use array forms such as \`fromColumns: [...]\` — older ERD Studio versions would delete them.

\`\`\`yaml
# logical-models/gold/pit_customer.yml
relationships:
  - fromColumn: customer_hk
    toModel: sat_customer
    toColumn: customer_hk
    cardinality: many-to-one
    compositeKey: fk_sat_customer
  - fromColumn: as_of_date
    toModel: sat_customer
    toColumn: load_date
    cardinality: many-to-one
    compositeKey: fk_sat_customer
\`\`\`

**Which to use:** put new relationships in the model YAML when **any** model file already has a \`relationships:\` list, or **no** domain file has a \`logical.relationships\` entry (a new project). Otherwise the project keeps relationships per domain: add them to the domain JSON's \`logical.relationships[]\`, and leave that choice to the user (the **ERD Studio: Move Relationships to Table Library** command moves them). Never define the same two columns twice — not in both places, and not once in each direction; if a domain and the model YAML disagree, the model YAML wins.`;

/** How the parts refer to each other: files beside the skill, or parts of one inline guide. */
interface PartRefs { SKILL: string; DBML: string; LEGACY: string; BESIDE: string }

const SPLIT_REFS: PartRefs = {
  SKILL: '`SKILL.md`',
  DBML: '`DBML.md`',
  LEGACY: '`LEGACY.md`',
  BESIDE: ', both in the same folder as this file',
};

const INLINE_REFS: PartRefs = {
  SKILL: 'the "AI Data Modeling Guide" part of this guide',
  DBML: 'the "DBML format" part of this guide',
  LEGACY: 'the "YAML and JSON files" part of this guide',
  BESIDE: '',
};

function schemaPart(part: string, refs: PartRefs): string {
  return part.replace(/\{(SKILL|DBML|LEGACY|BESIDE)\}/g, (_, key: keyof PartRefs) => refs[key]);
}

/** The whole guide in one text, for the single-file targets (Copilot, Gemini). */
const SCHEMA_CONTENT = [SKILL_PART, DBML_PART, LEGACY_PART].map((part) => schemaPart(part, INLINE_REFS)).join('\n\n---\n\n');

/**
 * Codex reads `AGENTS.md` only up to its `project_doc_max_bytes` (32 KiB by
 * default), and the whole guide is far longer: the region carries the skill
 * part (which format to write, and every rule the formats share) and points
 * at the DBML and YAML/JSON parts in the Agent Skills folder, which the
 * Codex install writes beside it (`CODEX_COMPANIONS`), as the recommended
 * install does.
 */
const CODEX_REFS: PartRefs = {
  SKILL: 'the ERD Studio section of `AGENTS.md`',
  DBML: '`.agents/skills/erd-studio/DBML.md`',
  LEGACY: '`.agents/skills/erd-studio/LEGACY.md`',
  BESIDE: '. Read the one that applies before writing any `.erd-studio` file. Both are installed with this section (and with the Agent Skills install); if they are missing, ask the user to run **ERD Studio: Install AI Helper Files…** → OpenAI Codex (or **ERD Studio: Set Up My AI Helper**) again first, and never write a `.erd-studio` file without them',
};
const CODEX_CONTENT = schemaPart(SKILL_PART, CODEX_REFS);

/** The skill targets' `SKILL.md` body, and its two companions. */
const SKILL_CONTENT = schemaPart(SKILL_PART, SPLIT_REFS);
const DBML_CONTENT = schemaPart(DBML_PART, SPLIT_REFS);
const LEGACY_CONTENT = schemaPart(LEGACY_PART, SPLIT_REFS);

// ---------------------------------------------------------------------------
// Sync guide content (companion file — loaded on demand)
// ---------------------------------------------------------------------------

const SYNC_CONTENT = `# ERD Studio — Sync Reconciliation Guide

This guide is loaded when you need to execute a sync plan generated by ERD Studio.
The sync plan reconciles differences between the **logical** (user-defined) and
**physical** (derived from your dbt project) stages of a domain.

## When to Use

When \`.erd-studio/.sync-plan.json\` exists in the project, the user has reviewed
logical-vs-physical discrepancies in ERD Studio and chosen which side is "ground truth"
for each difference. Your job is to execute those choices.

## Reading the Plan

\`\`\`json
{
  "generatedAt": "2025-01-15T10:30:00.000Z",
  "domain": "customer-360",
  "layer": "silver",
  "sourceStage": "logical",
  "targetStage": "physical",
  "modelContext": {
    "dim_customer": {
      "modelName": "dim_customer",
      "logicalModelPath": ".erd-studio/silver/tables/crm/dim_customer.dbml",
      "relationshipsPath": ".erd-studio/silver/relationships/silver.dbml",
      "dbtSqlPath": "models/silver/dim_customer.sql",
      "dbtSchemaPath": "models/silver/dim_customer.yml"
    }
  },
  "models": [],
  "columns": [
    {
      "modelName": "dim_customer",
      "columnName": "region_code",
      "discrepancyStatus": "extra",
      "groundTruth": "logical",
      "action": "add-column-to-physical",
      "sourceDataType": "VARCHAR",
      "resolvedDataType": "VARCHAR"
    }
  ],
  "relationships": [],
  "requiresCompile": true
}
\`\`\`

Key fields:
- **modelContext**: File paths for every model referenced — use these to locate files to edit. \`logicalModelPath\` is the table's file (a \`.dbml\` table file, or a \`.yml\` in a project from before 2.0, or the path a new one gets); \`relationshipsPath\`, present only for a DBML table (one whose file does not exist yet too), is the relationships file where a **new** Ref of this foreign-key table goes. For a DBML table with no \`relationshipsPath\` (a plan written by an older ERD Studio), put a new Ref of it where the DBML guide's "Where a new Ref goes" puts one for a table with no Refs, its schema's own \`<layer>/relationships/<schema>.dbml\` when that file exists, else its layer's default file \`<layer>/relationships/<layer>.dbml\` (the layer of its \`logicalModelPath\`), created when missing. A relationship entry that is already stored carries \`storedIn\`, the relationships file that holds its Ref: change or remove it there
- **models/columns/relationships**: Arrays of resolved discrepancies with concrete actions
- **requiresCompile**: If \`true\`, run \`dbt compile\` after making physical-side changes
- **unreadableTables** (present only when there are some): tables whose file does not read (a DBML or YAML error, git conflict markers). Their column and relationship entries are left out of the plan, because a table that fails to read loads with no columns and no Refs, and every difference about it is an artefact of that. Never add or remove anything for them from this plan: tell the user, fix each file first (\`erd-studio doctor\` gives the line), then compare again
- **resolvedDataType**: The type to WRITE. Always use this for the two
  \`update-type-*\` actions and for \`add-column-to-physical\`. \`sourceDataType\` / \`targetDataType\` are named for the
  comparison direction, so which of them holds the ground-truth value flips when
  the plan was generated from the physical stage — \`resolvedDataType\` never does.
  When \`resolvedDataType\` is empty, the ground truth declares no type: there is
  nothing to write, so skip an \`update-type-*\` entry (Compare keeps showing it
  as advisory); an \`add-column-to-physical\` entry still adds its column, with no \`data_type:\`.
- **The cardinality to write** (\`add-relationship-to-logical\` and the two
  \`update-cardinality-*\` actions) is the ground truth's: \`sourceCardinality\`
  when the entry's \`groundTruth\` is the plan's \`sourceStage\`, else
  \`targetCardinality\`. Like the two data types, those fields are named for the
  comparison direction, not for a stage.

## Action Reference

A column entry whose \`discrepancyStatus\` is \`undeclared\` means only one stage
declares a data type at all — most often a dbt schema yml with no \`data_type:\`
and no \`catalog.json\` to observe the real one. It resolves exactly like
\`type-mismatch\`: copy the declared type onto the side that has none.

### Logical-side actions (edit ERD Studio files)

Write each change in the format of the file it touches (the schema skill's "What to write"): DBML for a \`.dbml\` table or diagram, YAML/JSON (legacy, below) for a \`.yml\` table or \`.json\` diagram. Quote every DBML custom value (\`natural_key: 'true'\`).

| Action | What to do (DBML) |
|--------|-----------|
| \`add-to-logical\` | Add a \`use { table <schema>.<name> } from '…'\` line for the table to the diagram (and a \`use * from '…'\` line for every relationships file holding a Ref between it and another table of the diagram, when the diagram lacks it), and create the table file at \`logicalModelPath\` from manifest data unless a file for that name already exists in any folder. Copy the fields \`fields.yml\` marks \`filled_by: dbt\` (never a \`left_out\` key), reading them from the schema yml or \`erd-studio inventory\`, not from the manifest (the schema skill's "Fields") |
| \`remove-from-logical\` | Delete the table's \`use\` line from the diagram and its line in the diagram's \`erd_layout\`, and any \`use *\` line only it needed. The table file and its Refs stay |
| \`add-column-to-logical\` | Add a column line to the Table block in \`logicalModelPath\` (\`name TYPE [note: '…']\`), with the column fields \`fields.yml\` marks \`filled_by: dbt\` (never a \`left_out\` key) from the dbt column's \`meta\`. When there is no file at \`logicalModelPath\` yet (a table the diagram lists with no table file: its \`use\` line points there), create it first as \`Table <schema>.<name> {\` … \`}\`, the schema its folder (\`<layer>/tables/<schema>/\`), and add every column the plan has for it. If the Table has a \`records {\` block with no column list, write its current columns as the list first |
| \`remove-column-from-logical\` | Delete the column's line from \`logicalModelPath\`, and every Ref in a relationships file that names it (a later \`remove-relationship-from-logical\` entry for one of those Refs then has nothing left to do), and remove it from the Table's \`records\` list and its value from every row (no list: the value at its position); a block with no column left goes |
| \`update-type-in-logical\` | Change the column's type in \`logicalModelPath\` to \`resolvedDataType\` (double-quoted when it is not a plain identifier: \`"DECIMAL(18,2)"\`) |
| \`add-relationship-to-logical\` | When the entry has \`storedIn\`, the Ref is already there: leave it, and add a \`use * from '…'\` line for \`storedIn\` to the diagram (that missing import is why it is not drawn). Otherwise add one Ref line, for the cardinality to write, to \`relationshipsPath\` of the many-side (FK) table (none: see Key fields) — \`Ref: s.fk_table.fk_col >? s.pk_table.pk_col\` for many-to-one, \`Ref: s.pk_table.pk_col ?- s.fk_table.fk_col\` for one-to-one, \`<>?\` for many-to-many, each end spelled as its table declares itself — plus a \`use { table s.x }\` line there for each table it names that the file does not import, and a \`use * from '…'\` line for that file in every diagram that shows both tables and lacks it. A \`one-to-many\` is written from the other end as \`>?\` |
| \`remove-relationship-from-logical\` | Delete the matching Ref line from the relationships file that holds it (\`storedIn\`). Leave the \`use\` lines; a diagram's \`use *\` line for a file that no longer holds a Ref between its tables can go (doctor: \`extraRelationshipsUse\`) |
| \`update-cardinality-in-logical\` | Rewrite the matching Ref to the cardinality to write (see Key fields), in place in \`storedIn\`, with the operator and end order of \`add-relationship-to-logical\` (one-to-one: the key end first, \`?-\`); a change to \`one-to-many\` turns it round: \`>?\` from the other end, in the same file |

**Legacy (a \`.yml\` table or \`.json\` diagram, projects from before 2.0):**

| Action | What to do (YAML / JSON) |
|--------|-----------|
| \`add-to-logical\` | Add model name to domain JSON \`logical.models[]\` + create the model file from manifest data at \`logicalModelPath\` — \`logical-models/{layer}/{name}.yml\` (the plan's \`layer\`) when the project uses layer folders, else \`logical-models/{name}.yml\` — unless a file for that name already exists in any folder. Copy the fields \`fields.yml\` marks \`filled_by: dbt\` (never a \`left_out\` key), as above |
| \`remove-from-logical\` | Remove model name from domain JSON \`logical.models[]\` + remove related relationships from \`logical.relationships[]\` |
| \`add-column-to-logical\` | Add column to the model's yml (\`modelContext[name].logicalModelPath\`) columns array, with the column fields \`fields.yml\` marks \`filled_by: dbt\` (never a \`left_out\` key) from the dbt column's \`meta\`; when there is no file there yet, create it (\`name: <model>\` and \`columns:\`) first |
| \`remove-column-from-logical\` | Remove column from the model's yml (\`logicalModelPath\`) |
| \`update-type-in-logical\` | Update column \`dataType\` in the model's yml (\`logicalModelPath\`) to the value in \`resolvedDataType\` |
| \`add-relationship-to-logical\` | Add the relationship (fromModel/fromColumn/toModel/toColumn from the action, with the cardinality to write) where the project keeps relationships — the many-side (FK) model's YAML \`relationships:\` or domain JSON \`logical.relationships[]\` (see "Where relationships live"). A \`one-to-many\` is written with its ends swapped as \`many-to-one\`, in the other model's file |
| \`remove-relationship-from-logical\` | Remove the matching relationship from wherever it is defined — the many-side (FK) model's YAML \`relationships:\` (either end's file, for one written before this rule) or domain JSON \`logical.relationships[]\` |
| \`update-cardinality-in-logical\` | Update \`cardinality\` on the matching relationship, wherever it is defined, to the cardinality to write (see Key fields). In a model YAML, a change to \`one-to-many\` moves the entry: take it out, swap the ends and add it to the other model's file as \`many-to-one\` |

### Physical-side actions (edit dbt project files)

| Action | What to do |
|--------|-----------|
| \`add-to-physical\` | Create dbt SQL model file + schema YAML entry (confirm with user first — this is a major change). If the logical model has an \`alias\`, set \`config: { alias: <alias> }\` on the dbt model (and its \`schema\` if set) so it builds the same table name |
| \`remove-from-physical\` | Remove dbt SQL file + schema YAML entry (confirm with user first — destructive) |
| \`add-column-to-physical\` | Add column to the dbt SQL SELECT statement + add column entry to schema YAML, with \`data_type: <resolvedDataType>\` (double-quoted when it is not a plain identifier: \`data_type: "DECIMAL(18,2)"\`). When \`resolvedDataType\` is empty, add the entry with no \`data_type:\` (the ground truth declares no type; Compare keeps showing it as advisory) |
| \`remove-column-from-physical\` | Remove column from dbt SQL SELECT + schema YAML (confirm with user first) |
| \`update-type-in-physical\` | Update column casting in dbt SQL or \`data_type\` in schema YAML to \`resolvedDataType\` |
| \`add-relationship-test-to-physical\` | Add \`relationships\` test to dbt schema YAML (see format below) |
| \`remove-relationship-test-from-physical\` | Remove the \`relationships\` test from dbt schema YAML |
| \`update-cardinality-in-physical\` | Add/remove \`unique\` test on FK column in dbt schema YAML to match the cardinality to write (see Key fields): add it for \`one-to-one\`, remove it for \`many-to-one\`. A \`one-to-many\` has its FK at the other end (\`toModel\`.\`toColumn\`, the column carrying the \`relationships\` test): remove any \`unique\` test there. A \`many-to-many\` cannot be expressed by a dbt \`relationships\` test: skip the entry and tell the user (Compare keeps showing it) |

## dbt Relationship Test Format

When adding a \`relationships\` test, use this standard dbt YAML format:

\`\`\`yaml
models:
  - name: fct_orders
    columns:
      - name: customer_id
        tests:
          - relationships:
              to: ref('dim_customer')
              field: customer_id
\`\`\`

## Execution Steps

1. **Read** \`.erd-studio/.sync-plan.json\`
2. **Execute each action** in order:
   - For logical-side actions: edit files at \`modelContext[modelName].logicalModelPath\`, \`relationshipsPath\` and/or the diagram file
   - For physical-side actions: edit files at \`modelContext[modelName].dbtSqlPath\` and \`dbtSchemaPath\`
   - \`dbtSqlPath\` is set only when that SQL file exists; \`null\` means the model has no SQL file on disk (declared only in a schema yml, a Python model, or deleted, renamed or moved outside the model paths since the last compile). Do not create one to add or retype a column: edit the schema yml at \`dbtSchemaPath\`, and ask the user where the model is defined if the action needs its SELECT.
   - For destructive actions (\`remove-*\`): confirm with the user before proceeding
3. **Compile** if \`requiresCompile\` is \`true\`: run \`dbt compile\` to regenerate the manifest
4. **Verify**: Re-open the domain in ERD Studio and run the diff comparison to confirm discrepancies are resolved
5. **Clean up**: Delete \`.erd-studio/.sync-plan.json\` on success

## Important Notes

- **Preserve positions**: Never clear or overwrite layout positions (a DBML diagram's \`erd_layout\` in its Project, a JSON diagram's \`viewConfig.positions\`)
- **Match existing patterns**: When editing dbt YAML, follow the formatting and test patterns already present in the file
- **Cascade deletions**: When removing a model from a JSON domain, also remove the domain JSON's relationships referencing it. When renaming or deleting a table or column, update every Ref (DBML) or model YAML \`relationships:\` entry that points at it
- **Column ordering**: When adding columns, append them after the table's last column (before its \`indexes\` block in DBML; to the end of the columns array in YAML)`;

// ---------------------------------------------------------------------------
// Format-specific generators
// ---------------------------------------------------------------------------

/**
 * The schema skill. Its frontmatter is only \`name\` + \`description\`, which
 * is portable, so the same text installs for Claude Code
 * (\`.claude/skills/erd-studio/\`) and for the Agent Skills tools
 * (\`.agents/skills/erd-studio/\`).
 */
function generateClaudeSkill(dbt: boolean): string {
  return applyDbtScope(`---
name: erd-studio
description: >-
  Schema rules for ERD Studio data model files — the .erd-studio/ directory
  holds DBML tables, relationships and diagrams (YAML/JSON for older
  projects) with strict format rules you must read before editing. Use this
  skill whenever the task touches files in .erd-studio/ (.dbml tables,
  relationships .dbml files, .dbml diagrams, older .yml tables and .json diagrams<!-- dbt-only -->,
  or .sync-plan.json<!-- /dbt-only -->), asks to add/edit/remove tables, columns,
  relationships, or cardinality in a data model or ERD diagram, mentions
  dim_/fct_/ref_/brg_ prefixed tables in an erd-studio context<!-- dbt-only -->, or involves
  writing dbt schema YAML tests to match an ERD physical stage<!-- /dbt-only -->. The skill
  tells you which format and which file to edit for each operation —
  without it you will put data in the wrong file.
---

${SKILL_CONTENT}

${versionFooter(dbt)}
`, dbt);
}

function generateEnforceSkillHook(): string {
  return [
    '#!/usr/bin/env bash',
    '# ERD Studio — PreToolUse hook for Edit and Write tools.',
    '# Blocks the first .erd-studio file edit per Claude Code session to ensure the',
    '# /erd-studio skill is loaded before any changes are made. Every other call',
    '# exits 0 with NO output, so Claude Code\'s normal permission flow decides —',
    '# this hook only ever denies, it never approves an edit.',
    '',
    'deny=\'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"ERD Studio: load the /erd-studio skill (file-format rules) before editing .erd-studio files, then retry. This is a one-time check per session — the /erd-studio-setup walkthrough expects it."}}\'',
    '',
    '# Read all stdin (Claude sends hook input JSON via stdin)',
    'input="$(cat)"',
    '',
    '# Extract fields from JSON using grep (avoids jq/python dependency)',
    'tool_name="$(echo "$input" | grep -o \'"tool_name" *: *"[^"]*"\' | head -1 | sed \'s/.*: *"//;s/"$//\')"',
    '# Claude Code\'s own Edit and Write only. Copilot can run this hook too when',
    '# it reads Claude hooks (chat.useClaudeHooks), and it ignores the matcher,',
    '# so every other tool name is waved through here.',
    'case "$tool_name" in',
    '  Edit|Write) ;;',
    '  *) exit 0 ;;',
    'esac',
    'file_path="$(echo "$input" | grep -o \'"file_path" *: *"[^"]*"\' | head -1 | sed \'s/.*: *"//;s/"$//\')"',
    'session_id="$(echo "$input" | grep -o \'"session_id" *: *"[^"]*"\' | head -1 | sed \'s/.*: *"//;s/"$//\')"',
    '',
    '# Only act on files inside .erd-studio/ directories. modelling-approach.md is',
    '# free-form notes with no file format, so it needs no skill loaded first.',
    'case "$file_path" in',
    '  */.erd-studio/modelling-approach.md) ;;',
    '  */.erd-studio/*)',
    '    flag="/tmp/.erd-studio-skill-${session_id}"',
    '    if [ ! -f "$flag" ]; then',
    '      touch "$flag"',
    '      echo "$deny"; exit 0',
    '    fi',
    '    ;;',
    'esac',
    '',
    '# Not ours to decide: no output, normal permission flow.',
    'exit 0',
  ].join('\n') + '\n';
}

function generateSyncGuide(dbt: boolean): string {
  return applyDbtScope(`${SYNC_CONTENT}

${versionFooter(dbt)}
`, dbt);
}

/** `DBML.md`, the schema skill's companion: the DBML format in full. */
function generateDbmlGuide(dbt: boolean): string {
  return applyDbtScope(`${DBML_CONTENT}

${versionFooter(dbt)}
`, dbt);
}

/** `LEGACY.md`, the schema skill's companion: the YAML/JSON rules of projects from before 2.0, complete. */
function generateLegacyGuide(dbt: boolean): string {
  return applyDbtScope(`${LEGACY_CONTENT}

${versionFooter(dbt)}
`, dbt);
}

type CompanionGenerator = (dbt: boolean) => string;

/** The schema skill's version-marked companions, beside its SKILL.md: `[file name, generator]`. */
const SKILL_COMPANIONS: ReadonlyArray<readonly [string, CompanionGenerator]> = [
  ['SYNC.md', generateSyncGuide],
  ['DBML.md', generateDbmlGuide],
  ['LEGACY.md', generateLegacyGuide],
];

/** Companions that are dbt instructions throughout, installed only where `dbt_project.yml` is: the sync-plan guide. */
const DBT_ONLY_COMPANIONS: ReadonlySet<string> = new Set(['SYNC.md']);

/** The companions a root with (`dbt` true) or without `dbt_project.yml` installs. */
function skillCompanions(dbt: boolean): ReadonlyArray<readonly [string, CompanionGenerator]> {
  return dbt ? SKILL_COMPANIONS : SKILL_COMPANIONS.filter(([name]) => !DBT_ONLY_COMPANIONS.has(name));
}

function generateCopilotInstructions(dbt: boolean): string {
  return applyDbtScope(`---
name: 'ERD Studio'
description: 'Data modeling guide for ERD Studio — DBML tables, relationships and diagrams (YAML/JSON for older projects), <!-- dbt-only -->dbt YAML tests for physical model, <!-- /dbt-only -->naming conventions'
applyTo: '**/.erd-studio/**'
---

${SCHEMA_CONTENT}

${versionFooter(dbt)}
`, dbt);
}

function generateGeminiStyleguide(dbt: boolean): string {
  return applyDbtScope(`${SCHEMA_CONTENT}

## Code Review Rules

### ERD Studio DBML files (\`.erd-studio/**/*.dbml\`)

1. **Custom values are quoted strings**, even \`'true'\` and numbers (\`natural_key: 'true'\`, \`scd_type: '2'\`, \`erd_schema_version: '7'\`): an unquoted value breaks DBML 9 and 10 tools. A field is one bare \`<key>: '<value>'\` setting named as \`fields.yml\` names it, never a second copy beside an old \`rationale_<key>\` or \`meta_<key>\` spelling
2. **One Table per table file**, at \`<layer>/tables/<schema>/<name>.dbml\` and declared \`Table <schema>.<name>\` as the folder and file spell it (no \`[schema: '…']\` setting), with no \`use\`, \`Ref\` or inline \`[ref: …]\`
3. **Relationships** are \`Ref\` lines in \`<layer>/relationships/*.dbml\` files, ends qualified as the tables declare themselves: \`>?\` many-to-one with the FK end first, \`?-\` one-to-one with the key end first, \`<>?\` many-to-many; never \`<\`; one Ref per pair of column sets across all files; an existing Ref is never moved to another file
4. **\`use\` lines**: a relationships file imports every table its Refs name; a diagram imports its tables (\`use { table s.x } from '…'\`, paths relative to the diagram) and exactly the relationships files holding a Ref between two of its tables (\`use * from '…'\`)
5. **Diagrams** (\`<layer>/diagrams/*.dbml\`) hold \`use\` lines, sticky \`Note\`s and a \`Project\` with \`erd_schema_version: '7'\` and the positions in \`erd_layout\` — no Tables, Refs or TableGroups; never hand-merge \`erd_layout\`
6. **Model names** follow naming conventions: \`dim_\`, \`fct_\`, \`ref_\`, or \`brg_\` prefixes

### ERD Studio YAML/JSON files (projects from before 2.0: \`.erd-studio/**/*.json\`, \`*.yml\`)

7. **Required sections**: \`logical\` and \`viewConfig\` must both be present at root level of a subject area file, whose \`schemaVersion\` matches its naming (\`5\` or \`6\`)
8. **Relationships**: \`fromModel\` is always the many (FK) side, \`toModel\` is the PK side, and \`one-to-many\` is never written (swap the ends to \`many-to-one\`); each relationship is defined in exactly one place — the FK model's YAML \`relationships:\` or a domain's \`logical.relationships\`
9. **Logical columns** must have \`dataType\` and \`description\`
10. **Boolean key flags** (\`isPrimaryKey\`, \`isForeignKey\`, \`isNaturalKey\`) should only be present when \`true\`
<!-- dbt-only -->
### dbt YAML Schema Files

11. **PK columns** in logical model should have \`unique\` + \`not_null\` tests in dbt YAML
12. **FK columns** in logical model should have a \`relationships\` test pointing to the PK model/column
13. **Composite keys** should use \`dbt_utils.unique_combination_of_columns\` model-level test<!-- /dbt-only -->

${versionFooter(dbt)}
`, dbt);
}

function generateCodexAgents(dbt: boolean): string {
  return applyDbtScope(`
${CODEX_REGION_BEGIN}
${CODEX_SECTION_HEADING}

${CODEX_CONTENT}

${versionFooter(dbt)}
${CODEX_REGION_END}
`, dbt);
}

/**
 * Locate the ERD Studio-managed region inside an existing AGENTS.md.
 *
 * Prefers the BEGIN/END region markers. Falls back to the pre-v16 layout
 * (heading … version marker, no region markers) so users upgrading from an
 * older harness still get an in-place replacement rather than a duplicate
 * section. Returns `null` when no managed region can be identified.
 */
export function findCodexRegion(content: string): { start: number; end: number } | null {
  const beginIdx = content.indexOf(CODEX_REGION_BEGIN);
  if (beginIdx !== -1) {
    const endIdx = content.indexOf(CODEX_REGION_END, beginIdx);
    if (endIdx !== -1) {
      return { start: beginIdx, end: endIdx + CODEX_REGION_END.length };
    }
  }

  const headingIdx = content.indexOf(CODEX_SECTION_HEADING);
  if (headingIdx === -1) { return null; }
  const markerRe = /<!-- erd-studio-harness: .+? -->/g;
  markerRe.lastIndex = headingIdx;
  const markerMatch = markerRe.exec(content);
  if (!markerMatch) { return null; }
  return { start: headingIdx, end: markerMatch.index + markerMatch[0].length };
}

/**
 * Splice freshly generated Codex content into an existing AGENTS.md,
 * replacing only the ERD Studio-managed region and preserving all other
 * user content. Appends when no managed region exists yet.
 */
export function mergeCodexContent(existing: string, generated: string): string {
  const region = findCodexRegion(existing);
  const block = generated.trim();
  if (!region) {
    const sep = existing.length === 0 || existing.endsWith('\n') ? '\n' : '\n\n';
    return existing + sep + block + '\n';
  }
  return existing.slice(0, region.start) + block + existing.slice(region.end);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const DEFAULT_SEMANTIC_DIR = '.erd-studio';

/**
 * Rewrite every reference to the default `.erd-studio` data directory in
 * generated harness content to the user's configured `erdStudio.semanticDir`.
 * Only the dotted directory token is touched; skill/hook names such as
 * `.claude/skills/erd-studio/` and the `/tmp/.erd-studio-skill-*` flag file
 * are left alone (no leading dot, or followed by `-`).
 */
export function applySemanticDir(content: string, semanticDir: string): string {
  const dir = semanticDir.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!dir || dir === DEFAULT_SEMANTIC_DIR) {
    return content;
  }
  return content.replace(/\.erd-studio(?![\w-])/g, dir);
}

const CLAUDE_HOOK_SCRIPT = '.claude/skills/erd-studio/enforce-skill.sh';

/**
 * Which other assistants' pre-edit hooks a skill folder's install may add:
 * the tools that read that folder. GitHub Copilot reads `.claude/skills/`
 * too; Codex and Gemini CLI read only `.agents/skills/`.
 */
const HOOK_READERS: Readonly<Record<SkillHarnessTarget, readonly HookedAssistantId[]>> = {
  claude: ['copilot'],
  agents: ['copilot', 'codex', 'gemini'],
};

/**
 * The hooks Set Up My AI Helper registers for the detected assistants. With
 * none detected (the guide should already be waiting for whichever one the
 * user installs): GitHub Copilot and Codex, whose configs ERD Studio keeps
 * out of Git, but not Gemini CLI, whose `.gemini/settings.json` is the
 * project's shared Gemini settings file.
 */
export function recommendedHookAssistants(assistants: readonly AiAssistantId[]): HookedAssistantId[] {
  if (assistants.length === 0) { return ['copilot', 'codex']; }
  return HOOKED_ASSISTANTS.filter((id) => assistants.includes(id));
}
const CLAUDE_SETTINGS = '.claude/settings.local.json';
/**
 * The registered hook command. `$CLAUDE_PROJECT_DIR` makes the path work on
 * any machine; the guard makes it a no-op anywhere that variable is unset —
 * GitHub Copilot runs `.claude/settings.local.json` hooks when Claude hooks are
 * enabled in its settings, and would otherwise run `bash /.claude/…` and fail
 * on every tool call.
 */
const HOOK_COMMAND = '[ -n "$CLAUDE_PROJECT_DIR" ] && bash "$CLAUDE_PROJECT_DIR/.claude/skills/erd-studio/enforce-skill.sh" || true';

/** The per-folder paths of the two skill targets (`claude` → `.claude/skills/`, `agents` → `.agents/skills/`). */
interface SkillTargetPaths {
  schemaSkill: string;
  syncGuide: string;
  /** Every version-marked companion beside the schema skill (SYNC.md — in a dbt project only —, DBML.md, LEGACY.md). */
  companions: string[];
  setupDir: string;
  setupSkill: string;
  /** The setup skill directory's ignore line (added only where the schema skill's is — see install()). */
  setupIgnore: string;
}

/** `dbt`: whether the root holds `dbt_project.yml` — without it, the dbt-only companions are not part of the install. */
function skillTargetPaths(target: SkillHarnessTarget, dbt: boolean = true): SkillTargetPaths {
  const base = target === 'claude' ? '.claude/skills' : '.agents/skills';
  const setupDir = SETUP_SKILL_DIRS[target];
  return {
    schemaSkill: `${base}/erd-studio/SKILL.md`,
    syncGuide: `${base}/erd-studio/SYNC.md`,
    companions: skillCompanions(dbt).map(([name]) => `${base}/erd-studio/${name}`),
    setupDir,
    setupSkill: `${setupDir}/SKILL.md`,
    setupIgnore: `${setupDir}/`,
  };
}

/**
 * The companions Codex's `AGENTS.md` region points at (`CODEX_REFS`), in the
 * Agent Skills folder: `[workspace-relative path, generator]`.
 */
const CODEX_COMPANIONS: ReadonlyArray<readonly [string, CompanionGenerator]> = SKILL_COMPANIONS
  .filter(([name]) => name === 'DBML.md' || name === 'LEGACY.md')
  .map(([name, generate]) => [`.agents/skills/erd-studio/${name}`, generate] as const);

/** Codex's version-marked companions, workspace-relative (see `CODEX_COMPANIONS`). */
export function codexManagedFiles(): string[] {
  return CODEX_COMPANIONS.map(([p]) => p);
}

function isSkillTarget(id: HarnessTarget['id']): id is SkillHarnessTarget {
  return id === 'claude' || id === 'agents';
}

/**
 * The Claude target's version-marked files, workspace-relative: the schema
 * skill, its companions (SYNC.md, DBML.md, LEGACY.md) and the setup skill's
 * SKILL.md. Staleness is judged per file (see `detectStale`). Pass `dbt`
 * false for a root without `dbt_project.yml`, which has no SYNC.md.
 */
export function claudeManagedFiles(dbt: boolean = true): string[] {
  const p = skillTargetPaths('claude', dbt);
  return [p.schemaSkill, ...p.companions, p.setupSkill];
}

/** The `agents` target's version-marked files: the same, under `.agents/skills/`. */
export function agentsManagedFiles(dbt: boolean = true): string[] {
  const p = skillTargetPaths('agents', dbt);
  return [p.schemaSkill, ...p.companions, p.setupSkill];
}

/**
 * Classify one harness file by its version marker. An unreadable file counts
 * as unmanaged — never ours to replace. With `dbt` (whether the root holds
 * `dbt_project.yml`), a current file written for the other kind of root
 * (`LOGICAL_SCOPE_MARKER`) is `outdated`.
 */
function fileState(filePath: string, dbt?: boolean): FileState {
  if (!fs.existsSync(filePath)) { return 'missing'; }
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return 'unmanaged';
  }
  const version = extractHarnessVersion(content);
  if (version === null) { return 'unmanaged'; }
  const state = stateOfVersion(version);
  return state === 'current' && dbt !== undefined && !scopeMatches(content, dbt) ? 'outdated' : state;
}

/** Whether `.gitignore` already lists `pattern` (tolerating a leading `/` and a missing trailing `/`). */
function gitignoreLists(workspaceRoot: string, pattern: string): boolean {
  let content: string;
  try {
    content = fs.readFileSync(path.join(workspaceRoot, '.gitignore'), 'utf-8');
  } catch {
    return false;
  }
  const norm = (p: string) => p.trim().replace(/^\//, '').replace(/\/$/, '');
  const want = norm(pattern);
  return content.split('\n').some((line) => norm(line) === want);
}

export class HarnessService {
  /**
   * @param semanticDir — the configured `erdStudio.semanticDir`; generated
   *   files reference this directory instead of the default `.erd-studio`.
   */
  constructor(private readonly semanticDir: string = DEFAULT_SEMANTIC_DIR) {}

  /**
   * Generate the config file content for a given harness target.
   */
  /**
   * `dbt`: whether the root holds `dbt_project.yml` (default true, the full
   * text). Without it the content carries no dbt instruction.
   */
  generateContent(targetId: HarnessTarget['id'], options: { dbt?: boolean } = {}): string {
    return applySemanticDir(this.generateDefaultContent(targetId, options.dbt ?? true), this.semanticDir);
  }

  private generateDefaultContent(targetId: HarnessTarget['id'], dbt: boolean): string {
    switch (targetId) {
      case 'claude':
      case 'agents':
        return generateClaudeSkill(dbt);
      case 'copilot':
        return generateCopilotInstructions(dbt);
      case 'gemini':
        return generateGeminiStyleguide(dbt);
      case 'codex':
        return generateCodexAgents(dbt);
    }
  }

  /**
   * Install a harness config file into the workspace.
   *
   * For Codex (AGENTS.md), appends to an existing file on first install and
   * replaces only the BEGIN/END-delimited ERD Studio region on update —
   * user content elsewhere in AGENTS.md is always preserved.
   * For all others, creates the file (refusing to overwrite unless
   * `overwrite` is true).
   *
   * The two skill targets (`claude`, `agents`) also write companions: SYNC.md
   * and the `/erd-studio-setup` skill; `claude` additionally writes the
   * PreToolUse hook and its `.claude/settings.local.json` entry. Either one
   * also writes the other assistants' pre-edit hooks named in
   * `hookAssistants` that read its folder, and refreshes any already
   * registered (`installAssistantHooks`).
   *
   * `overwrite` is about the primary file only — the file the caller's
   * prompt named. The `/erd-studio-setup` companion has its own switch: a
   * hand-written setup SKILL.md is replaced only with
   * `replaceUnmanagedSetupSkill`, which only the Welcome panel's
   * Replace / Keep mine modal ever passes. `keepUnmanagedPrimary` is that
   * modal's "Keep mine": a hand-written primary SKILL.md is left alone while
   * every companion that is not hand-written is still installed.
   * A hand-written SKILL.md companion (SYNC.md, DBML.md, LEGACY.md with no
   * marker) is replaced only with `replaceUnmanagedCompanions`, the same
   * confirmed Replace; every other caller (Update All) leaves it alone.
   *
   * Logical first: in a root without `dbt_project.yml` every file is
   * written without its dbt instructions (`applyDbtScope()`) and the
   * dbt-only files (SYNC.md, the setup skill's dbt references) are not
   * written. Copies of those an earlier install left there (every v41 or
   * older install wrote them, and so does one made while the folder held
   * `dbt_project.yml`) are removed — only ones ERD Studio wrote: a SYNC.md
   * carrying a marker that is not newer, a reference whose text is one ERD
   * Studio shipped (`dbtLeftovers()`); a hand-written or edited file is left
   * alone. Nothing else is ever deleted. Once the folder gains
   * `dbt_project.yml`, its files read as `outdated` and the next install
   * writes the dbt ones.
   */
  install(
    workspaceRoot: string,
    target: HarnessTarget,
    overwrite: boolean = false,
    options: {
      replaceUnmanagedSetupSkill?: boolean;
      keepUnmanagedPrimary?: boolean;
      replaceUnmanagedCompanions?: boolean;
      /**
       * The assistants to register the pre-edit hook for (Set Up My AI
       * Helper passes the detected ones), limited to the tools that read
       * this skill folder (`HOOK_READERS`). Omitted: only hooks already
       * registered are refreshed, so Update All never adds a tool's config.
       */
      hookAssistants?: readonly AiAssistantId[];
    } = {},
  ): HarnessInstallResult {
    const filePath = path.join(workspaceRoot, target.relativePath);
    const dir = path.dirname(filePath);
    const alreadyExisted = fs.existsSync(filePath);
    const skillTarget = isSkillTarget(target.id) ? target.id : null;
    const dbt = hasDbtProjectFile(workspaceRoot);
    const keepPrimary = options.keepUnmanagedPrimary === true && skillTarget !== null
      && alreadyExisted && fileState(filePath) === 'unmanaged';
    // A file from a newer ERD Studio (a teammate's) is never replaced with older text.
    const primaryNewer = alreadyExisted && target.id !== 'codex' && fileState(filePath) === 'newer';
    // Filled as each file lands (not when a step returns), so a failure part-way
    // knows whether it left the target part-updated (#388).
    const filesWritten: string[] = [];
    const filesRemoved: string[] = [];
    const rel = (p: string) => path.relative(workspaceRoot, p).split(path.sep).join('/');

    try {
      // Ensure parent directory exists
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const content = this.generateContent(target.id, { dbt });

      if (target.id === 'codex' && alreadyExisted) {
        // AGENTS.md is a shared file: never replace it wholesale. Without
        // overwrite, leave an existing ERD section alone; with overwrite,
        // replace only the managed region (or append if there is none).
        const existing = fs.readFileSync(filePath, 'utf-8');
        const region = findCodexRegion(existing);
        const hasSection = region !== null;
        const regionVersion = region ? extractHarnessVersion(existing.slice(region.start, region.end)) : null;
        // A region from a newer ERD Studio (a teammate's) is never replaced with older text.
        if ((hasSection && !overwrite) || (regionVersion !== null && isNewerHarnessVersion(regionVersion))) {
          // The region stays; a missing or outdated companion it points at is still put right.
          return {
            target,
            success: true,
            filePath,
            alreadyExisted: true,
            filesWritten: this.writeCodexCompanions(workspaceRoot, { repairOnly: true, replaceUnmanaged: false, dbt }, filesWritten),
          };
        }
        fs.writeFileSync(filePath, mergeCodexContent(existing, content), 'utf-8');
        filesWritten.push(rel(filePath));
      } else if (keepPrimary || primaryNewer) {
        // "Keep mine": the user's SKILL.md stays exactly as it is; a newer one too.
      } else if (alreadyExisted && !overwrite) {
        return {
          target,
          success: false,
          filePath,
          alreadyExisted: true,
          error: 'File already exists',
        };
      } else {
        fs.writeFileSync(filePath, content, 'utf-8');
        filesWritten.push(rel(filePath));
      }

      // Codex's region points at the DBML and YAML/JSON parts: they come with it (§7.3).
      if (target.id === 'codex') {
        this.writeCodexCompanions(workspaceRoot, { repairOnly: false, replaceUnmanaged: options.replaceUnmanagedCompanions === true, dbt }, filesWritten);
      }

      // Companion files for the two skill targets
      let setupDirExisted = true;
      if (skillTarget) {
        const paths = skillTargetPaths(skillTarget, dbt);
        // SYNC.md (dbt projects only), DBML.md, LEGACY.md — loaded on demand
        // beside SKILL.md. A hand-written companion (no marker) is kept unless
        // the user confirmed Replace, and a newer one (a teammate's) is never
        // replaced. Without dbt a SYNC.md ERD Studio wrote is removed.
        for (const [name, generate] of skillCompanions(dbt)) {
          const companionPath = path.join(dir, name);
          const state = fileState(companionPath);
          if ((state === 'unmanaged' && (keepPrimary || options.replaceUnmanagedCompanions !== true)) || state === 'newer') continue;
          fs.writeFileSync(companionPath, applySemanticDir(generate(dbt), this.semanticDir), 'utf-8');
          filesWritten.push(rel(companionPath));
        }
        if (!dbt) { filesRemoved.push(...this.removeFiles(workspaceRoot, this.dbtLeftovers(workspaceRoot, skillTarget).schema)); }

        if (skillTarget === 'claude') {
          // enforce-skill.sh — PreToolUse hook that blocks first .erd-studio edit
          // per session so Claude loads the /erd-studio skill before making changes.
          // Claude Code's own; the other assistants' hooks are below (assistantHooks.ts).
          const hookPath = path.join(dir, 'enforce-skill.sh');
          fs.writeFileSync(hookPath, applySemanticDir(generateEnforceSkillHook(), this.semanticDir), { mode: 0o755 });
          filesWritten.push(rel(hookPath));

          // Merge hook config into .claude/settings.local.json (local only, never committed)
          try {
            if (this.mergeHookConfig(workspaceRoot)) { filesWritten.push(CLAUDE_SETTINGS); }
          } catch {
            // Best-effort — don't fail install if settings merge fails
          }
        }

        // The other assistants' pre-edit hooks (assistantHooks.ts): the
        // tools asked for that read this folder, plus any already registered.
        const wanted = (options.hookAssistants ?? []).filter(isHookedAssistant)
          .filter((id) => HOOK_READERS[skillTarget].includes(id));
        filesWritten.push(...this.installAssistantHooks(workspaceRoot, wanted));

        // /erd-studio-setup — the onboarding skill, a companion of this target.
        // Checked before writing so the ignore step below knows whether
        // this is the directory's first appearance (upgraders included).
        setupDirExisted = fs.existsSync(path.join(workspaceRoot, paths.setupDir));
        this.writeSetupSkill(workspaceRoot, skillTarget, options.replaceUnmanagedSetupSkill === true, dbt, filesRemoved, filesWritten);
      }

      // Add to .gitignore on first install only — subsequent updates and
      // version bumps skip this so the user can remove the entry if they
      // want the harness files tracked in version control. The `.agents/`
      // target has no pattern and is never ignored (Gemini CLI cannot read
      // an ignored file — see its HARNESS_TARGETS entry).
      if (!alreadyExisted && target.gitignorePattern) {
        try {
          if (this.addToGitignore(workspaceRoot, target.gitignorePattern)) { filesWritten.push('.gitignore'); }
        } catch {
          // Best-effort — don't fail the install if .gitignore is unwritable
        }
      }

      // The setup skill follows the user's existing choice for the schema
      // skill in the same folder: it is ignored only while that directory is.
      // Keyed on the setup directory's first appearance rather than the
      // primary file's, so users upgrading from v17 get the line too.
      if (skillTarget && !setupDirExisted && target.gitignorePattern
        && gitignoreLists(workspaceRoot, target.gitignorePattern)) {
        try {
          if (this.addToGitignore(workspaceRoot, skillTargetPaths(skillTarget).setupIgnore)
            && !filesWritten.includes('.gitignore')) {
            filesWritten.push('.gitignore');
          }
        } catch {
          // Best-effort — don't fail the install if .gitignore is unwritable
        }
      }

      return {
        target,
        success: true,
        filePath,
        alreadyExisted,
        filesWritten,
        filesRemoved,
      };
    } catch (err) {
      const errno = errnoOf(err);
      const failedAt = errPath(err);
      return {
        target,
        success: false,
        filePath,
        alreadyExisted,
        error: err instanceof Error ? err.message : String(err),
        ...(errno ? { errno } : {}),
        ...(failedAt ? { failedPath: failedAt } : {}),
        partial: filesWritten.length > 0 || filesRemoved.length > 0,
      };
    }
  }

  /**
   * The files Codex's `AGENTS.md` region points at (`CODEX_REFS`):
   * `.agents/skills/erd-studio/DBML.md` and `LEGACY.md`, byte for byte the
   * Agent Skills target's copies, so a Codex-only install is never left
   * without the format rules. A hand-written one (no marker) is kept unless
   * the user confirmed Replace (`replaceUnmanaged`), and a newer one (a
   * teammate's) is never replaced. `repairOnly` writes only a missing or
   * outdated one (one written for the other kind of root counts as
   * outdated). Returns the workspace-relative paths written, each also pushed
   * onto `written` as it lands (so a failure part-way still counts it).
   */
  private writeCodexCompanions(
    workspaceRoot: string,
    options: { repairOnly: boolean; replaceUnmanaged: boolean; dbt: boolean },
    written: string[] = [],
  ): string[] {
    for (const [relativePath, generate] of CODEX_COMPANIONS) {
      const filePath = path.join(workspaceRoot, ...relativePath.split('/'));
      const state = fileState(filePath, options.dbt);
      if (state === 'newer' || (state === 'unmanaged' && !options.replaceUnmanaged)) continue;
      if (options.repairOnly && state !== 'missing' && state !== 'outdated') continue;
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, applySemanticDir(generate(options.dbt), this.semanticDir), 'utf-8');
      written.push(relativePath);
    }
    return written;
  }

  /**
   * Write the `/erd-studio-setup` skill into one target's folder.
   * `applySemanticDir` rewrites data-directory references but leaves the
   * `~/.erd-studio-cli` launcher path alone (its `(?![\w-])` lookahead); the
   * version marker is appended to SKILL.md only, and SKILL.md's frontmatter
   * is cut to the portable fields for `.agents/` (`skillForTarget`). An
   * existing SKILL.md with no marker is the user's: unless `replaceUnmanaged`
   * is set, none of the skill's files are touched. Without dbt (`dbt`
   * false) the dbt-only references are not written, and a copy of one (or
   * of a renamed one under its dbt name) whose text ERD Studio shipped is
   * removed, its path pushed onto `removed`; any other file there is left
   * alone. Each path written is pushed onto `written` as it lands, so a
   * failure part-way still counts it.
   */
  private writeSetupSkill(
    workspaceRoot: string,
    target: SkillHarnessTarget,
    replaceUnmanaged: boolean,
    dbt: boolean,
    removed: string[],
    written: string[],
  ): void {
    const paths = skillTargetPaths(target, dbt);
    const state = fileState(path.join(workspaceRoot, paths.setupSkill));
    if ((!replaceUnmanaged && state === 'unmanaged') || state === 'newer') {
      return;
    }
    for (const [relativePath, content] of this.setupSkillFiles(target, { dbt })) {
      const filePath = path.join(workspaceRoot, ...paths.setupDir.split('/'), ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, 'utf-8');
      written.push(`${paths.setupDir}/${relativePath}`);
    }
    if (!dbt) { removed.push(...this.removeFiles(workspaceRoot, this.dbtLeftovers(workspaceRoot, target).setup)); }
  }

  /**
   * Logical first: the dbt-only files an earlier install left in one skill
   * folder of a root without `dbt_project.yml` — every v41 or older install
   * wrote them into any folder, and so does one made while the folder held
   * `dbt_project.yml`. Workspace-relative paths, only of files ERD Studio wrote:
   * - `schema`: a dbt-only companion (SYNC.md) carrying a marker that is not
   *   newer (a hand-written one, or a teammate's newer one, is not listed);
   * - `setup`: a setup reference at a dbt-scope path (`DBT_SCOPE_SETUP_PATHS`)
   *   whose text is one ERD Studio shipped (`isShippedSetupReference()`) —
   *   these carry no marker, so a file the user wrote or edited is never listed.
   * The caller decides whether the folder is dbt-free.
   */
  private dbtLeftovers(workspaceRoot: string, target: SkillHarnessTarget): { schema: string[]; setup: string[] } {
    const paths = skillTargetPaths(target);
    const schemaDir = path.posix.dirname(paths.schemaSkill);
    const schema = [...DBT_ONLY_COMPANIONS]
      .map((name) => `${schemaDir}/${name}`)
      .filter((p) => {
        const state = fileState(path.join(workspaceRoot, ...p.split('/')));
        return state === 'current' || state === 'outdated';
      });
    const setup = DBT_SCOPE_SETUP_PATHS.filter((relativePath) => {
      let content: string;
      try {
        content = fs.readFileSync(path.join(workspaceRoot, ...paths.setupDir.split('/'), ...relativePath.split('/')), 'utf-8');
      } catch {
        return false;
      }
      return this.isShippedReference(relativePath, content);
    }).map((relativePath) => `${paths.setupDir}/${relativePath}`);
    return { schema, setup };
  }

  /**
   * Whether a setup reference's text is one ERD Studio shipped, as installed
   * for this service's data folder (`applySemanticDir()` undone, and checked
   * to give the same text back when redone).
   */
  private isShippedReference(relativePath: string, content: string): boolean {
    if (isShippedSetupReference(relativePath, content)) { return true; }
    const dir = this.semanticDir.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (!dir || dir === DEFAULT_SEMANTIC_DIR || !content.includes(dir)) { return false; }
    const restored = content.split(dir).join(DEFAULT_SEMANTIC_DIR);
    return applySemanticDir(restored, this.semanticDir) === content && isShippedSetupReference(relativePath, restored);
  }

  /** Delete each workspace-relative file; returns the ones removed. */
  private removeFiles(workspaceRoot: string, relativePaths: readonly string[]): string[] {
    const removed: string[] = [];
    for (const p of relativePaths) {
      try {
        fs.unlinkSync(path.join(workspaceRoot, ...p.split('/')));
        removed.push(p);
      } catch {
        // Best-effort — a file that cannot be removed stays, and still reads as outdated.
      }
    }
    return removed;
  }

  /**
   * The setup skill's files exactly as `install()` writes them for `target`:
   * `[path relative to the skill directory, content]`. Exposed for tests and
   * for anything that needs to show the installed text without writing it.
   * `dbt` (default true): whether the root holds `dbt_project.yml`; without
   * it the dbt-only references are left out and the rest is scoped.
   */
  setupSkillFiles(target: SkillHarnessTarget, options: { dbt?: boolean } = {}): Array<[string, string]> {
    const dbt = options.dbt ?? true;
    return setupSkillAssets(dbt).map((asset) => {
      let content = applySemanticDir(asset.content, this.semanticDir);
      if (asset.relativePath === 'SKILL.md') { content = skillForTarget(content, target); }
      if (asset.versioned) {
        content = content.replace(/\s*$/, '') + '\n\n' + versionFooter(dbt) + '\n';
      }
      return [asset.relativePath, content];
    });
  }

  /**
   * The schema skill's files exactly as `install()` writes them for a skill
   * target: `[file name, content]` for `SKILL.md`, `SYNC.md`, `DBML.md` and
   * `LEGACY.md`. Exposed for tests and for anything that needs the installed
   * text without writing it. `dbt` (default true): whether the root holds
   * `dbt_project.yml`; without it there is no `SYNC.md`.
   */
  schemaSkillFiles(options: { dbt?: boolean } = {}): Array<[string, string]> {
    const dbt = options.dbt ?? true;
    return [
      ['SKILL.md', this.generateContent('claude', { dbt })],
      ...skillCompanions(dbt).map(([name, generate]): [string, string] => [name, applySemanticDir(generate(dbt), this.semanticDir)]),
    ];
  }

  /**
   * Add a pattern to the workspace .gitignore if not already present.
   * Only called on first install — subsequent updates skip this so users
   * who remove the entry don't have it re-added. Returns whether the file
   * was changed.
   */
  private addToGitignore(workspaceRoot: string, pattern: string): boolean {
    const gitignorePath = path.join(workspaceRoot, '.gitignore');
    let content = '';
    if (fs.existsSync(gitignorePath)) {
      content = fs.readFileSync(gitignorePath, 'utf-8');
      // Check if the pattern is already present (exact line match)
      const lines = content.split('\n').map(l => l.trim());
      if (lines.includes(pattern)) { return false; }
    }

    const section = '\n# ERD Studio AI coding harness (auto-generated, safe to remove)\n' + pattern + '\n';

    // If there's already an ERD Studio section, append the pattern there
    const sectionHeader = '# ERD Studio AI coding harness';
    if (content.includes(sectionHeader)) {
      // Find the section and append the pattern after the last ERD Studio entry
      const lines = content.split('\n');
      let insertIndex = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(sectionHeader)) {
          // Walk forward past the header and any existing patterns
          insertIndex = i + 1;
          while (insertIndex < lines.length && lines[insertIndex].trim() !== '' && !lines[insertIndex].startsWith('#')) {
            insertIndex++;
          }
          break;
        }
      }
      if (insertIndex >= 0) {
        lines.splice(insertIndex, 0, pattern);
        fs.writeFileSync(gitignorePath, lines.join('\n'), 'utf-8');
        return true;
      }
    }

    // No existing section — append a new one
    const needsLeadingNewline = content.length > 0 && !content.endsWith('\n');
    fs.appendFileSync(gitignorePath, (needsLeadingNewline ? '\n' : '') + section, 'utf-8');
    return true;
  }

  /**
   * Check which harness configs already exist in the workspace.
   */
  detectExisting(workspaceRoot: string): Map<HarnessTarget['id'], boolean> {
    const result = new Map<HarnessTarget['id'], boolean>();
    for (const target of HARNESS_TARGETS) {
      const filePath = path.join(workspaceRoot, target.relativePath);
      result.set(target.id, fs.existsSync(filePath));
    }
    return result;
  }

  /**
   * Detect installed harness files whose embedded version differs from the
   * current HARNESS_VERSION.  Returns only targets that exist, carry a
   * version marker (i.e. were written by this extension) AND are stale.
   *
   * Files with NO marker are treated as unmanaged — a hand-written
   * `.gemini/styleguide.md` or AGENTS.md is the user's, not ours — and are
   * never reported (so they are never offered for overwrite at activation).
   */
  detectStale(workspaceRoot: string): HarnessTarget[] {
    const dbt = hasDbtProjectFile(workspaceRoot);
    const stale: HarnessTarget[] = [];
    for (const target of HARNESS_TARGETS) {
      const filePath = path.join(workspaceRoot, target.relativePath);
      if (!fs.existsSync(filePath)) { continue; }

      let content: string;
      try {
        content = fs.readFileSync(filePath, 'utf-8');
      } catch {
        continue;
      }

      // For Codex, only consider it an ERD Studio harness if our section exists
      const region = target.id === 'codex' ? findCodexRegion(content) : null;
      if (target.id === 'codex' && region === null) {
        continue;
      }
      const ours = region ? content.slice(region.start, region.end) : content;

      const version = extractHarnessVersion(content);
      if (version === null) {
        // Unmanaged file — leave it alone.
        continue;
      }
      // Only an older marker is stale: a newer one is a teammate's, never replaced.
      // A current one written for the other kind of root (dbt_project.yml added or removed since) is stale too.
      if (stateOfVersion(version) === 'outdated' || (version === HARNESS_VERSION && !scopeMatches(ours, dbt))) {
        stale.push(target);
      } else if (version === HARNESS_VERSION && isSkillTarget(target.id) && this.skillCompanionsStale(workspaceRoot, target.id, dbt)) {
        stale.push(target);
      } else if (version === HARNESS_VERSION && target.id === 'codex' && this.codexCompanionsStale(workspaceRoot, dbt)) {
        stale.push(target);
      }
    }
    return stale;
  }

  /**
   * Per-file staleness of a managed skill install's companions. A companion
   * (SYNC.md, DBML.md, LEGACY.md) missing or carrying an older marker is
   * stale, so a partial install gets repaired. The setup skill is stale only
   * when it carries an older marker: a *missing* one is reported by
   * `harnessStatus()` instead (the v18 "Update All" writes it anyway), an
   * unmarked one is the user's, and a newer one a teammate's.
   */
  private skillCompanionsStale(workspaceRoot: string, target: SkillHarnessTarget, dbt: boolean): boolean {
    const paths = skillTargetPaths(target, dbt);
    for (const companion of paths.companions) {
      const state = fileState(path.join(workspaceRoot, companion), dbt);
      if (state === 'missing' || state === 'outdated') { return true; }
    }
    const setupSkill = fileState(path.join(workspaceRoot, paths.setupSkill), dbt);
    if (setupSkill === 'outdated') { return true; }
    // Without dbt, a dbt-only file an earlier install left behind is stale too, so the refresh removes it.
    if (dbt) { return false; }
    const leftovers = this.dbtLeftovers(workspaceRoot, target);
    return leftovers.schema.length > 0 || (setupSkill === 'current' && leftovers.setup.length > 0);
  }

  /** A Codex companion (`CODEX_COMPANIONS`) missing or carrying an older marker (or the other root kind's scope). */
  private codexCompanionsStale(workspaceRoot: string, dbt: boolean): boolean {
    return codexManagedFiles().some((p) => {
      const state = fileState(path.join(workspaceRoot, ...p.split('/')), dbt);
      return state === 'missing' || state === 'outdated';
    });
  }

  /**
   * Schema skill (folding in its companions — SYNC.md only in a dbt
   * project) and setup skill state for one skill folder.
   */
  private skillFolderStatus(workspaceRoot: string, target: SkillHarnessTarget, dbt: boolean): { schemaSkill: FileState; setupSkill: FileState } {
    const paths = skillTargetPaths(target, dbt);
    let schemaSkill = fileState(path.join(workspaceRoot, paths.schemaSkill), dbt);
    let setupSkill = fileState(path.join(workspaceRoot, paths.setupSkill), dbt);
    // Without dbt, a dbt-only file an earlier install left behind (dbtLeftovers()) makes its skill outdated, so the refresh removes it.
    const leftovers = dbt ? { schema: [], setup: [] } : this.dbtLeftovers(workspaceRoot, target);
    if (schemaSkill === 'current') {
      const companions = paths.companions.map((c) => fileState(path.join(workspaceRoot, c), dbt));
      if (companions.some((c) => c === 'missing' || c === 'outdated') || leftovers.schema.length > 0) { schemaSkill = 'outdated'; }
    }
    if (setupSkill === 'current' && leftovers.setup.length > 0) { setupSkill = 'outdated'; }
    return { schemaSkill, setupSkill };
  }

  /**
   * Per-file state of every harness target, for the Welcome panel and the
   * CLI's `doctor`. Each skill folder's `schemaSkill` folds in SYNC.md: a
   * current SKILL.md whose SYNC.md is missing or outdated reads as
   * `outdated`. Codex is `missing` while AGENTS.md has no ERD Studio region
   * (appending one is always safe there), so it is never `unmanaged`.
   */
  harnessStatus(workspaceRoot: string): HarnessStatus {
    const dbt = hasDbtProjectFile(workspaceRoot);
    let codex: FileState = 'missing';
    try {
      const agents = fs.readFileSync(path.join(workspaceRoot, 'AGENTS.md'), 'utf-8');
      const region = findCodexRegion(agents);
      if (region !== null) {
        const ours = agents.slice(region.start, region.end);
        const version = extractHarnessVersion(ours);
        codex = version === null ? 'outdated' : stateOfVersion(version);
        // Written for the other kind of root (dbt_project.yml added or removed since): outdated.
        if (codex === 'current' && !scopeMatches(ours, dbt)) codex = 'outdated';
        // A current region whose companions are missing or older reads as outdated, as a skill folder's does.
        if (codex === 'current' && this.codexCompanionsStale(workspaceRoot, dbt)) codex = 'outdated';
      }
    } catch {
      // No AGENTS.md (or unreadable) — nothing of ours there.
    }

    const targetPath = (id: HarnessTarget['id']) =>
      path.join(workspaceRoot, HARNESS_TARGETS.find((t) => t.id === id)!.relativePath);

    return {
      claude: {
        ...this.skillFolderStatus(workspaceRoot, 'claude', dbt),
        hookRegistered: fs.existsSync(path.join(workspaceRoot, CLAUDE_HOOK_SCRIPT))
          && this.isHookRegistered(workspaceRoot),
      },
      agents: this.skillFolderStatus(workspaceRoot, 'agents', dbt),
      hooks: {
        copilot: this.isAssistantHookInstalled(workspaceRoot, 'copilot'),
        codex: this.isAssistantHookInstalled(workspaceRoot, 'codex'),
        gemini: this.isAssistantHookInstalled(workspaceRoot, 'gemini'),
      },
      copilot: fileState(targetPath('copilot'), dbt),
      gemini: fileState(targetPath('gemini'), dbt),
      codex,
    };
  }

  /**
   * One-click install for the Welcome panel. `assistants` (the detected AI
   * assistants) picks the skill folders via `recommendedSkillTargets()`:
   * `.claude/skills/` for Claude Code, `.agents/skills/` for any other, both
   * when none is detected (or `assistants` is omitted). Each folder gets its
   * schema skill, its companions (SYNC.md only in a dbt project) and setup
   * skill; the Claude one also gets the hook and settings merge.
   *
   * Writes nothing and returns `needs-confirmation` when any selected
   * SKILL.md exists without a marker and neither `replaceUnmanaged` nor
   * `keepUnmanaged` is set; returns `unchanged` when every selected folder is
   * current (and, for Claude, the hook is registered). `keepUnmanaged`
   * ("Keep mine") installs everything that is not hand-written and leaves
   * each hand-written SKILL.md exactly as it is.
   */
  installRecommended(
    workspaceRoot: string,
    options: { replaceUnmanaged: boolean; keepUnmanaged?: boolean; assistants?: readonly AiAssistantId[] },
  ): RecommendedInstallResult {
    const targets = recommendedSkillTargets(options.assistants ?? []);
    let status: HarnessStatus;
    try {
      status = this.harnessStatus(workspaceRoot);
    } catch (err) {
      return { status: 'failed', unmanaged: [], filesWritten: [], targets, error: err instanceof Error ? err.message : String(err) };
    }

    const dbt = hasDbtProjectFile(workspaceRoot);
    const unmanaged: string[] = [];
    for (const t of targets) {
      const paths = skillTargetPaths(t, dbt);
      if (status[t].schemaSkill === 'unmanaged') { unmanaged.push(paths.schemaSkill); }
      if (status[t].setupSkill === 'unmanaged') { unmanaged.push(paths.setupSkill); }
      // A hand-written SYNC.md / DBML.md / LEGACY.md is the user's too: asked about, never silently replaced.
      for (const companion of paths.companions) {
        if (fileState(path.join(workspaceRoot, companion)) === 'unmanaged') { unmanaged.push(companion); }
      }
    }
    const keep = options.keepUnmanaged === true && !options.replaceUnmanaged;
    if (unmanaged.length > 0 && !options.replaceUnmanaged && !keep) {
      return { status: 'needs-confirmation', unmanaged, filesWritten: [], targets };
    }

    // A newer file (a teammate on a later ERD Studio) is never replaced, so it counts as up to date.
    const fine = (state: FileState): boolean => state === 'current' || state === 'newer';
    // A hand-written companion the user chose to replace is not up to date either.
    const replacing = (t: SkillHarnessTarget): boolean => options.replaceUnmanaged
      && skillTargetPaths(t, dbt).companions.some((c) => unmanaged.includes(c));
    const upToDate = (t: SkillHarnessTarget) => fine(status[t].schemaSkill) && fine(status[t].setupSkill)
      && (t !== 'claude' || status.claude.hookRegistered) && !replacing(t);
    // The other assistants' pre-edit hooks, for the tools that read a folder being installed.
    const hookAssistants = recommendedHookAssistants(options.assistants ?? [])
      .filter((id) => targets.some((t) => HOOK_READERS[t].includes(id)));
    // A hook left out on purpose (a commented or unreadable config, a script
    // of the user's own) counts as in place: it is reported, not retried as
    // an "update" on every run.
    const skippedHooks: SkippedAssistantHook[] = hookAssistants
      .filter((id) => !status.hooks[id])
      .map((id) => ({ id, reason: this.assistantHookSkipReason(workspaceRoot, id) }))
      .filter((s): s is SkippedAssistantHook => s.reason !== null);
    const hooksInPlace = hookAssistants.every((id) => status.hooks[id] || skippedHooks.some((s) => s.id === id));
    const skipped = skippedHooks.length > 0 ? { skippedHooks } : {};
    if (targets.every(upToDate) && hooksInPlace) {
      return { status: 'unchanged', unmanaged: [], filesWritten: [], targets, ...skipped };
    }

    const filesWritten: string[] = [];
    const installedTargets: SkillHarnessTarget[] = [];
    for (const t of targets) {
      if (upToDate(t)) { continue; }
      const target = HARNESS_TARGETS.find((h) => h.id === t)!;
      const result = this.install(workspaceRoot, target, true, {
        replaceUnmanagedSetupSkill: options.replaceUnmanaged,
        replaceUnmanagedCompanions: options.replaceUnmanaged,
        keepUnmanagedPrimary: keep,
        hookAssistants: hookAssistants.filter((id) => HOOK_READERS[t].includes(id)),
      });
      for (const f of result.filesWritten ?? []) {
        if (!filesWritten.includes(f)) { filesWritten.push(f); }
      }
      if (!result.success) {
        return {
          status: 'failed', unmanaged: [], filesWritten, targets, ...skipped, error: result.error,
          failedTarget: t, ...(result.errno ? { errno: result.errno } : {}),
          ...(result.failedPath ? { failedPath: result.failedPath } : {}),
          partial: result.partial === true,
          installedTargets,
        };
      }
      installedTargets.push(t);
    }
    // Every folder was current but a hook was missing (removed, or a new assistant appeared).
    for (const f of this.installAssistantHooks(workspaceRoot, hookAssistants)) {
      if (!filesWritten.includes(f)) { filesWritten.push(f); }
    }
    return {
      status: targets.every((t) => status[t].schemaSkill === 'missing') ? 'installed' : 'updated',
      unmanaged: [],
      filesWritten,
      targets,
      ...skipped,
    };
  }

  /** Whether one assistant's hook script exists and its config registers it (`HarnessStatus.hooks`). */
  private isAssistantHookInstalled(workspaceRoot: string, id: HookedAssistantId): boolean {
    const spec = ASSISTANT_HOOKS[id];
    if (!fs.existsSync(path.join(workspaceRoot, ...spec.script.split('/')))) { return false; }
    try {
      return isAssistantHookRegistered(id, fs.readFileSync(path.join(workspaceRoot, ...spec.config.split('/')), 'utf-8'));
    } catch {
      return false;
    }
  }

  /**
   * Why one assistant's hook is left out on purpose, or `null` when it can
   * be written: a script at its path with no ERD Studio marker (the user's
   * own) or a newer one, or a config that is not plain JSON of the shape
   * the tool documents. Reads only; `installAssistantHooks` and
   * `installRecommended` share it, so a skip is never retried as an update.
   */
  private assistantHookSkipReason(workspaceRoot: string, id: HookedAssistantId): SkippedAssistantHook['reason'] | null {
    const spec = ASSISTANT_HOOKS[id];
    const abs = (rel: string) => path.join(workspaceRoot, ...rel.split('/'));
    const scriptState = fileState(abs(spec.script));
    if (scriptState === 'unmanaged') { return 'own-script'; }
    if (scriptState === 'newer') { return 'newer-script'; }
    let configText: string | null = null;
    try { configText = fs.readFileSync(abs(spec.config), 'utf-8'); } catch { configText = null; }
    const merge = mergeAssistantHookConfig(id, configText);
    return merge.status === 'unusable' ? merge.problem : null;
  }

  /**
   * Write and register the pre-edit hook (`assistantHooks.ts`) for `wanted`
   * plus every assistant whose hook is already registered (so an update
   * keeps it current, and never adds a tool's config on its own). For each:
   * the script is written unless one is there without ERD Studio's marker
   * (the user's own — then that tool is skipped entirely) or with a newer
   * one; the entry is merged into the tool's config, keeping every other
   * key and hook, and a config that is not plain JSON of the documented
   * shape is left alone (`assistantHookSkipReason`). A config
   * ERD Studio creates for Copilot or Codex is added to `.gitignore` with its
   * script; Gemini CLI's shared settings file never is. Best effort: a
   * failure here never fails the install. Returns the paths written.
   */
  private installAssistantHooks(workspaceRoot: string, wanted: readonly HookedAssistantId[]): string[] {
    const written: string[] = [];
    const abs = (rel: string) => path.join(workspaceRoot, ...rel.split('/'));
    for (const id of HOOKED_ASSISTANTS) {
      const spec = ASSISTANT_HOOKS[id];
      let configText: string | null = null;
      try {
        configText = fs.readFileSync(abs(spec.config), 'utf-8');
      } catch {
        configText = null;
      }
      const registered = configText !== null && isAssistantHookRegistered(id, configText);
      if (!wanted.includes(id) && !registered) { continue; }
      try {
        if (this.assistantHookSkipReason(workspaceRoot, id) !== null) { continue; }
        const script = applySemanticDir(generateAssistantHookScript(id, HARNESS_VERSION), this.semanticDir);
        let current: string | null = null;
        try { current = fs.readFileSync(abs(spec.script), 'utf-8'); } catch { current = null; }
        const merge = mergeAssistantHookConfig(id, configText);
        if (merge.status === 'unusable') { continue; }
        if (current !== script) {
          fs.mkdirSync(path.dirname(abs(spec.script)), { recursive: true });
          fs.writeFileSync(abs(spec.script), script, { encoding: 'utf-8', mode: 0o755 });
          fs.chmodSync(abs(spec.script), 0o755);
          written.push(spec.script);
        }
        if (merge.status === 'written') {
          fs.mkdirSync(path.dirname(abs(spec.config)), { recursive: true });
          fs.writeFileSync(abs(spec.config), merge.text, 'utf-8');
          written.push(spec.config);
        }
        // Kept out of Git only when ERD Studio created the config; the script follows the config.
        if (spec.ignoreConfig && configText === null && this.addToGitignore(workspaceRoot, spec.config)
          && !written.includes('.gitignore')) {
          written.push('.gitignore');
        }
        if (spec.ignoreConfig && gitignoreLists(workspaceRoot, spec.config)
          && this.addToGitignore(workspaceRoot, spec.script) && !written.includes('.gitignore')) {
          written.push('.gitignore');
        }
      } catch {
        // Best effort — a hook is a guard, never a reason to fail the install.
      }
    }
    return written;
  }

  /** Whether `.claude/settings.local.json` registers the `enforce-skill.sh` PreToolUse hook. */
  private isHookRegistered(workspaceRoot: string): boolean {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(workspaceRoot, CLAUDE_SETTINGS), 'utf-8'));
      const preToolUse: unknown = settings?.hooks?.PreToolUse;
      if (!Array.isArray(preToolUse)) { return false; }
      return preToolUse.some((entry: { hooks?: Array<{ command?: unknown }> } | null) =>
        Array.isArray(entry?.hooks) && entry.hooks.some((h) =>
          typeof h?.command === 'string' && h.command.includes('enforce-skill.sh')));
    } catch {
      return false;
    }
  }

  /**
   * Merge the PreToolUse hook config into .claude/settings.local.json.
   * Creates the file if it doesn't exist; adds the hook entry if missing.
   * Uses settings.local.json (not settings.json) so it stays local and never committed.
   * Returns whether the file was written.
   */
  private mergeHookConfig(workspaceRoot: string): boolean {
    const settingsPath = path.join(workspaceRoot, '.claude', 'settings.local.json');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let settings: Record<string, any> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      } catch {
        // Malformed JSON — bail out rather than overwriting the user's file
        return false;
      }
    }

    const hookEntry = {
      matcher: 'Edit|Write',
      hooks: [
        {
          type: 'command',
          command: HOOK_COMMAND,
          timeout: 5,
        },
      ],
    };

    // Ensure hooks.PreToolUse array exists
    if (!settings.hooks) { settings.hooks = {}; }
    if (!Array.isArray(settings.hooks.PreToolUse)) { settings.hooks.PreToolUse = []; }

    // Check if our hook is already registered (detect current and legacy script names)
    const preToolUse = settings.hooks.PreToolUse as Array<Record<string, unknown>>;
    const isErdStudioHook = (h: Record<string, unknown>) =>
      typeof h.command === 'string' &&
      (h.command.includes('enforce-skill.sh') || h.command.includes('check-skill.sh'));

    const alreadyRegistered = preToolUse.some((entry) => {
      const hooks = entry.hooks as Array<Record<string, unknown>> | undefined;
      return hooks?.some(isErdStudioHook);
    });

    if (alreadyRegistered) {
      // Replace an outdated ERD Studio entry — the legacy check-skill.sh, or an
      // enforce-skill.sh command without the $CLAUDE_PROJECT_DIR guard — with
      // the current one. An entry already carrying HOOK_COMMAND is left alone.
      const isOutdated = (h: Record<string, unknown>) => isErdStudioHook(h) && h.command !== HOOK_COMMAND;
      const hasOutdated = preToolUse.some((entry) => {
        const hooks = entry.hooks as Array<Record<string, unknown>> | undefined;
        return hooks?.some(isOutdated);
      });
      if (!hasOutdated) { return false; } // Current version already registered

      // Remove every ERD Studio hook (keeping any other hook that shares its
      // entry), drop entries left empty, then register the current one once.
      settings.hooks.PreToolUse = preToolUse
        .map((entry) => {
          const hooks = entry.hooks as Array<Record<string, unknown>> | undefined;
          if (!Array.isArray(hooks) || !hooks.some(isErdStudioHook)) { return entry; }
          const rest = hooks.filter((h) => !isErdStudioHook(h));
          return rest.length > 0 ? { ...entry, hooks: rest } : null;
        })
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      (settings.hooks.PreToolUse as Array<Record<string, unknown>>).push(hookEntry);
    } else {
      preToolUse.push(hookEntry);
    }

    const dir = path.dirname(settingsPath);
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
    return true;
  }
}

/**
 * The path a Node `fs` error names (`err.path`), when it names one, moved up
 * to the first part that does not exist: a recursive `mkdir` names the whole
 * path it was asked to make, so its parent is the folder that refused it.
 */
function errPath(err: unknown): string | undefined {
  const p = err && typeof err === 'object' && 'path' in err ? (err as { path: unknown }).path : undefined;
  if (typeof p !== 'string' || p.length === 0) return undefined;
  let at = p;
  while (!fs.existsSync(path.dirname(at)) && path.dirname(at) !== at) at = path.dirname(at);
  return at;
}

/** A Node error's `code` (`EACCES`, `ENOSPC`, …), when it has a short upper-case one. */
function errnoOf(err: unknown): string | undefined {
  const code = err && typeof err === 'object' && 'code' in err ? (err as { code: unknown }).code : undefined;
  return typeof code === 'string' && /^E[A-Z0-9]{2,15}$/.test(code) ? code : undefined;
}
