# ERD Studio 2.0: native DBML storage (implementation spec)

Branch `feat/native-dbml-storage` (from `origin/develop` at cf0113b). This is the plan every stage works from. It names the decisions (§0) and the format, which is normative (§2). The stages are in §10. Read the root `CLAUDE.md`, `packages/CLAUDE.md` and the `docs/dev/*.md` it points at before you start a stage. Where this spec and those files disagree about **storage**, this spec wins, and stage S9 rewrites those files to match it. On anything else, those files win.

> **Revised 2026-10-29/30 for the layer-first tree** (decisions D28–D33). §0, §2.1–§2.6, §3.3–§3.5, §4.4–§4.6, §5 and §9 are rewritten to it, and §10 ends with its stage list. §6–§8, the first build's stages and the appendices are kept as history: where they name `tables/[<folder>/]`, `_relationships.dbml`, `<layer>/<name>.dbml` diagrams or `.dbdiagram` files, they describe the 1.9 pre-release tree, which 2.0 no longer reads (D33).

The words *must*, *never* and *always* are normative. "Diagram" and "subject area" mean the same thing. "Table" and "model" mean the same thing (`SemanticTable`). Paths are relative to the semantic dir (`erdStudio.semanticDir`, default `.erd-studio`) unless they start with `src/`, `packages/`, `test/`, `docs/` or `mcp-server/`.

Parser facts verified for this spec, all under `@dbml/parse` 9.1.1, 10.3.1 and 11.0.0 unless a version is named:

- Duplicate Ref names are accepted, and quoted Ref names with spaces are accepted (`Ref "ship date": …`).
- A quoted Note name holding a UUID is accepted, and so is an empty Note body `''`.
- A Project with `erd_*` keys and `database_type` is accepted, and every value reads back as a string. A quoted Project name with `\"` is accepted.
- `use` paths with and without `.dbml` both resolve.
- Two `use` lines of the same file in one diagram are accepted.
- A diagram that imports two relationships files that both `use` the same tables is accepted.
- The same Ref in two imported files fails the importer with `[5001] References with same endpoints exist`.
- A wrong-case table name in a Ref fails with `[4000]`. So does an inline `[ref: > other.col]` in a table file without `use`.
- **10.3.1 silently drops the tables of an imported file whose path contains a space** (9.1.1 and 11.0.0 keep them), and reports no error while doing it (`tables: []`, zero diagnostics). ERD Studio runs the pinned 11.0.0, which is not affected; §4.1 and §4.3 still compile under a fixed virtual path, never the real one, so reads do not depend on where the project lives and the tests that feed 10.3.1 (the `dbml-parse-v10` alias) see the same thing.
- Replacing every `use` declaration's span with spaces (offsets kept) makes a diagram compile on its own, and `rawDb` then gives the Project (name, Note, custom keys) and the Notes (name, content, `metadata.linked_table`). **11.0.0 gives Table, column and Note custom values as `{value, type, token}`** (`type` is `'string'`, `'number'`, `'bool'` or `'color'`); 9.1.1 and 10.3.1 give a plain string. **Project custom keys are plain strings in all three**, 11.0.0 included. A Note's colour is not in `rawDb.notes[i].headerColor`; read it as `color` (a plain string in all three; the import already does, `dbmlImportParse.ts`) or from the attribute list.
- **`filepath` objects differ**: a token's or diagnostic's `filepath` serialises as `{path}` in 9.1.1 and 10.3.1 and as `{root, segments}` in 11.0.0. `Filepath#absolute` returns the absolute path string in all three, so code reads a file path only through `.absolute`, never through `.path` or the JSON shape. `Filepath.from`, `MemoryProjectLayout`, `Compiler`, `DEFAULT_ENTRY` (`/main.dbml`) and `DBMLDiagnosticsProvider` are exported by all three with the same use.
- In all three (same kinds, fields and offsets, verified), a `use` declaration is an AST node `kind: '<use-declaration>'` in `ast.body`, with `importPath.value`, `specifiers.kind` (`<wildcard>` or a list) and `start`/`end`/`fullStart`/`fullEnd`. Every other top-level construct is an `<element-declaration>` with `type.value` (`Table`, `Ref`, `Project`, `Note`, …), `name`, `attributeList`, `body` and offsets.
- **`fullStart` includes the comment lines above a node** (its leading trivia). For the first element of a file it is 0, so it covers the file's header comment. `start` is the first token of the node itself; `fullEnd` includes the trailing same-line comment and the line break. Every "delete a node" rule in this spec therefore cuts from the line start of `start` to `fullEnd`.
- **A leading byte-order mark (U+FEFF) fails `[1000]`** in all three parsers. VS Code keeps the mark out of a document's text but not off disk.
- **`use *` also imports `Enum`s.** Two table files that each declare `Enum status` make every file that `use *`s both fail `[3003] Enum 'status' already exists`. **`use { table x } from '…'` imports only the table** and avoids it (verified in all three parsers, with bare, quoted, keyword and schema-qualified names). A column typed with an Enum the importer did not import still compiles, as a plain type name.
- **Constructs that name tables fail inside a diagram whose `use` lines are blanked**: a `Ref` or `TableGroup` gives `[4000]`. A repeated Note name gives `[3003]` and a second `Project` `[3058]`/`[3060]`. Each makes `rawDb` undefined.
- **Unquoted custom values.** 11.0.0 accepts a number or boolean literal on a Table, column or Note (`natural_key: true`, `natural_key: TRUE`, `scd_type: 2`, `w: 1.50`, `neg: -2`, `e: 1e3`) and reads it as `{value: <number|boolean>, type: 'number'|'bool'}`, so `007` reads as `7`, `1.50` as `1.5` and `1e3` as `1000`; the token spans the whole `key: value` attribute, so the literal's own text is recoverable. 9.1.1 and 10.3.1 reject every one of them and fail the whole file, including every diagram that imports it. **All three** reject an unquoted word or phrase (`role: fact`, `role: conformed-dim`, `grain: one row`) and `null`. **Project** custom keys must be quoted strings in all three (`erd_schema_version: 7` fails). The writer always quotes (§2.2).
- **Error codes for an unquoted value depend on the parser.** 10.3.1 and 11.0.0 share the numbering: `[3025]` column setting, `[3075]` table setting, `[3051]` Note setting, `[3063]` Project custom key (11.0.0's message adds "a number literal, or a boolean literal"). 9.1.1 numbers them `[3025]`, `[3073]`, `[3049]` and `[3061]`, and in 10.3.1 and 11.0.0 `[3073]` means a duplicate TablePartial injection and `[3061]` an invalid Project field. Code-keyed rules (the "quote the value" hint) therefore use the pinned 11.0.0 numbering only.
- **Nullable Ref marks** `a.x >? b.id`, `b.id ?- a.x` and `a.x <>? b.y` parse in all three parsers. The `?` marks the end across from it as possibly null (`>?`: the FK may be null).
- **The 10.3.1 space bug is about any directory in the absolute path**, not only the file name: the same project under `/My Projects/repo` compiles with no errors and `tables: []`.
- **VS Code's `workspace.applyEdit` is all-or-nothing only for text edits.** "A workspace edit with resource creations or deletions aborts the operation … when a single edit fails", and keeps what already ran (`node_modules/@types/vscode/index.d.ts:13313-13315`). §5.3 and §6.2 reconcile after a `false`.

---

## 0. Decisions

| # | Decision | Why (one line) |
|---|---|---|
| D1 | **Superseded by D28 (the layer-first tree) and D29 (`erd_layout`, no `.dbdiagram`); `_relationships` is no longer reserved.** Tables go in `tables/[<folder>/]<name>.dbml` (one Table each, self-contained). Relationships go in `tables/[<folder>/]_relationships.dbml`, one per library folder. Diagrams go in `<layer>/<name>.dbml`, with the layout in `<layer>/<name>.dbdiagram` beside it. `layers.json` and `templates/*.json` stay JSON. Only the name `_relationships` is reserved, and only for new `.dbml` tables (§2.1). | This keeps the `.erd-studio` shape. The relationships file sits inside `tables/`, so it is never mistaken for a layer folder (§2.3), and reserving one name (not every `_` stem) keeps `_x` tables and diagrams that dbt and 1.x allow. |
| D2 | **Superseded in part by D30 and D36: stems compare case-insensitively, names are unique within a schema folder across every layer (D36; D30 made them unique project-wide), but a table is declared qualified, `Table <schema>.<name>`, the schema being its folder.** Table names are **unqualified**: `Table fct_order [schema: 'gold']`. The writer names a new file exactly as the Table. The reader compares the file stem and the declared name **case-insensitively**; the table's identity is the **declared** spelling, and paths always come from the directory listing's real file name (never from the name being looked up). | Library names are unique project-wide, so qualifying adds nothing. A schema edit stays an edit to one file. A case-only rename that `core.ignorecase` does not apply on macOS/Windows must not make a table unreadable on those machines only; `doctor` warns when stem and name differ in case. |
| D3 | **Superseded by D31: a relationship is stored once in any relationships file; a new one is placed by the two-step rule and an existing one is never moved, so nothing is "misplaced".** A relationship belongs to its **foreign-key table** (the canonical `fromModel`, as today), and it is stored as one Ref line in the relationships file of **that table's folder**. The reader canonicalises every Ref and attaches it to its owner **from any relationships file it reads**; a Ref found in another folder's file is "misplaced" (a warning), and the next write that changes the owner's relationships, name or folder moves it home in the same edit. | `planRelationshipWrite` keeps choosing an owner table. Only the codec maps the owner to a file. A `git mv` or a hand-placed Ref must never make a relationship vanish or be written twice (`[5001]`). |
| D4 | **Superseded in part by D32: members are still the table `use` lines by stem, but a member resolves by its `use` path first, and the relationships `use` lines are read: a diagram draws exactly the files it imports.** A diagram's members are its **table `use` lines**, in order: the member is the **stem** of any `use` path whose stem passes `isSafeTableName` and is not `_relationships`. Members are resolved **by name**, in the shared candidate order (§3.4). A diagram's `use` lines for relationships files are output the writer maintains for other DBML tools; they are never read for meaning. | One answer in every host. A missing, dangling or wrongly spelled `use` path degrades to a placeholder or a `doctor` warning, never to a vanished member or a dead diagram. No path in the repo is ever trusted for reads. |
| D5 | DBML diagrams hold **no** Refs. Every relationship edit on a DBML diagram uses `home = 'library'`. | Liam's layout. The library rule "drawn when both ends are in the diagram" (`domain.ts:796`) is unchanged. |
| D6 | Reading is **tolerant and per file**: each table file is parsed on its own (inline `ref:` settings, `use` and `Ref` lines blanked first), each relationships file is read Ref by Ref from the AST, and diagrams are read with every `use`, `Table`, `Ref`, `TableGroup`, `Enum`, `TablePartial`, `Metadata`, repeated `Note` and repeated `Project` span blanked. Display never uses a multi-file `rawDb`. A leading BOM is stripped before parsing. | `rawDb` is all-or-nothing. One deleted table file or one hand-written construct must not blank every diagram and relationship. |
| D7 | Writing is **splicing at parser node offsets**. A no-op write is byte-identical. A file that does not parse is **refused, never regenerated**. A derived block (`use` lines, `meta_json`, the PK form) is touched only when its inputs changed in this edit. A BOM the file had is kept. | The CLAUDE.md in-place rule, carried over to DBML. |
| D8 | `CURRENT_SCHEMA_VERSION` = 7 (the newest version core reads, in any format). New `DBML_SCHEMA_VERSION` = 7 is written as `erd_schema_version: '7'` on a diagram's Project. New `CURRENT_JSON_SCHEMA_VERSION` = 6 is the JSON ceiling, with the **same** refusal text. The in-memory v5 object a DBML diagram is read into carries `schemaVersion: WRITTEN_SCHEMA_VERSION` (5); the DBML version travels **beside** it (`DbmlSubjectAreaReading.schemaVersion`, `ParsedSubjectArea.dbmlSchemaVersion`) and is applied only to the Unified and Display `schemaVersion`. | A JSON file that declares 7 is still refused, exactly as today, and goldens do not churn. `detectSubjectAreaFormat`, `mixesTableNaming` and `validateSubjectAreaDocument` keep seeing a plain v5 document at every call site (`SemanticEditorProvider.ts:1860`, `:2633`, `:3011`, `:5303`, `domainService`, `diff.ts`, `doctor.ts`, `moveRelationshipsToLibrary.ts`) instead of a `hybrid` one. |
| D9 | One storage detector, `detectProjectStorage(evidence): 'yaml' \| 'dbml' \| 'mixed'`, sits in core beside `detectProjectNaming`, with its own type. An empty project answers `'dbml'`. **Only library evidence** (table and relationships files, and an existing `logical-models/` folder) decides it; a `.dbml` diagram on its own never turns a YAML project into DBML. `'dbml'` and `'mixed'` write DBML for **new** files, except when `tables/` is a layer. The empty-project default reaches the host's create paths in one stage (S6). | It is the single answer shared by the canvas, commands, the offer, the context keys and `doctor`. Keeping it out of `ProjectNaming` stops existing exhaustive switches from breaking. A stray export in a layer folder must not make a team project write files 1.x teammates cannot read. |
| D10 | One file classifier, `classifySemanticFile()`, lives in core (parser-free). Every host site that asks "is this a diagram, table, relationships file or layout?" calls it. | It replaces three ad-hoc `.json` checks that would otherwise each need the `tables/` exclusion. |
| D11 | **Superseded: the selector is `**/.erd-studio/*/diagrams/*.dbml`, so nothing is rerouted; a `.dbml` that is not a diagram gets the not-a-diagram page (§5.9).** Add the custom-editor selector `**/.erd-studio/*/*.dbml` at priority `default`. A `file:` `.dbml` the classifier says is not a diagram is **rerouted** to the text editor inside `resolveCustomTextEditor`; other schemes (SCM diff, merge editor) are never rerouted (§5.9). The Table Library opens `.dbml` with `openWith 'default'`. | A glob cannot exclude `tables/x.dbml` or `tables/_relationships.dbml`. The fallback is in §5.9. |
| D12 | All parser-dependent code lives under `packages/core/src/dbml/` and is exported as the subpath **`@erd-studio/core/dbml`**. The main entry stays parser-free. `loadDisplaySubjectArea` gains an optional `dbml` reader option. The subpath exports only APIs typed with ERD Studio's own types; the parser wrappers stay internal. | The webview and renderer never pay for the 560 KB parser (it has no `sideEffects:false`; an unused import still costs about 169 KB). The renderer's `editor/store/sizing` subpaths are the precedent. `@dbml/parse`'s own `.d.ts` imports the uninstalled `monaco-editor-core`, so a leaked type fails strict consumers. |
| D13 | `@dbml/parse` becomes an **exact `"11.0.0"` runtime dependency** of core and is external in `packages/core/build.mjs`, which builds both entries in **one** esbuild call with `splitting: true` so the main entry and the subpath share module instances (the four error classes stay one class each). The root `@dbml/parse` pin moves from 10.3.1 to **11.0.0 in the same stage (S2)**, so the extension, CLI and MCP bundles hold one copy, and Import DBML reads with 11.0.0 too (§4.1 "Parser pin"). The writer still quotes every value, so 9.x and 10.x tools read every file ERD Studio writes; the reader also accepts 11.0's unquoted numbers and booleans. Tests keep reading with 9.1.1, 10.3.1 and 11.0.0. core and renderer **stay at 0.4.0**: 0.4.0 is unpublished (npm and `main` are at 0.3.0), so 0.3.0 → 0.4.0 is the pinned MINOR. The breaks go into the existing 0.4.0 changelog sections. | Liam chose 11.0.0 (Appendix, question 1): it reads the `natural_key: true` / `scd_type: 2` that assistants write naturally and has no space-in-path bug. No version is skipped. The Confluence app has zero users. Two bundled copies of `domain.ts` would break `instanceof` on the public error classes. |
| D14 | The extension changelog heading becomes `## Unreleased — 2.0.0` (Liam asked). The root `package.json` version is never edited. | `releasing.md` and `scripts/release.mjs:110`. |
| D15 | **Still holds (never deleted automatically); the reason changed with D32: a diagram imports a relationships file only while it holds a Ref between the diagram's tables.** A relationships file is **never deleted automatically**. Once it has no Refs left, it keeps its header comment and no `use` lines. | Diagrams `use` it. Deleting it would break them with 4001 for DBML tools. |
| D16 | **Delete Table** in a DBML project cascades in one WorkspaceEdit. It removes the file, the Refs the table owns, other owners' Refs to it, and every `use` line that names it, in diagrams and in relationships files. It also prunes positions and sticky links in the diagrams. | Dangling `use` and Ref lines break whole files for other DBML tools. Reads stay tolerant of external deletes (D6). |
| D17 | **Superseded in part by D32: selective `use` lines for tables still hold; a diagram imports exactly the relationships files of §2.4, not one per member folder.** A table file has no `use` lines. A relationships file has a `use` line for every table its Refs name. A diagram has `use` lines for its member tables and for their folders' relationships files. The writer writes **selective** lines, `use { table <declared reference> } from '<relative path with .dbml>'`, for tables, and `use * from '…'` only for relationships files (which declare nothing). The reader also accepts `use * from …` for tables and a path without the extension. | `use` is not transitive (verified). `use *` would also import Enums, so two tables declaring the same Enum name would break every file importing both (`[3003]`). A rename regenerates the whole line anyway. Enums do not travel into diagrams; the column type still reads as its name. Liam confirmed selective lines (Appendix, question 3). |
| D18 | The writer marks the **FK end as possibly null on every Ref it writes**, in a form that depends on no other file: `from.fc >? to.tc`, `to.tc ?- from.fc`, `from.fc <>? to.tc`. The reader ignores `?` for cardinality and uses it only for a one-to-one's direction (§2.3). A Ref already in the file keeps its marks (or their absence) byte for byte unless the unit changes. | ERD Studio records no nullability, and DBML 9+ reads a bare `>` as NOT NULL (`docs/dev/dbml.md`, Rules), which would claim a NOT NULL foreign key to every DBML or SQL tool. The export's per-key `?` rule needs primary keys from other files; a constant FK-side mark does not. Liam confirmed (Appendix, question 2). |
| D19 | Import DBML into a DBML project reuses `planDbmlImport`. DBML-only settings stay in `meta.dbml`, written as `meta_json`, exactly as in a YAML project. Hoisting them to native DBML settings is a follow-up, not 2.0. **Amended for 2.0.0:** a column's `not_null` / `unique` / `increment` / `default` are written as DBML's own settings and read back into `meta.dbml` (`nativeColumnSettings.ts`; a `meta_json` copy still reads); table-level keys stay in `meta_json`. | This is lossless with no new mapping. The dbdiagram parity work comes later (Liam). |
| D20 | In a mixed project a DBML diagram can only contain **DBML** tables, and a DBML-owned Ref can only name **DBML** tables. Adding a YAML table to a DBML diagram, and adding, editing or renaming a relationship from a DBML owner to a YAML table, are refused: "Convert the project to DBML first (ERD Studio: Convert Project to DBML)". An existing DBML-diagram member that resolves to a `.yml` keeps its `use` line bytes and shows a warning. A JSON diagram can contain both kinds, because it references tables by name, and a YAML owner may still name a DBML table (its yml holds the relationship). | A `use` line cannot point at a `.yml`, and a Ref with no `use` target fails `[4000]` and breaks its whole relationships file in every DBML tool. Mixed is a transitional state. |
| D21 | Telemetry is append-only on both sides. New error codes and features are appended to `src/services/telemetryPayload.ts` **and** `telemetry/src/index.js` and documented in `telemetry.json`. `schemaFormats` is **not** changed: a DBML canvas counts as `'v5'`, plus the feature `dbmlProject`. | The `Record<TableLoadErrorKind,…>` forces new codes. Mapping DBML failures onto YAML codes would corrupt the existing series. The Worker drops unknown keys, so slipping the Worker deploy is harmless. A new `schemaFormats` value would make the deployed Worker reject whole heartbeats. |
| D22 | **Convert Project to DBML** is a pure planner, `planDbmlConversion`, with a describer used by `doctor` (the Convert to DBML panel lists the same plan), one WorkspaceEdit of creates, replaces and deletes, and refusals instead of guesses. It finishes mixed and half-converted projects (a target that already holds exactly the planned bytes is a resume, not a refusal). It moves relationships held in diagram files into the library. YAML comments and unknown keys are carried as `//` comment blocks and listed in the notes. Anything it cannot write as valid DBML (a dangling Ref, a double-stored link, a duplicate Note id) is handled by a named rule and a note, and a self-check failure is a named refusal. | It follows the `namingMigration` skeleton. Nothing the user wrote disappears without being named. |
| D23 | Every WorkspaceEdit that creates or deletes files is applied by **one helper, `applyFileWrites`** (§5.3): creates first (relationships files before table files), then replaces, then deletes. When `applyEdit` returns `false`, the helper reconciles: it deletes every planned create whose bytes are on disk as planned, re-creates every deleted file from the text it read, and puts every replaced document back with a text-only edit. | VS Code keeps the steps that ran before a failing resource step (verified in its API docs), and `migrateNaming.ts:383-385` wrongly assumes "Nothing landed". Ordering creates first means a half-applied edit never leaves a table without its relationships file. Two recorded exceptions keep their raw `applyEdit` (review log): the provider's pure-YAML/JSON `applySubjectAreaEdit` path (S5 implementation) and a YAML-only Organise Table Library (S6 implementation). Every other path that creates, deletes or renames files goes through `applyFileWrites`, the YAML Give Duplicate, the JSON Rename Subject Area and the canvas's YAML Delete Table File included (closing pass). |
| D24 | **One storage-equivalence comparator**, `normaliseForStorageEquivalence(display)` in core (`packages/core/src/storageEquivalence.ts`, parser-free), applies exactly the §2.8 normalisations. The DBML-twin goldens, Law 3, Convert's self-check and `scripts/e2e-dbml.mjs` all compare through it. | Four places would otherwise each invent their own tolerance and disagree. |
| D25 | **`Metadata` blocks** (`Metadata Table t { … }`, `Metadata Column t.c { … }`, DBML 9.1+) are never written by ERD Studio and never used as sidecar files, but a hand-written table file may contain them. The reader needs nothing new (rawDb already merges block values over inline ones). The **writer edits a property where it is set**: if a property being changed is set by a `Metadata` block in the same file, the splice edits (or removes) that block entry in place instead of the inline setting, so the edit sticks. Built-ins a block can set (`note`, `headercolor`) follow the same rule. A block whose target is missing gives the precise load error of §4.7. | A block value silently overrides an inline one (precedence: inline < imported-file blocks < current-file blocks, later wins), so an inline-only splice would look like an edit that does not stick. Liam, 2026-10-28; sidecar metadata files rejected (cross-file all-or-nothing breakage, two homes for one value, invisible to dbdiagram/dbdocs). |
| D26 | **A diagram member with no `.dbml` table file to `use`** (no table file at all, or a table still stored as YAML) is recorded on the diagram's Project as **`erd_unlinked_tables`**: one quoted, comma-separated string of names in member order (`erd_unlinked_tables: 'gld_fct_risk_child, gld_fct_risk_parent'`; Project keys take no lists, `[3006]`). The reader appends those names to the members after the `use` members; they resolve by name through the normal probe (§3.4), so no file draws as missing exactly as a JSON diagram's missing member does, a YAML table draws from its `.yml` (its load error included), and the positions stay in the `.dbdiagram`. Writers keep the key in sync: a name whose table now has a `.dbml` file moves to a `use` line on any edit that changes something (a table new in a library plan, `createdTables`, reaches every diagram that lists it through the settle pass), a removed member leaves it, and the key is never written empty. Only Convert adds a name (a canvas add of a table with no file, or a YAML one, is still refused, D20). Other DBML tools ignore the key: such a member is simply absent for them. | Liam (after pre-release 1.9.0, on a real project with 14 dbt-only members): keep them as missing, exactly as the YAML diagram draws them, and create them later with Add from dbt. A `use` line to a file that does not exist breaks the diagram in every DBML tool, so the names cannot be `use` lines. The order on read is use members first; Convert's self-check compares the members in that order (positions, and so the drawing, are the same). |
| D27 | **A relationship that cannot be a live Ref yet** (an end with no `.dbml` table file, a YAML end, or a column the table does not have) is a **pending line**, `// erd-studio pending: Ref: <the Ref as the writer writes it>`: in its FK table's relationships file (it belongs to that table like a Ref, is attached and drawn by every host, and needs no `use` line), or, when its FK table has no table file (a relationship a JSON diagram held), in that diagram, as one of its own relationships (`logical.relationships`, the only ones a DBML diagram holds, drawn only there, as before). The relationships writer keeps a pending line while it is wanted and cannot be live, cuts it when its owner is listed without it or deleted, and turns it into a live Ref, with its `use` line, on any write to the file once both ends have `.dbml` files with those columns. Only Convert writes a new one (`writePending`); a canvas edit that would need one is refused as before. Convert moves a diagram's pending line to the library once its FK table has a file. `doctor`: `pendingRelationship` (a warning). | A Ref naming a table with no file fails `[4000]` and breaks the whole relationships file in every DBML parser. What 1.x drew for these relationships (a line to the missing table's placeholder) must still be drawn, and nothing the user wrote may be lost, so they are kept as comments ERD Studio reads back. |
| D28 | **Layer-first tree** (Liam, 2026-10-29, a user's request): every DBML file lives under a layer folder, `<layer>/tables/<schema>/<name>.dbml`, `<layer>/relationships/<file>.dbml`, `<layer>/diagrams/<name>.dbml`, all three depths fixed; the kind comes from the path alone (§2.1). A layer folder is a lower-case layer id, its display name the `label` (2026-10-30); `tables`, `templates` and `logical-models` are reserved layer names, `relationships` and `diagrams` are not (2026-10-30). A root `README.md` explains the folders. | You usually work within one layer. The custom-editor glob can never match a table or relationships file, and `gold/` means one thing. |
| D29 | **Positions live in the diagram's `Project` as `erd_layout: '''…'''`** (§2.6), written last; the `.dbdiagram` file is removed completely (storage, export sidecar, import sidecar, `--format dbml-layout`). The `Project` is written last in a new diagram (2026-10-30). | One file per diagram, an open format only, native undo for drags, no undo anchor across files. `Project` is the only DBML block that takes custom keys and belongs to one diagram. |
| D30 | **Superseded in part by D36: two schema folders may each hold a table of one name.** **`Table <schema>.<name>`**: the schema is the qualifier and the schema folder, spelled once (`schemaAsListed`). Names stay unique across the whole project; repeated warehouse names get unique names with the warehouse name in `alias`. A canvas table goes into the diagram's layer, in dbt's configured schema (`+schema` / `config.schema` / a source's `schema:`, never the built schema, 2026-10-30) or else the layer's name; Import keeps the source's qualifier. | It mirrors the warehouse and is native DBML; identity by `schema.name` would break dbt matching and hit DBML's case-sensitive schemas. |
| D31 | **Placement**: a new Ref goes to the file (any layer) already holding the most Refs of its FK table, else `<FK layer>/relationships/<FK schema>.dbml` when that file already exists (added 2026-11-02), else `<FK layer>/relationships/<FK layer>.dbml`; Convert uses the last two rules only. An existing Ref is never moved; a link any file already holds is refused. | Hand-made splits survive; the index is built once per plan so placement never depends on edit order. |
| D32 | **Exact imports**: a diagram imports exactly the relationships files holding a live Ref between two of its `use` members, or a pending line between two tables it draws (2026-10-30), kept up to date for every diagram in the same edit (the settle, §5.3). Core, the canvas, Convert and `doctor` draw and check through the same rule. | A missing import silently drops a Ref in other tools; an import of a missing file breaks the diagram; the same link in two imported files breaks every diagram importing both. |
| D33 | **No read path for the 1.9 pre-release tree** (Liam, 2026-10-29): it is recognised (path only) and never read; `doctor`, the editor and Convert say to restore the YAML/JSON from git and convert again. The one exception to "never drop a read path" (`docs/dev/compatibility.md`). | It shipped only as pre-releases, and core 0.4.0, the only core that read it, was never published. |
| D34 | **Context fields** (2026-11-06; developer guide `docs/dev/fields.md`). Every field, built-in or the team's own, on a table or a column, is **one quoted setting named after it**, `<key>: '<value>'`, no prefix: `purpose`, `decisions`, `open_questions`, `owner`, `pii`. An optional `.erd-studio/fields.yml` lists the fields a project records, in display order (a bare name is a built-in from core's catalogue; `{key, label, type, values, guidance, filled_by, show_for}` a team field); without it, the starting set. Values stay in their homes (`rationale` with six new optional keys, `meta` for team fields and `business_rule`, the typed properties); `DisplaySubjectArea` gains only an optional `fields` (the resolved list, only when the file exists). Old spellings are the same field and **still read**: `erd_K` > `K` > `erd_rationale_K` > `rationale_K` for a built-in text field (first non-empty), `erd_k` > `k` > `erd_meta_k` > `meta_k` > `rationale_k` > the `meta_json` entry for a team field (first present). New values are written bare; an edit changes the spelling it read; a clear removes every spelling of that home; nothing is renamed. Reserved names (DBML's settings, ERD Studio's own, `constructor` / `__proto__`, anything `erd_` / `rationale_` / `meta_`) are never a field; a `meta` key that is reserved or a same-scope built-in's keeps `meta_<k>` / `meta_json`. Design, Role choice and Grain choice are retired (read and shown, never offered). The rich export and Import DBML keep `rationale_` / `meta_` (storage is not export). | One rule instead of three prefixes for every assistant; the list says what a key is, so the name need not; a team's metadata list becomes something ERD Studio can read, label and check. |
| D35 | **An edit changes only the lines it touches** (2026-11-10, #275; supersedes "a file is reformatted by a write that changes it" in §2.9 W4). The host formats a new file. In an existing file no line the splice did not write changes: in a file `formatDbml` would leave unchanged, the touched lines are formatted (so they line up with their group where they fit its widths; a new longest name goes in with single spaces and re-pads nothing else); any other file (hand-laid, 1.9.x) gets the splice alone. A whole-line cut between two blank lines takes one of them (`closeCutGaps`). W3 adds its blank line in an existing relationships file only next to a Ref the edit adds (a Ref a rename moves to keep the file sorted counts only in a file that already sets its foreign-key tables apart), and a new `use` line goes below the `//` lines a relationships file starts with, whoever wrote them (`leadingCommentEnd`). | The reference doc promises that formatting survives an edit: a rename or a Move re-aligned whole files (ERD Studio's own included: a name that became its group's longest re-padded the group), regrouped a hand-split file's Refs and put a `use` line above its header. A diff now shows only the lines the edit meant; Format Document re-aligns a file on request. |
| D36 | **A DBML table is its schema folder and its name** (2026-11-12, a customer's `bronze/tables/bqs/addresse.dbml` and `bronze/tables/ccc/addresse.dbml`; supersedes D30's "names stay unique across the whole project"). Identity is `(schema folder, file stem)` from the path, compared without case; the layer is not part of it, so one schema and name in two layers (or in case-twin schema folders) stays a duplicate (`duplicateTableName`, first in index order wins), and a YAML table keeps its project-wide name and shadows every DBML table of it. Nothing new is written for a project with no shared name: a table is referred to by its bare name wherever only one table has it, and a diagram calls the two of a pair `<schema>.<name>` (the schema as its `use` path spells it) in `erd_layout`, `linked_table` and `erd_stub_columns`, written `erd_schema_version: '8'` only while it holds both (`'7'` again when it does not), so older readers refuse that one diagram instead of drawing one table twice. Ref ends resolve by the relationships file's own `use` line, then the qualifier, then a name one table has, then `tables/public/`; an end nothing decides is reported, never guessed. Every write entry refuses a bare name two tables share. Import keeps same-named tables of different schemas under their own names. `DisplayTable.name` holds the reference (with the optional `tableName`), so core and the renderer take a pinned MINOR (0.5.0) and the Confluence cache key a bump. Details: `docs/dev/dbml.md` → Storage rules → Table identity, `docs/dev/compatibility.md`. | A warehouse that repeats a table name across schemas had to be renamed (`ccc_addresse`, `alias: 'addresse'`), and a second file was silently ignored with the other schema's Refs drawn on the first. D30's two objections are answered: **dbt matching** never used the identity (it matches by bare name, or by `alias`/relation), and for a name two schema folders share it tries the relation (schema + alias) first and matches a dbt model only to the table whose schema it builds in, never by name alone, so no existing match moves; **DBML's case-sensitive schemas** are respected because the qualifier is written exactly as the folder spells it, while identity compares without case, so `tables/Sales/` and `tables/sales/` are one identity (a duplicate, as on macOS and Windows) and never two tables a DBML tool could confuse. |
| D37 | **Sample rows: one `records` block inside the Table** (2026-11-27, a user's request; his own script writes the rows). A table file may hold one DBML `records (<column>, …) { … }` block, or `records { … }` meaning every column in file order, nested in its Table. ERD Studio reads it as each value's own text (a string unescaped, a CRLF inside a `'''` string read as LF; any other value exactly as written: `007`, `1.50`, `TRUE`, `` `now()` ``, `status.active`), at most 100 rows (`SAMPLE_ROWS_LIMIT`) with the rest counted, only for a caller that asks (`parseTableDbml`'s `sampleData`, `loadDisplaySubjectArea`'s `readSampleData`, both off by default; only the host's `TableLibraryService` read, which the CLI and MCP server share, turns it on, and their outputs carry no row, except `erd-studio export --format dbml-rich`, which writes them as the Rich DBML export does), shows it read-only in the Detail panel on the logical stage only (`DisplayTable.sampleData`), and never adds, edits, reorders or checks a row. A column edit keeps the block correct by the smallest splice, cut at comma boundaries: a rename (case-only included) re-spells the list name; a drop cuts the name and its value from every row, writes `null` where a one-value row would be left empty, and cuts the whole block when no listed column is left; an add or reorder changes nothing when the block names its columns, and otherwise first writes the current column names after `records`. `records ()` is never touched. A drop that would start a later row with `-` or `+` is refused (DBML 9 and 10 reject such a row); a row the user wrote that way is shown and kept, and the table stays editable. Every write to such a file is read back by the parser and refused unless it reads, stays writable, adds no error and no problem inside the block, and its rows are exactly the old rows projected through the edit. A block that does not read (any parser error inside it, syntax errors included) loads the table without rows and read-only (`recordsUnreadable`: a `doctor` error and a "Not shown" note on the canvas); a block left open to the end of the file, or an error outside every block, still makes the table unreadable. A top-level `Records` stays a structure error whose message says to nest it. No message, log, feedback or telemetry field holds a value: a parser message located in a block, or quoting a value, is replaced by a fixed sentence (`dbmlMessageSanitiser`, `parserStoppedMessage`), and no runtime code calls the parser's data-lint APIs. Format Document re-lays out the block's lines but never a value. Import DBML writes up to 100 rows per table it creates in a DBML project; the Rich DBML export writes them at the end of each Table; plain DBML and Mermaid never do. An enum reference becomes text (its last segment) by one shared rule in both (`sampleCellAsText`). No version changes. | A few rows explain a column fastest, `records` is standard DBML, and the file is shared with a script, so ERD Studio edits only what a column change forces. Until this, a drop or rename broke such a table (`[4000]` with a list; `[3084]`, or values under the wrong column, without one), and a dotted value reached error messages. |

---

## 1. Goals and non-goals

### Goals

1. A new ERD Studio project stores its logical model as DBML, an open format. Tables, relationships and diagrams are `.dbml` files that DBML parsers 9.1 and 11+ read as a multi-file project (10.x too, except that it drops imported tables when any folder in the project's path contains a space; `doctor` warns about such a path), laid out layer first (`<layer>/tables/<schema>/`, `<layer>/relationships/`, `<layer>/diagrams/`, D28), with each diagram's positions in its own `Project` (`erd_layout`, D29).
2. Existing projects keep loading **and** stay fully editable, whatever their shape:
   - schema v4 (with the v4 → v5 prompt), v5 or v6;
   - a flat or foldered library, in `logical-models/` or `tables/`;
   - relationships in the library, in diagram files, or in both.
3. **Convert Project to DBML** migrates a project in one step:
   - a dry run first;
   - refusals rather than guesses;
   - one WorkspaceEdit;
   - Edit > Undo while VS Code is open (or source control);
   - a preview in `erd-studio doctor`;
   - the editor offers it, as a prompt only.
4. Every canvas edit still goes through `applySubjectAreaEdit` / `applyTableEdit`: one WorkspaceEdit, one save pass, one undo step.
5. `planRelationshipWrite` stays the only relationship planner. In memory, relationships still hang off the FK-side `SemanticTable`.
6. DBML writes are byte-preserving:
   - comments, formatting and constructs ERD Studio does not understand survive;
   - a no-op save is byte-identical;
   - every file the writer creates, and every edit of a file that already parsed in all three, parses with no errors in 9.1.1, 10.3.1 and 11.0.0 (ERD Studio runs 11.0.0 but never writes 11.0-only syntax; a typed value someone else wrote is kept as written and flagged by `doctor`, §2.2).
7. The CLI, the MCP server, the AI harness, the docs and the Marketplace copy describe DBML as the storage. The extension ships as 2.0.0.

### Non-goals

- **dbdiagram parity.** Pushing the split multi-file project straight to dbdiagram.io is out of scope. So is hoisting `meta.dbml` to native settings (D19). The single-file Export (`dbml-rich`, its positions in `erd_layout`, which dbdiagram.io ignores) stays the route to dbdiagram.io. Reading the 1.9 pre-release tree is a non-goal too (D33).
- **The physical stage.** It is derived at runtime and never persisted. Nothing in it changes.
- **The Confluence app** (private repo `liam-machine/erd-studio-pro`) is not touched. It needs these follow-ups, recorded in `packages/core/CHANGELOG.md` and the PR body:
  - bump `@erd-studio/core` and `@erd-studio/renderer` to 0.4.0;
  - pass `dbml: dbmlStorageReader` (from `@erd-studio/core/dbml`) to `loadDisplaySubjectArea`;
  - let its bundler include `@dbml/parse`;
  - bump its cache key.

  A Confluence build on core 0.3.0 given a `.dbml` path throws `SubjectAreaFileError('invalid-json')` with `transient: true`. Say this in the core changelog as a breaking note.
- **A JSON Schema for `.dbml`.** `.dbml` files have no schema. (The `dbml` language with its grammar and formatter is in, §2.10.) `layers.json`, `templates/*.json` and the legacy `.json` / `.yml` files keep theirs.
- **Writing YAML or JSON in a DBML project.** Nothing writes `.yml` or a `.json` diagram once storage is `dbml`.
- **Editing or validating sample rows** (D37). ERD Studio reads, shows and keeps a table's `records` block in step with its columns; it never adds, edits or reorders a row, checks a value against its column, or shows the parser's data lints (a NULL or duplicate key, a value that does not fit its type).

---

## 2. On-disk format (normative)

### 2.1 Layout

> **Superseded 2026-10-29/30 (D28–D33).** The 1.9 pre-releases wrote the tree of D1 (`tables/[<folder>/]<name>.dbml`, `tables/[<folder>/]_relationships.dbml`, `<layer>/<name>.dbml` + `<layer>/<name>.dbdiagram`). 2.0 writes and reads the **layer-first tree** below, and reads nothing of the 1.9 tree (D33).

```
.erd-studio/
├── README.md                              what the folders are; only ever created, never replaced
├── layers.json                            JSON, unchanged
├── templates/*.json                       JSON, unchanged
└── <layer>/                               bronze / silver / gold / … (a layer id, lower case)
    ├── tables/<schema>/<name>.dbml        one Table per file, declared Table <schema>.<name>
    ├── relationships/<file>.dbml          Refs only, plus the use lines they need; flat
    └── diagrams/<name>.dbml               use lines, sticky Notes, then the Project (positions in erd_layout)
```

**Path grammar** (posix, relative to the semantic dir; `L` a layer folder, `S` a schema folder, `n` a stem):

| Path | Kind | Notes |
|---|---|---|
| `layers.json` | `layers` | unchanged |
| `README.md` | `readme` | root only, exact name |
| `templates/**` | `template` | unchanged |
| `logical-models/[f/]n.yml` | YAML `table` | unchanged |
| `tables/[f/]n.yml` (when `tables/` is not a layer) | YAML `table` | unchanged (the v6 YAML library) |
| `L/n.json` | JSON `diagram` | unchanged rule; still covers YAML layers named `diagrams` or `relationships` |
| `L/diagrams/n.dbml` | DBML `diagram` | exactly 3 segments; `layer = L` |
| `L/tables/S/n.dbml` | DBML `table` | exactly 4 segments; `layer = L`, `schema = S` |
| `L/relationships/n.dbml` | DBML `relationships` | exactly 3 segments; flat |
| any other `.dbml`, any `.dbdiagram` | `other` | also `legacy` when it has a 1.9 shape (§3.5) |

**Which folders are a DBML layer** (`isDbmlLayerName(L)`): not empty, no separator, no NUL, not dot-leading; not in `RESERVED_LAYER_NAMES` = `{tables, templates, logical-models}` (case-insensitive); not in `NON_SUBJECT_AREA_DIRS` (unchanged, public); and matching the layer-id pattern `^[a-z][a-z0-9_-]*$`. `relationships` and `diagrams` are allowed layer names: the grammar is by depth. The folder is the layer id and the display name is its `label` in `layers.json` (Liam, 2026-10-30): a `Silver/` folder is not a layer, and `doctor` hints "layer folders are lower-case ids; rename Silver/ to silver/ and set its label in layers.json". A layer need not be in `layers.json` for its tables and relationships to be read; a diagram needs its layer configured to open.

**Fixed names compare exactly.** `diagrams`, `tables`, `relationships` and `.dbml` match byte for byte. VS Code matches globs case-insensitively, so `gold/Diagrams/x.dbml` opens the canvas (its not-a-diagram page) while the classifier says `other`: accepted and pinned (`dbmlGrammar.test.ts`).

**Mixed projects.** JSON diagrams stay at `L/n.json` beside `L/diagrams/`, `L/tables/` and `L/relationships/`. A stem that is both `L/n.json` and `L/diagrams/n.dbml` is listed twice, each `formatConflict`.

**Path builders** (core `storage.ts`, used by every writer): `dbmlTablePath(L, S, n)`, `relationshipsFilePath(L, stem)`, `diagramFilePath(L, n)`. **`use` paths** are always `usePathBetween(fromFile, toFile)`, the shortest relative path, `./` added when it does not start with `../`: `../tables/S/n.dbml` within a layer, `../../L2/tables/S/n.dbml` across layers, spelled exactly as the listing spells the target.

**Reserved layer names.** Add Layer and Convert refuse `tables`, `templates` and `logical-models` (any case), in every project, with "`<name>` is reserved for ERD Studio's own folders; pick another name." (`reservedLayerNameMessage`). Existing layers with those names keep loading.

**README.md** (`semanticReadmeText()` in `src/services/semanticReadme.ts`) is only ever a `create` of an absent root `README.md`: by New Diagram and Set Up when they created the semantic dir of a DBML project, by `writeNewDbmlSubjectArea` when it created the root (Import from dbt, Import, Open Example), and by Convert when the input has none (nor a `readme.md` in another case). Never on activation, never in a YAML project; the PreToolUse hook is unchanged.

**BOM**: every reader strips a leading U+FEFF before parsing (all three parsers reject it, `[1000]`). Host writes go through the document text; the fs paths put the mark back when the file had one.

### 2.2 Table file

**Grammar.** A table file is:

- optional leading comments;
- **exactly one** `Table`, which may end with one `records` block (sample rows, D37);
- any number of `Enum` declarations (self-contained column types);
- comments.

Two kinds of deviation, handled differently:

- **Readable with a warning; writes refused until fixed.** A `use` line, a `Ref` line, or a column `[ref: …]` setting (the most common hand-written DBML foreign key). The reader blanks their spans before compiling (offsets kept): a `ref:` setting together with its separating comma, and the `[ … ]` brackets as well when nothing else is left in them. The table loads, with the problem `inlineRefInTableFile` / `useInTableFile` / `refInTableFile`. Its message carries the exact line to add instead, for example "Move this to a relationships file (gold/relationships/) as `Ref: gold.fct_order.customer_key >? gold.dim_customer.customer_key`". The Ref is **not** attached as a relationship. Every write to the file is refused with that message until the line is removed.
- **A `dbmlStructure` load error** (§4.7), and the writer refuses the file: `Project`, `TableGroup`, a top-level `Note`, `TablePartial`, a top-level `Records` (its message says to move it into the Table and write its header as `records (column, …)`), `DiagramView`, no `Table` or a second `Table`, or a declared name (its table part, with any schema qualifier removed) that differs from the stem **other than in case**.

The Table **must** have at least one column (`[3018]`), which is why the placeholder exists.

**Sample rows (D37).** One `records` block nested in the Table, after the columns and any `indexes`: `records (a, b) {` names the columns its values are for (any of the table's columns, in any order), `records {` means every column in file order, and `records ()` holds nothing. One row per line, values comma-separated: text single-quoted (`\'` escapes a quote; `'''` for a line break), numbers, `true` / `false`, `null` (an empty field reads as `null` too), an expression in backticks, or an enum value (`status.shipped`). ERD Studio writes the block only in a new file from Import DBML, always with a column list; otherwise it keeps the block byte for byte apart from what a column edit forces (§4.5).

```dbml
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
```

A block that does not read (an unescaped `'` in a value, SQL's `''`, a bare word with a space, a short row, a list naming a column the table lacks, two blocks) loads the table without its rows, read-only, with the warning `recordsUnreadable`; one left open to the end of the file makes the file unreadable (§4.3).

**Schema (D30, 2026-10-29).** The table is declared `Table S.n`, `dbmlName` applied to each part (`Table "SAP FI".afih`): `S` spelled exactly as its schema folder is listed, `n` the table name (the stem, compared case-insensitively, D2). `parseTableDbml(text, stem, { schemaFolder })` reads `SemanticTable.schema` from the qualifier, else from `schemaFolder`. A qualifier that differs from the folder reads with the qualifier and adds `schemaFolderMismatch`; an unqualified Table adds `unqualifiedTable` (not under `public/`). The 1.9 `[schema: '…']` setting is ignored on read (never the schema, never `meta`), adds `schemaProperty` when it differs, and keeps its bytes. `DBML_RICH_TABLE_PROPERTIES.schema` stays for the rich export and Import.

**Names and aliases.** The stem and the declared name are compared case-insensitively (D2). The table's in-memory `name` is the declared spelling. A hand-written DBML alias (`Table fct_order as FO`) is read and kept; Refs may use it (§2.4). The writer never writes `as`.

**Example: `gold/tables/gold/fct_order.dbml`**

```dbml
// Order lines from the shop. Hand-written comments like this one survive every save.
Table gold.fct_order [
  role: 'transaction-fact',
  grain: 'One row per order line',
  alias: 'orders',
  purpose: 'Revenue reporting by day, customer and region',
  measures: 'amount is additive',
  owner: 'sales-data',
  meta_json: '{"pii":false,"tags":["finance"]}'
] {
  Note: 'Order lines'

  order_line_id  BIGINT          [pk, note: 'Line id from the shop']
  customer_key   INT             [foreign_key: 'true']
  order_date_key INT
  ship_date_key  INT
  region_code    VARCHAR
  country_code   VARCHAR
  amount         "DECIMAL(18,2)" [additive_type: 'additive', note: 'Line total']
  order_number   VARCHAR         [natural_key: 'true'] // the business key
  loaded_at      timestamp       [not null, default: `now()`] // DBML-only settings: kept, never read
}
```

**Example: `gold/tables/gold/dim_customer.dbml`** (composite key, SCD and a self-reference)

```dbml
Table gold.dim_customer [role: 'conformed-dim'] {
  customer_key        INT     [note: 'Surrogate key']
  valid_from          DATE    [scd_type: '2']
  customer_id         VARCHAR [natural_key: 'true']
  parent_customer_key INT
  segment             VARCHAR [scd_type: '1']
  indexes {
    (customer_key, valid_from) [pk]
  }
}
```

**Example: `gold/tables/gold/bridge_empty.dbml`** (zero columns)

```dbml
Table gold.bridge_empty {
  _erd_no_columns unknown [
    erd_placeholder: 'true',
    note: 'ERD Studio: this table has no columns yet, and DBML needs one'
  ]
}
```

**Field mapping.** `packages/core/src/dbmlRichProperties.ts` is the **one** property-name table, and `packages/core/src/fields.ts` (D34) the one table of field keys, reserved names and spellings; the reader, the writer, `doctor` and the renderer import them.

| `SemanticTable` / `ColumnDef` | DBML (written) | Read also accepts |
|---|---|---|
| `name` | the name part of `Table <ident(schema)>.<ident(name)>`. The file stem equals `name` exactly. | an unqualified `Table <name>` (schema from the folder, with `unqualifiedTable`) |
| `schema` | the qualifier, spelled as the schema folder (never a setting) | the folder when unqualified; a `[schema: …]` setting is ignored (`schemaProperty`) |
| `description` | body `Note: '<text>'`, the first element of the body, followed by a blank line (1.9.x wrote it last; an edit keeps it where it is) | header setting `[note: '…']` (the writer edits it where it is) |
| `modelRole` | `role` | `erd_role` |
| `grain` | `grain` | `erd_grain` |
| `alias` | `alias` (custom property; DBML's own `as` alias is never written) | `erd_alias` |
| `rationale.<key>` | `<snake_case>` (`purpose`, `open_questions`; D34), in `RATIONALE_FIELD_KEYS` order in a new file | `erd_<snake>`, `erd_rationale_<snake>`, `rationale_<snake>` (`rationaleProperty`; the 2.0 pre-releases' spelling); the first with text wins |
| `meta` | `<key>: '<text>'` for a string value under a key `isBareMetaKey` accepts (`/^[a-z_][a-z0-9_]*$/`, not reserved, not a same-scope built-in with another home; D34); `meta_<key>: '<text>'` for a string value under a reserved or shadowed identifier key; every other entry goes into **one** `meta_json: '<JSON of exactly those entries>'`, written where its first entry is; a text entry between two that need it goes into it too, so the map reads back in its key order | `erd_<key>`, `erd_meta_<key>`, `meta_<key>`, `erd_rationale_<key>` / `rationale_<key>` (not a built-in rationale key), the `meta_json` entry; the first present wins |
| column `name` | `<ident(name)>` | quoted names |
| column `dataType` | `columnType(dataType)`: bare when a plain identifier, else `"…"`; empty → `""` | any DBML type. The read value is `rawDb` `type.type_name` (args included, quotes stripped). |
| `isPrimaryKey` | single PK → column `pk`; two or more → `indexes { (a, b) [pk] }` | `primary key` flag |
| `description` (column) | `note: '<text>'` | |
| `isForeignKey` | `foreign_key: 'true'`, stored as the flag says. **Never derived from Refs** (unlike the export). | `erd_foreign_key` |
| `isNaturalKey` | `natural_key: 'true'` | unquoted `true` (DBML 11, with the `unquotedValue` warning; the same for every flag) |
| `scdType` | `scd_type: '0'\|'1'\|'2'` | unquoted `0`, `1`, `2` (DBML 11, with the warning) |
| `additiveType` | `additive_type: '<value>'` | |
| column `meta` (`business_rule`, team fields) | as table meta | as table meta |
| no columns | the placeholder column `_erd_no_columns unknown [erd_placeholder: 'true', note: …]` | dropped on read only when it carries `erd_placeholder` |

**Writing rules** (shared with the export through the new `packages/core/src/dbmlText.ts`; §4.2):

- **Rule one, also the first table rule in `SCHEMA_CONTENT`: quote every custom value, even `'true'` and numbers.** ERD Studio (on 11.0.0) reads an unquoted `natural_key: true` or `scd_type: 2`, but 9.x and 10.x fail the whole table with `[3025]`, and every diagram that imports it, so a file with one is not portable. An unquoted word or phrase (`role: fact`, `grain: one row`) fails in every parser, ERD Studio's included; the reader maps 11.0.0's `[3025]` (column) and `[3075]` (table) to the hint "Quote the value, as in `grain: 'One row per order line'`" (§4.3, §4.7). The hint no longer uses `natural_key: 'true'` as its example, because under 11.0.0 an unquoted `true` is not an error.
- Every custom-property value is a **quoted string**. A one-line value is single-quoted and a value with a line break is triple-quoted, both escaping `\` and `'`. Never write an unquoted typed value: 11.0-only syntax breaks 9.x and 10.x.
- **Typed values on read** (Table, column and Note settings only; Project keys are always strings). The reader takes an 11.0.0 `number` or `bool` value as the **literal's own text** (the attribute token's text after its `:`, trimmed), not `String(value)`, so `meta_owner: 007` reads `'007'` and `w: 1.50` reads `'1.50'`; flags compare case-insensitively with `'true'` (`isTrue`), so `true` and `TRUE` set a flag and `false` leaves it unset; `scd_type: 2` reads as 2 through the same `yamlToTable` normalisation as `'2'`. Each typed value is a warning `unquotedValue` on the table ("`natural_key: true` reads only in DBML 11+; quote it, as in `natural_key: 'true'`, so DBML 9 and 10 tools can read the file") and a `doctor` warning (§7.1). The writer never refuses such a file: a typed value it does not change stays byte for byte (Law 1), and a value it changes or adds is written quoted. It never requotes a value it was not asked to change (D7).
- A flag is written as `'true'` only when it is set. Unsetting it removes the property.
- Names are bare when they are a plain identifier and not a DBML keyword, else double-quoted with `\"` and `\\` escapes. These are the `ident()` and `KEYWORDS` of `exportDbmlRich.ts`, moved to `dbmlText.ts`.
- Notes and descriptions go through `noteText()`: leading whitespace is dropped (§2.8).
- A new file: one Table with a qualified name (`Table S.n`), its settings inline when there is one, else as a multi-line list; the body `Note` **first**, followed by one blank line; one column per line; an `indexes` block only for a composite PK; two-space indents and `\n` line endings; then the formatter (§2.9). A column's settings go in the canonical order: `pk`, DBML's own (`not null`, `unique`, `increment`, `default`; the writer emits none of these today), ERD Studio's properties (`natural_key`, `scd_type`, `additive_type`, `foreign_key`), the fields (bare keys, `meta_<key>` / `meta_json`, in the map's key order; D34), then `note` **last**. (Until 1.9.x the Note was last and the column `note` came second; such files read and edit as before.)
- A setting an edit **adds** to an existing list goes straight after the last setting there that sorts at or before it in that order (before every setting when none does), so a list in canonical order stays in it and a `note` that was last stays last; in the field band after ERD Studio's typed settings come the rationale-home fields in `RATIONALE_FIELD_KEYS` order, then any setting ERD Studio does not read, then every `meta` spelling as one group (bare, `meta_<key>`, `rationale_<key>` and an existing `meta_json`), then a new `meta_json`, and `note` last, so the meta map keeps its key order. A description an edit adds to a table with no `Note` goes first in the body, with a blank line after it; a composite-PK `indexes` block it adds goes last in the body (before a `Note` that comes after every column, the 1.9.x layout).
- When editing an existing file, take the indent from the first column line and the EOL from the file (`\r\n` if it holds any).

**Schema rule (D30).** The schema is the qualifier and the folder. `renderNewTableDbml` requires a schema; `editTableDbml` keeps the schema unless it is asked to **re-qualify** (a move to another schema folder, `requalify: true`), which rewrites the qualifier of the Table and of its `Metadata` blocks, while the planner re-spells every Ref end and `use` specifier naming the table in the same edit. A schema change any other way is refused: "The schema of a DBML table is its folder: move the table to change it." Ref ends and `use { table … }` specifiers spell the table as declared (its **declared reference**, `gold.x`), so an unqualified hand-written table's ends stay unqualified.

**Settings ERD Studio does not model** (`not null`, `unique`, `increment`, `default`, `headercolor`, `check` and DBML's other settings, `indexes` other than the PK, enums, comments, a multi-word custom property) are never read into memory and are preserved byte for byte by splicing. Since D34 any other custom property with an identifier name that is not reserved is a **field**: read into `meta` (a team field, shown under "Not in your list" when the list does not name it) and kept byte for byte until it is edited. An `Enum` used as a column type reads as the type name.

### 2.3 Relationships file

A relationships file is `L/relationships/<file>.dbml`, flat, with any stem. Each layer has one **default** file, `L/relationships/L.dbml` (spelled as the layer folder is listed); a team may split Refs across more files by hand. ERD Studio reads every relationships file of every layer and never moves an existing Ref, so a hand-made split survives (D31).

**Example: `gold/relationships/gold.dbml`**

```dbml
// ERD Studio relationships: Refs only, split across relationships/ files however you like. Every table a Ref names has a use line here.
use { table calendar.dim_date } from '../../silver/tables/calendar/dim_date.dbml'
use { table gold.dim_customer } from '../tables/gold/dim_customer.dbml'
use { table gold.dim_region }   from '../tables/gold/dim_region.dbml'
use { table gold.fct_order }    from '../tables/gold/fct_order.dbml'

Ref: gold.fct_order.customer_key >? gold.dim_customer.customer_key
Ref "order date": gold.fct_order.order_date_key >? calendar.dim_date.date_key
Ref "ship date": gold.fct_order.ship_date_key >? calendar.dim_date.date_key
Ref region: gold.fct_order.(region_code, country_code) >? gold.dim_region.(region_code, country_code)
```

**Grammar, in order:**

1. **Header.** One line, `DBML_RELATIONSHIPS_FILE_HEADER` (above). Written when the writer creates the file; the writer's header floor recognises any first line starting with `// ERD Studio relationships`.
2. **`use` lines**, one per table a Ref names, sorted by path (byte order): `use { table <reference> } from '<usePathBetween(file, tablePath)>'`, where `<reference>` is the target's `declaredReference`, exactly as its file spells it.
3. **Refs**, as before: FK end first, `?` marks (D18), one line per unit, sorted, a blank line between FK-table groups. Ends are `<reference>.<col>` or `<reference>.(<c1>, <c2>)`: `Ref: sap.afih.(MANDT, EQUNR) >? sap.equi.(MANDT, EQUNR)`.
4. **Pending lines** (D27), unchanged.

**Operators** are unchanged (the table below holds); the role is the Ref name; composite FKs are one Ref; Ref settings are kept.

| Cardinality (canonical, `from` = FK side) | Written | Read back |
|---|---|---|
| many-to-one | `Ref: from.fc >? to.tc` | `>`: from = left |
| one-to-one | `Ref: to.tc ?- from.fc` (the FK is the second end) | `-`: the `?`-marked end is the FK; a bare `-` uses Import's foreign-file rule |
| many-to-many | `Ref: from.fc <>? to.tc` | `<>`: from = left |
| (one-to-many) | never written | `<` is read as many-to-one with from = right |

**Rules.**

- A relationships file is never deleted automatically (D15).
- An existing Ref is never moved to another file. It is edited in the file that holds it: a cardinality or role change in place, a column change (a composite gaining a column, `a.b_id > b.id` retargeted to `b.code`) rewritten in place too (`columnChanges`).
- A link (`linkKey`) held in any relationships file, live or pending, is refused when an edit would write it again: "`<file>` line `<n>` already holds the relationship `<from> → <to>`; edit it there." Two copies after a plan are refused as before (`[5001]` in every DBML tool).
- An end is re-spelled in place when its table is renamed or **re-qualified** (a move to another schema, `requalified`).
- **Every `use` line naming a table whose path changes, or that is deleted, is rewritten or cut**, even when no Ref in the file names that table (an orphaned or hand-added line): the index records each file's resolved `use` targets and the planner opens every file holding such a line. Without this a stale line breaks every importing diagram with `[4001]` / `[4000]`.
- **Only `use`, `Ref`, comments and pending lines belong here.** A diagram imports the whole file (`use *`), so a `Table`, `Enum` or `TableGroup` here reaches every importing diagram in other tools. The reader records them (`DbmlRelationshipsReading.otherElements`), `doctor` reports `relationshipsFileHoldsOther`, and the writer keeps their bytes.
- A Ref from a DBML owner whose other end is a YAML table is refused (D20).

### 2.4 Ownership, placement and imports

- **Ends.** A Ref end is matched to a table by its table part, case-insensitively, against the library; a qualified end (`gold.fct_order`) is matched by its name part, its qualifier kept as `ownerQualifier` / `targetQualifier`. Columns are matched case-insensitively and respelled to the table file's real spelling.
- **Owner.** The owner of a Ref is its canonical `fromModel`, as before.
- **Attachment.** Every Ref the reader reads, from **any** relationships file, is attached to its owner when the owner is a DBML table (`attachRelationships`; readings processed in path byte order; `locations` maps each link to the file and line that holds it). There is no "home" file and nothing is misplaced (D3 superseded). A Ref owned by a YAML table or by no table is orphaned: not attached, reported by `doctor`.
- **Duplicates across files** keep one copy by the `mergeLibraryRelationships` ranking, warn, and `doctor` reports `duplicateRef`.
- **Composite keys** and **dangling ends** are unchanged.

**The relationships index** (`src/services/dbmlRelationshipsIndex.ts`, host-side: its consumers are the planner, Convert, `doctor`, `diff` and the sync plan; core's loader needs only a diagram's own imports). It is built **once per plan from the pre-edit snapshot** (`refEntriesOf` over every relationships file) and never updated while placing, so placement does not depend on edit order and Convert stays byte-deterministic.

**Placement of a new Ref** (decision 5, Liam's two-step rule, 2026-10-29), `placeNewRef({ table, layer }, index)`:

1. the file, in any layer, already holding the most Refs of the same FK table (ties: path byte order);
2. otherwise its schema's own file `<FK layer>/relationships/<FK schema>.dbml`, only when that file already exists (added 2026-11-02; never created);
3. otherwise the FK table's layer default file `<FK layer>/relationships/<FK layer>.dbml`, created when missing.

Convert uses rule 2 only (`newRefsToLayerDefault`). The sync plan's `relationshipsPath` is this placement ("where a new Ref of this FK table goes"); `storedIn` (additive) is the file holding an existing Ref.

**Imports** (decision 6), `relationshipsImportsFor({ members, unlinked }, index, { current, exists })`: a diagram imports **exactly** the relationships files holding a live Ref with both ends among its `use` members, or a pending line (D27) with both ends among the tables it draws (members and `erd_unlinked_tables`; an unlinked member whose table has a `.dbml` file counts as a `use` member), sorted by path; an unreadable file is never added, but one the diagram already imports is kept. The same rule feeds the planner, the settle pass (§5.3), core's writer, the display filter, Convert and `doctor` (`missingRelationshipsUse`, `extraRelationshipsUse`), so they never disagree. A `use *` line to anything other than a relationships file (`otherUses`) is kept verbatim and never dropped.

**Which relationships a diagram draws.** Core's loader reads only the files the diagram imports (`relationshipsUses`). The host filters the same way (`SubjectAreaService` drops a relationship no imported file holds), so the canvas, the CLI and core agree; a file the rule wants but the diagram lacks is logged (`unimportedRelationshipsMessage`) and said on the canvas for as long as it is true (a "not shown" note with **Add the import**; until 2.0.2 a toast once per session), and every non-layout edit of the diagram heals it.

### 2.5 Diagram file

**Example: `gold/diagrams/sales.dbml`**

```dbml
use { table gold.fct_order }    from '../tables/gold/fct_order.dbml'
use { table gold.dim_customer } from '../tables/gold/dim_customer.dbml'
use { table calendar.dim_date } from '../../silver/tables/calendar/dim_date.dbml'
use * from '../../silver/relationships/calendar.dbml'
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
```

**Grammar, in the order the writer creates it** (Project LAST, Liam 2026-10-30, so the file opens on what the diagram contains):

1. Optional header comments, kept as they are.
2. **Table `use` lines**, in member order: `use { table <reference> } from '<path>'`.
3. **Relationships imports**: `use * from '<path>'`, sorted by path, exactly the files of §2.4.
4. Pending lines (D27), unchanged.
5. **`Note` blocks**, in annotation order, unchanged.
6. A blank line.
7. **`Project <dbmlName(domain)> { … }`**, last, its keys in this order: `Note`, `erd_schema_version: '7'`, `erd_model_folder`, `erd_show_fk_edges`, `erd_layout_options`, `erd_stub_columns`, `erd_unlinked_tables`, then **`erd_layout`** (§2.6). An unset key is not written.

**Position rules.** Readers accept the `Project` anywhere (all three parsers do). Writers that create or render a diagram in full put it last. A splice (a layout write, a `use` line change, a settle) leaves an existing `Project` where it is, so a hand-written diagram with `Project` first stays that way. New `use` lines go after the last `use` line (else before the first `Note`, else before `Project`, else at the end), never inside or after the `Project`. The rich export and its goldens are not changed by this rule.

**Reading** (`parseSubjectAreaDbml(text, filePath)`). `diagramPathOf(filePath)` takes the last three segments; when `segment[-2] !== 'diagrams'` or the layer is not a DBML layer name, the reader throws `SubjectAreaValidationError` with the not-a-diagram message (§3.5). Each `use` path is resolved against the diagram's directory and classified:

- a selective `use { table … }` of a `table` path, or a `use *` of a `table` path: a **member**, named by the file stem;
- a `use *` of a `relationships` path: `relationshipsUses` (resolved, de-duplicated, file order);
- a selective `use { table … }` of any other path whose stem passes `isSafeTableName`: still a member, with `usePathMismatch` (D4 tolerance);
- any other `use *`: `otherUses` (kept verbatim by every writer, reported by `doctor`);
- anything else: ignored with a warning, bytes kept.

`obj.layer` is the layer folder; `useTableDirs` (the distinct `L/tables/S` directories of the member uses, sorted) replaces `useFolders`; `erd_layout` is read per §2.6. The members are the `use` members followed by `erd_unlinked_tables` (D26). Everything else of the old §2.5 holds: the Project keys table (`DBML_DIAGRAM_PROPERTIES` gains `layout: 'erd_layout'`), the blanking rules (D6), the warnings for Tables, Refs, TableGroups and Metadata declared in a diagram, the **Import these tables…** banner, `writable: false` for a repeated Note name or a second Project, and a table listed twice.

### 2.6 Positions: `erd_layout` (the `.dbdiagram` layout file is removed)

> **The 1.9 layout file is gone (D29).** Until 2.0, positions lived in `<layer>/<name>.dbdiagram`, dbdiagram's own layout JSON, beside the diagram. It was removed completely, read and write, with the dbdiagram.io export/import sidecar and the CLI's `--format dbml-layout` (now a usage error pointing at `dbml-rich`). `editDiagramLayout`, `readDbdiagramLayout`, `toDbdiagramLayout` and the rest of `dbdiagramLayout.ts` are deleted (core 0.4.0, unpublished).

**Where it lives.** The first entry whose key matches `erd_layout` (case-insensitive) in the first `Project` of a diagram, written as the Project's last key. `viewConfig.positions` and the annotations' `x`, `y`, `width`, `height` come from it.

**Text format** (the decoded value):

```
<eol><I>  <line 1><eol><I>  <line 2>…<eol><I>
```

`I` is the Project body's indentation (the first existing entry's, else two spaces): the key line is `<I>erd_layout: '''`, each entry line is indented `I + 2`, the closing `'''` sits at `I`. `<eol>` is the file's own line ending. The literal is always triple-quoted; `\` is written `\\` and `'` is written `\'`; nothing else is escaped.

**Lines.** Table lines first, sorted by name in code-unit order: `<name> <x> <y>`. Then note lines, sorted by id: `note/<id> <x> <y>`, or `note/<id> <x> <y> <w> <h>` when a size is set (a missing or non-positive dimension is written `0` and reads back as absent). Numbers are `roundLayoutNumber(n)`: two decimals in the shortest form (`40`, `1.5`, `-2`), `-0` as `0`, and `Math.round` from 1e12 up (idempotence). A table line uses the member's spelling and drops any case variant of it. An unrepresentable name (empty, padded, holding a line break, or a table name starting `note/`) is skipped with a log line (Convert keeps it in the diagram's `// Kept from` block). With no entry the key is cut or never written. **Every write rewrites the whole value**; a write whose canonical entries equal the current ones (`sameErdLayout`) returns the text byte for byte.

**Reading** (`readErdLayout(value, noteIds?)`, pure; `readErdLayoutDbml(text)`, AST):

- The value is the parser's **decoded literal from the AST**, never re-decoded by regex (verified in 9.1.1, 10.3.1 and 11.0.0: `\'` decodes to `'`; `rawDb` keeps the LAST key, so the first is taken from the AST). A non-string value is `layoutBadValue`, an error (other tools reject the diagram).
- **Hand edits must never end a line inside the value with `\`**: DBML joins it with the next line. The writer never produces one.
- Lines are split on `\r?\n` and trimmed; empty lines and conflict-marker lines are skipped. A table line is `^(.*?\S)\s+(NUM)\s+(NUM)$` (names may hold spaces: parsed from the right). A note line tries the 4-number and 2-number forms, choosing by the known note ids. The first line for a name wins (`layoutBadLine` for a later one); any other line is `layoutBadLine` and that table is placed automatically. A repeated key is `layoutDuplicateKey`: only the first is read or rewritten.
- Lines map to members exact first, then case-insensitively. Table lines for non-members are **kept** (they are in `viewConfig.positions`); every handler that removes a member deletes its key, case-insensitively. Note lines with no `Note` block are dropped on the next write. Unplaced notes are placed by `placeUnlaidStickies`.
- **Conflict markers** inside the value are `layoutMergeConflict` (an error, `mergeConflict: true`): read best effort (markers skipped, first copy wins), and **every write that would change `erd_layout` is refused** while they remain, when the conflicted diagram is the one being edited (`DbmlEditRefused`: "… has a merge conflict in erd_layout (line n). Only positions differ: keep either side, then try again. Positions are not saved until then."). An edit that leaves the layout unchanged still writes. **Cascades and settles never refuse on it**: a conflicted diagram re-rendered as another diagram keeps its `erd_layout` byte-identical (`keepLayoutIfConflicted`).

**A drag is one splice** of the diagram's `erd_layout` (§5.3), one native undo step: no layout file, no undo anchor, no cross-file undo.

### 2.7 `layers.json` and `templates/`

These do not change. They stay JSON with their schemas. Templates seed new tables, which a DBML project writes as DBML.

### 2.8 What is normalised or dropped

Nothing that matters is dropped. Each item below is either invisible or the documented semantics of the change. **This table is normative for the comparator** `normaliseForStorageEquivalence` (D24): it applies exactly these rows (the Convert-only rows only when comparing a Convert result), and nothing else.

| Item | Where | Why it is acceptable |
|---|---|---|
| Leading whitespace of a description, column note or sticky-note text | every write | The canvas never shows leading whitespace; this is the export's existing rule (`noteText`). The writer emits `dbmlString(dbmlNoteText(text))`, so the first line has no indent and DBML's shared-indent trim never applies to text ERD Studio writes (verified in 9.1.1, 10.3.1 and 11.0.0: `"  - bullet\n  - bullet2"` is written as `'''- bullet\n  - bullet2'''` and reads back as `"- bullet\n  - bullet2"`; the parser dedents only text whose every line shares the indent). The comparator applies `dbmlNoteText` and nothing more. |
| Positions beyond 2 decimals | layout file | Sub-pixel. The comparator rounds to 2 decimals. |
| `compositeKey` names, which are part of the display (`composite-and-self.host.json:120,129`) | relationships | They are derived again on every read (§2.4). They are internal grouping ids, never shown, and the planner needs them stable only within one read. The comparator renames every group's key to the `nextCompositeKey` sequence in the owner's order. |
| A one-member composite group (a lone `compositeKey`, `composite-and-self.unified.json:55`) | relationships | It is written as a plain one-column Ref and draws the same. The comparator drops a lone key. |
| Raw spellings of Ref ends (`Mentor_ID`, `EMPLOYEE_ID`, `Employee` in `composite-and-self.unified.json:110-112`) | relationships | Every end is respelled to the real table and column spelling (§2.3); DBML is case-sensitive, and the raw spelling fails `[4000]` (verified in all three parsers). The comparator respells ends against the library. |
| A library `one-to-many` entry (written by 1.6.6/1.6.7) | relationships | Stored canonically (`canonicalRelationship`): many-to-one from the other end, from/to swapped. The comparator canonicalises. |
| A link stored twice (in both ends' yml files, or twice in one) | Convert only | One Ref, chosen with the `mergeLibraryRelationships` ranking, which already draws it once. Listed in the notes. |
| A composite group whose members disagree on role | Convert only | The first member's role, as `assembleGroups` (`domain.ts:894-899`) already draws it. Listed in the notes. |
| A dangling relationship (either end's table without a file, or either end's column gone) | Convert only | Written as a `//` commented-out Ref line under a one-line explanation in the owner's relationships file, never as a live Ref (it would fail `[4000]`). A missing table was not drawn before and is not drawn after; a gone column (both tables have files) was drawn as a line between the two tables, with no column to point at, in a diagram that shows both, and is not drawn after: the note says which (S7 review, round 2). The foreign-key mark it alone gave its column (a column that does not declare `isForeignKey` and is the foreign-key end of no relationship still drawn) goes with it, and the note says so (S7 review, round 1). Listed in the notes. |
| A duplicate sticky-note id in one JSON diagram | Convert only | The second and later get a new UUID (DBML refuses two Notes with one name, `[3003]`). Listed in the notes; the comparator ignores annotation ids. |
| A Ref's `?` marks | relationships | ERD Studio records no nullability (D18). |
| Relationships held in diagram files | Convert only | They move to the library (`planMoveToLibrary` semantics) and from then on draw in every diagram that has both ends. The preview lists the affected diagrams (§6). |
| JSON `layer` key | Convert only | Becomes the folder. `resolveSubjectAreaLayer` already makes them agree; a disagreement is a refusal. |
| YAML comments, unknown yml keys, anchors/aliases (expanded), unknown domain-JSON keys | Convert only | Carried as a `// Kept from <old path> by Convert Project to DBML:` comment block with the original lines (YAML text, or `"key": <JSON>`) above the Table or Project, and listed in the notes. The text survives; ERD Studio does not read it. |
| DBML-only settings from Import | Import only | Kept in `meta.dbml` (D19), as in YAML. |
| `schemaVersion` 4/5/6 → 7 | Display and Unified | D8. The comparator overrides it. |
| The order of relationships (added in S2) | relationships | A relationships file keeps its Refs sorted (§4.5 step 3), so a link's place in the drawn list carries no meaning; relationships a diagram file held are drawn in the library's order once stored there. The comparator sorts every list by the §4.5 sort key (from table, to table, from columns, to columns, case-insensitive), a composite group moving as one unit at its first member's key with its members in their order. |
| An empty sticky-note list (added in S2) | diagram | A diagram with no `Note` blocks reads back with no `annotations` list; a JSON file may hold `"annotations": []`. The comparator treats an empty list as none. |
| An empty rationale map (added in S7 review, round 1) | table | A table file stores no empty rationale; a yml may hold `rationale: {}`, or a rationale with only keys ERD Studio does not read (kept as `//` lines). The comparator treats an empty map as none. |
| An empty positions map (added in S7) | diagram | A diagram with no layout file reads back with `positions: {}`; a JSON diagram may hold no `positions` at all (the dbt-project fixture's empty diagrams). The comparator treats an empty map as none. |

---

### 2.9 Canonical layout (the formatter)

Every new `.dbml` ERD Studio writes is in one layout, produced by **one whitespace-only formatter**, `formatDbml` (`packages/core/src/dbml/format.ts`, exported from `@erd-studio/core/dbml`). The host runs it at the end of every DBML write that creates a file, and on the lines an edit touches in a file already in the layout (D35), and behind VS Code's **Format Document** for `.dbml` files (`src/providers/dbmlFormattingProvider.ts`, registered before the no-project early return, answering with whole-line edits from a Myers line diff, never one whole-document replace).

**Rules** (the module's header comment is normative for the details):

- **F0 Whitespace only.** The output's token sequence (kind and exact text, every comment's text included) equals the input's; only the white space and line breaks between tokens change. The formatter re-lexes its output and compares tokens, gaps and the syntax tree's node kinds; when anything differs it returns the input with `skipped: 'self-check'`. Input with a lexer or parser error (1xxx, or an invalid token) under the pinned parser comes back unchanged with `skipped: 'parse-errors'` and the errors; binding (4xxx) and validation (3xxx) errors do not stop it. Idempotent. Linear in the file's size.
- **F1** Two-space indent per nesting depth; the input's dominant line ending (a majority vote, LF on a tie); no trailing white space; exactly one final line break; at most one blank line in a row, and none straight after `{` / `[` or before `}` / `]`; a single blank line is kept (it groups lines). A byte-order mark is kept.
- **F2** An own-line comment stays on its own line, indented like the line after it (before a closing bracket, like the lines inside it); a trailing comment stays trailing, one space after the code. Block comment interiors are untouched.
- **F3** Consecutive column lines of a `Table` (or `TablePartial`) body, with no blank line or own-line comment between them, are an alignment group: names padded to the group's longest name (a name over 32 code points does not widen it), then one space, types padded to the longest type of a column with settings (cap 24), then one space and the settings. Widths in code points. A type's own spacing is normalised (`decimal(10,2)` → `decimal(10, 2)`).
- **F4** Settings read `[a, b: c]`. A column's or index's list goes one per line (`[` ending the line, each setting at depth + 1 with `,` after all but the last, `]` alone at the column's depth) when its line would pass 100 code points, or when it holds a `//` comment, an own-line comment, a multi-line string or a line break inside one setting.
- **F5** A `Table` header with one setting stays inline when it fits in 100; with two or more (or too long), one per line between `Table name [` and `] {`.
- **F6** Ref lines have one space each side of the operator; any other settings list (a Ref's, an Enum value's, a Note's) keeps the input's choice of one line or one per line, with spacing normalised.
- **F7** Consecutive one-line selective `use { … } from '…'` / `reuse` lines align their `from` (a `use { … }` part over 48 code points, `USE_CAP`, gets one space and does not widen the run, so one long table name cannot re-pad every import of a large diagram), with one space inside the braces.
- **F8** A line break is significant in DBML, so breaks are only added or removed inside settings lists; anything the formatter does not explicitly understand is only re-indented.
- **Never inside a token**: string literals (a triple-quoted note's inner indentation is part of its value), quote styles, backtick expressions, quoted names and block comments stay byte for byte. Long notes are never wrapped.

**Where it runs (W4).** Host modules write DBML only through `src/services/dbmlWriters.ts` (`test/unit/dbmlWriters.test.ts` fails if another module imports a writer from core): core's splicer, then `formatDbml` for a new file. An edit changes only the lines it touches (D35): in a file the formatter would leave as it is, each touched line is replaced by the formatter's version of it (paired with a line diff, `src/services/lineDiff.ts`; when the formatter would add or remove lines the splice is kept as it is), and an edit of any other file is the splice alone, so a hand-laid file keeps its layout. An edit whose splice returns the text it was given returns it **unformatted**, so a no-op stays byte-identical and callers keep detecting it by comparing texts. When the formatter declines (it should not for ERD Studio's own output) the unformatted text is written and the reason logged at `info`. **Never on the layout-only path**: a canvas move splices only the diagram's `erd_layout`, unformatted (`layoutOnlyText`); it never goes near the formatter (`test/unit/layoutOnlyEdit.test.ts`). Convert's composed texts (a table or diagram with the YAML's kept `//` lines above it) are formatted once more as a whole; Convert recognises a half-applied earlier run written in the 1.9.x layout as resumed (`sameConvertedTable`: the same characters apart from white space, and the same table) and leaves those files as they are.

**Order is the writer's, not the formatter's (W1–W3).** The formatter never moves an element or a setting. New content follows §2.2 (Note first, canonical settings order) and §2.3 (blank lines between foreign-key tables); an edit of an existing file keeps its element and setting order. The blank line between foreign-key tables' Refs is the relationships writer's (`separateRefGroups`): all through a new file, and in an existing one only next to a Ref the edit adds (D35), so Refs a file already has keep their spacing; a Ref an edit adds joins its own table's group (after that table's last Ref, never below the blank line before the next table's); Format Document keeps blank lines but adds none, so it does not group a hand-written file's Refs.

**Format on save never runs on ERD Studio's own saves.** VS Code runs save participants, format on save among them, for an extension's `TextDocument.save()` as for the user's, and ERD Studio is the default `.dbml` formatter, so with `editor.formatOnSave` on, the save after a layout-only move's undo anchor (or after an Undo) would reformat a non-canonical `.dbml`. Every ERD Studio save goes through `saveWithoutFormatting` (`src/providers/documentSave.ts`; `saveDocument` / `saveDocumentByUri` use it), which marks the URI while the save runs, and the provider answers with no edits for a marked URI (`isErdStudioSaving`). The user's own saves still format.

### 2.10 The `dbml` language

`package.json` contributes the language `dbml` (alias `DBML`, extension `.dbml`) with `syntaxes/dbml.language-configuration.json` (comments, brackets, auto-closing pairs) and a TextMate grammar, `syntaxes/dbml.tmLanguage.json` (scope `source.dbml`), so a `.dbml` opened as text is highlighted. `configurationDefaults` sets `"[dbml]": { "editor.defaultFormatter": "liamwynne.erd-studio" }`, so Format Document uses §2.9's formatter unless the user picked another `.dbml` formatter. `test/unit/dbmlGrammar.test.ts` tokenises fixtures with the grammar through the devDependencies `vscode-textmate` and `vscode-oniguruma` (exact pins; tests only, nothing ships from `node_modules`). The two `syntaxes/` files count toward the VSIX's 60-file limit.

## 3. Format detection and versioning

### 3.1 Versions

In `packages/core/src/types/semantic.ts`:

```ts
export const CURRENT_SCHEMA_VERSION = 7;        // newest schema core reads, in any format (was 6)
export const CURRENT_JSON_SCHEMA_VERSION = 6;   // newest a JSON subject area may declare
export const DBML_SCHEMA_VERSION = 7;           // written as erd_schema_version on a DBML diagram
```

- `validateSubjectAreaDocument` compares JSON against `CURRENT_JSON_SCHEMA_VERSION`. It keeps the message word for word (`only supports up to version ${CURRENT_JSON_SCHEMA_VERSION}`), so `errors.future.host.json` does not change.
- A DBML diagram whose `erd_schema_version` is greater than `CURRENT_SCHEMA_VERSION` throws `SubjectAreaValidationError("<path> has erd_schema_version N but this extension only supports up to version 7. Please update the extension.")`.
- `DisplaySubjectArea.schemaVersion` is 7 for a DBML diagram.
- Table files and relationships files carry no version; the diagram's version gates the format.
- `WRITTEN_SCHEMA_VERSION` and `TABLE_NAMING_SCHEMA_VERSION` do not change.

### 3.2 Storage detection (the single answer)

In core (`packages/core/src/types/semantic.ts`, beside `detectProjectNaming`):

```ts
export type ProjectStorage = 'yaml' | 'dbml' | 'mixed';
export interface ProjectStorageEvidence {
  /** Any *.yml table file in logical-models/ or tables/ (top level or one folder down). */
  hasYamlTables: boolean;
  /** logical-models/ exists, empty or not, and tables/ is not the DBML library (projectNamingOf's hasV5Folder rule). */
  hasV5Folder: boolean;
  /** Any *.dbml table file in tables/ (classifySemanticFile → 'table'), or any relationships file. */
  hasDbmlTables: boolean;
  /** The storage of every subject area file: 'json' or 'dbml'. */
  subjectAreaStorages: Iterable<'json' | 'dbml'>;
}
/** 'dbml' when nothing exists (a new project). */
export function detectProjectStorage(evidence: ProjectStorageEvidence): ProjectStorage;
/** Whether new files are DBML: 'dbml' and 'mixed' (the caller also checks that tables/ is not a layer). */
export function writesDbml(storage: ProjectStorage): boolean;
```

**Rules.** *YAML evidence* is `hasYamlTables`, `hasV5Folder`, or any `'json'` subject area. *DBML evidence* is `hasDbmlTables` only: library files, never a diagram alone.

| Evidence | Answer |
|---|---|
| no YAML evidence and no DBML evidence (`.dbml` diagrams alone count as none) | `dbml` |
| YAML evidence, no DBML evidence (`.dbml` diagrams beside it included) | `yaml`; `doctor` warns "DBML diagram in a YAML project" for each `.dbml` diagram |
| DBML evidence, no YAML evidence | `dbml` |
| both | `mixed` |

An empty `logical-models/` is YAML evidence exactly as `projectNamingOf` treats it (`src/services/projectNaming.ts:52-58`): an older version made it, and its files go there. So the test helper `createTempWorkspace` (`test/unit/logicalModelService.test.ts:20-24`), which makes an empty `logical-models/`, keeps every existing `saveTable` test on YAML.

**The host wrapper** is `projectStorageOf(tableLibraryService, subjectAreaService)` in `src/services/projectStorage.ts`, beside `projectNamingOf`. It is memoised with `namingMemo` and invalidated the same way.

- It returns the storage to **write**: when `tablesDirIsLayer()` holds, it returns `'yaml'` whatever the evidence. A DBML project never has a `tables` layer (addLayer refuses it, and Convert refuses a project that has one).
- The canvas, every create and import command, the offers, the context key `erdStudio.storage` and `doctor` call **only** this.
- `projectNamingOf` stays the naming answer for YAML writes. In a DBML project it is ignored, because the DBML library is always `tables/`.
- **One switch-over stage.** Until S6, the host's default create paths (`newTablePath` for a table not added through a DBML diagram, `createDomain`, `setupSemanticDirectory`, the import and draw commands) keep today's YAML/JSON behaviour; S5 writes DBML only for existing DBML tables and for tables added to a DBML diagram (D20 forces those to DBML). S6 flips every default to `projectStorageOf` at once and updates the existing tests whose temp workspaces have no YAML evidence (§10 S6 lists them).

### 3.3 `tables/`: library or layer

In the layer-first tree a top-level `tables/` folder is **never DBML storage**: it is the v6 YAML library, or a YAML project's `tables` layer, exactly as before 2.0 (`tablesDirIsLayer()` keeps today's rule, with no DBML input; `hasDbmlEvidence` is gone). A `.dbml` under it is a 1.9 shape (§3.5), and `tables` is a reserved layer name (Add Layer and Convert refuse it). `detectLayersFromFilesystem` never offers `tables` when `tables/` holds any `.dbml`. `tablesLayerConflict` is gone; `doctor` raises `missingLayersConfig` when a project with DBML tables has no `layers.json`, and `dbmlLayerNotConfigured` for a layer folder holding tables or relationships that `layers.json` does not list.

### 3.4 Table resolution order (parity between core and host)

**YAML tables** keep `tableFileCandidates` (`logical-models/` first, then `tables/`, each top level before folders; its `dbml` option is removed). **DBML tables** are found by path, not by probing:

- **Core's loader**, for a DBML diagram's member: the resolved `use` path (only when it stays inside the semantic dir), then `<dir>/<name>.dbml` for each of the diagram's `useTableDirs`, then the YAML candidates. An `erd_unlinked_tables` member goes straight to the `useTableDirs` probe, then YAML. A table is parsed with `schemaFolder` = its path's schema folder. JSON diagrams read no DBML tables and no relationships (an accepted parity gap; the extension draws them).
- **The host** lists everything once (the library index: the semantic dir, both YAML libraries, each layer's `tables/<schema>/` and `relationships/`; `1 + layers × (2 + schemas)` directories in a DBML project) and resolves a name from the listing, never with `existsSync`. A DBML table is shadowed by an earlier DBML file of the same schema folder and name (any layer, any case; D36) or by a YAML file of the same name; a DBML table shadowed by a YAML file is a cross-library duplicate (a project part-way through Convert), one shadowed by another DBML table an ordinary duplicate (`duplicateTableName`, **Give Duplicate Its Own Name**). On a DBML diagram, the canvas resolves a member by its `use` path first, when that is a listed table file other than the by-name winner.
- A table is its **schema folder and name** (D36): a schema folder holds a name once across every layer, and two schema folders may each hold it. Bare names resolve to the one table that has them; a name two schema folders share needs its schema (a `use` path, a Ref qualifier or a diagram's `<schema>.<name>`). D30 made names unique across the whole project; that is now the YAML rule only.

### 3.5 File classification (single classifier)

`classifySemanticFile(relPath, { tablesDirIsLayer })` (core `storage.ts`, parser-free) implements the §2.1 grammar. `SemanticFileKind` gains `'readme'` and loses `'layout'`; `SemanticFileClass` gains `schema` and `legacy`; DBML tables and relationships files carry `layer`. `firstLine` is gone (the path decides). New path helpers: `dbmlTablePath`, `relationshipsFilePath`, `diagramFilePath`, `diagramPathOf`, `dbmlTreePathOf`, `usePathBetween`, `isDbmlLayerName`, `RESERVED_LAYER_NAMES`, `isReservedLayerName`, `SEMANTIC_README_NAME`, `dbmlNotADiagramMessage`. Removed: `layoutFilePathOf`, `diagramPathOfLayout`, `relationshipsFilePathOf`, `isReservedTableName`, `DBML_RELATIONSHIPS_FILE_STEM` / `_NAME`.

**The 1.9 pre-release tree** (D33): `legacyDbmlShapeOf(relPath)` is path-only and returns `'layout'` for any `.dbdiagram`; `'relationships'` / `'table'` for `tables/n.dbml` or `tables/f/n.dbml` (by the `_relationships` stem); `'diagram'` for a two-segment `d/n.dbml` (not hidden, not `templates`). The classifier returns `{ kind: 'other', legacy }` for these, so a 1.9 `_relationships.dbml` is never read as a table. The host verdict, `detectLegacyDbmlTree(semanticRoot)` (`src/services/legacyDbmlTree.ts`), is bounded (one listing of the root, of each top-level folder, of `tables/` and its folders), memoised by directory signatures, and true when there is a `.dbml` under top-level `tables/` or a depth-2 `.dbdiagram`. It drives one `doctor` error (`legacyDbmlTree`, next step `reconvert-dbml-project`, silencing every per-file check of the listed files), a once-per-session toast, Convert's refusal while the files remain, and the custom editor's not-a-diagram page. Core's loader throws `legacyDbmlFileMessage(rel)` for a legacy shape.

**The not-a-diagram texts** (`dbmlNotADiagramMessage`, shared by core's loader, `parseSubjectArea`, the CLI and the editor page, which adds "To edit it as text, right-click the tab and choose Reopen Editor With… > Text Editor."): a legacy shape gets the 1.9 text; a table or relationships file gets "`<path>` is a DBML table or relationships file, not a diagram. Open a diagram in `<layer>/diagrams/`."; any other `.dbml` gets "`<path>` is not a DBML diagram. ERD Studio diagrams live in `<layer>/diagrams/<name>.dbml` (the folder names are lower-case)."

**Users:** `isSubjectAreaFilePath`, the watchers, `SemanticFileDecorationProvider`, the library index, `listSubjectAreas`, `orderFileWrites`, the custom editor, `doctor`, `inventory`, Convert's input reader (`listSemanticFiles`), the feedback redaction.

### 3.6 Behaviour of older software on a DBML project

| Reader | What happens |
|---|---|
| Extension ≤ 1.7.x | Selector `*/*.json` only, so no `.dbml` opens as a canvas, the Subject Areas view lists no DBML diagrams, and the Table Library lists no `.dbml` tables (it lists `.yml` only). `hasTablesLibrary` is false for a DBML `tables/`, so its first-run layer prompt (only without `layers.json`) and **Initialize Layer Config** can offer `tables` as a layer and write it into `layers.json`. 2.0 then still treats `tables/` as the library and reports `tablesLayerConflict` (§3.3). Its **Update All** of the AI helper files would put the v34 text back (it calls a newer marker "outdated", `harnessService.ts:1001`); 2.0's `doctor` then raises `update-harness` again. Convert's offer and panel tell the user that everyone needs 2.0 (§6.2). |
| Harness v34 assistants | Their schema skill reads only `erd.naming` (it never reads `nextSteps`) and says "create new table files in `tables/`" as YAML (`harnessService.ts:142`, `:157-158`), so they may write v6 YAML into the project, making it `mixed`. 2.0 still reads those files. `doctor` 2.0 raises `update-harness` for **every** outdated harness target (§7.1), and the 2.0 extension shows a toast when a `.yml` table or `.json` diagram that ERD Studio did not write appears in a DBML project (§5.4). |
| CLI ≤ 1.7.x | `listSubjectAreas` ignores `.dbml` and `doctor` reports no diagrams. It is read-only, so it is harmless. |
| `@erd-studio/core` ≤ 0.3.0 | `loadDisplaySubjectArea` on a `.dbml` path throws `SubjectAreaFileError('invalid-json', transient)`. This is a breaking note in the core changelog, and the Confluence app must bump (§1). |

---

## 4. Architecture

### 4.1 Module map

> The map below is the first build's. The layer-first tree (2026-10-29) deleted `dbdiagramLayout.ts` and added `packages/core/src/erdLayout.ts` (the parser-free codec), `packages/core/src/dbml/erdLayoutDbml.ts`, the tree helpers in `storage.ts`, `src/services/dbmlRelationshipsIndex.ts`, `src/services/dbmlDiagramSummaries.ts`, `src/services/legacyDbmlTree.ts`, `src/services/semanticReadme.ts`, `src/services/semanticFiles.ts` and `src/providers/dbmlFileKinds.ts`; `dbmlDiagramSettle.ts` holds the one settle rule. §2–§5 and §9 are current.

**Core, main entry (parser-free, imports no `@dbml/parse`):**

| File | New or changed | Content |
|---|---|---|
| `packages/core/src/types/semantic.ts` | changed | version constants (§3.1); `ProjectStorage`, `detectProjectStorage`, `writesDbml`; `TableLoadErrorKind` gains `'dbmlSyntax' \| 'dbmlInvalid' \| 'dbmlStructure'`; `TableLoadError` gains optional `code?: string` |
| `packages/core/src/types/dbmlStorage.ts` | new | the **types** of the reader the loader is handed (§4.3), with no values |
| `packages/core/src/storage.ts` | new | the classifier, candidates, posix helpers and reserved name (§3.4, §3.5) |
| `packages/core/src/dbmlText.ts` | new | `str`, `ident`, `columnType`, `noteText` and `DBML_KEYWORDS`, **moved** out of `exportDbmlRich.ts` (export output unchanged, goldens identical) |
| `packages/core/src/dbmlRichProperties.ts` | changed | adds `DBML_DIAGRAM_PROPERTIES`, `DBML_RELATIONSHIPS_FILE_NAME`, `DBML_RELATIONSHIPS_FILE_HEADER`, `DBML_STORAGE_PLACEHOLDER_NOTE` (the existing placeholder note text, now shared) |
| `packages/core/src/dbdiagramLayout.ts` | changed | adds `editDiagramLayout(oldText: string \| null, positions: Record<string, NodePosition>, stickies: DbdiagramStickyLayout[]): string \| null`, `stickyLayoutsOf(annotations)` and `placeUnlaidNotes` (§2.5) |
| `packages/core/src/relationships.ts` | changed | `nextCompositeKey` **moved here** from `src/services/libraryRelationships.ts:231` (which re-exports it), so the reader and the planner share one function |
| `packages/core/src/storageEquivalence.ts` | new | `normaliseForStorageEquivalence(display, options: { convert?: boolean })` (D24, §2.8) |
| `packages/core/src/domain.ts` | changed | `SubjectAreaFileErrorReason` gains `'invalid-dbml'` (§4.7); format-aware `classifyTableLoadError` / `describeTableLoadError`; the warning at `:659` becomes neutral (§4.7) |
| `packages/core/src/loadDisplayDomain.ts` | changed | the `.dbml` branch, the `dbml` option, `maxRelationshipsChars` and the candidate probe (§4.4) |
| `packages/core/src/index.ts` | changed | exports all of the above, and **no value** from `src/dbml/` |

**Core, subpath `@erd-studio/core/dbml`** (`packages/core/src/dbml/`; the **only** files that import `@dbml/parse`):

| File | Content |
|---|---|
| `parser.ts` (**internal**, never exported) | wraps `@dbml/parse`: `compileOne(text, virtualPath='/erd-studio/file.dbml', parser?)`, `astOf`, `diagnosticsOf` (1-based line and column, numeric code, message), `errorClassOf(code)`: 1000–1999 → `syntax`, 3000–3999 → `invalid`, 4000–4001 → `binding`, 5000+ → `interpreter`. `propertyText(v, text)` returns a 9/10 plain string as is; for an 11.0.0 `{value, type, token}` it returns `.value` for `string` and `color`, and for `number` and `bool` the literal's own source text (the token's text after the attribute's `:`, trimmed; §2.2 "Typed values on read") together with a `typed: true` flag the readers turn into `unquotedValue`. `diagnosticsOf` and every file-path read use `Filepath#absolute`, never the `filepath` JSON (`{path}` in 9/10, `{root, segments}` in 11). `blankSpans(text, nodes)` keeps offsets and line breaks. `stripBom(text)`. An LRU cache of ASTs keyed by text hash (the writers re-use the reader's parse of the same text, §4.5). |
| `parserModule.ts` | `interface DbmlParserModule { Compiler; MemoryProjectLayout; Filepath; … }`: the **own** minimal structural type of the parser module, so the optional `parser` parameter never names a type from `@dbml/parse` |
| `readTable.ts` | `parseTableDbml(text, fileStem, parser?): DbmlTableReading` |
| `readRelationships.ts` | `readRelationshipsDbml(text, parser?): DbmlRelationshipsReading` (AST, Ref by Ref) and `attachRelationships(...)` (§2.4) |
| `readDiagram.ts` | `parseSubjectAreaDbml(text, filePath, layoutText, parser?)`, `subjectAreaMembersDbml(text, parser?)` |
| `splice.ts` | `TextEdit {start,end,text}`, `applyTextEdits(text, edits)` (sorted, non-overlapping, else throws), and line, indent and EOL helpers |
| `writeTable.ts` | `renderNewTableDbml(table)`, `editTableDbml(oldText, desired, options)` |
| `writeRelationships.ts` | `editRelationshipsDbml(oldText \| null, edit)` |
| `writeDiagram.ts` | `renderNewSubjectAreaDbml(input)`, `editSubjectAreaDbml(oldText, edit)` |
| `compileProject.ts` | `compileDbmlProject(files: Record<string,string>, entries: string[], parser?): Record<string, DbmlDiagnostic[]>`, a multi-file compile for `doctor`, Convert's self-check, e2e and the multi-parser tests. Keys are posix paths **relative to the semantic dir**; it mounts them under the space-free virtual root `/erd-studio/`, so the result never depends on where the project lives: the pinned 11.0.0 has no space bug, but the multi-parser tests and `scripts/e2e-dbml.mjs` also run it with 10.3.1 (the `dbml-parse-v10` alias), which silently drops imported tables when any folder in the absolute path holds a space. Diagnostics come back keyed by the relative path, taken from each diagnostic's `Filepath#absolute`. |
| `errors.ts` | `class DbmlEditRefused extends Error { file; line? }` |
| `index.ts` | exports the readers, writers, `compileDbmlProject`, `DbmlEditRefused`, `DbmlParserModule` and `dbmlStorageReader`, every one typed only with ERD Studio's own types. It exports nothing from `parser.ts`. |

**Host:**

| File | New or changed | Content |
|---|---|---|
| `src/services/projectStorage.ts` | new | `projectStorageOf` (§3.2) |
| `src/services/fileWrites.ts` | new | `type FileWrite = {kind:'replace';path;text} \| {kind:'create';path;text} \| {kind:'delete';path}`, `mergeFileWrites` (one write per path, else throws) and `orderFileWrites` (D23: creates with relationships files first, then replaces, then deletes) |
| `src/providers/applyFileWrites.ts` | new | `applyFileWrites(writes, { primary?, before })`: builds the one WorkspaceEdit, applies it, and reconciles on `false` (§5.3). The only place a provider or command applies `FileWrite`s through VS Code |
| `src/services/fsFileWrites.ts` | new | `writeFilesWithRollback(writes)`: the fs twin for non-editor paths (§5.1). It snapshots every target first and restores every snapshot on failure (the `newSubjectAreaWriter` rollback, generalised), keeps a BOM the file had, and records ownWrites after the bytes land |
| `src/services/dbmlLibraryWrites.ts` | new | pure planner `planDbmlLibraryWrites` (§4.6), vscode-free and CLI-safe |
| `src/services/logicalModelService.ts` | changed | listing, probe, caches and `planTableWrites` (§5.1) |
| `src/providers/subjectAreaCodec.ts` | new | `JsonSubjectAreaCodec`, `DbmlSubjectAreaCodec` (§5.2) |
| `src/services/dbmlConversion.ts`, `src/services/dbmlConversionFiles.ts`, `src/commands/convertProjectToDbml.ts` | new | §6 |

**Bundle rule.** These are enforced by `test/unit/packagesBoundary.test.ts` and `test/unit/cli.noVscode.test.ts`:

1. Nothing outside `packages/core/src/dbml/` imports `@dbml/parse`. The host's `src/services/dbmlImportParse.ts` keeps its own import, which is allowed.
2. No module reachable from `packages/core/src/index.ts` makes a value import from `./dbml/`.
3. Nothing under `webview/` or `packages/renderer/` imports `@erd-studio/core/dbml`. `tsconfig.webview.json` deliberately has **no** path for it, so such an import fails type-checking.
4. After `npm run build`, `dist/webview.js` contains no `@dbml/parse` code. The test greps for a marker string unique to the parser, such as `UNEXPECTED_ELEMENT_DECLARATION` (`cli.noVscode.test.ts` bundles `webview/index.tsx` in memory as `esbuild.js` does and asserts no `@dbml/parse` input and zero markers; closing pass).
5. `dist/cli.js`, `dist/extension.js` and `mcp-server/dist/*.js` each contain **exactly one** copy of the parser: the marker string occurs as often as in one bundled copy (3 times for both 10.3.1 and 11.0.0, measured; the test records the baseline, S8), never twice that. A drift between core's pin and the root pin would otherwise silently bundle two copies of about 435 KB (11.0.0 and 10.3.1 bundle to within 2 KB of each other, minified).
6. No emitted `packages/core/dist/dbml/*.d.ts` contains the text `@dbml/parse` (D12).

**Plumbing for the subpath:**

- `packages/core/package.json` gets the export `"./dbml": { "types": "./dist/dbml/index.d.ts", "default": "./dist/dbml/index.js" }` and `"dependencies": { "yaml": "^2.9.0", "@dbml/parse": "11.0.0" }`, and loses its `@dbml/parse` devDependency entry (10.3.1 today). Its parser-alias devDependencies become `"dbml-parse-v9": "npm:@dbml/parse@9.1.1"` (unchanged) and **`"dbml-parse-v10": "npm:@dbml/parse@10.3.1"` (new)**; **`dbml-parse-v11` is removed**, because the pin itself is 11.0.0 and an alias of the same version would be a second name for it that silently stops meaning "the pin" at the next pin bump. Run `npm install` at the root and commit the regenerated `package-lock.json` (CI's `npm ci` fails on a stale lock).
- `packages/core/build.mjs` becomes **one** esbuild call: `entryPoints: ['src/index.ts', 'src/dbml/index.ts']`, `bundle: true`, `splitting: true`, `format: 'esm'`, `platform: 'neutral'`, `outdir: 'dist'`, `external: ['yaml', '@dbml/parse']`. Shared modules (`domain.ts` and its error classes) land in one chunk both entries import, so `instanceof SubjectAreaFileError` holds for an error thrown by `dbmlStorageReader.parseSubjectArea` (the renderer's `build.mjs` is the precedent). The output paths are `dist/index.js` and `dist/dbml/index.js` (set `entryNames: '[dir]/[name]'` with `outbase: 'src'`). Check that `tsconfig.build.json` emits `dist/dbml/*.d.ts`.
- Root `tsconfig.json` and `mcp-server/tsconfig.json` get `"@erd-studio/core/dbml": ["…/packages/core/src/dbml/index.ts"]`, listed **before** `@erd-studio/core`.
- `vitest.config.ts` gets the alias `{ find: /^@erd-studio\/core\/dbml$/, replacement: …/src/dbml/index.ts }`.
- Root `package.json` moves its `@dbml/parse` dependency from `"10.3.1"` to **`"11.0.0"`**, in the same commit as core's (rule 5).
- `test/unit/packagesNodeNext.test.ts` adds `@dbml` to its dependency symlink list (`:110`) and a consumer that imports `@erd-studio/core/dbml` under `skipLibCheck: false`.
- `packages/core/README.md` documents the subpath.

**Parser pin 11.0.0 (S2).** Liam chose 11.0.0 (Appendix, question 1). S2 moves both pins, because core gains the dependency there; S1 is parser-free and only has to use the 11.0.0 error-code numbering for the hint (§4.7), which 10.3.1 shares. What changes with the pin:

- **Tests keep reading every written file with 9.1.1, 10.3.1 and 11.0.0**: 9.1.1 through `dbml-parse-v9`, 10.3.1 through the new `dbml-parse-v10`, 11.0.0 through the pinned `@dbml/parse` itself. The existing tests that import `dbml-parse-v11` or treat the pinned parser as 10.3.1 switch in S2: `packages/core/test/exportParsers.ts` (imports; `RICH_DBML_PARSERS` order unchanged; `DBML_PARSERS[0]` becomes `'@dbml/parse 11.0.0'`; the header comment), `test/unit/dbmlImportParse.test.ts`, `test/unit/dbmlImport.test.ts` and `test/unit/dbmlRoundTrip.test.ts` (each parser list becomes 9.1.1 → v9, 10.3.1 → v10, 11.0.0 → pinned; `dbmlImport.test.ts` "reads the same plan from 11.0's typed metadata" compares the v10 alias against the pinned parser instead).
- **Import DBML reads with 11.0.0** (`readDbml`'s `PINNED_PARSER`). It already reads property values in both shapes (`dbmlPropertyText`: a string, or `{value, type}` with a string, number or boolean value), so the only behaviour change is that a file with unquoted number or boolean custom values (`[n: 2]`, `[natural_key: true]`), which 10.3.1 refused, now imports. Their text is `String(value)` (`007` → `7`, `1e3` → `1000`, `TRUE` → `true`), as Import already reads 11.0 output today; storage reads the literal's text instead (§2.2), because storage round-trips and Import does not. Nothing else in Import changes, verified: `readDbml` is a single-file parse under `DEFAULT_ENTRY` and reads only token `start.line` / `start.offset` and `nodeOrToken.startPos`, never a `filepath`, so the 11.0.0 `{root, segments}` filepath shape does not reach it; Project values stay plain strings; a Note's `color` stays a string; the `[3019]` "These fields must be some inline settings" message `importDbml.ts` matches (`SEVERAL_FIELDS_ON_ONE_LINE`) is identical; a `use` line still fails `[4001]` in a single-file parse, as in 10.3.1 (and §5.7's multi-file refusal runs before the parse anyway); every `.dbml` fixture and golden in the repo (28 files) and the built-in coffee-shop example parse with no errors in all three. The one existing test that relied on 10.3.1, `dbmlImportParse.test.ts` "reports a custom property 10.x refuses (an unquoted number) at its line", is rewritten to an unquoted word (`[n: two]`, refused by all three with `/must be a string/`), and a v10 case keeps the number refusal.
- **Messages change wording** for value errors under 11.0.0 ("must be a string, a color literal, a number literal, or a boolean literal"); no code or test depends on the old full text (`/must be a string/` still matches).
- **The export is unchanged**: `toDbml` and `toDbmlRich` already write only quoted values, every rich golden is already held to all three parsers, and `parseDbml` ("the current `@dbml/parse`") now means 11.0.0.
- `docs/dev/dbml.md`'s Parser bullets (`:25-26`: 10.3.1, "never a runtime dependency of `@erd-studio/core`", the `dbml-parse-v11` alias) get the three facts corrected in S2 (11.0.0, a core runtime dependency, tests read with `dbml-parse-v9`, `dbml-parse-v10` and the pin), so the developer doc is never wrong about the pin; S9 rewrites the section fully (§8.1).

### 4.2 Shared text helpers

`packages/core/src/dbmlText.ts` holds the exact current implementations of `str`, `ident`, `columnType`, `noteText` and `KEYWORDS`, exported (as `dbmlString`, `dbmlName`, `dbmlColumnType`, `dbmlNoteText`, `DBML_KEYWORDS`). `exportDbmlRich.ts` imports them. Every `*.rich.dbml` golden must stay byte-identical; that is the acceptance check for the move.

### 4.3 Readers

```ts
// packages/core/src/types/dbmlStorage.ts (types only; main entry)
export interface DbmlProblem {
  file?: string; line?: number; column?: number; code?: number | string; message: string;
  severity: 'error' | 'warning';
  mergeConflict?: true;                     // the file holds git conflict markers: never pick a side (§7.1)
}
export type DbmlTableReading =
  | { ok: true; table: SemanticTable /* relationships unset; name = declared spelling */; declaredName: string; declaredReference: string /* 'x' or 'gold.x', as Ref ends and use specifiers spell it */; alias?: string; schemaQualified: boolean; writable: boolean /* false while an inline ref / use / Ref line is present (§2.2) */; problems: DbmlProblem[] }
  | { ok: false; error: TableLoadError & { column?: number; message: string } };
export interface DbmlStoredRef {
  owner: string; target: string;            // table parts as spelled in the file (qualifier removed, alias kept for the attach step)
  relationships: Relationship[];            // canonical, one per column pair, file order, no compositeKey yet
  start: number; fullEnd: number;           // the Ref node span (writers re-read; readers ignore)
  oneToOneDirection?: 'mark' | 'keys' | 'position';  // how a '-' Ref was oriented (§2.3), for the attach step
}
export interface DbmlRelationshipsReading { readable: boolean; refs: DbmlStoredRef[]; problems: DbmlProblem[]; }
export interface DbmlSubjectAreaReading {
  obj: Record<string, unknown>;             // v5-shaped (§2.5), schemaVersion 5 (D8), layer = folder
  schemaVersion: number;                    // erd_schema_version (7 when missing): applied to Unified/Display only
  members: string[];                        // = obj.logical.models
  useFolders: string[];                     // library folders named by table use lines ('' = top level)
  writable: boolean;                        // false with a repeated Note name or a second Project (§2.5)
  warnings: string[];
}
export interface DbmlStorageReader {
  parseTable(text: string, fileStem: string): DbmlTableReading;
  readRelationships(text: string): DbmlRelationshipsReading;
  parseSubjectArea(text: string, filePath: string, layoutText: string | null): DbmlSubjectAreaReading; // throws SubjectAreaFileError / SubjectAreaValidationError
  subjectAreaMembers(text: string): string[] | null;  // AST only, no compile; null when the text does not parse
}
```

Every reader strips a leading BOM first (§2.1) and takes an optional last `parser?: DbmlParserModule` argument (the pinned 11.0.0 `@dbml/parse` when omitted), which is how the tests feed the `dbml-parse-v9` and `dbml-parse-v10` aliases. `DbmlStorageReader` itself has no parser parameter; `dbmlStorageReader` binds the default.

**`parseTableDbml`** works like this:

1. Empty text → `{ok:false, kind:'read'}`.
2. Check for merge-conflict markers first (`findConflictMarkers`) → `dbmlSyntax` with `mergeConflict: true`.
3. Parse the AST. Blank every `use` line, `Ref` element and column `ref:` setting (§2.2), each recorded as a problem, and set `writable: false` when there was any.
4. `compileOne` the text under a fixed virtual path, never the real one (11.0.0 does not care, but the 10.3.1 alias the tests feed would drop the table under a path with a space).
5. Any `syntax` error → `dbmlSyntax`. Any `invalid` (3xxx) or `interpreter` error → `dbmlInvalid`; for `[3025]` and `[3075]` (11.0.0's codes for an unquoted column or table value: a word, a phrase or `null`) the message ends with "Quote the value, as in `grain: 'One row per order line'`." The codes are the pinned parser's numbering (the parser facts above §0); `[3073]` is not in the list, because in 10.3.1 and 11.0.0 it is a TablePartial error. Any remaining `binding` error (a partial) → `dbmlStructure`. Each carries the first error's line, column and code.
6. Structure checks (§2.2) → `dbmlStructure` with a message naming the rule. The stem and the declared name compare case-insensitively.
7. Map `rawDb.tables[0]` per §2.2. Drop the placeholder. Read custom values with `propertyText`, accepting the `erd_` prefix (`bareDbmlProperty`) and 11.0's typed values (each one an `unquotedValue` warning, §2.2). Mirror `yamlToTable`'s normalisation exactly:
   - `scdType` is an integer 0–2 or absent; `additiveType` is in the union; `modelRole` is any string, as YAML keeps it.
   - `meta` is read through core's `readMeta` rules. `meta_json` is parsed as JSON, and invalid JSON is a warning, with the entry kept as the string under the key `json`. `meta_<key>` entries win over the same key inside `meta_json`. Entries read in the order the properties come, `meta_json`'s where it stands, so `meta` keeps its key order (stress round 1). Since D34 a bare identifier setting that `isBareMetaKey` accepts is read into `meta` first, and the built-in text fields read `K` before `rationale_K` (precedence in D34, one setter resolution shared with the writer; `fieldSpellings` lists every spelling found, for `doctor`).

8. **Sample rows (D37).** Only a text that holds the word `records` (`mayHoldRecords`) takes this step; any other file reads as before, at no extra cost.
   - With `sampleData: true`, a valid nested block becomes `table.sampleData` (`SampleData`: `columns`, `rows` of `SampleCell | null`, `totalRows`), read by `sampleDataOf` from the syntax tree's token offsets, never from `rawDb` (which reads `007` as 7, rounds large numbers and empties an enum value). `records ()`, an empty list or a block with no row gives none. Without the option no reading carries rows, so a reading is exactly what it was.
   - **A block that does not read.** When every error of the compile, syntax errors included, lies inside a nested block (`recordsSpansOf`: from the keyword to its `}`, or to the end of the file when it is not closed), every nested block is blanked (offsets kept, as for a `use` line) and the text compiled again. When that compiles, the table loads with its columns and no rows, `writable: false`, and one `recordsUnreadable` warning per block an error lies in, at the keyword's line. When it does not (an unclosed `'''`, a Table whose `}` is gone, an error outside every block), the reader takes the path it would have taken without this step: a load error carrying the sanitised message (§4.7). The writer never uses the blanked text.

**`readRelationshipsDbml`** works from the AST, never `rawDb`:

1. Conflict markers, or any `syntax` error → `{readable:false}` with no Refs and a problem (with `mergeConflict` for markers). `hasUnreadableRelationships` then becomes true, and writes to the file are refused.
2. Otherwise each `<element-declaration>` whose `type.value` is `Ref` (in short `Ref: …` or block `Ref { … }` form) is read on its own:
   - the endpoints, the operator token, any `?` marks and the name come from the node (`propertyText` / token `.value`);
   - binding errors (`[4000]`, `[4001]`: a missing `use` target or a deleted table file) are ignored, because the AST still holds every Ref node with its offsets (verified);
   - a Ref node that cannot be read becomes a problem and is skipped.
3. A `-` Ref whose direction needs keys (§2.3, case 2) is returned with `oneToOneDirection: 'keys'` and both ends unoriented; `attachRelationships`, which has the tables, orients it.
4. It never throws.

**`attachRelationships(readings: Array<{path, reading}>, tables: (name) => {name, folder, storage, primaryKey, columns, alias?} | undefined)`** applies §2.4: it maps ends (qualifiers, aliases, case), orients key-dependent one-to-ones, respells, dedupes the same `linkKey` across all readings with the `mergeLibraryRelationships` ranking (with a warning naming both files), derives `compositeKey`s with `nextCompositeKey`, and returns `{ byOwner: Map<lowerName, TableRelationship[]>, misplaced, orphaned, duplicates }`. Core and host call this one function.

**`parseSubjectAreaDbml`** works like this:

1. Empty → `SubjectAreaFileError('empty')`.
2. Conflict markers → `'invalid-dbml'` with `mergeConflict`, not transient.
3. Parse the AST. A syntax error → step 5. Blank the spans §2.5 lists (`use`, `Table`, `Ref`, `TableGroup`, `Enum`, `TablePartial`, `Records`, `DiagramView`, `Metadata`, repeated Notes, later Projects), each with its warning, and compile the rest on its own.
4. Errors left after blanking are only possible from constructs ERD Studio does not know. The parser gives no `rawDb` when any error is left, so any error left, a `binding` one included, goes to step 5 (S2 deviation; every construct that names a table, D25's `Metadata` blocks included, is blanked in step 3).
5. A `syntax` or remaining `invalid` error → `SubjectAreaFileError('invalid-dbml', path, msg, {line, column})`, transient (a half-written file). The message reads "Invalid DBML in subject area file <path> at line L, column C: <first diagnostic>"; for `[3063]` (an unquoted Project key, rejected by every parser) and `[3051]` (an unquoted Note setting word) it adds "Quote the value, as in `erd_schema_version: '7'`."
6. Build `obj` per §2.5 from `rawDb` (Project name, Note and custom keys, plain strings in every parser; Notes with `metadata.linked_table` through `propertyText` and `color`). Read the layout through `readDbdiagramLayout`; its problems become warnings. Place Notes with no layout (`placeUnlaidNotes`).
7. Check the version (`schemaVersion` beside `obj`, D8).

**`dbmlStorageReader`** is the object `{ parseTable: parseTableDbml, readRelationships: readRelationshipsDbml, parseSubjectArea: parseSubjectAreaDbml, subjectAreaMembers: subjectAreaMembersDbml }`.

### 4.4 `loadDisplaySubjectArea` with DBML

The options `dbml?: DbmlStorageReader` and `maxRelationshipsChars?: number` are unchanged. A `.dbml` `domainPath` without `dbml` still throws the "pass dbml" `SubjectAreaValidationError`.

**Not a diagram.** Before reading anything, a `.dbml` whose path is not `<L>/diagrams/<n>.dbml` is refused with `dbmlNotADiagramMessage(domainPath)` (§3.5): the 1.9 text for a legacy shape, the table-or-relationships text, or the not-a-diagram text.

The steps for a DBML diagram:

1. Read the diagram and check `maxDomainChars`. There is no layout file: positions come from `erd_layout`.
2. Call `dbml.parseSubjectArea(text, domainPath)`.
3. Read `layers.json` as today; `resolveSubjectAreaLayer(obj.layer = L, …)` throws for an unconfigured layer.
4. `maxModels` counts members.
5. Resolve each member (§3.4): its resolved `use` path inside the semantic dir, then each `useTableDirs` entry, then YAML. A path holding `\` is never read. Parse with `dbml.parseTable(text, stem, { schemaFolder })`.
6. Read exactly the diagram's `relationshipsUses` (byte-sorted), each under `maxRelationshipsChars`; a missing one warns "`<domainPath>`: imports `<rel>`, which does not exist; its relationships are not drawn". Attach them (`attachRelationships`).
7. Build and place positions as today. Set the Unified and Display `schemaVersion` from `reading.schemaVersion` (D8).

**JSON diagrams** read no DBML tables and no relationships files, with or without the option (a JSON diagram listing DBML tables is a mixed project the extension draws; core does not).

The four error classes and `'invalid-dbml'` are unchanged.

### 4.5 Writers (splicer design)

> **2.0 tree deltas (D28–D33), which win over the text below where they differ:**
> - `renderNewTableDbml(table)` requires `table.schema` (non-empty, a library folder name; else `Error('renderNewTableDbml: a DBML table needs a schema')`) and writes `Table <dbmlName(schema)>.<dbmlName(name)>`; `schema` is never a setting.
> - `editTableDbml(text, desired, { rename?, requalify?, schemaFolder? })`: `desired.schema` undefined, or equal to the effective schema, keeps it; a different schema is refused ("The schema of a DBML table is its folder: move the table to change it.") unless `requalify`, which replaces (or inserts) the qualifier leaf of the Table name and of every `Metadata Table` / `Metadata Column` block in the file. The old "schema in the Table name" refusal is deleted.
> - **One spelling.** Every writer that creates or re-qualifies a table first sets `schema = schemaAsListed(layer, schema)` (an existing `L/tables/S'/` matching case-insensitively wins) and uses that one string for the folder, the header, the reference, every `use` specifier and every Ref end: a header spelled differently from a specifier fails all three parsers with `[4000]`.
> - `editRelationshipsDbml`: the header is `DBML_RELATIONSHIPS_FILE_HEADER`'s new text; `incoming` is removed (no Ref ever moves between files); `requalified` re-spells the ends and `use` specifiers of re-qualified tables; `columnChanges` (stored line → desired unit) rewrites a Ref in place for a column change, keeping its position, settings and comment; a table in `pathChanged` (or `requalified`) has every `use` line rewritten or cut, even with no Ref naming it.
> - `editSubjectAreaDbml`: `relationshipsFilesFor` is replaced by `relationshipsImportsFor(memberNames, current, unlinked)` (§2.4); positions and sticky boxes go into `erd_layout` in the same splice (§2.6), refused on a conflicted value unless `keepLayoutIfConflicted`; new `use` lines and a new `Project` follow §2.5's position rules. `renderNewSubjectAreaDbml` writes the Project last, with `positions`.
> - The layout file and `editDiagramLayout` are gone: there is no second file per diagram.


All writers live in `packages/core/src/dbml/`. They are pure, deterministic and never touch disk. The common contract:

- Input is the current text (or `null` for a new file) and the desired in-memory state. Output is the new text, built **only** by `applyTextEdits` over node offsets from `astOf(oldText)`. The writers are never the YAML regenerate path.
- A leading BOM is stripped before parsing and put back on the output when it was there (§2.1). Host callers pass the document's text, which never holds one.
- `oldText` that fails the reader's parse (syntax or invalid errors, structure errors, conflict markers), or that the reader marks `writable: false` (§2.2, §2.5) → `throw new DbmlEditRefused(file, "Fix the DBML in <file> first (line L: <diagnostic>). ERD Studio never rewrites a file it cannot read.")`, with the reader's own message (the line to move, the repeated Note) where it has one.
- **Deleting a node** always cuts from the **line start of its `start`** to its **`fullEnd`** (its trailing same-line comment and line break included). `fullStart` is never used for a cut: it includes the comment lines above the node, and for the first element of a file the file's header comment (verified). Comment lines above a deleted node therefore stay where they are.
- **Derived blocks are touched only when their inputs change in this edit** (D7): a relationships file's `use` lines only for the tables of Refs this edit inserts, regenerates, moves or deletes, and for tables in the edit's `pathChanged`; a diagram's relationships `use` lines only when its membership changes or the caller passes `refreshRelationshipsUses` (the settle pass, §5.3); the PK form only when the desired PK **set** differs from the set read (so a valid `indexes { id [pk] }` stays as written); `meta_json` only when the parsed object of the non-`meta_<key>` entries differs from what was read, comparing after applying the `meta_<key>`-wins rule.
- **Law 1, no-op:** `edit(t, read(t)) === t` for **every** `t` the reader accepts as writable (not only files the writer produced). The law fixtures include hand-written files with extra or missing `use` lines, unsorted Refs, `indexes { id [pk] }`, `primary key` flags, `erd_`-prefixed names and a `meta_<key>` that overrides a key in `meta_json`.
- **Law 2, idempotent:** `edit(edit(t, x), x) === edit(t, x)`.
- **Law 3, round trip:** `normaliseForStorageEquivalence(read(edit(t, x))) = normaliseForStorageEquivalence(x)` (D24).
- **Law 4, preservation:** every byte outside the spans of changed nodes is unchanged, so comments and unknown constructs survive.
- **Law 5, parses:** when the input parses in all three (or is `null`), the output parses with no errors in 9.1.1, 10.3.1 and 11.0.0, as a multi-file project together with its `use` targets. When the input holds an 11.0-only typed value (§2.2), the output parses in 11.0.0 and the edit adds no 11.0-only syntax of its own (the law fixtures include such a file).
- Values are compared **by the value read**, never by spelling: `"x"` and `'x'` are equal. An unchanged value is never rewritten.

**`editTableDbml(oldText, desired: SemanticTable, { rename?: boolean })`:**

- **Table name** (rename): replace the name token's span with `ident(desired.name)`. A schema-qualified name keeps its qualifier; a DBML alias (`as X`) is kept.
- **Table settings and properties** (`role`, `grain`, `alias`, `schema`, every field spelling — bare keys since D34, `rationale_*`, `meta_*`, `meta_json`):
  - **changed**: replace that attribute's value span. If the file spells the name `erd_<x>`, the name is kept.
  - **added**: placed by the canonical settings order (§2.2): after the last setting of the list that sorts at or before it, or before every setting when none does (`, <k>: <v>` / `<k>: <v>, ` in an inline list; a new line `<indent><k>: <v>` in a multi-line list, with a comma added after the previous attribute when it goes last), or, when there is no list, insert ` [<k>: <v>]` **immediately before the body's `{`**, which puts it after the name and after any DBML alias (`Table x as X [k: 'v'] {` parses in all three, verified, and checked again by the S3 multi-parser test).
  - **removed**: delete the attribute and its separating comma (plus its own line in a multi-line list). Remove the brackets when the list becomes empty.
  - **Meta:** only the properties whose value changed are touched. `meta_json` is recomputed from the desired non-`meta_<key>` entries and rewritten only when its parsed JSON differs.
  - **Fields (D34):** a changed field is edited in the spelling the reader read (bare, `erd_`, `rationale_`, `meta_`, a same-file `Metadata` block or its `meta_json` entry); a cleared field loses every spelling of its home; an added one is written in the new-file spelling (bare, or `meta_<key>` / `meta_json` for a reserved, shadowed or non-text entry). No respelling or rename.
- **Description**: replace the body `Note` value span (or the header `note` value). Add `<indent>Note: <v>` as the first body line, followed by a blank line (W1), or remove the Note's line.
- **Columns** are matched desired ↔ current by name, case-insensitively (exact case first). Unmatched columns pair by position only when exactly one was removed and one added at the same index: that is a rename, the `syncColumns` rule.
  - **matched**: splice the name, type and settings as for table settings. `note` is the column description.
  - **added**: a new line built like `renderNewTableDbml`'s column line, inserted after the line of the previous desired column. The first column goes before the first column (kept or not, so after a body `Note` that comes first), or after `{` when there is none.
  - **removed**: delete the column from the line start of its `start` to its `fullEnd` (the cut rule above). Comment lines **above** it are kept.
  - **reordered** (`reorderColumns`): rebuild the column region. Each column block (the text from the line start of its `fullStart` to its `fullEnd`: its lines plus the comment lines directly above it) is emitted in the desired order. The first column's block starts no earlier than the line after `{`, so a comment above the Table never moves. Non-column body elements stay after the region.
- **Primary key**:
  - desired PK set of size 1 → `pk` on that column, with the `pk` index line removed if present;
  - size ≥ 2 → one `(a, b) [pk]` line in `indexes { … }` (a new block last in the body, or before a body `Note` that comes after every column; or the existing pk line replaced) and the column `pk` / `primary key` flags removed;
  - size 0 → all removed.

  Other index lines are untouched. An `indexes` block left empty is removed.
- **Placeholder**: no desired columns → ensure the placeholder line. Columns plus a placeholder → remove the placeholder line.
- **Sample rows (D37)** (`packages/core/src/dbml/records.ts`, `planRecordsSplices`). Splices are built from the syntax tree of the text without its BOM, so CRLF and BOM files work, and go in before the reorder rebuild, so a block among the columns moves with its stray copy. A rename or a drop is decided by the same `matchColumns` as the columns and Refs (a rename only at the same position; a rename that also moves is a drop plus an add). Each list name or row value has a slot bounded by comma tokens, never by a `<dummy>` offset: value i > 0 is cut from the comma before it, value 0 up to the next kept value. A line break inside a row is the row's own layout and goes with the cut (a value whose comma leads the next line, `1\n    , 'a'`, one row to every parser; a block comment over two lines); a cut that ends a row whose comma led its own line also takes the line break before it when nothing is left on that line, so no blank line is left (#414). A row cut that would reach outside the row's own text (from its first token to its last) is a writer bug and throws a fixed message.

  | Edit | List `(a, b, c)` or one-name `(a)` | No list `records {` | `records ()` |
  |---|---|---|---|
  | Retype, keys, notes, fields, description, table rename, Move, requalify | untouched | untouched | untouched |
  | Rename, case-only included | each list name naming it becomes `dbmlName(new)` | untouched (values go by position) | untouched |
  | Drop a listed column (one or a batch) | cut the name from the list and value i from every row; a one-value row left with an empty field gets `null` | cut value i from every row | untouched |
  | Drop a column the list does not name | untouched | n/a | untouched |
  | Last listed column dropped, or the table emptied to the placeholder | the whole block, as an emptied `indexes` (`closeCutGaps`, no blank line left) | the whole block | untouched |
  | Add, or reorder | untouched | ` (<the old columns, renamed, minus dropped>)` inserted after the keyword, once; no row touched | untouched |
  | A drop that makes a changed row (row 2 or later) start with `-` or `+` | refused (R2) | refused (R2) | n/a |
  | Table read with `recordsUnreadable` | refused (R1) | refused (R1) | n/a |

  A row that already started with a sign does not block an unrelated drop. **Safety net**, on every write whose input holds the word `records`: the output is compiled and read again, and must come back ok and writable with no new problem that is an error or lies inside a block, and its block, read with no cap, must equal `expectedSampleRows` (the old rows with the dropped values removed, the same row count, every kept cell's text unchanged apart from the `null` fill, the list as the plan writes it, or no block when the whole block was cut). Otherwise the edit is refused and nothing is written. Format Document re-lays out a block's lines (indent, header spacing, blank lines) and never a value.

**`renderNewTableDbml(table, { sampleData? })`** is used by create, Convert, Import and templates. It applies the §2.2 layout. `read(renderNewTableDbml(t)) ≅ t` for every fixture table. With `sampleData` (Import DBML only) it ends the Table with a `records` block after the columns and any `indexes`, always with a column list (`renderRecordsBlock`, `packages/core/src/sampleRows.ts`, shared with the rich export: the list is ordered so that no row after the first starts with a sign, and a row that would anyway is left out and counted). It never reads a table's `sampleData` sidecar: `editTableDbml` never writes a row.

**`editRelationshipsDbml(oldText | null, edit)`:**

```ts
interface RelationshipsFileEdit {
  filePath: string;                                   // posix, for relative use paths
  /** Owners whose complete list for THIS file this edit sets, keyed lower-case. null = drop every Ref it owns here. Owners not listed keep their Refs byte for byte. */
  owners: Map<string, { name: string; relationships: TableRelationship[] } | null>;
  /** Owner renames done in this edit: old lower-case → new name (its Refs are re-spelled even if otherwise unchanged). */
  renamedOwners?: Map<string, string>;
  /** Ref texts moving INTO this file from another file (a moved owner, a misplaced Ref going home), carried verbatim (§4.6). */
  incoming?: Array<{ text: string; unit: RefUnit }>;
  /** Tables whose path changed in this edit (rename, move, delete): their use lines are re-resolved even if no Ref changed. */
  pathChanged?: ReadonlySet<string /* lower name */>;
  /** AFTER this edit: real spelling, declared reference ('x' or 'gold.x'), real column spellings, file path and storage of a table a Ref may name; undefined = no file. */
  resolve(name: string): { name: string; reference: string; columns: (col: string) => string | undefined; path: string; storage: 'yaml' | 'dbml' } | undefined;
}
```

1. Read the current Refs with `readRelationshipsDbml` and group them by owner (case-insensitive, ends mapped as §2.4). The relationships-level `readable` must be true, else refuse.
2. For each owner in `owners`, group the desired entries into units: by `compositeKey`, else one entry each. Group the current entries into units: one Ref each. A unit is `{from, to, fromCols[], toCols[], cardinality, role}`, compared without `compositeKey` and without `?` marks.
   - an **identical** unit keeps its Ref text;
   - a unit with the **same ends and columns** but a different cardinality or role is **regenerated** at its place. It keeps the original `[settings]` text and trailing comment, and moves only if its sort key changed (an end renamed);
   - a current unit with no desired match → cut the Ref (the cut rule above);
   - a desired unit with no current match → insert at its sorted position (an `incoming` text for that unit is inserted verbatim instead of being generated, re-spelled only where an end was renamed).
   - Refuse a unit that joins the same columns at both ends, two units with the same endpoint sets, and a unit whose other end `resolve`s to `storage: 'yaml'` (D20: "Convert the project to DBML first (ERD Studio: Convert Project to DBML)"). Cross-file duplicates are the planner's check (§4.6).
3. **Sort key**: `owner.toLowerCase() \0 target.toLowerCase() \0 fromCols.join(',') \0 toCols.join(',')`. Insert before the first existing Ref, in file order, whose key is greater; else after the last Ref. Existing lines are never reordered apart from step 2's moves.
4. **Ends**: every regenerated or inserted Ref spells each end with `resolve(name).reference` and each column with `resolve(name).columns(col)` (the real spellings, schema qualifier included). An end with no file keeps the in-memory spelling: a dangling Ref, already in the data. Operators follow the §2.3 table, FK end marked (D18).
5. **`use` lines.** Let C be the tables named by Refs this edit inserted, regenerated, moved in or out, or deleted, plus `pathChanged`. For each table in C only: when a Ref left in the file names it, make sure exactly one `use` line resolves to `resolve(t).path` (rewrite a line whose target moved, insert a missing one at its sorted position in the `use` block); when no Ref left names it, delete its library-pointing `use` lines. `use` lines for tables outside C are never touched (Law 1). A new line is `use { table <reference> } from '<path>'`; a rename rewrites both the specifier and the path of the line. The `use` block of a file with none goes after the file's **header comment**, defined once in `splice.ts` as `headerEnd(text, ast)`: the comment lines at the very top of the file that are followed by a blank line (the writer's own header is always followed by one). When the leading comment lines run straight into the first element with no blank line, they describe that element, and the block goes at offset 0 instead, followed by one blank line. It never lands between a comment and the element it describes. Tests cover both shapes, for relationships files and for the Project block of §`editSubjectAreaDbml`, which uses the same `headerEnd`.
6. A `null` `oldText` creates `DBML_RELATIONSHIPS_FILE_HEADER + '\n' + uses + '\n\n' + refs + '\n'`. A file left with no Refs keeps its header and comments and loses its `use` lines; it is never deleted (D15).

**`editSubjectAreaDbml(oldText, edit)`:**

```ts
interface SubjectAreaDbmlEdit {
  filePath: string;
  before: Record<string, unknown>;   // the v5 object as parsed (snapshot), schemaVersion 5 (D8)
  after: Record<string, unknown>;    // after the handler's mutator
  resolveTable(name: string): { name: string; reference: string; path: string; storage: 'yaml' | 'dbml' } | undefined;  // after this edit
  /** Tables whose file moved, was renamed or was deleted in this edit (the library plan's pathChanged). */
  pathChanged?: ReadonlySet<string /* lower name */>;
  /** The relationships files (paths after this edit) of the library folders holding these DBML tables. */
  relationshipsFilesFor(memberNames: readonly string[]): string[];
  /** Recompute the relationships use lines even when membership did not change (the settle pass, §5.3). */
  refreshRelationshipsUses?: boolean;
  /** Whether a file exists AFTER this edit (posix, relative to the semantic dir), from the caller's listing plus the plan's writes. */
  fileExists(path: string): boolean;
}
```

It diffs `before` against `after`:

- **Refusals:**
  - the reading is `writable: false` (a repeated Note name or a second Project, §2.5);
  - `after.logical.relationships` non-empty, which tells the user relationships live in the table library;
  - a `layer` or `schemaVersion` change (the object's `schemaVersion` stays 5; the DBML version is not in it, D8);
  - a change to any key other than the ones mapped in §2.5;
  - a **new** member whose `resolveTable` is undefined or `storage: 'yaml'` (D20).
- **Project**: a name, Note or custom-key change is a value splice. A key added goes in after the last known key and a key removed loses its line. A diagram with no Project block gets one, inserted at `headerEnd` (§`editRelationshipsDbml` step 5), when any Project-held value is set.
- **Table `use` lines**: compute the old and new lists of `logical.models`.
  - A member removed → cut its line. A member added → insert after the last table `use` line, in list order.
  - The order changed (no handler does this today) → rebuild the table-use block.
  - **A line is rewritten only when** its member is in `pathChanged` (rewrite specifier and path from `resolveTable`; a deleted member's line is cut), or the file its path points at **does not exist** after this edit (a wrong or stale path, §2.5: rewrite the path to `resolveTable(name).path`). A line whose target exists is never repointed, even when the name resolves elsewhere first: with two copies of a name (a reported conflict), each diagram keeps the copy it uses, which is the duplicate resolver's rule (§5.7).
  - An existing member that resolves to a `.yml` (mixed project) keeps its line bytes; the reader warns (D20).
  - Every other line keeps its bytes (`use *` and `use { table x }` alike).
- **Relationships `use` lines** are recomputed only when membership changed or `refreshRelationshipsUses` is set: the desired set is `relationshipsFilesFor(after members)`. Add and remove lines as for the relationships file's `use` block. Otherwise they keep their bytes (Law 1).
- **Notes**: match annotations to Notes by id.
  - text, colour or link changed → splice the body value or settings;
  - added → a block appended at the end;
  - removed → cut the block (the cut rule above).
- **Rename of the diagram** (`renameDomain`, §5.7) is an edit whose `after.domain` differs: the same Project-name value splice. No caller splices a Project name by hand.
- **`renderNewSubjectAreaDbml({domain, description, modelFolder?, showFkEdges?, layoutOptions?, stubColumns?, members: [{path}], relationshipsFiles, annotations})`** builds the §2.5 layout in order.

The layout file is handled separately by `editDiagramLayout(oldLayoutText, after.viewConfig.positions ?? {}, stickyLayoutsOf(after.viewConfig.annotations ?? []))`.

#### 4.5.x `Metadata` blocks in a table file (D25)

- **Detection.** While locating a property to edit, the table writer also walks the file's AST for `Metadata Table <this table>` and `Metadata Column <this table>.<col>` blocks (case-insensitive name match, as everywhere). The effective source of a property is the **last** block entry in the file that sets it, else the inline setting.
- **Edit.** A changed value is spliced into the winning block entry (quoted, as every written value). A cleared value removes the block entry (and an inline duplicate, if both exist, so nothing resurfaces). A block left empty is kept as written (never deleted; the user wrote it). An inline setting shadowed by a block is never edited on its own.
- **Renames.** Renaming a column or table updates the `Metadata Column t.c` / `Metadata Table t` target in the same file, so the block keeps pointing at it (a stale target is a [4000] that blanks the whole table).
- **Deletes.** Deleting a column removes `Metadata Column t.c` blocks targeting it.
- **Other files.** Blocks in another file that targets this table through `use` are never edited, and ERD Studio never writes such files. The writer can refuse an edit of a property such a block sets (`DbmlEditRefused`, "<prop> is set by a Metadata block in <file>:<line>; edit it there") when it is given those blocks (`editTableDbml`'s `foreignMetadata` option), but **2.0 does not compute them**: the planner passes none (S5 review-log note), so a canvas edit of such a property is written inline in the table file while the block keeps winning in other DBML tools. `doctor`'s `foreignMetadata` warning (§7.1) is the only signal: it names the block's line and tells the user to move its properties into the table file. A block on a Table the same file declares (a single-file DBML) is not reported.
- **Built-ins.** `note` and `headercolor` set by a block follow the same rules as custom properties.

### 4.6 Library write planner (host, pure)

`src/services/dbmlLibraryWrites.ts`, `planDbmlLibraryWrites(snapshot, ops)`; throws `DbmlEditRefused`.

- **Snapshot.** `DbmlSnapshotTable` carries `layer` and `schema` (from the listing path) and `reference` = the declared reference (fallback `${dbmlName(schema)}.${dbmlName(name)}`). `relationshipsFiles` lists every `L/relationships/*.dbml`, readable or not, with each file's `use` targets.
- **Ops.** `save` (each may carry `home?: { layer, schema }`), `delete`, `move: Array<{ name, toLayer?, toSchema? }>`, `newTableHome?: { layer, schema }`, `schemaFromSource?`, plus Convert's `gainFile`, `writePending` and `newRefsToLayerDefault`. A new table's layer is the home's; its schema is `model.schema` with `schemaFromSource` (Import, Convert), else the draft's transient `configuredSchema` (dbt's configured schema: the manifest node's `config.schema`, else the schema yml's `config.schema`; a source's `schema:`; Liam 2026-10-30; never the built schema in `manifest.json`, which differs per target, and never written to disk), else the home's schema (the diagram's layer name); a requested schema that is not a safe folder name falls back to the home's. Then `model.schema = schemaAsListed(layer, schema)` and the path is `dbmlTablePath(layer, model.schema, name)`. `saveTable` with no home: the first `layers.json` layer that is a DBML layer, else the first DBML layer folder, else `main`; schema = the layer.
- **Moves.** The target is `dbmlTablePath(toLayer ?? layer, schemaAsListed(…, toSchema ?? schema), stem)`; when the target schema differs from the declared qualifier the text is re-qualified and the table goes into `requalified` (Organise lists them). A case-only move and an existing target are refused. A move changes the table's path, never its Refs' files.
- **Partition in place, per affected owner.** Desired units (`relationshipUnitsWithMembers`) are matched against the owner's stored units across **all** files: (1) the same identity; (2) the same ends and column pairs (a cardinality or role change); (3) the same link set as a unit cut in this plan by any owner (a turn-round, which takes that unit's file); (4) a column change: among the still-unmatched stored units of the same unordered table pair, the one sharing the most column pairs (ties: file byte order, then line), rewritten in place. Every stored copy of an identical unit is assigned, so a pre-existing duplicate still reaches the refusal. Unmatched desired units are **placed** by the index (§2.4).
- **Re-spelling.** Every file whose Refs name a table in `pathChanged ∪ requalified ∪ renamed columns` is opened, plus every file with a `use` line resolving to a moved, renamed or deleted table's old path.
- **Refusals.** While any relationships file does not read, every plan that adds a unit or changes a unit's ends or columns is refused, naming it ("… does not read (…); fix it first: it may already hold this relationship."); a rename, move or delete that must re-spell an unreadable file whose text names the table is refused too. A new link any file already holds is refused with its file and line; two copies after the plan are refused as before. D20 holds.
- **Output.** `writes`, `resolveTable`, `pathChanged`, `requalified`, `createdTables`, `createdRelationshipsFiles`, `changedPairs` (the pairs whose holding files changed, pending lines included) and `relationshipsImportsFor(members, current, unlinked)` over the after-index. `relationshipsFilesFor` is gone. No relationships file is ever deleted (D15).
- **Batches.** Non-editor writes (`saveTable`, `deleteTable`, Import from dbt, Import, Open Example, migration, Convert's own path) go through `TableLibraryService.applyDbmlBatch` / `planDbmlBatch`: one plan, one settle (§5.3), one `writeFilesWithRollback`, then the relationships cache primed with each written file's reading.

This planner only places tables and Refs in files. It never decides orientation, ownership or which relationships exist; that stays with `planRelationshipWrite` and the cascades in `libraryRelationships.ts`.

### 4.7 Errors and messages

- **`TableLoadErrorKind`** gains `dbmlSyntax`, `dbmlInvalid` and `dbmlStructure`.
  - `classifyTableLoadError` maps DBML failures through `errorClassOf`. `code` is `String(dbmlCode)`, or `'structure:<rule>'` for ERD Studio's own rules: `notOneTable`, `nameMismatch`, `unsupportedElement`. (`useInTableFile`, `refInTableFile` and `inlineRefInTableFile` are warnings on a loaded table, §2.2, not load errors.)
  - `describeTableLoadError` gets new wording: "table file has a DBML syntax error", "table file is not valid DBML (<code>)", "table file has an unquoted value; quote it, as in grain: 'One row per order line'" (for `3025` and `3075`, the pinned 11.0.0's codes, which 10.3.1 shares; never `3073`, a TablePartial error there) and "table file must hold exactly one Table that needs no other file".
  - The YAML wording (`domain.ts:729-743`, "logical-models file has a YAML error…") does not change.
- **The warning "not found in logical-models/"** (`domain.ts:659`) and the relationship-mismatch text "but logical-models/ defines it as" (`:826`) become "not found in the table library" and "but the table library defines it as". `golden/logs.json` is regenerated, an intended text change, and so are the assertions on that text in `packages/core/test/unit/domain.test.ts` and `packages/core/test/unit/loadDisplayDomain.test.ts`; noted in the core changelog.
- **Exhaustive fallouts** (all in S1):
  - `src/services/telemetryPayload.ts:788` — new codes, §7.4;
  - `src/cli/diff.ts:92` `TABLE_YAML_HINTS` — becomes `TABLE_FILE_HINTS`, with DBML hints that depend on the error's code: "fix the DBML at line N" (with the quote advice appended only for `DBML_TABLE_QUOTE_HINT_CODES`, never `3073` or any other code); for `dbmlStructure`, one fix per rule (`notOneTable` "a table file holds exactly one Table", `nameMismatch` "name the Table as its file", `unsupportedElement` "remove the Project, TableGroup, Note or other block"), "fix the DBML at line N" for a parser (binding) code, and "a table file holds exactly one Table, named as its file, and no Project, TableGroup or Note" without a code. Never advice about `use` or `Ref` lines, which are warnings on a loaded table, not load errors. The broken-table notification's tip (`openModelFile.ts`) follows the same code rules;
  - `src/commands/openModelFile.ts:31`;
  - `packages/renderer/src/components/Graph/ModelNode.tsx:560` — "YAML error" becomes `yaml*` → "YAML error", `dbml*` → "DBML error", `read` → "unreadable", written as `kind.startsWith('dbml') ? … : <upstream>` so older cores render unchanged;
  - `src/services/commandErrors.ts:159` `describeDiagramFileProblem` — `'invalid-dbml'` keeps its Open File button at line and column;
  - the webview's "isn't valid JSON" and "Open as JSON file" (`webview/App.tsx:284-292,492-502`, `webview/components/Toolbar/Toolbar.tsx:1026-1055`) — become "isn't valid <JSON|DBML>" and "Open file", where the file type comes from the error's file extension.
- **`DbmlEditRefused`** maps to `EditRefused` in the provider, so the message is shown as the existing toast. In commands it is shown as a modal with the file name and an Open File button.
- **Sample rows (D37): no message holds a value.** Every message holds only file names, line, column and row numbers, codes and the table's own column names.
  - **The sanitiser** (`dbmlMessageSanitiser(text)`, `@erd-studio/core/dbml`) runs on every parser diagnostic before it leaves core: the table reader, `compileDbmlProject` (so `doctor`, `changes`, Convert's self-check and the SQL import), Import DBML's parse and `formatDbml`'s returned errors. In a text holding the word `records`, a diagnostic in a block's header becomes `Line L, column C: the header of the sample data (records) does not read as DBML [code].`, one in its body `Line L, column C: a value in the sample data (records) does not read as DBML [code].`, and one elsewhere that holds a value segment (a run of 3 or more word characters from a cell) or quotes a token no table, column, schema or enum of the file declares `Line L, column C: this line does not read as DBML [code].` The code, line and column are kept, so error kinds and telemetry keys do not change. The readers quote a node's source through `messageSourceOf`, which cuts a slice that may hold a block back to its head (`Ref r {…}`).
  - **A parser crash** (`parserStoppedMessage`) ends at `The DBML parser stopped.` when the text holds the word `records`, else keeps the parser's message. The formatter's self-check names a changed token by its number and kind, never its text.
  - **A top-level `Records`**: `Line N: a table file keeps its sample data inside its Table. Move this Records block into the Table and write its header as records (column, …), without the table name.` The `structure:unsupportedElement` tips (`openModelFile.ts`, `cli/diff.ts`) say to move a Records block into its Table.
  - **`recordsUnreadable`**: `Line N: the sample data (records) does not read as DBML, so it is not shown. Other DBML tools reject this file, and ERD Studio will not edit this table until the rows are fixed or removed.`
  - **Writer refusals**: R1 `<file>: the sample data (records) on line N does not read as DBML. Fix or remove it in the file; ERD Studio will not edit this table until it reads.`; R2 `<file>: removing <column> would start sample row R (records, line N) with a minus or plus sign, which DBML 9 and 10 tools reject. Edit that row in the file first.`; the safety net `ERD Studio stopped this edit: it would not keep the sample data (records, line N) of <file> in step with its columns. Nothing was changed.`; the cut guard `ERD Studio stopped this edit: it could not change the sample data (records, line N) of <file> safely. Nothing was changed.` Both are ERD Studio's own bugs, so both end `This is a bug in ERD Studio, not something in your file. To make the edit now, change the records block in <file> by hand, or remove it (its sample rows go with it).` and are thrown as `DbmlEditRefused` with `reason: 'sampleRows'` (#409; before, the cut guard was a plain `Error`), which every host shows in these words with **Send Feedback** (the canvas toast and the commands' refused-write message also offer **Open File**; the Explorer-move warning keeps its button that moves the file back). They hold no source text.

---

- **Metadata target missing (D25).** A [4000] "cannot find metadata target element" maps to a precise `describeTableLoadError` message naming the missing table or column ("A Metadata block on line N targets column 'x', which this table does not have; rename or remove the block"), not the generic DBML error; `doctor` reports it as a warning-level problem with that text.

## 5. Host integration

> Rewritten 2026-10-29 for the layer-first tree (D28–D33). Line numbers are dropped: search by symbol.

### 5.1 `TableLibraryService` (`src/services/logicalModelService.ts`)

- **One library index** (`src/services/tableLibraryIndex.ts`, no `vscode`, shared with the CLI): one listing of the semantic dir, `logical-models/` and `tables/` (YAML, top level and one folder down) and, for each layer-shaped folder, `L/tables/<schema>/` and `L/relationships/` (listed only when a `stat` says they are directories). It answers `findTableFile`, `listTableFiles` (duplicates included), the relationships files, `dbmlLayers` (`{ layer, schemas, hasTables, hasRelationships }`), `tablesDirIsLayer` and `groupsByFolder` (YAML entries only), and re-validates itself by the signatures of what it listed. An absent direct child (`layers.json`, `logical-models/`, `tables/`) is seen through the semantic dir's own signature.
- **Entries.** A DBML entry carries `layer`, `folder` = `schema`, no `library` tag; shadowing per §3.4; `isCrossLibraryDuplicate(entry)` is the one rule for "a copy in another kind of library".
- **Reading.** `readTableEntry` reads a `.dbml` table with `parseTableDbml(text, stem, { schemaFolder })`, cached by signature; `relationshipsCache` caches every relationships file's reading; one memoised `attachRelationships` over every relationships file (`locations` included). `getTableAt(path)` reads a specific listed file (the canvas's `use`-path resolution). `relationshipHolders(owner, rel)` lists the files holding every stored copy (the display filter).
- **Placement helpers**: `defaultDbmlLayer()`, `schemaAsListed(layer, schema)`, `defaultDbmlHome()`, `dbmlHomeOf(home | layer | undefined)`, `newTablePath` / `pathForNewTable` (DBML: `dbmlHomeOf(layer)`), `writesTableAsDbml(name)`, `listDbmlDiagrams()`.
- **Relationships helpers**: `relationshipsIndex()`, `relationshipsFileForNewRef(table)` (sync plan `relationshipsPath`, `diff` add fixes), `relationshipsFileHolding(rel)` (sync plan `storedIn`, `diff` remove and cardinality fixes, `doctor`'s turn-round fix), `primeRelationshipsFiles(paths)` (after an edit lands, from the saved bytes).
- **Writes outside the editor**: `planTableWrites(ops, home?: DbmlTableHome | string, { dbml?, readText?, schemaFromSource? })`, `planDbmlBatch({ ops, dirtyFiles?, readText?, exceptDiagrams?, extraWrites? })` and `applyDbmlBatch(…) → { plan, writes, before }`: one plan, one settle (§5.3), one `writeFilesWithRollback`, `invalidatePaths(written)`, and the relationships cache primed under each written file's new signature. `saveTable` / `deleteTable` are a batch of one; the looping callers (`newSubjectAreaWriter`, `migrationService`) make one batch.
- **BOM.** The fs paths keep a BOM a file had.

### 5.2 Subject-area codec (`src/providers/subjectAreaCodec.ts`)

`codecFor(path)` parses a `.dbml` diagram (`parseSubjectAreaDbml(text, path)`, positions from `erd_layout`) into the v5 object every handler mutates, and renders it back with **one** splice of the diagram (`renderDbmlDiagram` → `editSubjectAreaDbml` with `dbmlResolverOf(plan, semanticRoot)`: `relationshipsImportsFor`, `pathChanged ∪ requalified`, `refreshRelationshipsUses` on every non-layout edit). There is no second file. `layoutOnlyText(file, text, fsPath, semanticRoot)` is the unformatted `editDiagramLayoutDbml` a drag writes; `sameOutsideErdLayout(x, y)` is true when two texts differ only inside `erd_layout`. Parsed readings are memoised per diagram (`dbmlDiagramReadings.ts`), and `primeLayoutOnlyReading` derives the next reading from a drag's text with no compile (line numbers after the changed region shifted).

### 5.3 `SemanticEditorProvider` edit pipeline

- **Every canvas write** still goes through `applySubjectAreaEdit` / `applyTableEdit`: one `WorkspaceEdit` via `applyFileWrites`, one save pass, one undo step.
- **A drag** (`isLayoutOnlyChange`, a writable diagram that does not hold its own tables) takes `applyLayoutOnlyEdit`: `primaryText = layoutOnlyText(…)`; a conflicted `erd_layout` is a toast (`EditRefused`); a drop in place returns with no edit; otherwise one minimal-range replace of the diagram alone (`minimalPrimary`, `saveWithoutFormatting`, `refreshWebview: false`, the `layoutOnly` event), then `primeLayoutOnlyReading`. Native Cmd+Z rewinds that one edit.
- **Every other DBML edit** plans the library once (`planTableWrites` / `planDbmlLibraryWrites`), renders the primary with `refreshRelationshipsUses: true` (healing drift), runs the **settle** (`settleDbmlDiagrams` → `settleDbmlDiagramWrites`, `src/services/dbmlDiagramSettle.ts`) and writes everything as one `WorkspaceEdit` (`applyFileWrites` with `semanticRoot`, so creates go tables → relationships files → diagrams → README).
- **The settle** (one rule for every write path: the editor, `applyDbmlBatch`, Convert): (0) nothing when `pathChanged`, `createdTables`, `requalified` and `changedPairs` are all empty — no listing, no reads; (1) the primary is rendered as above; (2) every other DBML diagram's syntax-only summary (memoised by signature or open text) is checked with `needsSettle`: a member or unlinked name in `pathChanged ∪ createdTables ∪ requalified`, or a changed pair with both ends drawn **and** an imports set that differs; (3) each such diagram is read and rendered with `refreshRelationshipsUses` and `keepLayoutIfConflicted`; a diagram that cannot be settled **refuses the whole edit when a member's path changes** ("`<file>` does not read (`<problem>`); fix it first, or it would keep a use line to `<old path>`."), and is left as it is (logged) when only its imports would change. A dirty diagram that would change refuses the edit by name.
- **The rename / delete cascade over other diagrams** (`rewriteOtherSubjectAreaWrites`) uses the same render and the same refuse-not-skip rule; it re-points sticky notes' `linkedModel` in DBML diagrams; a conflicted `erd_layout` there is kept byte-identical.
- **Delete Table** (D16) prunes the deleted table's positions and links case-insensitively in DBML documents only (`pruneViewConfigForRemovedTables(…, caseInsensitive)`).
- **New tables** from a DBML diagram go into `{ layer, schema: schemaAsListed(L, L) }` (`newTableFolder`), or the dbt configured schema for Add from dbt.
- After an edit lands, the provider primes the relationships cache from disk (`primeRelationshipsFiles`).
- **Own writes** are recorded after the bytes land, as before.
- `refreshSubjectAreaPanel` is kept (the YAML/JSON guard suite calls it).

### 5.4 Watchers (`src/watchers/FileWatcherService.ts`)

- **The semantic watcher** is `${semanticDir}/**/*.{json,dbml}`, classified by path: a `diagram` raises the domain events (positions included: a change to `erd_layout` is a diagram change); a `relationships` file raises `onRelationshipsChanged` (debounced per file), which invalidates its reading and redraws every open canvas; a `table` is ignored here; `other` is ignored. There is no `.dbdiagram` event.
- **The table watcher** watches `{logical-models,tables}/**/*.yml` and `*/tables/*/*.dbml`; every table file shares one debounce.
- **Foreign-format writes.** In a `dbml` project, a create of a `.yml` table or `.json` diagram that is not an own write shows one toast per session, as before.
- A deleted diagram's "Subject area file deleted" toast names its other-format counterpart `L/n.json` ↔ `L/diagrams/n.dbml` (`removedSubjectAreas.ts`).

### 5.5 Discovery, trees and decorations

- **`listSubjectAreas`** lists `L/*.json` and `L/diagrams/*.dbml` (the latter only when the layer's listing shows `diagrams/`); `SubjectAreaSummary.storage` and `conflict` as before.
- **`getSubjectArea`** for DBML reads the diagram (`parseSubjectAreaDbml`), resolves members by their `use` path first (`getTableAt`), and keeps only the relationships held in files the diagram imports (§2.4); the drift (a file it should import) is `relationshipsImportDrift(path)`, logged on every read and toasted once per (diagram, file) per session.
- **Trees.** DBML diagram rows get the `dbml-diagram` icon pair, healthy DBML table rows the `dbml-table` pair (`src/providers/dbmlFileKinds.ts`); DBML schema folders show as `<schema> (<layer>)`. `.dbml` tables open with `openWith 'default'`.
- **`LayerService`**: `detectLayersFromFilesystem` never offers `tables` when `tables/` holds a `.dbml` (§3.3); `addLayer` refuses `RESERVED_LAYER_NAMES` and a name starting with `_`; **Remove Layer** refuses a layer whose `L/tables/**` or `L/relationships/` holds any `.dbml`.
- **A once-per-session toast** names a 1.9 pre-release tree (§3.5), from `refreshContextKeysNow`.

### 5.6 Activation, context keys and `package.json`

- `erdStudio.storage` = `projectStorageOf()`, as before.
- **`package.json`**: the custom-editor selector is `**/.erd-studio/*/*.json`, the legacy `**/erd-studio/*/*.json` and **`**/.erd-studio/*/diagrams/*.dbml`**; `contributes.languages` keeps `dbml` (`.dbml`) and adds `dbml-diagram`, `dbml-table` and `dbml-relationships`, chosen by `filenamePatterns` alone (the `dbml-diagram` pattern equals the selector), sharing `dbml`'s grammar, configuration and `configurationDefaults`, each with its own light/dark icon (`media/file-icons/`); the `.dbdiagram` → `json` language entry is removed. The formatter is registered once for all four ids.
- There are still no writes on activation.

### 5.7 Create, rename, delete, import and other paths

| Path | DBML behaviour |
|---|---|
| New Diagram (`createDiagramFile`) | `L/diagrams/<slug>.dbml` (Project last), `layers.json` when missing, README when it created the semantic dir; on failure it removes the `diagrams/`, layer folder or semantic dir it made |
| Set Up (`setupSemanticDirectory`) | `layers.json`, and README when it created the semantic dir of a DBML project |
| Rename Subject Area | `planDbmlSubjectAreaRename`: create `L/diagrams/<new>.dbml` (Project name spliced) + delete the old file; `use` paths unchanged |
| Move diagram between layers | `planDbmlDiagramMove` (pure, every `use` path re-derived); unit-tested, wired to no command yet (Liam) |
| Delete Subject Area | one delete |
| Delete Table (D16) | the file, Refs naming it cut in place in every file that holds them, every `use` line resolving to it (`filesUsing`), its `erd_layout` lines and `linked_table`, and every diagram's imports recomputed by the settle |
| Rename Table | create the new file (name leaf spliced) + delete the old; Ref ends and `use` lines re-spelled in place; `erd_layout` key and `linked_table` re-pointed; no Ref moves |
| Organise Table Library by Layer | `move` ops (`toLayer`); the target schema spelled as the new layer lists it; re-qualified tables named in the confirm; an emptied `L/tables/S/` removed |
| Give Duplicate Its Own Name | `planDbmlDuplicateRename`: Ref ends spelled exactly as the copy's declared reference re-spelled; ends that cannot be told apart stay with the winner; diagrams whose `use` path resolves to the copy re-pointed; suggested name `<layer>_<name>` |
| Import from dbt, Import DBML, Open Example (`newSubjectAreaWriter`) | one `applyDbmlBatch`: tables, relationships files, the settle, the new diagram (`wx`) and README; new tables in the diagram's layer; Import from dbt and Add from dbt carry `configuredSchema`; Import uses the source's qualifier (`schemaFromSource`) and lists every schema re-spelled to an existing folder |
| Export / Export All | one file per diagram for every format; Rich DBML carries `erd_layout`; Save As inside the semantic dir is refused |
| `syncPlanBuilder` | `relationshipsPath` = where a new Ref goes; `storedIn` (additive) = where an existing one is |
| `diff` fixes | add → `relationshipsPath`; remove / cardinality → `storedIn`, in place, no `movesFrom` |

### 5.8 Undo

- A drag is one native undo step of the diagram document (§5.3); `flushUndoRedo` sees a layout-only rewind (`sameOutsideErdLayout(disk, document)`) and, when nothing else was rewound, re-sends the canvas and fires `layoutOnly` with no invalidation and no tree refresh. The undo anchor (`undoAnchor`) remains only for an edit that changes other files and leaves the diagram's text as it is.
- File operations take part in VS Code's workspace undo while the editor stays open, as before.

### 5.9 Custom editor: the not-a-diagram page

There is no reroute. The selector `**/.erd-studio/*/diagrams/*.dbml` keeps table and relationships files out of the canvas from the Explorer. VS Code matches it case-insensitively, a tab restored from 1.9 keeps its editor, and `vscode.openWith` ignores the selector, so `resolveCustomTextEditor` shows **the not-a-diagram page** for any `.dbml` the classifier says is not a diagram: `notADiagramMessage(fsPath, semanticRoot)` (§3.5) plus "To edit it as text, right-click the tab and choose Reopen Editor With… > Text Editor." (text only: no new message type or button).

---

## 6. Migration: Convert Project to DBML

### 6.1 Pure planner

`src/services/dbmlConversion.ts` (vscode-free, CLI-bundled):

```ts
export interface DbmlConversionInput {        // read by dbmlConversionFiles.ts (fs only, CLI-safe; generalises readNamingMigrationInput)
  semanticDir: string;
  layers: string[];                           // layer ids (layers.json or defaults)
  tablesDirIsLayer: boolean;
  /** Every file under the semantic dir the classifier names (§3.5), with its text (BOM stripped, `hadBom` kept):
   *  .yml tables, .json diagrams, and in a mixed or half-converted project the .dbml tables, relationships files,
   *  .dbml diagrams and .dbdiagram layouts already there. The listing is also the resolver of the self-check. */
  files: Array<{ path: string; text: string; hadBom: boolean; kind: SemanticFileKind; storage?: 'yaml' | 'json' | 'dbml' }>;
}
export interface DbmlConversionPlan {
  creates: Array<{ path: string; text: string }>;   // tables, relationships files, diagrams, layout files
  replaces: Array<{ path: string; text: string }>;  // existing relationships files and DBML diagrams that gain Refs or use lines (mixed projects)
  deletes: string[];                                 // every converted .yml and .json
  resumed: string[];                                 // targets already on disk with exactly the planned bytes (a half-applied earlier run): neither created nor refused
  refusals: string[];                                // non-empty → nothing is written (a layer called tables; an existing DBML table or relationships file Convert must change but cannot; the self-check and its round limit)
  handled: Array<{ path: string; text: string }>;    // lossless fixes applied (D26/D27): "Handled for you"
  leftAsIs: Array<{ path: string; line?: number; problem: string }>; // files left exactly as they are until fixed
  keptMissing: Array<{ diagram: string; tables: string[] }>;         // members with no table file, kept (D26)
  notes: string[];                                   // lossy-but-kept items, behaviour changes
  v4SubjectAreas: string[];                          // need the v4 → v5 step first
  movedRelationships: Array<{ from: string; to: string; diagrams: string[] }>; // diagram-held → library, and where they now also draw
  summary: { tables: number; diagrams: number; relationshipsFiles: number; relationships: number };
}
export function planDbmlConversion(input: DbmlConversionInput): DbmlConversionPlan;
export function describeDbmlConversion(plan: DbmlConversionPlan): string;   // doctor's text preview (the panel lists the same plan)
```

**Refusals are only for what leaving a file as it is would itself change or lose** (D26/D27, after pre-release 1.9.0). Everything else converts; a file Convert cannot read or write as DBML stays **exactly as it is** (`leftAsIs`, each with its problem and line; the project is then `mixed`, D20, and running Convert again after fixing it finishes the job); lossless, deterministic fixes are applied and listed (`handled`); members with no table file stay on the diagram (`keptMissing`, D26). Leaving one file can leave another (a diagram whose relationships can only move with it), so the planner plans again with the files left so far until nothing more is left (at most 64 rounds); the same input always gives the same plan, byte for byte, and `leftAsIs` is sorted by path. Every former refusal, and what it is now:

| Former refusal | Now | Why |
|---|---|---|
| `tables/` is a layer (§3.3) | **still refused** | The library itself has nowhere to go: nothing can convert, and leaving everything is no conversion. |
| A table named `_relationships` | Left as YAML | 1.x and mixed projects read it; it cannot become a `.dbml` table (reserved name). |
| A name in both libraries, in two folders, or in two cases | Left as YAML (every YAML copy) | Convert never picks a copy; the resolver keeps choosing what it chose, so diagrams draw the same. With a DBML copy too it is also a `resolve-format-conflicts` step, never `finish-dbml-conversion`. |
| A `.yml` that does not parse | Left as YAML | Untouched; drawn with its load error, as before. |
| A `.yml` with duplicate keys | **Handled** when every duplicate pair is value-identical (deep-equal, aliases expanded): converted as if the key were written once. Left as YAML when any differ. | Identical copies mean one thing; different ones are a choice only the user can make (1.x read the last). |
| A `.yml` with no `name:`, or a `name:` that differs from its stem other than in case | Left as YAML | 1.x skips it or finds it by stem; untouched keeps that. |
| A `.yml` with two columns of one name | Left as YAML | DBML refuses it (`[3023]`); YAML keeps drawing it. |
| A diagram member in another case than its table | **Handled**: the DBML diagram names the table's spelling | The canvas already drew the table under its own name. Position keys are **not** renamed: the canvas uses the key in the table's spelling (or places the table), never the listed one, so renaming it would move the table (checked against core's loader). |
| A `.json` diagram that is invalid, hybrid, legacy or fails validation | Left as JSON | Untouched; mixed projects read JSON diagrams. |
| A target `.dbml` / `.dbdiagram` with other bytes, `x.json` beside a different `x.dbml`, a stale `x.dbdiagram` beside a diagram with no layout | Left as YAML / JSON (the source) | Convert never overwrites a file it did not write. |
| Relationships diagrams define differently, or a diagram copy that disagrees with the library | Left as JSON (each diagram involved) | The drawing comes from those files; moving either copy would change one diagram. |
| A composite group whose members disagree on target or cardinality; a relationship joining a column to itself | Left as YAML (the table that holds it) or JSON (the diagrams) | DBML cannot write it; the source keeps drawing it. |
| A diagram whose `layer` key disagrees with its folder | Left as JSON | A DBML diagram's layer is its folder. |
| A diagram in a folder `layers.json` does not list, whose name cannot be a layer id, or in a project whose `layers.json` does not read (or is absent, so only the default layers open) | Left as JSON, with what to change (add the layer, create or fix `layers.json`, or move the file) | ERD Studio does not open it, so the self-check cannot verify it; converting it before also made a file `doctor` and the exports ignore. |
| A table file named `.yaml` or `.YML` (the input's optional `misnamedTables`) | Left as it is, with the name to give it (its table's name, `.yml`); diagrams keep its member in `erd_unlinked_tables`, not as missing | The library never lists it; renaming it is the user's call. A copy beside a file of the same table is not listed (renaming it would clash). |
| A `compositeKey` with one column pair | **Converted** as a single-column Ref (or pending line), with a note | 1.x already drew it as a single relationship (with a warning); a one-pair composite has nothing to group. |
| A diagram member with no table file | **Kept as missing** (D26) | Liam's (A). |
| An existing DBML file the plan must edit that does not read or is not writable | An unreadable table file: members name it unlinked (D26), Refs to it are pending (D27), and it is listed. An unreadable relationships file: the tables whose relationships go there stay YAML. A diagram that cannot be edited: left as it is (it draws the same in ERD Studio; only other tools miss the new `use` lines). An existing DBML table that cannot be edited: the diagrams whose relationships would go to it stay JSON (a still-refused case when no diagram is the cause). | Never rewrite a file that cannot be read (D7); leaving the sources keeps the drawing. |
| A dangling relationship (its other table or a column gone) | Pending line (D27), drawn as before | Was a `// Kept by Convert` comment that was not drawn. |
| A `one-to-many` whose canonical owner has no table file | Left as YAML (its table) | Its owner cannot hold it. |
| A JSON diagram listing a table with no `.dbml` file twice in different case (`miss`, `MISS`) | Left as JSON | 1.x draws one box per spelling; a DBML diagram names each member once, so keeping one would lose the other's box. |
| A self-join, or a composite whose members disagree, in an existing DBML relationships file | **still refused** | The file is already DBML, so leaving it as it is changes nothing Convert can fix: the user removes or fixes that Ref. |
| An existing DBML table Convert must change but cannot edit, with no diagram to leave instead; any other refusal of the library writer over existing DBML files ("Convert can't write the table library") | **still refused** | Leaving a YAML or JSON source would not help: the DBML file itself must be fixed first. |
| **Any self-check failure**, and the planner not settling within 64 rounds | **still refused** | ERD Studio's bug: compile errors in the planned DBML, a diagram that would draw differently (members compared by name, not order), or files to leave that never settle. |

Two relationships joining the same column sets are **not** refused: they are deduped (step 3). v4 diagrams are **not** refused by the planner. They are returned in `v4SubjectAreas`, and the command chains `migrateToV5` first, exactly like `migrateNaming.ts:285-290`. `doctor` says "run the v4 → v5 step first (the command does it for you)".

**The planner, step by step:**

1. Parse every yml with `parseTableText` (duplicateKeys `'last'` refused). Parse every JSON diagram with `parseSubjectAreaJson` + `validateSubjectAreaDocument`. Read every existing DBML file with the subpath readers.
2. Fold the relationships held in diagram files into owner tables with the existing pure `planMoveToLibrary` semantics. Record `movedRelationships`, with the other diagrams where each will now also draw, as a note.
3. **Normalise the relationships** so the output is valid DBML, each with a note naming the file and the relationship:
   - **respell** every end to the real table spelling **and the real column spelling** (`resolve().columns`), so `Mentor_ID` / `EMPLOYEE_ID` in `packages/core/test/fixtures/composite-and-self/.erd-studio/logical-models/gold/employee.yml` become the declared column names (the raw spelling fails `[4000]` in all three parsers, verified);
   - **dedupe** a link stored twice (in both ends' files, or twice in one, either way round, `-` and `<>` included: `[5001]` otherwise, verified) with the `mergeLibraryRelationships` ranking (`domain.ts:770-797`), the copy it already draws;
   - **canonicalise** library `one-to-many` entries (`canonicalRelationship`);
   - a composite group whose roles disagree takes its first member's role (`assembleGroups`, `domain.ts:894-899`);
   - a **dangling** relationship (either end's table without a file, or either end's column gone, e.g. a column renamed in the yml without its relationship; a relationship held in a diagram file goes in its target's folder file when its owner has no file) is written as a **pending line** (D27) in the owner's relationships file, `// erd-studio pending: Ref: fct.x_key >? dim_x.x_key`, never as a live Ref (it would fail `[4000]` and break the whole file); it is read back and drawn as before. A relationship a diagram held whose FK table has no table file stays that diagram's own, as a pending line in the converted diagram. (Before D27 these were `// Kept by Convert …` comments that were not drawn.)
4. **Tables:**
   - `logical-models/[f/]x.yml` and `tables/[f/]x.yml` → `tables/[f/]x.dbml` via `renderNewTableDbml`, the folder kept;
   - comments, unknown keys and alias anchors, found from the YAML `Document`, are prefixed as the §2.8 comment block and get a note each; so are known keys whose value the reader ignores (a `relationships:` entry without its three ends, a `fromModel` naming another table, an unknown cardinality, a `rationale` or `meta` that is not a map, a column entry that is not a map, an `scdType` that is not a number), so nothing the user wrote is dropped unnamed (S7 review, round 1).
5. **Relationships** go through **`planDbmlLibraryWrites`** (§4.6) on a snapshot of the project **as it will be after the table writes**, with a `save` op for every owner. For a folder whose `_relationships.dbml` already exists (a mixed project), that is a `replace` built by `editRelationshipsDbml(oldText, …)`; otherwise a `create`. Its cross-file duplicate check runs over the existing DBML Refs too. No Convert code calls `editRelationshipsDbml` directly.
6. **Diagrams:**
   - `{layer}/x.json` → `{layer}/x.dbml` via `renderNewSubjectAreaDbml`, plus `x.dbdiagram` when positions or sticky layouts exist;
   - a second or later sticky note with an id already used in that diagram gets a new UUID, with a note (`[3003]` otherwise, verified);
   - unknown JSON keys are carried as the comment block plus a note;
   - the view config is read as the loader reads it (core's `subjectAreaViewConfig`: the top-level `viewConfig`, else the stage-level `logical.viewConfig` older versions wrote), so its positions and sticky notes reach the `.dbdiagram` and the Note blocks; positions and sticky notes the loader drops (no string id, or no numeric `x`/`y`) are carried in the comment block with a note (S7 review, round 1);
   - every **existing DBML diagram** gets a settle re-render (`editSubjectAreaDbml` with `refreshRelationshipsUses: true`, no mutation) and is a `replace` when the text changed: it needs the `use` lines of relationships files this run creates.
7. **Deletes:** every converted file. `layers.json` and `templates/` are untouched. Order and resume: a target already on disk with exactly the planned bytes moves to `resumed` (no create); a source `.yml`/`.json` whose target is `resumed` is still deleted. A relationships file on disk that already holds what the plan writes there from YAML sources still present (their Refs, or their dangling comment blocks, which are never written twice) is `resumed` too: D23 writes relationships files first, so it is the likeliest trace of a half-applied run (S7 review, round 1).
8. **Self-check before returning:**
   - `compileDbmlProject` (virtual root, §4.1) over every DBML file of the project **after** the plan (created, replaced and untouched) must report **no** errors with the bundled 11.0.0. (Portability to 9.x and 10.x is not checked at run time, where only one parser is bundled: it follows from the writer quoting every value, and the multi-parser tests and `scripts/e2e-dbml.mjs` prove it.) A diagnostic becomes the named refusal "Convert would write DBML that does not compile: <file>:<line> <diagnostic>. Nothing was changed; please report this with the file." (the probe cases above are handled before this, so it should not fire);
   - for each diagram, `normaliseForStorageEquivalence(display after, {convert: true})` must equal `normaliseForStorageEquivalence(display before, {convert: true})`, apart from the documented `movedRelationships` and the order of `models` (compared by name: a DBML diagram lists its `use` members before its unlinked ones, D26, and positions are keyed by name), or the planner refuses, naming the diagram and the first difference. Both displays are built with `loadDisplaySubjectArea` over the in-memory files with a `readFile` that **resolves table names from the input listing** (the host's semantics, §3.4, a path the listing holds in another case included), never through core's layer-folder probe, so a library folder that is not a layer gives no false refusal.

   This is the guarantee "nothing that matters dropped".

### 6.2 Command (`src/commands/convertProjectToDbml.ts`)

The command copies `migrateNaming.ts` step by step:

1. Read the input and plan.
2. v4 present → confirm and chain `migrateToV5`, then re-read.
3. Refusals → the Convert to DBML panel lists them (each with **Open** at its file and line, **Check Again** plans again from the saved files, **Close** stops). A problem whose file has unsaved edits is tagged "unsaved edits: save, then Check Again". A self-check refusal (it ends "please report this with the file.", `isDbmlSelfCheckRefusal`) is ERD Studio's bug: the page says so instead of "Fix these" and offers **Send Feedback** beside Check Again. A diagram still v4 after the v4 step names that command (Migrate Subject Areas to the Central Table Library). Telemetry `convertToDbmlRefused`.
4. Nothing to convert (storage already `dbml` and no creates, replaces or deletes) → "This project is already stored as DBML."
5. Dirty files → refuse by name.
6. Confirm in the **Convert to DBML** panel (an editor tab; after pre-release 1.9.0 feedback it replaced the modal, whose detail could not scroll): a header, a one-line summary, counts, then the plan as a scrollable list of collapsible sections, in this order: **Handled for you**, **Left as YAML until fixed** (titled by what is left: **Left as JSON until fixed** for diagrams, **Left as they are until fixed** for a mix or an existing `.dbml` file; each file with its problem, line and **Open**, then the sentence that running Convert again after fixing finishes the job, which the count badge does not count; with any, **Check Again** sits beside Convert), **Kept as missing on their diagrams** (diagram → tables, its badge counting tables, with the hint to use Add from dbt), then tables, relationships files, diagrams with their `.dbdiagram` layout files, files removed, moved relationships, notes. A plan that converts nothing but leaves files shows **Nothing else to convert yet** with Check Again and no Convert, paths project-relative in a monospace font, with sticky Convert and Cancel. The header includes:
   - "Everyone who opens this project needs ERD Studio 2.0 or later. Older versions show no diagrams, and AI helper files from before 2.0 write YAML: update them afterwards (ERD Studio: Set Up My AI Helper)." (the naming migration's teammate warning, `SemanticEditorProvider.ts:2078-2080`, is the precedent);
   - "Git will show the converted files as new files, because their content changes completely, so their history does not follow them. Commit your work first.";
   - "Relationships kept in diagram files move to the table library and will also show in these diagrams: …";
   - when `resumed` is non-empty: "An earlier conversion stopped part way; this finishes it.";
   - "Undo: Edit > Undo while VS Code stays open, or restore from source control."

   Cancel (or closing the tab) → telemetry `convertToDbmlCancelled`. Convert is disabled after its first click; the panel closes when Convert finishes. From the Convert click until that run returns, a run started meanwhile (the palette, the offer, Check Again) only reveals the panel and says a conversion is already running; it never takes the panel over or applies the plan a second time.
7. Re-plan after the panel and compare `describe` (#219 pattern).
8. Build the writes: creates (relationships files first, then tables, then diagrams, then layout files), then replaces, then deletes (D23). Create folders only once the writes are built.
9. `holdRefreshes`, then **`applyFileWrites`** (§5.3), which reconciles on `false` (deletes the creates that landed, re-creates the deletes, puts back replaced documents) so a failed run leaves the project as it was; when even the reconcile fails, its modal names the files and `doctor`'s `finish-dbml-conversion` step (§6.5) picks the run up again. Record ownWrites after it applies. The bug in `migrateNaming.ts:383-385` ("Nothing landed") is fixed the same way in this PR, since it shares the helper.
10. Remove emptied `logical-models/` (and its folders). `tables/` is kept.
11. Close open `.json` canvas tabs of converted diagrams (`vscode.window.tabGroups`) and reopen their `.dbml` with the custom editor.
12. `invalidateCache`, refresh the context keys and trees.
13. Telemetry: `convertToDbml` on success. On failure, `convertToDbmlFailed`, and the raw exception is never shown.

### 6.3 What happens to diagram-held relationships

They become library Refs owned by their FK table (`canonicalRelationship`), in that table's folder file. This is the existing "Move to library" semantics, now unavoidable: a library relationship draws in **every** diagram that has both ends (`domain.ts:796`). Both the plan and the `doctor` preview list each moved relationship and the extra diagrams it will appear in, and conflicting copies are a refusal.

### 6.4 The offer

`maybeOfferDbmlConversion` (provider) is wired by `setDbmlConversion` (`extension.ts`, beside `setNamingMigration :1429`).

- **When it shows:** on a canvas open, when storage is `yaml` or `mixed`, no refusal exists, the plan writes something (a project Convert left mixed, with only files to fix, is not offered again until they are fixed), and the workspaceState key `erdStudio.dbmlConversionDeclined` is unset. It decides from the file listing alone (`countDbmlConversionCandidates`), so the refusals and the files to fix are known only from the last run: Convert remembers a run that was refused, found nothing to write or left files to fix in the workspaceState key `erdStudio.dbmlConversionDeadEnd` (`dbmlConversionOfferFingerprint`: every path, and the stamps of the YAML and JSON files), and the offer stays silent while that fingerprint holds.
- **What it shows:** a modal dialog (after pre-release 1.9.0 feedback; it was a non-modal notification) titled "Convert this project to DBML?" with [Convert…] [Don't Ask Again] and VS Code's own Cancel, which (like Escape or closing it) is Not now; the text is its detail:
  - `yaml`: "This project is stored as YAML and JSON. ERD Studio 2.0 stores projects as DBML, an open format. Everyone who opens it will need ERD Studio 2.0 or later afterwards. Convert now? (You'll see the full list of changes first.)";
  - `mixed`: "This project is stored as DBML, but N files are YAML or JSON (probably written by an AI helper set up with an older ERD Studio, or by a teammate on one). Convert them to DBML? (You'll see the full list first.)".
- **Ordering:** it shows **before** the naming offer, and the naming offer is not shown in a session where the DBML offer was eligible. There is one prompt per canvas open.
- **Telemetry:** `convertToDbmlOffered`, `convertToDbmlDeclined` (Don't ask again) and `convertToDbmlNotNow`.

### 6.5 `doctor` preview

`erd.dbmlConversion` is present when storage ≠ `dbml`:

```json
{ "tables": 9, "diagrams": 6, "relationshipsFiles": 1, "relationships": 14, "v4SubjectAreas": ["gold/finance.json"], "movedRelationships": [...], "refusals": [], "notes": [], "preview": "<describeDbmlConversion text>" }
```

It is a preview, not a next step, as `namingMigration` is. `erd.namingMigration` is emitted only when storage is `yaml` (unchanged condition otherwise).

One exception is a next step: when the plan has `resumed` entries, or a source `.yml`/`.json` sits beside its converted `.dbml` target, `doctor` raises **`finish-dbml-conversion`** ("A conversion to DBML stopped part way. Run ERD Studio: Convert Project to DBML again to finish it; it checks every file first."), `command: 'erdStudio.convertProjectToDbml'`. It is also raised for a `mixed` project whose plan leaves files as they are (D26/D27): its `why` lists each with its problem and line, then "Fix them, then run ERD Studio: Convert Project to DBML again to finish it". A left file that is one of a format conflict's pair goes to `resolve-format-conflicts` instead. The preview gains `handled`, `leftAsIs` and `keptMissing` (additive).

---

## 7. CLI, MCP server, harness, schemas, telemetry, build

### 7.1 CLI (`src/cli/`)

Every JSON change is additive.

**`doctor` (`doctor.ts:276-330`, `format.ts`):**

- **`erd.storage`**: `'dbml' | 'yaml' | 'mixed'`, defaulting to `'dbml'` when no `.erd-studio` exists. `erd.naming` is kept, and the docs say to ignore it when storage is `dbml`.
- **Diagram listing**: per-diagram `format` comes from the classifier. `parseSubjectAreaJson` / `detectSubjectAreaFormat` run only for `.json`; a `.dbml` is read with `parseSubjectAreaDbml`.
- **Merge-conflict markers** are detected in `.dbml` and `.dbdiagram` files as well. Such a file's problem carries `mergeConflict: true`, and **every** conflicted DBML or layout file (table, relationships, diagram, `.dbdiagram`) is routed to `resolve-merge-conflicts`, never to `fix-dbml-file`: assistants rely on that flag to never pick a side (`harnessService.ts:307`).
- **`erd.dbmlProblems`**: `[{file, line, column, code, severity, message, mergeConflict?}]`, built from:
  - `compileDbmlProject` (the bundled 11.0.0, virtual root) over every diagram, with its imports;
  - each relationships file on its own;
  - each table file on its own;
  - ERD Studio's own checks, each with a **fixed severity** and, where it is a missing or wrong line, the **exact line to add** in the message:

    | Check (code) | Severity | Why |
    |---|---|---|
    | file does not parse / is invalid (the parser's code; `3025`/`3075` in a table file and `3051`/`3063` in a diagram with the "quote the value" hint, 11.0.0 numbering) | error | ERD Studio cannot read it |
    | an unquoted number or boolean custom value, `natural_key: true` / `scd_type: 2` (`unquotedValue`) | warning, with the quoted line | ERD Studio (11.0.0) reads it, but DBML 9.x and 10.x tools reject the whole file and every diagram that imports it; the message gives the quoted form (`natural_key: 'true'`). The writer keeps it until that value is edited. |
    | merge conflict | error, `mergeConflict: true` | routed to `resolve-merge-conflicts` |
    | `inlineRefInTableFile`, `useInTableFile`, `refInTableFile` | error | the file breaks in every other DBML tool and ERD Studio refuses to write it (§2.2) |
    | a table file's sample rows that do not read (`recordsUnreadable`, D37) | error, at the block's keyword line | other DBML tools reject the file, and ERD Studio draws the table without its rows and refuses to edit it (§4.3, R1). The parser's own diagnostics inside that block are dropped, so a block is one problem; a block that makes the whole file unreadable is reported as before |
    | duplicate Enum name across table files (`duplicateEnum`) | warning | ERD Studio writes selective `use` lines, so only hand-written `use *` lines are affected; named so they can be changed |
    | same link in two relationships files or twice in one (`duplicateRef`) | error | `[5001]` in every DBML tool (§2.4) |
    | relationships file missing a `use` line its Refs need (`missingUse`) | warning, with the line | ERD Studio reads it anyway and adds the line on its next write to that Ref |
    | diagram missing a relationships `use` line (`missingRelationshipsUse`) | warning, with the line | only other DBML tools lose the Refs |
    | misplaced Ref (`misplacedRef`) | warning, with the target file | drawn; moved home by the next write that changes the owner's relationships, name or folder |
    | orphaned Ref (owner is YAML or unknown, `orphanedRef`) | warning | ERD Studio's own row. When the parser also reports a binding error on that line (an owner with no table file), that error stays beside it and raises `fix-dbml-file`: ERD Studio does not heal it, and every other DBML tool fails the file (review log, S8 review, round 1) |
    | a diagram member with no `.dbml` file (`unlinkedTable`, D26) | warning | names the diagram and table, and the fix: Add from dbt or remove it; for a YAML table, Convert; for one that has a file now, the next edit or Convert moves it to a `use` line |
    | a pending relationship (`pendingRelationship`, D27) | warning | at its line, naming what it waits for, or that both ends are ready (Convert makes it live) |
    | dangling Ref (`danglingRef`) | warning | as `orphanedRef`: a gone column's binding error stays beside it and raises `fix-dbml-file` (S8 review, round 1) |
    | `use` path that does not point at the resolved file, or differs in case (`usePathMismatch`) | warning, with the corrected line | read by name; rewritten on the next edit |
    | table file stem and declared name differ in case (`nameCaseDrift`) | warning | readable everywhere, but `git mv` it to match |
    | unsorted `use` lines or Refs | not reported | cosmetic |
    | a project path or `.erd-studio` path containing a space (`pathWithSpace`) | warning | "DBML 10.x drops imported tables when a folder in the path has a space; 9.1 and 11+ do not. ERD Studio is not affected." (A dbt-derived table name can hold a space, since only names created in ERD Studio follow `TABLE_NAME_PATTERN`, so this also covers table file names.) |
    | a table in both formats | error | routed to `resolve-format-conflicts` |
    | `tables` listed as a layer, or `.json` in the DBML `tables/` (`tablesLayerConflict`) | error | §3.3 |
    | DBML library with no `layers.json` (`missingLayersConfig`) | warning | §3.3 |
    | `.dbml` diagram in a YAML project (`dbmlDiagramInYamlProject`) | warning | §3.2 |
    | Table / Ref / TableGroup declared inside a diagram (`declaredInDiagram`) | warning | |
    | a `Metadata` block in a diagram or relationships file (`foreignMetadata`, D25) | warning, at the block's line, naming the target table and its file | ERD Studio reads and edits a table's properties only in its table file, so the canvas never shows the block's values while other DBML tools apply them; for a diagram it replaces the reader's `declaredInDiagram` note for that block (closing pass). Not reported for a Table the same file declares; a target with no table file is "Add the table, or remove the block"; a YAML target's fix is worded for its `.yml` (closing review) |
    | a `Metadata` block whose target its table file does not declare (`structure:metadataTarget`, D25) | warning | the reader's precise text; the parser's raw `[4000]` is dropped |
    | diagram declaring Tables with no table `use` lines | warning | routed to `import-dbml-file` |
- **`dataTypeAliasColumns`** skips `.dbml`.
- **`erd.dbmlConversion`**: §6.5.
- **New `nextSteps` ids:**
  - `fix-dbml-file` when any problem has severity **error** and no `mergeConflict`;
  - `resolve-format-conflicts` when the same table or diagram exists in both formats;
  - `finish-dbml-conversion` (§6.5);
  - `import-dbml-file` for each diagram that declares Tables and has no table `use` lines (§2.5): "Run ERD Studio: Import DBML… on <file>; it is a single-file DBML, not an ERD Studio diagram.";
  - warnings never raise a next step, so "run doctor until clean" loops end.
- **Existing `nextSteps` ids** keep their meaning, with format-aware `why` text: `fix-model-yaml` stays for YAML files. `turn-round-relationships` (`doctor.ts:531-533`) says "…in the relationships file of that column's table (`tables/<folder>/_relationships.dbml`)" when the owner is DBML, and keeps "in that column's table file" for YAML.
- **`update-harness`** is raised whenever **any** target in `harnessStatus()` is outdated (Claude, `.agents`, Copilot, Gemini, `AGENTS.md`), not only `harness.claude` (`doctor.ts:537`, `:656`, `:688`), and in every project. Its `why` names the stale targets and, when storage ≠ `yaml`, adds "an AI helper from before 2.0 writes YAML into this DBML project".
- **A newer harness marker** (a teammate on a later ERD Studio) is reported as the new `FileState` `'newer'`, never as `outdated`: `doctor` says "Update ERD Studio: these helper files are from a newer version", **Update All** never replaces a `'newer'` file, and `detectStale` lists only older markers. This also stops 2.0 from putting older text back over a newer teammate's files.
- **Human output** prints `storage DBML|YAML|mixed`, the DBML problems by severity, and the Convert preview.

**The other commands:**

- **`inventory`**:
  - `listSubjectAreaFiles` uses `subjectAreaTableNames`;
  - entries gain `format`;
  - `logicalTables[].file` may be `.dbml`, and the entries gain `format`.
- **`diff`** (`diff.ts`):
  - `fixesFromPlan` sends a missing table to `tableLibraryService.pathForNewTable(m)`;
  - relationship fixes (add, remove, cardinality) go to `relationshipsFileFor(fromTable)` for a DBML owner;
  - the v4 probe runs only for `.json`, and `'.json'` stripping (`diff.ts:495`) goes through `subjectAreaStorageOf`;
  - `describeSubjectAreaError` maps typed errors: `invalid-dbml` → the new code `dbml-invalid` with `file:line`; a newer `erd_schema_version` → `unsupported-format`; a `--domain` that classifies as a table, relationships file or layout → the new code `not-a-diagram`;
  - an unreadable `.dbml` table file gets the new FixKind **`fix-dbml-file`** (additive), never `fix-model-yaml` (`diff.ts:452`), and a conflicted one keeps the merge-conflict route;
  - every other Fix shape and kind is unchanged.
- **`export`**: `--domain` accepts `.dbml`. The usage examples in `args.ts:243-247` become `.erd-studio/gold/sales.dbml`, with `test/unit/cli.export.test.ts:129` updated.
- **`context.ts`** wires `projectStorageOf`.

**Bundling.** `cli.noVscode.test.ts` is **inverted**: `dist/cli.js` **must** contain `@dbml/parse`, resolved from the root `node_modules/@dbml/parse` (11.0.0, not the `dbml-parse-v9` / `-v10` test aliases), and still no `vscode` and no worker file. No `esbuild.js` change is needed: the CLI has no `external` and resolves the subpath through tsconfig paths.

### 7.2 MCP server (`mcp-server/`)

- `services.ts` builds the same three services, now with DBML support.
- **`read_domain.ts`** finds the diagram through `listSubjectAreas`, `.dbml` first, then `.json`, instead of building `${domain}.json`. Its `domain` argument and error text say "the diagram's file name without .dbml or .json".
- **`list_domains`** adds `file_format`. **`list_models`** adds `file_format`, and its description says the tables are `.dbml` in `tables/` (or older `.yml`). **`read_model`** says "file name without its extension".
- **`lib/setup.ts`** and **`get_editor_setup.ts`**: the stale command names become current ones ("ERD Studio: New Subject Area", "ERD Studio: Set Up My AI Helper").
- **`mcp-server/README.md`** says the model is stored as DBML, an open format, with YAML/JSON for projects from before 2.0.
- **`test-smoke.mjs`** adds checks against `test/fixtures/dbml-native`: list_domains, read_domain (relationships including composite, role, one-to-one and self-reference), list_models and read_model.
- **Build:** `mcp-server/tsconfig.json` gets the subpath path. No esbuild change is needed, because `@dbml/parse` is bundled from the root `node_modules` and CI already runs the root `npm ci`.

### 7.3 Harness (`src/services/harnessService.ts`; read `src/harness/CLAUDE.md` first)

**`HARNESS_VERSION` becomes `'35'`.**

**Where the text goes.** The generated schema `SKILL.md` is already 497 lines and 40.5 KB, so a DBML-first rewrite cannot also keep the full YAML rules inline under 500 lines. For the **`claude` and `agents` skill targets**, the content is split into the skill file plus **version-marked companion files** beside it, as `SYNC.md` already is: `SKILL.md` (what to write, layout, edit rules, routing), `DBML.md` (the DBML format in full) and `LEGACY.md` (today's complete YAML/JSON v5/v6 rules, **not condensed**: every existing project still needs the quoting, naming, folder and relationship rules). `SKILL.md` links both and says which to read from `erd.storage`. The **Copilot and Gemini single-file targets** keep the full text inline (they have no companion files). **Codex** reads only the first 32 KiB of `AGENTS.md` (`project_doc_max_bytes`), so its region carries the skill part alone (capped at 26 KB by a test) and points at `.agents/skills/erd-studio/DBML.md` and `LEGACY.md`, which the Codex install writes beside it: the Agent Skills copies byte for byte, under the companion rules (a hand-written one is kept unless Replace was confirmed, a newer one is never replaced), and a missing or older one makes Codex outdated and stale like a skill folder's companion (review log, closing pass). New tests cap each generated skill file at **500 lines and 48 KB**, and assert that each companion carries the version marker and is covered by `fileState` / `detectStale` / Update All like `SYNC.md`.

**`SCHEMA_CONTENT`** (now the source of all three parts) holds, in order:

1. **What to write.** Run `erd-studio doctor --json` and read `erd.storage`:
   - `dbml`, or no `.erd-studio` folder yet → write DBML (`DBML.md`);
   - `yaml` → follow `LEGACY.md`;
   - `mixed` → new tables and new diagrams are DBML; an existing file keeps its format; a JSON diagram may list DBML tables; a DBML diagram may list only DBML tables and a DBML table's Refs may name only DBML tables (D20); suggest **Convert Project to DBML** rather than converting by hand;
   - the doctor result has **no `erd.storage` field** (an ERD Studio CLI older than 2.0, perhaps a teammate's) → write what the files already are: if the project has `.dbml` table files, DBML; otherwise follow `LEGACY.md`, and tell the user their ERD Studio is older than these instructions;
   - **no CLI** (exit 127, which the setup skill already handles) → the same file rule: any `.erd-studio/**/*.dbml`, or no `.erd-studio` at all, means DBML; `.yml` tables or `.json` diagrams only means `LEGACY.md`.
2. **Layout.** The §2.1 tree, and "a new project also needs `.erd-studio/layers.json`" with its minimal content.
3. **Table file.** First rule: **quote every custom value, even `'true'` and numbers** (`natural_key: 'true'`, `scd_type: '2'`). ERD Studio reads an unquoted `true` or `2`, but DBML 9 and 10 tools reject the whole file, and an unquoted word or phrase (`role: fact`, `grain: one row`) is an error everywhere, ERD Studio included; `doctor` flags both. Project keys in a diagram are quoted too (`erd_schema_version: '7'`). Then the §2.2 rules and an example, including the placeholder, exact-case names, and "no `use`, no `Ref`, no inline `[ref: …]`: relationships go in the folder's `_relationships.dbml`".
4. **Field names.** The §2.2 mapping table, from `dbmlRichProperties`.
5. **Relationships file.** Ownership, the operator table (with the `?` marks), sorted Refs, the file's own `use { table x }` lines, "name a Ref only to give it a role; the name is shown on the line", composites, "one Ref per pair of column sets, in one file only", and a **warning** example: a one-to-one is written key end first, FK second (`Ref: dim.pk ?- fct.fk`); writing it FK first is read by keys and may be misread.
6. **Diagram.** The Project keys, table and relationships `use` lines (paths relative to the diagram file, not to `.erd-studio`), Notes, and the layout file (omit it for auto layout).
7. **Edit rules.** Edit in place and never reformat. Add a table = new file + a diagram `use` line (+ the relationships `use` line). Add a relationship = a Ref in the FK table's folder file + `use` lines. Never hand-merge a conflicted file. Check with `erd-studio doctor` and `erd-studio export --domain <file>.dbml`.
8. **Legacy YAML/JSON (projects before 2.0)** (`LEGACY.md`): today's text, complete, with "never convert by hand: run ERD Studio: Convert Project to DBML."
9. **The "DBML: import and export" section** is rewritten: storage is DBML, Export (`dbml-rich` + `.dbdiagram`) is the route to dbdiagram.io, Import reads one self-contained file (no `use`), and "YAML and JSON files stay the only storage" is deleted.

**Elsewhere in the harness:**

- **`SYNC_CONTENT`**: the logical-side actions get DBML versions (add column = a line in the Table block; relationship fixes = Ref lines in `relationshipsPath`), with the YAML ones kept under "legacy". It uses `modelContext[m].relationshipsPath` (§5.7).
- **Generator copy:**
  - the Claude skill description (`:755-764`) becomes "DBML tables, relationships and diagrams (YAML/JSON for older projects)";
  - the Copilot description (`:828`) changes to match;
  - the Gemini review rules (`:841-858`) gain DBML rules (quoted custom values, `use` lines, one Table per file), and the stale "Schema version must be 5" goes.
- **The setup skill** (`src/harness/claude/erd-studio-setup/`):
  - `SKILL.md` is at 498 of < 500 lines, so it **may only replace lines**. The replacements, by current line:
    - `:209-210` (merge conflicts): "…a `fix-model-yaml` or `fix-dbml-file` whose file entry has `mergeConflict: true`, or a `dbmlProblems` entry with `mergeConflict: true`, at any stage: git left two versions in a file.";
    - `:384`: "run `doctor` and fix each `fix-model-yaml` / `fix-dbml-file` file:line it lists first (usually a value to quote) —";
    - `:414`: "- **`fix-model-yaml` / `fix-dbml-file`** first, always: the file does not parse — fix that line (DBML: `references/troubleshooting.md`), re-run the diff (a merge conflict: Stage 1). `resolve-format-conflicts`, `finish-dbml-conversion` and `import-dbml-file`: `references/troubleshooting.md`.";
    - `:470`: "1. Glob `.erd-studio/*/*.{dbml,json}` and propose one domain (…)", the rest of the line unchanged;
    - a test asserts each new id (`fix-dbml-file`, `resolve-format-conflicts`, `finish-dbml-conversion`, `import-dbml-file`, and the CLI codes `dbml-invalid`, `not-a-diagram`) appears in `SKILL.md` or a reference it links;
  - `references/building-the-model.md` gets DBML "Which files to write", field-by-field and a worked example, with YAML as the legacy branch;
  - `references/without-dbt.md`:
    - `:53-56` (a new project): "A new project writes **DBML** (doctor's `erd.storage` says `dbml`): `.erd-studio/layers.json`, tables in `tables/`, diagrams in a layer folder";
    - `:67-71` (which `nextSteps` to handle): add `fix-dbml-file`, `resolve-format-conflicts`, `finish-dbml-conversion` and `import-dbml-file`, and read `erd.storage` instead of `erd.naming`;
    - route 2 (`:79-85`): the Glob becomes `**/*.dbml` **skipping `node_modules` and the ERD Studio folder** (`.erd-studio/` or the configured one), so a 2.0 project's own storage never triggers Import; "its own YAML and JSON stay the only copy" (`:85`) becomes "ERD Studio stores its own model as DBML too, split into one file per table"; "DBML is an open format" kept verbatim (`harnessAssets.test.ts:548`);
    - `doctor` / `export` checks on `.dbml`;
  - `references/verify-and-fix.md` gets a DBML translation per diff fix kind, with the fix ids unchanged, plus `fix-dbml-file`;
  - `references/modelling-approaches.md` and `metadata.md`: format-neutral field names (or both spellings);
  - `references/troubleshooting.md`: DBML parse errors (with the "quote the value" fix), the new next-step ids, and "a conflicted `_relationships.dbml`: keep both sides' Ref lines and both sides' `use` lines, then run doctor; a Ref that appears twice is reported".
- **`layers.json`.** The harness's new-project instructions (above, item 2) and `references/without-dbt.md` tell the assistant to write `layers.json` first; `doctor` warns `missingLayersConfig` (§7.1).
- **Regenerate the fixtures in this PR:**

  ```
  npx esbuild scripts/regen-fixtures.ts --bundle --platform=node --format=cjs --loader:.md=text --outfile=scripts/.regen-fixtures.cjs && node scripts/.regen-fixtures.cjs && rm scripts/.regen-fixtures.cjs
  ```

  This rewrites `test/fixtures/dbt-project/.claude/skills/erd-studio/{SKILL.md,SYNC.md}` and adds `DBML.md` and `LEGACY.md` beside them. Check `git diff --stat test/fixtures`.
- **Also update** `docs/semantic-domain-json-reference.md` (S9) and `src/harness/CLAUDE.md:7-8`. listSubjectAreas now reads `.json` and `.dbml`.
- **Sample rows (D37), `HARNESS_VERSION` 50.** `DBML_PART`'s table-file rules forbid "a top-level `Records` (sample rows go inside the Table)" and gain a **Sample rows** bullet with a canonical example: the block's place, one row per line, single-quoted text with `\'` (never `''`), `null`, never a bare word or a later row starting with `-` / `+`, always a column list; a rename or removal changes the list and every row, and a block with no list gets one first; rows only when the user asks, invented unless the user gives real ones, never queried from a warehouse, and never copied into issues, pull requests, commits, feedback or summaries (a row count instead). The `dbdiagram push` bullet says a Rich DBML export may carry the tables' sample rows, which can be real data, so the assistant tells the user before pushing. `SYNC_CONTENT`'s DBML `add-column-to-logical` and `remove-column-from-logical` gain the records steps. `SKILL_PART` is unchanged (the Codex region's 26 KB cap).

### 7.4 Telemetry (D21)

These are appended, in this order, to **both** `src/services/telemetryPayload.ts` and `telemetry/src/index.js`, and documented in `telemetry.json`:

- **`ERROR_CODES` additions:** `modelFileDbmlSyntax`, `modelFileDbmlInvalid`, `modelFileDbmlStructure`, `domainLoadDbml`, `convertToDbmlFailed`.
- **`FEATURES` additions:** `dbmlProject` (presence, `recordFeatureOnce`), `convertToDbml`, `convertToDbmlOffered`, `convertToDbmlDeclined`, `convertToDbmlNotNow`, `convertToDbmlCancelled`, `convertToDbmlRefused`, `dbmlForeignFormatWarned`. (The Move Relationships keys `relMoveNotNow` / `relMoveCancelled` are the precedent.) The order test in `test/unit/telemetryPayload.test.ts:464-465` and `telemetry/README.md` list them in this order.
- **Mappings:** `TABLE_FILE_ERROR_CODES` maps the three DBML kinds. `SubjectAreaLoadFailure` gains `'dbml'` → `domainLoadDbml`.
- **Unchanged:** `HEARTBEAT_VERSION` stays 1, and `schemaFormats` is not touched.
- **Fields:** none of the new values holds a name, path or message.
- **Release order:** the PR body says to deploy the Worker (`deploy.yml`) before the extension release. Unknown keys are dropped, not rejected, so an out-of-order deploy only loses counts.

### 7.5 JSON schemas

- `package.json` `jsonValidation` / `yamlValidation` are unchanged.
- `test/unit/fileSchemas.test.ts` gains rows asserting that `.dbml` and `.dbdiagram` paths match **no** schema, and its fixture walk skips `.dbml` and `.dbdiagram`.
- `test/fixtures/dbml-native` is outside `dbt-project/.erd-studio`, so the coverage check is unaffected.

### 7.6 Build and CI

- **`.github/workflows/ci.yml`:**
  - the CLI smoke step adds:
    ```
    node dist/cli.js doctor --project test/fixtures/dbml-native --json > /dev/null
    node dist/cli.js export --project test/fixtures/dbml-native --all > /dev/null
    ```
  - a new step `npm run test:e2e:dbml -- --no-build` runs after the existing `npm run build` step (no second build).
- **VSIX:** no new dist files, so it stays at about 26 files (limit 60).
- **One parser copy** in every bundle (§4.1 rule 5), asserted after the build.
- **Performance budget** (`test/unit/dbmlPerformance.test.ts`, in `npm test`): a generated flat library of 10,000 tables and 30,000 Refs in one `tables/_relationships.dbml`. Budgets, generous enough for CI: reading every relationships file and attaching ≤ 5 s; one relationship edit (plan + `editRelationshipsDbml`) ≤ 3 s, parsing that file **once** (the AST cache in `parser.ts` serves the writer the reader's parse); a canvas load of a 50-table diagram from that library ≤ 3 s. Measured: 20,000 Refs parse in about 0.7 s. The budgets are asserted with a 3× margin printed on failure (8× when `CI` is set: GitHub's ubuntu runner read the cold library at 3.5× the budget on 2026-10-28; a per-table library pass is still tens of times over).
- **Large libraries, documented** (in `docs/dev/dbml.md` and the format reference): every Ref of a folder lives in that folder's file, so a flat SAP-sized library concentrates merge conflicts and makes every other DBML tool load every table of that folder for any diagram (one broken table there breaks those diagrams in other tools, never in ERD Studio, D6). The advice is to use library folders; ERD Studio adds no automatic split rule in 2.0.
- **`dist/webview.js` size:** record before and after in the PR. It must not grow by more than 5 KB, and it must contain no parser (§4.1 rule 4).
- **New fixture `test/fixtures/dbml-native/`** (logical-only, no `dbt_project.yml`):
  - `layers.json` (silver, gold);
  - `tables/dim_date.dbml`;
  - `tables/gold/{fct_order,dim_customer,dim_region,customer_profile,bridge_empty}.dbml`, with comments, `not null` / `default` and an Enum in one of them;
  - `tables/gold/_relationships.dbml`, covering a composite, a role, a duplicate role name, a self-reference, a one-to-one and a many-to-many;
  - `tables/_relationships.dbml`, with the self-reference `Ref "previous day": dim_date.previous_date_key > dim_date.date_key`, so `dim_date.dbml` has a `previous_date_key` column;
  - `gold/sales.dbml` + `sales.dbdiagram`, with two Notes, one linked;
  - `silver/staging.dbml`, with no layout file (auto layout).
- **`scripts/e2e-dbml.mjs`** (npm script `test:e2e:dbml`) runs:
  1. `npm run build`, unless `--no-build`.
  2. Copy `test/fixtures/dbt-project` to a temp dir and delete `.erd-studio/gold/finance.json`. That file is v4: the command would chain the v4 step, which is not under test here. Log it.
  3. Bundle and run `scripts/convert-fixture.ts`. It uses esbuild like `regen-fixtures`, calls `readDbmlConversionInput` + `planDbmlConversion`, asserts no refusals, and writes the plan to disk.
  4. Run `node dist/cli.js doctor --json --no-dbt`, `diff --all --json` and `export --all` on the original copy and on the converted copy, and build each diagram's display in-process with `loadDisplaySubjectArea` (bundled into the script like `convert-fixture.ts`; the CLI gains no display format, it stays read-only with its four formats). Assert that:
     - doctor `erd.storage` is `dbml` and `dbmlProblems` has no errors;
     - the `diff` outputs are equal after normalising file paths (`.yml` → `.dbml`, `logical-models/` → `tables/`, `.json` → `.dbml`) and `schemaVersion`;
     - each diagram's display, passed through `normaliseForStorageEquivalence(…, {convert: true})` (D24), is equal. Byte-equality of mermaid / dbml / dbml-rich exports is asserted only for diagrams the plan's notes do not touch, because composite-key names, respelled ends, rounding and trimmed note text legitimately change export bytes;
     - the layout outputs are equal after the same rounding.

     The one exception is a diagram the plan lists under `movedRelationships`. Its difference must be exactly those relationships appearing, and nothing else (checked by recomputing the expected output with the plan's list).
  5. For every written `.dbml`, compile it as a multi-file project (with its `use` targets, under the virtual root) under `@dbml/parse` 9.1.1 (`dbml-parse-v9`), 10.3.1 (`dbml-parse-v10`) and 11.0.0 (the pin) with zero errors, using `dist`-independent `node_modules` imports.
  6. Exit non-zero on any failure, with a readable diff.

---

## 8. Docs and release

### 8.1 Every doc to update (S9)

**Developer docs:**

- **Root `CLAUDE.md`:**
  - the "What this is" paragraph (stored as DBML, an open format, with YAML/JSON for older projects);
  - "Directory structure", rewritten with the §2.1 tree, the D2–D5 rules, the single detectors (`detectSubjectAreaFormat` for JSON, `detectProjectStorage` for storage, `classifySemanticFile` for paths: "never add a second") and the v6 paragraph kept as the legacy YAML rule;
  - the "Two stages" table's Logical storage cell;
  - the "Edit pipeline" rules: add "DBML writes splice by parser node offsets (`packages/core/src/dbml/`); a no-op save is byte-identical; a file that does not parse is refused, never regenerated; `planDbmlLibraryWrites` only places tables and Refs in files"; keep the yml rules for legacy files;
  - "Never drop a read path": add DBML projects;
  - the harness rule: name the DBML codec;
  - the read-before-touching table: point `docs/dev/dbml.md` at "DBML storage, import and export", and add a row for this spec, `docs/plans/native-dbml-storage.md`;
  - every backticked path must exist (`claudeMdPointers.test.ts`).
- **`packages/CLAUDE.md`:** runtime dependencies are `yaml` + `@dbml/parse` (exact pin); the subpath rule (§4.1); the DBML storage reader and writers list; export rules kept separate from storage.
- **`docs/dev/dbml.md`:**
  - retitle it "DBML storage, import and export";
  - add rows for the codec modules, the relationships file, the diagram file, the splicer, `planDbmlLibraryWrites` and `planDbmlConversion`;
  - rewrite the Parser bullet: `@dbml/parse` **11.0.0**, exact pin in core and the root; bundled into the extension, CLI and MCP server; a core runtime dependency; tests read with 9.1.1 (`dbml-parse-v9`), 10.3.1 (`dbml-parse-v10`) and the pin; ERD Studio writes quoted values only and reads 11.0's unquoted numbers and booleans with a warning; the "quote the value" hint keys on 11.0.0's codes; `updateElementSetting` (10.3.1+) **not** used, because ERD Studio splices itself and 9.1.1 lacks it;
  - document import into a DBML project (D19) and the convert telemetry;
  - delete `:5` and `:25`.
- **`docs/dev/architecture.md`:** the data flow with the DBML branch, the splice write path, `writeNewSubjectArea` → DBML, the watcher globs, the custom editor selector and the reroute (`:13-16`, `:27`, `:83`, `:89-91`, `:103`, `:110`).
- **`docs/dev/compatibility.md`:** the 2.0 format row; the Confluence app needs core 0.4.0 + the `dbml` option; older cores fail transiently (§3.6); the `erd_schema_version` marker; "only a newer schemaVersion may refuse" extended to `erd_schema_version`.
- **`docs/dev/relationships.md`:** in a DBML project relationships are Ref lines in the FK table's folder `_relationships.dbml` (§2.3–2.4); orientation is still `canonicalRelationship` / `planRelationshipWrite`.
- **`docs/dev/releasing.md:19`:** the DBML version key.
- **`docs/dev/feedback.md:14`:** the `redactPaths` shapes gain `.dbml`, `.dbdiagram` and `_relationships.dbml`; `test/unit/feedbackRedaction.test.ts` gains those cases (and `redactPaths` itself is extended if a case fails).
- **`docs/dev/onboarding-and-cli.md`:** the doctor fields `erd.storage`, `erd.dbmlConversion`, `erd.dbmlProblems` (with the severity table), `fix-dbml-file`, `resolve-format-conflicts`, `finish-dbml-conversion`, `import-dbml-file`, the `'newer'` harness state; `--domain` accepts `.dbml`; the round-trip rule becomes "native storage is DBML and edits are byte-preserving; export → dbdiagram → import is still not lossless, and DBML never holds the layout"; "open format", never "open standard".
- **`docs/semantic-domain-json-reference.md`** (**keep the file name**; retitle it "File format reference"):
  - lead with a "DBML project (2.0, the default)" section that is §2 condensed: layout, table, relationships, diagram, layout file, case rules, placeholder, a DBML editing quick reference, validation rules (any parser error makes that file unreadable; quote every custom value; missing `use` targets; duplicates; case; at least one column), "name a Ref only to give it a role", the merge-conflict guidance for `_relationships.dbml` (keep both sides' Ref and `use` lines), the large-library note (§7.6) and a complete example;
  - move the YAML/JSON material under "YAML/JSON projects (schema v4–v6, still read and edited)", keeping every "still read" note.

**User guides:**

- **`docs/glossary.md`:** DBML first in each on-disk cell; mention Convert.
- **`docs/leaving-erd-studio.md`:** your files are already DBML; native split files (with `use`) versus the single-file export for `dbdiagram push`; what Import writes in a DBML project; replace the YAML-comments line.
- **`docs/ai-assistants.md`:** `:3` and `:15` (`orders.dbml`).
- **`docs/dbt.md`:** the TODOs ask for a re-shoot. The alt text keeps describing the current media; flag it in the PR.
- **`docs/plans/dbml-import-export.md`:** add one "Superseded by `docs/plans/native-dbml-storage.md` (2.0 native storage)" note; the history stays.
- **`README.md`:** `:5` tagline, `:25` TODO (`tables/*.dbml`), `:32`, `:34`, and `:44-70` "What's in your repo" (DBML tree, a DBML `Table` example, the JSON Schema claim dropped, and one line on Convert Project to DBML for older projects). Never claim that dbdiagram.io opens the split project directly, a lossless round trip, or that DBML stores layout.

**Packages, UI copy and media:**

- **`packages/core/README.md`:** `:7`, `:12` (dependencies), `:14`, `:26-32` (a DBML `loadDisplaySubjectArea` example with `dbml: dbmlStorageReader`), `:76`.
- **`packages/core/src/exportDiagram.ts:4`:** the header comment that calls YAML/JSON the storage.
- **`src/harness/claude/erd-studio-setup/references/without-dbt.md:85`:** "stay the only copy" (§7.3; the S9 grep below now covers that phrase). **`packages/core/CHANGELOG.md` / `packages/renderer/CHANGELOG.md`:** into the existing 0.4.0 sections (§8.3).
- **`package.json`:**
  - `:4` description: "Logical data modeling in Git: draw ERDs in VS Code, saved as DBML, an open format your AI assistant can read. Import from dbdiagram.io, compare with dbt.";
  - keywords at most 30 (add `dbml editor`);
  - welcome views `:355`, `:360`, `:370`, walkthrough `:408`, `:435`: format-neutral wherever the view can show in a YAML project ("Each table is a file in .erd-studio/ you can commit"), else DBML; keep "an open format, no lock-in";
  - `uiWording.test.ts` rules apply.
- **`media/walkthrough/new-diagram.svg`:** edit the text nodes (`gold/sales.dbml`, `sales.dbdiagram`, `tables/customer.dbml`, `tables/_relationships.dbml`); no new file.
- **`src/types/gettingStarted.ts`:** `:1051`, `:1084`, `:1099` (keep "an open format, no lock-in" for `gettingStartedPanel.test.ts:445`).
- **`webview/components/EmptyCanvas/EmptyCanvas.tsx:46`:** "Each one is a file you can commit." (update `EmptyCanvas.test.tsx`, `logicalOnlyApp.test.tsx:78`). **`src/extension.ts:1533`:** format-neutral.
- **`scripts/social-preview.html:66`:** update. **`video/player/editor.js:57`:** leave, and note the drift in the PR (the video needs a re-render).
- **`.claude/skills/issue-to-pr/references/ripple-map.md:23-27`** and **`cross-repo.md:23`:** add the DBML codec and relationships-file rows.
- **`mcp-server/README.md`:** §7.2.

- **Sample rows (D37):** `docs/semantic-domain-json-reference.md` (the table file's rules, a sample-rows section with an example, the quick reference, the validation rules and a "still read" note), `docs/dev/compatibility.md` (a "Sample rows (D37)" section), `docs/dev/dbml.md`, `docs/dev/feedback.md` (the closed list of where a value may be), `docs/dev/architecture.md` (the `sampleDataNotRead` note), the root `CLAUDE.md` and `packages/CLAUDE.md`, `docs/leaving-erd-studio.md`, `docs/ai-assistants.md`, `docs/glossary.md`, the core README, and the three changelogs. No example project in `docs/examples/` holds a block, so their tests are unchanged.

**Wording rule everywhere:** "open format", never "open standard".

### 8.2 `CHANGELOG.md`

The heading becomes `## Unreleased — 2.0.0`. Reconcile the unreleased lines in place: `:22` (`meta.dbml` also in DBML projects), `:24` (harness v35, not v33/v34) and `:29` (the new Marketplace description). Then add:

- **Added:**
  - Projects are stored as DBML, an open format: one `.dbml` per table in `tables/`, relationships as `Ref` lines in `tables/…/_relationships.dbml`, and diagrams as `.dbml` with `use` lines plus a `.dbdiagram` file for positions. DBML parsers 9.1 and 11+ read the project (10.x too, unless a folder in its path has a space), and hand edits and comments are kept.
  - **ERD Studio: Convert Project to DBML**: a dry run, refusals rather than guesses, one undoable edit, a preview in `erd-studio doctor`, and an offer when you open a diagram.
  - `doctor` reports `storage`, DBML problems and the Convert preview.
- **Changed:**
  - New projects write DBML. Existing YAML/JSON projects keep loading and stay fully editable; nothing converts unless you ask.
  - The CLI and MCP server read DBML.
  - The bundled DBML parser is `@dbml/parse` 11.0.0 (was 10.3.1). Import DBML now also reads files with unquoted number and boolean values (`scd_type: 2`, `natural_key: true`); ERD Studio's own files still quote every value, so DBML 9 and 10 tools read them.
  - Deleting a table in a DBML project also removes its relationships and its place in diagrams.
  - The AI helper files are harness v35.
- **Upgrade path** (`releasing.md:23`): "Nothing changes in your project until you run Convert Project to DBML. Before converting, commit your work: Undo works while VS Code stays open, and git is the safety net."
- The release is a **major**. The changelog says so, and the breaking items for tools that read `.erd-studio` directly are new projects being DBML and the `erd.storage` field.

### 8.3 Package versions

- core and renderer stay at `0.4.0`, and the renderer's exact core pin stays `0.4.0`. The root `@dbml/parse` moves to `11.0.0` with core's (S2); no other root dependency changes.
- **The 0.4.0 changelog for core:**
  - **Added:** `@erd-studio/core/dbml`, the DBML storage reader and writers; `detectProjectStorage`; `classifySemanticFile` and the path helpers; `editDiagramLayout`; `CURRENT_JSON_SCHEMA_VERSION`; `DBML_SCHEMA_VERSION`; the `dbml` and `maxRelationshipsChars` options of `loadDisplaySubjectArea`; `nextCompositeKey` (moved from the extension); `normaliseForStorageEquivalence`; `ERD_STUDIO_DBML_HEADER_PREFIX`.
  - **Changed (breaking):**
    - `@dbml/parse` 11.0.0 (exact) is a runtime dependency;
    - `CURRENT_SCHEMA_VERSION` is 7;
    - `TableLoadErrorKind` gains three members, so an exhaustive `Record` or `switch` needs cases;
    - `SubjectAreaFileErrorReason` gains `'invalid-dbml'`;
    - `TableLoadError.code` is added;
    - the "not found in the table library" warning text;
    - cores ≤ 0.3.0 cannot read DBML projects.
- **The 0.4.0 changelog for the renderer:** the format-neutral load-error label.
- **Confluence:** add the bump note from §1.

---

## 9. Test plan

All of these run in `npm test` unless marked otherwise. Multi-parser checks use `packages/core/test/exportParsers.ts` (or a sibling helper) over `@dbml/parse` 9.1.1, 10.3.1 and 11.0.0. **The YAML/JSON guard** (the editor, library-relationships, state-space, naming, sync-plan, logical-model, domain and loader suites) passes unchanged at every stage, and the 59 stable goldens shipped in v1.7.3 are never regenerated.

> Rewritten 2026-10-29 for the layer-first tree (D28–D33). The original per-stage plan (S1–S9 of the first build) is history; what holds now:

### 9.1 Core: parser-free

- `erdLayout.test.ts`: the codec (§2.6): rounding and idempotence, escaping, sorting, case variants, names with spaces, note forms, strays, conflict markers, a seeded 2,000-case property test.
- `storage.test.ts` / `storageTree.test.ts`: the §2.1 grammar row by row (depth, exact folder names, layer ids, reserved names, `legacyDbmlShapeOf`, `usePathBetween`, the path builders, `dbmlNotADiagramMessage`).
- `storageEquivalence.test.ts`: the §2.8 rows plus `convertSchemaFallback`.

### 9.2 Core: readers, writers and the loader

- `erdLayoutDbml.test.ts`: reading from the AST, the splice (block and non-string forms rewritten), a 1,100-line value within budget, every output compiling in the three parsers.
- `dbmlReadTable` / `dbmlWriteTable`: `Table S.n`, `schemaFolder`, `unqualifiedTable`, `schemaFolderMismatch`, `schemaProperty`, `requalify` (Metadata blocks included), the no-schema throw.
- `dbmlReadRelationships` / `dbmlWriteRelationships` / the writer cases: the new header, qualified ends, `requalified`, `columnChanges`, stale `use` lines rewritten or cut, `otherElements`, attach order and `locations`.
- `dbmlReadDiagram` / `dbmlWriteDiagram`: members, `relationshipsUses`, `otherUses`, `useTableDirs`, Project last on create, a Project-first file kept through a drag, an add-member and a settle, `keepLayoutIfConflicted`, merge-conflict detection with and without a syntax error, pending-to-unlinked imports.
- `dbmlCodecLaws.test.ts`: Laws 1–5 over the twins, the generators (schemas incl. `SAP FI`, requalifying moves) and `test/fixtures/dbml-native`.
- `loadDisplayDomain.golden.test.ts` and `exportDiagram.golden.test.ts`: the DBML twins (`packages/core/test/fixtures/dbml/*`, layer-first, README included) equal their YAML twins through the comparator; each rich golden's `erd_layout` places only tables it writes; `errors.dbml-legacy` and `errors.dbml-not-a-diagram`.
- `dbmlCompileProject.test.ts`: `test/fixtures/dbml-native` compiles clean in the three parsers.

### 9.3 Host

- `tableLibraryIndex.test.ts`: what one listing costs, absent children seen later, shadowing.
- `dbmlRelationshipsIndex.test.ts`: placement (both rules, ties, the layer default spelled as listed), `relationshipsImportsFor` (live, pending, unlinked, unreadable), `changedPairs`, `ownerQualifier`.
- `dbmlLibraryWrites.test.ts`, `logicalModelService.dbml.test.ts`, `syncPlanBuilder.dbml.test.ts`: homes, `configuredSchema`, moves and requalify, the four match steps, refusals, batches, `storedIn`.
- `dbmlDiagramSettle.test.ts`, `semanticEditorProvider.dbml.test.ts`, `dbmlDisplayParity.test.ts`: step 0, `needsSettle`, refuse-not-skip, display filter and drift, a converted project keeping its pending-line import.
- `layoutOnlyEdit.test.ts`, `applyFileWrites.test.ts`, `dbmlDiagramReadings.test.ts`: a drag is one minimal replace, Cmd+Z one step, a primed reading equal to a fresh parse with nothing compiled.
- `legacyDbmlTree.test.ts`, `layerService.test.ts`: the 1.9 verdict and its memo; reserved layer names refused in a YAML project too, `diagrams` and `relationships` allowed.
- `lifecycle.dbml*.test.ts`, `drawFromDbt.dbml.test.ts`, `importDbml.test.ts`, `semanticReadme.test.ts`: create paths, README, Remove Layer, Organise, Give Duplicate, mixed projects.
- `dbmlConversion*.test.ts`: homes and notes, byte-identical twins (`dbmlConversion.golden`), resume, the 1.9 refusal, README.
- `cli.doctor*.test.ts`, `cli.diff.test.ts`, `cli.export.test.ts`: the new codes and hints, `reconvert-dbml-project`, fixes in place.
- `dbmlGrammar.test.ts`, `dbmlManifest.test.ts`, the tree-provider tests: the four language ids, the glob table (with the pinned case disagreements), icons.
- `largeLibraryScaling.test.ts`, `dbmlPerformance.test.ts`, `relationshipStateSpace.dbml.test.ts`: work counts and budgets.
- `harnessService.test.ts`, `harnessAssets.test.ts`, `dbmlDocsWording.test.ts`, `dbmlDocExamples.test.ts`, `claudeMdPointers.test.ts`: the guidance and docs say what the code does.
- `npm run test:e2e:dbml` (not in `npm test`): converts a copy of `dbt-project` and compares `doctor`, `diff`, `export` and every display before and after.

### 9.4 Manual dev-host checks (recorded in the PR)

Drag then Cmd+Z (one step, sidebars not refreshed); a relationship between `gold` and `silver` tables (the other diagram gains its import in the same edit); the icons under Seti in the Explorer, tabs and both trees; `test/fixtures/dbml-1.9-tree` (one toast, one `doctor` error); a restored 1.9 canvas tab (the legacy page); Format Document in all four language modes.

---

## 10. Stages

Every stage ends with `npm run compile` and `npm test` green. The YAML/JSON behaviour stays byte-identical throughout: no existing golden changes except `golden/logs.json` in S1, and no existing test changes except the ones a stage lists by name. Each stage commits on `feat/native-dbml-storage` with the attribution lines. Stages run in order. S4–S6 may leave DBML **editing** unavailable between them, but never broken YAML editing. The empty-project default flips to DBML in **one** stage, S6 (§3.2).

### S1: Core foundations (parser-free) and exhaustive fallouts

- **Goal:** the parser-free core API and the version, storage, classification, comparator and error-kind plumbing, wired through every exhaustive site.
- **Files:**
  - **Core:**
    - `packages/core/src/types/semantic.ts` (§3.1, §3.2 with `hasV5Folder`, `TableLoadErrorKind`, `TableLoadError.code`);
    - `packages/core/src/storage.ts` (new: classifier with `firstLine`, candidates, `isLibraryFolderName`, `diagramPathOfLayout`, posix helpers, reserved name);
    - `packages/core/src/dbmlText.ts` (new, moved helpers) and `exportDbmlRich.ts` (imports them);
    - `packages/core/src/dbmlRichProperties.ts` (new constants, `ERD_STUDIO_DBML_HEADER_PREFIX` moved in) and `src/services/dbmlImportParse.ts` (re-exports it);
    - `packages/core/src/dbdiagramLayout.ts` (`editDiagramLayout`, `stickyLayoutsOf`, `placeUnlaidNotes`);
    - `packages/core/src/relationships.ts` (`nextCompositeKey` moved in) and `src/services/libraryRelationships.ts` (re-export);
    - `packages/core/src/storageEquivalence.ts` (new, D24);
    - `packages/core/src/domain.ts` (JSON ceiling constant, `'invalid-dbml'` reason, DBML kinds in classify/describe with the `3025`/`3075` hint, in the 11.0.0 numbering although the root still resolves 10.3.1 until S2: S1 is parser-free and the two share these codes, §4.7, the neutral warning texts at `:659` and `:826` only);
    - `packages/core/src/index.ts`, `src/types/semantic.ts` (re-exports).
  - **Fallouts:**
    - `src/services/telemetryPayload.ts`, `telemetry/src/index.js`, `telemetry.json`, `telemetry/README.md`, `telemetry/test/worker.test.mjs`, `test/unit/telemetryPayload.test.ts` (every code and feature of §7.4, in order);
    - `src/cli/diff.ts` (`TABLE_FILE_HINTS`), `src/commands/openModelFile.ts`;
    - `packages/renderer/src/components/Graph/ModelNode.tsx`;
    - `src/services/commandErrors.ts`, `SubjectAreaLoadFailure` (`'dbml'`).
  - **Goldens and existing tests:** `packages/core/test/fixtures/golden/logs.json` regenerated (`UPDATE_GOLDEN=1`, review the diff: only the warning text); the same text in `packages/core/test/unit/domain.test.ts` and `packages/core/test/unit/loadDisplayDomain.test.ts`.
  - **Tests:** §9.1.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npm run build:packages`;
  - `git diff --stat packages/core/test/fixtures/golden` shows only `logs.json`;
  - `node --test telemetry/test/worker.test.mjs` (or the CI telemetry command).
- **Depends on:** nothing.

### S2: Core DBML readers, the loader and the subpath

- **Goal:** core reads DBML projects tolerantly (BOM, inline refs, misplaced and duplicate Refs, declared constructs in diagrams, case drift, qualifiers and aliases), `loadDisplaySubjectArea` draws DBML diagrams, and the parser is isolated behind `@erd-studio/core/dbml` with one module graph.
- **Files:**
  - **Core:**
    - `packages/core/src/dbml/{index,parser,parserModule,readTable,readRelationships,readDiagram,compileProject,errors}.ts` (§4.3; `parser.ts` internal; every reader takes the optional `parser`);
    - `packages/core/src/types/dbmlStorage.ts`;
    - `packages/core/src/loadDisplayDomain.ts` (§4.4: not-a-diagram rule, every probe-set relationships file, `maxRelationshipsChars`, the `schemaVersion` override);
    - `packages/core/package.json` (the exact `"@dbml/parse": "11.0.0"` dependency, exports, the `@dbml/parse` devDependency entry removed, `dbml-parse-v10` added, `dbml-parse-v11` removed; §4.1 "Parser pin"), `packages/core/build.mjs` (one `splitting` call), `packages/core/tsconfig.build.json`;
    - root `package.json` (`@dbml/parse` `10.3.1` → `11.0.0`: **the pin moves in this stage**, together with core's, so no stage ever bundles two copies) and root `package-lock.json` (regenerated by `npm install`).
  - **Existing tests and docs switched to the 11.0.0 pin** (§4.1 "Parser pin"): `packages/core/test/exportParsers.ts`, `test/unit/dbmlImportParse.test.ts` (parser list, the rewritten "unquoted number" case), `test/unit/dbmlImport.test.ts`, `test/unit/dbmlRoundTrip.test.ts`; `docs/dev/dbml.md:25-26` (the three pin facts only).
  - **Plumbing:** root `tsconfig.json`, `mcp-server/tsconfig.json`, `vitest.config.ts`.
  - **Fixtures:** `packages/core/test/fixtures/dbml/{showcase,library-relationships,composite-and-self,missing-positions,missing-model}/` and the DBML error fixtures beside the existing `errors` fixtures.
  - **Goldens:** the new flat goldens (§9.2).
  - **Tests:** `test/unit/displayDomainGolden.test.ts`, `packages/core/test/unit/loadDisplayDomain.golden.test.ts`, `exportDiagram.golden.test.ts` (new cases only), `test/unit/packagesBoundary.test.ts`, `test/unit/packagesNodeNext.test.ts` (`@dbml` symlink, `skipLibCheck: false` consumer, no-leak assertion), the built-dist `instanceof` test, and the new reader tests.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npm ci` succeeds in a scratch clone of the branch (the committed lock is in step);
  - `node -p "require('@dbml/parse/package.json').version"` prints `11.0.0` and `node -p "require('dbml-parse-v10/package.json').version"` prints `10.3.1`; `grep -rn "dbml-parse-v11" package.json packages src test scripts mcp-server/src` finds nothing;
  - no existing import or export golden changes with the pin (`git diff --diff-filter=M --stat <S1 commit> -- packages/core/test/fixtures test/fixtures` lists nothing);
  - `npm run build:packages && ls packages/core/dist/dbml/index.js packages/core/dist/dbml/index.d.ts && ! grep -rl "@dbml/parse" packages/core/dist/dbml/*.d.ts`;
  - `npm run build && ! grep -q UNEXPECTED_ELEMENT_DECLARATION dist/webview.js`;
  - `npm pack --dry-run -w @erd-studio/core` lists `dist/dbml/`.
- **Depends on:** S1.

- **D25 (added 2026-10-28):** map the Metadata-target-missing [4000] to the precise load error of §4.7 and cover it in the reader tests.

### S3: Core DBML writers (the splicer)

- **Goal:** pure writers for table, relationships and diagram files that obey Laws 1–5 on hand-written files, cut by `start`/`fullEnd`, keep BOMs, write selective `use` lines and FK-marked operators, and touch derived blocks only when their inputs change.
- **Files:**
  - `packages/core/src/dbml/{splice,writeTable,writeRelationships,writeDiagram}.ts`, exported from `packages/core/src/dbml/index.ts`;
  - `packages/core/test/unit/{dbmlWriteTable,dbmlWriteRelationships,dbmlWriteDiagram,dbmlCodecLaws,dbmlMultiParser}.test.ts`.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npx vitest run packages/core/test/unit/dbmlCodecLaws.test.ts packages/core/test/unit/dbmlMultiParser.test.ts`, three times with different seeds (`DBML_LAW_SEED=1|2|3`).
- **Depends on:** S2.

- **D25 (added 2026-10-28):** the writer handles `Metadata` blocks per §4.5.x, with the §9.3 Metadata tests.

### S4: Host read integration (extension and CLI reads)

- **Goal:** the extension and the CLI **read** DBML projects (the MCP tools follow in S8). Diagrams open, the trees list them, watchers react once per change, the reroute works for `file:` documents only, and `doctor` / `diff` / `export` accept `.dbml` diagrams. DBML diagram edits are temporarily refused with "Editing DBML diagrams is not available yet" (removed in S5). Create paths still write YAML/JSON.
- **Files:**
  - **New:** `src/services/projectStorage.ts`, `src/providers/subjectAreaCodec.ts` (parse and `tableNames` for both, render for JSON; `dbmlSchemaVersion`, `writable`).
  - **Library and services:**
    - `src/services/logicalModelService.ts` (§5.1 read parts: the one private reader `readTableEntry`, listing-based `findTableFile` with listed stems, folder rule, relationships cache and memoised attachment, `tablesDirIsLayer` per §3.3, `hasTablesLibrary`, the public `pathForNewTable` wrapper still returning today's paths);
    - `src/services/domainService.ts` (`listSubjectAreas` with `firstLine`, `getSubjectArea`, `isSubjectAreaFilePath`, `countSubjectAreaFileRelationships`, `subjectAreaTableNames`);
    - `src/services/layerService.ts`;
    - `src/services/projectNaming.ts` (ignore `.dbml`), `src/services/namingMigrationFiles.ts` (filter);
    - `src/services/physicalTooling.ts`.
  - **Watchers and providers:**
    - `src/watchers/FileWatcherService.ts` (semantic watcher ignores `table`; the foreign-format toast);
    - `src/providers/{SemanticFileDecorationProvider,DomainTreeProvider,ModelLibraryTreeProvider,SemanticEditorProvider}.ts` (parse via the codec, `file:`-only reroute, `refreshSubjectAreasReferencingTable`, `recordCanvasOpen`, the import banner message);
    - `src/types/messages.ts`, `src/providers/payloadValidation.ts` (`dbmlEmbeddedTables`, `importEmbeddedTables`) and the webview banner.
    - **§4.7 webview fallouts deferred from S1:** `webview/App.tsx` and `webview/components/Toolbar/Toolbar.tsx` ("isn't valid JSON" → "isn't valid <JSON|DBML>", "Open as JSON file" → "Open file", the file type from the error's file extension), and `SemanticEditorProvider.subjectAreaFileProblemPayload` (today `if (err.reason !== 'invalid-json') return undefined;`): an `'invalid-dbml'` diagram gets `fileProblem: 'syntax'` with its file type, so a broken DBML diagram shows the syntax screen.
  - **CLI read (moved here from S8 so this stage's acceptance can run):** `src/cli/doctor.ts` (the diagram loop: `parseSubjectAreaJson` / `detectSubjectAreaFormat` only for `.json`, `.dbml` through `parseSubjectAreaDbml`), `src/cli/diff.ts` (`resolveSubjectAreaPath` and the `basename` at `:495` through `subjectAreaStorageOf`), `src/cli/export.ts` / `src/services/diagramExport.ts` (pass `dbml: dbmlStorageReader`), `src/cli/context.ts` (`projectStorageOf`).
  - **Commands and manifest:**
    - `src/commands/openModelFile.ts`;
    - `src/extension.ts` (context keys, the `erdStudio.storage` key, the `tablesLayerConflict` toast);
    - `package.json` (selector, the `.dbdiagram` language contribution).
  - **Fixture:** `test/fixtures/dbml-native/`.
  - **Tests:** §9.4.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npm run build && node dist/cli.js doctor --project test/fixtures/dbml-native --json` exits 0 and lists every diagram;
  - `node dist/cli.js export --project test/fixtures/dbml-native --all` prints every diagram;
  - `node dist/cli.js diff --project test/fixtures/dbml-native --domain test/fixtures/dbml-native/.erd-studio/gold/sales.dbml --no-dbt` exits 0;
  - manual §9.7 checks 1 and 6 recorded.
- **Depends on:** S2 (S3 is not needed for reading, but follows in order).

### S5: Host write integration (editor pipeline)

- **Goal:** every canvas edit works on DBML diagrams through `applySubjectAreaEdit`, in one WorkspaceEdit and one undo step, with byte-preserving writes and a reconcile when VS Code applies only part of an edit.
- **Files:**
  - **New:** `src/services/fileWrites.ts`, `src/services/dbmlLibraryWrites.ts` (with ops folding, misplaced moves, cross-file duplicates, D20), `src/providers/applyFileWrites.ts`, `src/services/fsFileWrites.ts`.
  - **Changed:**
    - `src/services/logicalModelService.ts` (`planTableWrites`, `relationshipsFileFor`, `dbmlSnapshot`, `hasUnreadableRelationships`, `ensureDir` for library paths only, `saveTable`/`renameTable`/`deleteTable` through `writeFilesWithRollback`);
    - `src/services/libraryRelationships.ts` (`usesLibraryRelationships`, `dropRelationshipsTo`);
    - `src/providers/subjectAreaCodec.ts` (DBML render);
    - `src/providers/SemanticEditorProvider.ts` (§5.3: `applyFileWrites`, dirty check, settle pass, codec-aware `rewriteOtherSubjectAreas`, forced `home`, `routeAddedRelationships`, undo-flush regex, layout → panel mapping, D20 refusals, the remove-models delete follow-up with the D16 cascade; remove the S4 temporary refusal);
    - `src/providers/payloadValidation.ts` (`validateNewDbmlTableName`, called by the create handlers).
  - **Tests:** §9.5, including `test/unit/relationshipStateSpace.dbml.test.ts` (+ harness variant with the projection).
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npx vitest run test/unit/relationshipStateSpace.dbml.test.ts test/unit/semanticEditorProvider.dbml.test.ts test/unit/applyFileWrites.test.ts test/unit/dbmlLibraryWrites.test.ts`;
  - every existing `test/unit/semanticEditorProvider*.test.ts` passes unmodified;
  - manual §9.7 check 2 recorded, with the §5.8 fallback applied if needed.
- **Depends on:** S3, S4.

### S6: Lifecycle commands, creation paths and the default switch-over

- **Goal:** new projects are DBML by default (the one switch-over, §3.2), and every create, rename, delete, import, draw, example, organise, resolve and export path is storage-aware.
- **Files:**
  - `src/extension.ts`: `createDomain` (also writes a missing `layers.json`), `renameDomain`, `deleteDomain`, `setupSemanticDirectory`, `deleteLogicalModel`, `organizeModelLibrary`, `resolveDuplicateModel`, `addLayer` (`_relationships` refused as a layer name too);
  - `src/services/logicalModelService.ts` (`newTablePath` / `pathForNewTable` consult `projectStorageOf`);
  - `src/services/{newSubjectAreaWriter,modelLibraryOrganizer,duplicateModelResolver,syncPlanBuilder,dbtDraft,commandErrors,dbmlImportParse}.ts` (snapshot rollback and the settle step in `newSubjectAreaWriter`; the `use` check in Import);
  - `src/commands/{drawFromDbt,importDbml,openExampleDiagram,moveRelationshipsToLibrary,exportDiagram,exportAllDiagrams}.ts` (export refusal inside the semantic dir, default folder);
  - `package.json` (`when` clauses);
  - **existing tests updated for the switch-over**, each changed only to seed YAML evidence where its intent is the YAML/v6 path, or to assert DBML where its intent is "a new project": run the suite with the flip and update exactly the failures, which are expected among `test/unit/tableNaming.host.test.ts` ("no library folder writes v6"), `drawFromDbt.writes.test.ts`, `migrationService.test.ts`, `importDbml.test.ts`, `dbmlImport.test.ts`, `dbmlRoundTrip.test.ts`, `domainService.test.ts`, `domainTreeProvider.test.ts`, `extension.activate.test.ts`, `gettingStartedPanel.test.ts` and `semanticEditorProvider.integrity.test.ts`; the PR lists each changed test with its reason. `logicalModelService.test.ts` (empty `logical-models/`, YAML evidence) must need no change;
  - tests §9.6 (lifecycle), export and import cases.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `git diff --stat origin/develop -- test/unit` lists only new files and the switch-over tests named in the PR;
  - manual §9.7 checks 5 and 7 recorded.
- **Depends on:** S5.

### S7: Convert Project to DBML

- **Goal:** the migration (including mixed and half-converted projects), its offer and its `doctor` preview, applied through the reconciling helper.
- **Files:**
  - **New:** `src/services/dbmlConversion.ts`, `src/services/dbmlConversionFiles.ts`, `src/commands/convertProjectToDbml.ts`.
  - **Wiring:**
    - `src/extension.ts`: registration, `NO_LEGACY_ALIAS`, `setDbmlConversion`;
    - `src/providers/SemanticEditorProvider.ts`: `maybeOfferDbmlConversion` (YAML and mixed wording), suppression of the naming offer;
    - `src/commands/migrateNaming.ts`: apply through `applyFileWrites` so its "Nothing landed" assumption (`:383-385`) is replaced by the reconcile;
    - `package.json`: the command and menus.
  - **CLI:** `src/cli/doctor.ts` (`erd.storage`, `erd.dbmlConversion`, `finish-dbml-conversion`, the `namingMigration` condition), `src/cli/format.ts`.
  - **Fixtures:** the library-relationships variant fixture for the golden test; a mixed-project fixture and a half-converted fixture for `dbmlConversion.test.ts`.
  - **Tests:** §9.6 (Convert), and the reconcile case in `migrateNaming*.test.ts`.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npx vitest run test/unit/dbmlConversion.test.ts test/unit/dbmlConversion.golden.test.ts test/unit/dbmlConversion.dbtProject.test.ts test/unit/convertProjectToDbml.test.ts`;
  - manual §9.7 checks 3 and 4 recorded, with the undo wording adjusted to what was observed.
- **Depends on:** S6.

### S8: CLI, MCP, harness, CI and the end-to-end script

- **Goal:** every outside reader and writer speaks DBML, assistants on old helper files are caught, and CI proves the whole chain.
- **Files:**
  - **CLI:**
    - `src/cli/{doctor,inventory,diff,args,format}.ts` (the rest of §7.1: `dbmlProblems` with severities, next steps, `update-harness` over every target, `'newer'`, `fix-dbml-file` FixKind, format-aware `turn-round-relationships`);
    - `test/unit/cli.noVscode.test.ts` (inverted, one parser copy);
    - `test/unit/cli.*.test.ts`.
  - **MCP:** `mcp-server/src/tools/{read_domain,list_domains,list_models,read_model,get_editor_setup}.ts`, `mcp-server/src/lib/setup.ts`, `mcp-server/README.md`, `mcp-server/test-smoke.mjs`.
  - **Harness:**
    - `src/services/harnessService.ts` (`SCHEMA_CONTENT` split into skill + `DBML.md` + `LEGACY.md` for the `claude`/`agents` targets, full inline for the single-file targets, `SYNC_CONTENT`, generators, `FileState` `'newer'`, `detectStale`, `HARNESS_VERSION = '35'`);
    - `src/harness/claude/erd-studio-setup/**` (§7.3, the named line replacements), `src/harness/CLAUDE.md`, `src/services/harnessAssets.ts` if a reference file is added;
    - regenerated `test/fixtures/dbt-project/.claude/skills/erd-studio/{SKILL.md,SYNC.md,DBML.md,LEGACY.md}`;
    - `test/unit/{harnessService,harnessAssets,fileSchemas}.test.ts`.
  - **CI and e2e:** `scripts/e2e-dbml.mjs`, `scripts/convert-fixture.ts`, root `package.json` (`test:e2e:dbml`), `.github/workflows/ci.yml` (`--no-build` after the existing build), `test/unit/dbmlPerformance.test.ts`.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `npm run build && npm run test:e2e:dbml -- --no-build`;
  - `cd mcp-server && npm run build && node test-smoke.mjs`;
  - `node dist/cli.js doctor --project test/fixtures/dbt-project --json --no-dbt` shows no `update-harness`;
  - for each of `dist/cli.js`, `dist/extension.js` and `mcp-server/dist/index.js`: `grep -o UNEXPECTED_ELEMENT_DECLARATION <file> | wc -l` prints the count of one parser copy (record the baseline in the test, not a literal 1, since the marker may occur more than once inside one copy), unchanged between the three;
  - `npx @vscode/vsce ls --no-dependencies | wc -l` ≤ 60.
- **Depends on:** S7.

- **D25 (added 2026-10-28):** `SCHEMA_CONTENT` (and the DBML companion) tells AI helpers to put properties inline and not to write `Metadata` blocks; `doctor` surfaces the Metadata-target error as a warning.

### S9: Docs, UI copy and release notes

- **Goal:** everything that describes storage says DBML, and the release is described as 2.0.0.
- **Files:** every item in §8.1; `CHANGELOG.md` (§8.2); `packages/core/CHANGELOG.md`, `packages/renderer/CHANGELOG.md`, `packages/core/README.md` (§8.3); `package.json` copy; `media/walkthrough/new-diagram.svg`; `src/types/gettingStarted.ts`; `webview/components/EmptyCanvas/EmptyCanvas.tsx`; `src/extension.ts:1533`; `scripts/social-preview.html`; `packages/core/src/exportDiagram.ts:4` (comment); `docs/dev/feedback.md` and `test/unit/feedbackRedaction.test.ts`; the issue-to-pr references. Test updates: `claudeMdPointers`, `uiWording`, `gettingStartedPanel`, `EmptyCanvas`, `logicalOnlyApp`, `extension.activate`, `release`, `feedbackRedaction`.
- **Acceptance:**
  - `npm run compile && npm test`;
  - `grep -rn "open standard" README.md docs package.json src/types/gettingStarted.ts src/harness src/services/harnessService.ts | grep -v "^docs/plans/" | grep -v "^docs/dev/onboarding-and-cli.md:"` returns only the existing Agent Skills sentence (the wording rule line and the Agent Skills sentence in `onboarding-and-cli.md` are excluded by file; check that file by eye);
  - `grep -rn "only storage\|stay the only\|stays the only\|the only copy\|never a runtime dependency" docs packages src/services/harnessService.ts src/harness | grep -v "^docs/plans/"` returns nothing;
  - `node scripts/release.mjs changelog --dry-run` (or the equivalent `release.test.ts` case) accepts `## Unreleased — 2.0.0`.
- **Depends on:** S8.

### After S9: the PR

Open one PR into `develop`, titled "ERD Studio 2.0: native DBML storage". **Never merge.**

The body lists:

- the decisions D1–D24, and Liam's answers to the open questions (Appendix);
- the outcomes of the manual checks;
- every existing test changed by the S6 switch-over, with its reason;
- the `migrateNaming.ts` reconcile fix (S7), called out as a behaviour fix to an existing command;
- the `dist/webview.js` and `dist/cli.js` size deltas;
- the Worker-deploy-first note;
- the Confluence follow-up (§1);
- the media needing a re-shoot (`demo.gif`, `readme-workflow.png`, `how-it-works.mp4`, the getting-started mp4);
- the breaking items called out for a major (§8.2).

---

### The layer-first tree (2026-10-29/30): stages

Built on `feat/native-dbml-storage` after pre-release 1.9.3, each stage ending with `npm run compile`, the YAML/JSON guard and the full `npm test` green (a stage's own declared red set aside, until the stage that fixes it):

| Stage | What |
|---|---|
| S1 | the `erd_layout` codec, parser-free and on the AST (additive) |
| S2a | the dbdiagram.io export/import sidecar and `--format dbml-layout` removed; the rich export carries `erd_layout` |
| S2b | positions move into `erd_layout` in storage; `.dbdiagram` removed completely; drags are one splice and one native undo step |
| S3 | pure building blocks for the new tree: placement, imports, diagram summaries, the 1.9 detector, README text |
| S4a | core codecs on the layer-first tree (`Table S.n`, qualified ends, `relationshipsUses`, `otherUses`) |
| S4b | core loader, attachment and the DBML twins on the new tree |
| S5 | host read side: the library index, discovery, the editor's not-a-diagram page, the fixtures (`dbml-native` rebuilt, `dbml-1.9-tree` kept) |
| S6a | the library planner: placement, in-place matching, refusals, batches, `configuredSchema` |
| S6b | the editor pipeline: one settle rule, refuse-not-skip cascades, display parity with core |
| S7 | lifecycle commands and create paths: README on create, Remove Layer, Organise, Give Duplicate |
| S8a | Convert on the layer-first tree (homes, notes, byte-identical twins, the 1.9 refusal) |
| S8b | `doctor`, `diff`, export paths, feedback redaction, the MCP server and the end-to-end script |
| S9 | the three language modes and their icons |
| P1 | pending-line imports: a diagram imports a file holding a pending line between two tables it draws, in the one shared rule (orchestrator decision, 2026-10-30) |
| S10 | the harness (v39), docs, this spec and the changelogs |
| S11 | verification, then pre-release 1.9.4 from the branch |

---

## Appendix: open questions for Liam (answered)

Liam answered all three on 2026-10-28. The spec above implements the answers.

1. **Parser pin: 10.3.1 or 11.0.0?** **Answer: 11.0.0** (the spec's default was 10.3.1). Core gets the exact runtime dependency `"@dbml/parse": "11.0.0"` and the root pin moves from 10.3.1 to 11.0.0 in the same stage, S2 (D13, §4.1 "Parser pin"). The writer still writes only quoted string values, so DBML 9.x and 10.x tools read every file ERD Studio writes (§2.2 rule one); the reader also accepts 11.0's unquoted numbers and booleans (`natural_key: true`, `scd_type: 2`), keeps them byte for byte and flags them with `unquotedValue` (§2.2, §7.1). Tests read every written file with 9.1.1 (`dbml-parse-v9`), 10.3.1 (new `dbml-parse-v10`) and the pinned 11.0.0; the `dbml-parse-v11` alias is removed. Import DBML reads with 11.0.0, which only widens what it accepts (§4.1). The "quote the value" hint keys on 11.0.0's codes (`3025`, `3075`, and `3051`/`3063` in diagrams) with an example that is still an error there (`grain: 'One row per order line'`); `3073` is dropped from it. The fixed virtual path stays, for path independence and the 10.3.1 test alias; ERD Studio itself no longer has the space-in-path problem, and `doctor`'s `pathWithSpace` warning stays for other 10.x tools. `SCHEMA_CONTENT` still makes quoting its first table rule, for portability.
2. **FK-side `?` marks (D18).** **Answer: as the default.** Every Ref ERD Studio writes marks the FK end possibly null (`>?`, `?-`, `<>?`), so no file claims a NOT NULL foreign key it does not know, and the mark also fixes a one-to-one's direction.
3. **Selective `use { table x }` lines (D17).** **Answer: as the default.** Selective lines for tables, so two tables declaring the same Enum never break the files that import both; Enums do not travel into diagrams (a column keeps its type name). `use *` stays only for relationships files, and the reader still accepts `use *` for tables.

## Appendix: review log

Three reviews (compat-data-loss, architecture-feasibility, product-ai-cli) were checked against the code and the parsers. Verified in this revision: VS Code's non-atomic `applyEdit` with file operations (`index.d.ts:13313-13315`); `fullStart` covering leading comments and the file header (probe `q14-review.js`); the BOM `[1000]`; `use *` importing Enums and selective `use` avoiding it in all three parsers (with quoted, keyword and schema-qualified names); `[4000]`/`[3003]`/`[3060]` for constructs in a blanked diagram; `>?`, `?-`, `<>?` in all three parsers; `detectSubjectAreaFormat` returning `hybrid` for v5 names at version ≥ 6 (`semantic.ts:534-541`); `packages/core/build.mjs` being a single-entry build; `@dbml/parse`'s `.d.ts` importing the uninstalled `monaco-editor-core`; the rename ops shape (`SemanticEditorProvider.ts:3985-3991`); `listTables` bypassing `getTable` (`logicalModelService.ts:757-797`); private `newTablePath` and library-only `ensureDir`; `nextCompositeKey` living in the host; the empty-`logical-models/` rule in `projectNaming.ts:52-58`; `doctor` checking only `harness.claude`; `fileState` calling a newer marker `outdated`; the setup skill's line numbers.

**Accepted** (every item not listed below was accepted in full; the section that resolves it is given):

| Review | Items, each with the section that resolves it |
|---|---|
| compat-data-loss | 1 (D23, §5.3, §6.1 resume, §6.5 `finish-dbml-conversion`), 2 (§6.1 step 3, named refusal), 3 (D24, §2.8), 4 (D3, §2.4, §4.6), 5 (§2.3, §2.4, §4.6 step 5), 6 (D6, §2.5, §4.3), 7 (D1, §2.1, §3.5), 8 (§2.1), 9 (D2, §3.4), 10 (D9, §3.2, §3.5 `firstLine`, §5.7 export), 11 (D20, §4.5, §4.6), 12 (§6.1 `replaces`), 13 (§4.5 cut rule, `headerEnd`), 14 (§2.1 BOM), 15 (§7.6), 16 (§2.1), 17 (§2.4, §4.5 `resolve().reference`), 18 (§4.5 rewrite rule, §6.1 refusal), 19 (§3.3, §7.3), 20 (D18), 21 (§5.9), 22 (§5.1, `writeFilesWithRollback`), 23 first half (§2.8, §6.1 step 3) |
| architecture-feasibility | 1 (§3.2, S6), 2 (D8, §4.3, §5.2), 3 (D13, §4.1), 4 (D12, §4.1 rules 5–6, §9.2), 5 (D20), 6 (§4.6 step 0), 7 (§5.1 `readTableEntry`), 8 (D24, §9.2 goldens, §7.6 e2e), 9 (§2.1, §3.4, §6.1 step 8), 10 (§6.1), 11 (D17 selective `use`; severity in the rejected list), 12 (§4.6 step 3), 13 (D7, §4.5 Law 1), 14 (§9.5), 15 (§3.4), 16 (S4), 17 (§2.4, §4.1), 18 (§4.4 not-a-diagram), 19 (§5.1 `pathForNewTable`), 20 (§4.1, S2), 21 (§5.1), 22 (§5.4), 23 (§4.1, §4.3), 24 (§4.5 rename, §4.6, §5.7), 25 (§4.6 `incoming`), 26 (§4.7, S1), 27 (§5.7), 28 (§4.5), 29 (§3.3) |
| product-ai-cli | 1 (§3.6, §5.4 toast, §7.1 `update-harness` / `'newer'`), 2 (§7.3 item 1), 3 (§2.2 rule one, §4.3, §4.7), 4 (§2.2), 5 (D4, §2.5), 6 (D3, §2.3 one-to-one rule, §7.3 item 5; the keys-first part changed, see below), 7 (§4.1 virtual root, §7.1 `pathWithSpace`, Goal 1, §8.2), 8 (§6.2, §6.4), 9 (§6.1, §6.4), 10 (§7.3 named lines), 11 (§7.3 companion files), 12 (§4.3 `mergeConflict`, §7.1), 13 (§7.1 severity table), 14 (§2.5 banner, §5.7 Import), 15 (§2.3), 16 (S9 greps, §8.1), 17 (§3.3), 18 (§7.4), 19 (§5.7), 20 (§2.5 `placeUnlaidNotes`, §5.6, §8.1, §7.6) |

**Rejected or partly rejected** (one line each, with the reason):

- **compat-data-loss 23, second half** ("apply Import's role rule to Refs ERD Studio did not write, since Import keeps only known roles for foreign files"): rejected. Import keeps **any** Ref name as the role (`dbmlImport.ts:1023`, `normaliseRelationshipRole` in `packages/core/src/relationships.ts:207` has no known-roles filter), and a stored file cannot tell who wrote a Ref; the rule is documented instead ("name a Ref only to give it a role", product-ai-cli 15). The first half (first member's role with a note, no refusal) is accepted.
- **compat-data-loss 7, "Convert refuses (or renames) diagram stems starting with `_`"**: not needed. With only `_relationships` reserved, a `_x.dbml` in a layer folder is a diagram (§3.5), so `_x.json` converts as is.
- **architecture-feasibility 11, "make `doctor` an error-level check" for duplicate Enum names**: partly rejected. ERD Studio now writes selective `use` lines (D17), so a duplicate Enum breaks only a hand-written `use *` file, and that file's own compile error is already reported at error level by `compileDbmlProject`; the standalone `duplicateEnum` check is a warning so it does not raise `fix-dbml-file` for files that compile.
- **product-ai-cli 6, "for `-`, choose the FK side by keys (`orientLink`) before falling back to position"**: changed. Keys alone misread the shared-primary-key one-to-one the writer itself writes (the FK is its table's whole key, the other end is not), which would break Law 3. The `?` mark the writer puts on the FK end decides first; keys decide only a bare or doubly-marked `-` (Import's foreign-file rule), then position (§2.3).
- **product-ai-cli 7, "the planned doctor check for a table name with a space is moot, `TABLE_NAME_PATTERN` rules it out"**: rejected. Only names created in ERD Studio follow `TABLE_NAME_PATTERN`; names from the user's dbt project are whatever dbt allows (`payloadValidation.ts:28-32`), so a table file name can hold a space. The check is kept and widened to the project path (`pathWithSpace`). The rest of item 7 is accepted.
- **product-ai-cli 7, "reconsider pinning core to 11.0.0"**: accepted after Liam's answer (open question 1): the pin is 11.0.0 (D13).
- **compat-data-loss 15, "document or consider a split rule"**: the documentation part is accepted (§7.6); an automatic split rule is out of scope for 2.0, because library folders already split the file and any automatic rule would move Refs between files on its own.
- **product-ai-cli 1, "a 2.0 watcher check" scope**: accepted as a toast only. The extension never converts or deletes the file an older helper wrote; Convert (mixed wording, §6.4) and the harness update are the fixes.

**Revision after Liam's answers (2026-10-28).** Liam answered the three open questions: parser pin **11.0.0**, FK-end `?` marks as the default, selective `use` lines as the default. The spec was made consistent with 11.0.0 everywhere (D13, D17, D18, Goal 6, §2.2, §4.1, §4.3, §4.5 Law 5, §4.7, §6.1, §7.1, §7.3, §7.6, §8.1–§8.3, §9, S1, S2, both appendices). Verified with scratch probes against this worktree's `dbml-parse-v11` (11.0.0), `@dbml/parse` (10.3.1) and `dbml-parse-v9` (9.1.1): 11.0.0 accepts unquoted numbers and booleans (including `TRUE`, `-2`, `1.50`, `1e3`) on Tables, columns and Notes as `{value, type: 'number'|'bool'}` and still rejects unquoted words, phrases and `null`; Project custom keys stay plain strings and must be quoted in all three; the value-error codes are `3025`/`3075`/`3051`/`3063` in 10.3.1 and 11.0.0 but `3025`/`3073`/`3049`/`3061` in 9.1.1, and `3073` is a TablePartial error in 10.3.1 and 11.0.0 (read from each package's error-code enum); 11.0.0's `filepath` JSON is `{root, segments}` while `Filepath#absolute` works in all three; the `use` AST and every offset are identical in all three; 11.0.0 keeps tables under a path with a space, where 10.3.1 returns `tables: []` with no error; an attribute token spans `key: value`, so a typed literal's text is recoverable; the 28 `.dbml` fixtures and goldens and the coffee-shop example parse with no errors in all three; the two parsers bundle to about 433 KB and 435 KB minified, each with the marker string 3 times (so §4.1 rule 5 no longer says "occurs once").

- 2026-10-28 (orchestrator, Liam's decision): added D25 — `Metadata` blocks in hand-written table files are edited in place by the writer (§4.5.x), with a precise load error for a missing target (§4.7), tests (§9.3) and a SCHEMA_CONTENT line (S8). Sidecar metadata files rejected. Source: peer-session probe of 9.1.1/10.3.1/11.0.0.
- 2026-10-28 (S1 implementation): deviations and additions, each minimal.
  - **Webview wording deferred to S4.** The `webview/App.tsx` / `Toolbar.tsx` "isn't valid JSON" and "Open as JSON file" texts (§4.7 fallouts) need the host to send the file type; no `.dbml` diagram reaches the webview before S4, so S4 makes that change with the canvas read path. Every other §4.7 fallout is in S1.
  - **Two existing tests not named in S1 changed**, because they pin text or values S1 changes by design: `packages/core/test/unit/tableNaming.test.ts` (asserted `CURRENT_SCHEMA_VERSION` 6; now 7, plus `CURRENT_JSON_SCHEMA_VERSION` 6) and `packages/core/test/unit/libraryRelationships.test.ts` (a regex on the old "logical-models/ defines it as" text).
  - **Parser-free error plumbing in the main entry.** `dbmlErrorClassOf(code)` (the code-range rule, so S2's `parser.ts` reuses it instead of its own `errorClassOf`), `TableDbmlError` and `classifyDbmlTableError` (what `classifyTableLoadError` classifies for a `.dbml` table file), `DBML_TABLE_QUOTE_HINT_CODES` (`3025`, `3075`), `DBML_DIAGRAM_QUOTE_HINT_CODES` (`3063`, `3051`) and `DBML_QUOTE_HINT` live in `domain.ts`.
  - **`editDiagramLayout` refuses with `DbdiagramLayoutRefused`** (main entry), since the main entry may not use the subpath's `DbmlEditRefused`. `placeUnlaidNotes(noteIds, positions, stickies)` returns a place per unlaid id; it assumes the canvas defaults (table 280 px wide, note 160 × 80).
  - ~~The comparator also removes a shared indent~~ (corrected in the S1 review, round 1: the writer emits `dbmlNoteText(text)`, whose first line has no indent, so DBML's shared-indent trim never applies and a dedent made indented bullet lists compare unequal after a correct round trip; `storageNoteText` is now exactly `dbmlNoteText`, and §2.8's first row says so). Annotation coordinates and sizes are rounded like positions.
  - **Tests that need host code are host tests**: `toSubjectAreaSlug` and the reserved name in `test/unit/reservedTableName.test.ts`, the re-export identity of `nextCompositeKey` and `ERD_STUDIO_DBML_HEADER_PREFIX` in `test/unit/coreReexports.test.ts`, the §4.7 host fallouts in `test/unit/dbmlErrorFallouts.test.ts`, and the renderer's DBML node text in `packages/renderer/test/unit/ModelNode.dbmlLoadError.test.tsx`.
  - **Two more host wordings** say "DBML error" for a `dbml*` kind: the Table Library item description and the canvas's "Can't edit" refusal (`ModelLibraryTreeProvider`, `SemanticEditorProvider.tableUnavailableMessage`).
  - **Changelogs** are left to S9 (§8.2, §8.3), which writes the core 0.4.0 lines for everything S1 added or changed.
- 2026-10-28 (S1 review, round 1): fixes and decisions.
  - **Comparator** (`storageEquivalence.ts`): note text is `dbmlNoteText` only (see the corrected S1 entry and §2.8); with `convert`, a Unified diagram's own `logical.relationships` are moved to their owners **and the list is emptied** (D5: a DBML diagram holds no Refs); without `convert`, a link stored in both ends' files is no longer deduplicated (that row is Convert-only), so Law 3 and the twin goldens catch a writer that double-stores a link.
  - **`editDiagramLayout`**: a missing `tablePositions` / `stickyNoteLayouts` list, or a missing `defaultView`, counts as `[]`, so a no-op edit of an older or hand-written layout file writes nothing (D7).
  - **`isReservedTableName`** trims, as `sameName` does; the classifier keeps comparing the listed stem untrimmed.
  - **Host DBML hints** depend on the code (§4.7 fallouts reworded): quote advice only for `3025`/`3075`; `dbmlStructure` advice per rule; never `use`/`Ref` advice.
  - **Kept:** `describeTableLoadError` still says "logical-models file could not be read" for a `read` failure of any table file. The `read` kind carries no format, and S1 changes YAML-visible text only at `:659` and `:826` (§4.7); S4, which first reads `.dbml` table files in the host, may make it storage-neutral with its golden.
  - The §4.7 webview fallouts deferred to S4 are now in S4's file list (§10).
- 2026-10-28 (S2 implementation): deviations and additions, each minimal.
  - **`attachRelationships` is in the main entry** (`packages/core/src/dbmlAttach.ts`, parser-free, with `dbmlTableLookup` and `relationshipsFileFolder`), re-exported from `@erd-studio/core/dbml`, not in `dbml/readRelationships.ts`: `loadDisplaySubjectArea` (main entry) calls it and may make no value import from `./dbml/` (§4.1 rule 2), and the host calls the same function. `libraryCopyRank` is factored out of `mergeLibraryRelationships` so both dedupe with one ranking.
  - **Two comparator rows added to §2.8** (the order of relationships; an empty sticky-note list). Without them no twin whose YAML case held relationships in its diagram file, or an empty `annotations` list, can compare equal, since a relationships file sorts its Refs. The S1 tests still pass; each row has its own test.
  - **Host-side twin and error-golden checks move to S4**, because the host reads no DBML before S4. In S2, core's `loadDisplayDomain.golden.test.ts` holds the five twins and the four new error goldens (`errors.dbml-syntax`, `-future`, `-conflict`, `-not-a-diagram`). The goldens are hand-written in the host's posted shape. `displayDomainGolden.test.ts` only lists them in `EXPECTED_FILES`; S4 adds them to its `ERROR_CASES`, and its host wording may regenerate the `dbml-syntax` message, which core does not compare (it compares the reason, line and column).
  - **`library-relationships`** compares equal to its YAML golden through the comparator on the Display shape: the domain file's disagreeing copy shows only in the Unified shape. So S2 holds it to `library-relationships.host.json`, and the own flat goldens `dbml-library-relationships.host.json` / `.unified.json`, which are about the Unified shape, come with the host in S4.
  - **`missing-model` twin exception** (the test names it, with the reason). The diagram file's two relationships are owned by `dim_missing` (no file) and `broken` (a table file that does not parse). DBML cannot hold them, because only a readable DBML owner's Refs attach (§2.4). `broken`'s load error is a DBML one (`dbmlSyntax`, line 5, code `1005`). `nameless.yml` (YAML with no name) has no DBML twin, so its table is simply absent. These changes are made to the YAML golden before the comparison.
  - **`exportDiagram.golden.test.ts` has no `ERROR_CASES`**, so the error goldens are checked only by the loader's golden test. The twins are added there as parser checks without goldens: their exports list relationships in the sorted order, so they are not byte-equal to the YAML exports.
  - **The twins are hand-written** (drafted by a scratch script from the §2.2–§2.6 rules) without Convert's `// Kept from …` comment blocks. S7 makes them byte-equal to Convert's output, except `missing-model` (§9.6, S2 review round 1).
  - **`parseSubjectAreaDbml` refuses with `invalid-dbml` when a binding error is left after blanking.** §4.3 step 4 calls it a warning, but the parser gives no `rawDb` when any error is present, so there is nothing to read. Only a construct ERD Studio does not know can cause it.
  - **A DBML table's `loadError` carries `code` (and `target` for D25)** into the display. YAML load errors keep `kind` / `line` / `mergeConflict` only, unchanged. `maxRelationshipsChars` counts as a limit for the `ignoreStrayPositions` default, like the other limits.
  - **Acceptance commands.** `require('@dbml/parse/package.json')` and `require('dbml-parse-v10/package.json')` throw `ERR_PACKAGE_PATH_NOT_EXPORTED` (both packages' `exports` leave out `package.json`), so S2 reads the versions with `require('./node_modules/<name>/package.json')`. Comments under `packages/core/src/dbml/` say "the DBML parser" instead of naming the package, because declarations keep comments and the `! grep -rl "@dbml/parse" packages/core/dist/dbml/*.d.ts` check is textual.
  - **`packages/core/build.mjs` reads `ERD_CORE_OUTDIR`**, so `test/unit/coreDistEntries.test.ts` builds with the one config into `node_modules/.cache` and loads the built entries for the `instanceof` check. The round-trip coverage test (`test/unit/dbmlRoundTrip.test.ts`) and the export coverage test skip the new `fixtures/dbml/` folder, as they skip `naming-*`.
- 2026-10-28 (S2 review, round 1): fixes and decisions.
  - **`Metadata` blocks in a diagram** are blanked, warned about and kept (§2.5, §4.3 step 3, D6). Without it a hand-written `Metadata Table t` in a diagram, valid DBML in a project compile, made the diagram `invalid-dbml` once the `use` lines were blanked. The S2 deviation "a binding error left after blanking refuses" stands, now that every construct that names a table is blanked (§4.3 step 4 reworded).
  - **`compileDbmlProject`** reports each diagnostic once across entries (a file two entries reach used to report it twice), and has its own test (`dbmlCompileProject.test.ts`, all three parsers): relative keys, an error keyed by the file it is in, BOM, duplicates, a library folder whose name holds a space (all three parsers keep the imported tables), and every clean twin compiling with no diagnostics.
  - **`attachRelationships` takes `partial`** (§2.4, §4.4 step 6): core's loader holds only the members, so it no longer reports a Ref whose owner is a table off the diagram (or one that did not read) as orphaned. The host leaves it unset.
  - **No `.dbml` under `tables/` is a diagram** in core, whatever `layers.json` says (§4.4 reworded to agree with §3.3 and the classifier); the test that read `tables/t.dbml` as a diagram when `tables` was listed now asserts the refusal.
  - **`usePathMismatch` in core compares the specifier with the stem without case** (D2); a wrong-case path needs a listing and is the host's and `doctor`'s (§2.5).
  - **The twin goldens enforce their row lists** (§9.2): the comparator's rows have ids (`StorageEquivalenceRow`, `normaliseStorageRows`, internal; the package entry now names the module's public exports instead of `export *`). The lists were corrected to what the Display comparison needs (the empty sticky-note list added for showcase and missing-positions; the Convert-only "link stored twice" and the Unified-only composite rows removed).
  - **`missing-model` is excluded from S7's byte-equality check** (§9.2, §9.6): its twin cannot be Convert's output.
  - The §2.3 operator, bare-`-`, block-form and qualified-end reader tests run under 9.1.1, 10.3.1 and 11.0.0; the tautological "path with a space" table-reader test now checks the fixed virtual path, and the multi-file case is in `dbmlCompileProject.test.ts`. `packages/CLAUDE.md` lists `@dbml/parse` as the runtime pin, not a devDependency.
- 2026-10-28 (S3 implementation): deviations and additions, each minimal.
  - **Index lines follow their columns.** A column rename also renames it in every `indexes` line that names it, and an index line that names a removed column is cut with it (the PK line is still governed by the PK-set rule). §4.5 says "other index lines are untouched", but an index naming a column that is gone or renamed fails to compile, which would break Law 5.
  - **A re-spelled Ref moves only when it must.** A Ref re-spelled for a rename stays in place unless its new sort key changes its order against the kept Refs beside it (§4.5 step 2 "moves only if its sort key changed"), so a rename of a table every Ref names does not reshuffle the file. Inserted Refs still go before the first kept Ref whose key is greater.
  - **`DbmlResolvedTable.primaryKey?`** (optional): with it, `editRelationshipsDbml` orients a bare `-` Ref by keys exactly as `attachRelationships` reads it (§2.3 case 2), so a hand-written FK-first one-to-one keeps its bytes when its owner is listed. Without it the writer tries both orientations against the desired units, so an unchanged Ref keeps its bytes either way (S3 review, round 1). The planner (§4.6, S5) is to pass it.
  - **Writer options beyond the spec's signatures.** `editTableDbml(oldText, desired, { rename?, file?, fileStem?, foreignMetadata?, parser? })`: `file` names it in messages, `fileStem` reads a file before a rename, and `foreignMetadata` lists the Metadata blocks in other files that target the table, which is how the D25 "set by a Metadata block in <file>:<line>; edit it there" refusal gets its input (the writer sees one file). Every writer takes the optional `parser`, like the readers. `renderNewSubjectAreaDbml` also takes `filePath`, and its members are `{ name, reference?, path }` with paths relative to the semantic dir, so it computes the `use` paths itself.
  - **A stale `use` path is repointed only by an edit that changes something** (or the settle pass, or a `pathChanged` table), so `editSubjectAreaDbml(t, read(t))` stays byte-identical on a diagram with a stale path (Law 1 holds for every writable file; §4.5's stale-path rule otherwise fires on a no-op).
  - **Meta is edited where it is held.** A changed entry already held in `meta_json` (and not as its own `meta_<key>`) is changed inside `meta_json`; only a new entry becomes `meta_<key>` (§4.5 "only the properties whose value changed are touched").
  - **Reordered columns keep the comments of a removed one.** When columns are reordered and one is also removed, the comment lines above the removed column are kept after the reordered ones (the cut rule, Law 4).
  - **Test helpers.** The writer cases live in `packages/core/test/dbmlWriterCases/{tableCases,relationshipsCases,diagramCases}.ts` and the shared helpers in `packages/core/test/dbmlWriterSupport.ts`: they are the "helper" through which `dbmlMultiParser.test.ts` compiles every writer test's output again (errors and warnings, through each parser's `DBMLDiagnosticsProvider`), holding each to the parsers its input compiled clean in. `dbmlCodecLaws.test.ts` adds two in-memory hand-written law projects (extra and missing `use` lines, unsorted Refs, `indexes { id [pk] }`, `primary key`, `erd_` names, a `meta_<key>` over `meta_json`, a Metadata block, an Enum) rather than a new folder under `fixtures/dbml/`, whose twin list `dbmlCompileProject.test.ts` pins; it also reads `test/fixtures/dbml-native/` once S8 adds it. The subpath also exports `applyTextEdits`/`TextEdit`, `relationshipUnits`, `refUnitSortKey`, `usePathBetween` and `DBML_CONVERT_FIRST_MESSAGE` for the host planner (S5).
- 2026-10-28 (S3 review, round 1): fixes and the deviations they record.
  - **A deleted member's `use` line is cut** (§4.5 table `use` lines, D16): a member in `pathChanged` that resolves to no table and whose file is gone loses its line, even when `after` still lists it (the S5 cascade re-renders diagrams through this writer). Comment lines above it stay.
  - **`before` must be what the text reads as.** `editSubjectAreaDbml` pairs members with their `use` lines by position, so it refuses a `before` whose members differ from the file's (a stale snapshot) instead of cutting the wrong line.
  - **A rebuilt `use` block moves each line with its comments**: the comment lines directly above it and its trailing comment (Law 4), as reordered columns do; a removed member's comment lines stay where they were.
  - **Link identity is order-free per pair** (CLAUDE.md: `linkKey` / `sameLink`): the relationships writer matches a composite listed with its pairs in another order as the same Ref (its bytes stay), and a regenerated composite keeps the file's pair order.
  - **A regenerated Ref with a renamed end moves like a re-spelled one** (§4.5 step 2), and a Ref that moves takes its trailing comment with it.
  - **A block-form Ref is regenerated in place**: only its ends, operator and name are spliced, so the comments inside the block survive (Law 4).
  - **`owners` is keyed by the owner's name after the edit**; a key that is a renamed owner's old name (or another spelling `resolve` maps) is read through `renamedOwners` and `resolve`. A Ref a listed owner's list describes from the other end (a `one-to-many` record) is matched like the owner's own instead of colliding with it.
  - **A new Ref to a table with no file is refused** (§4.5 step 4, Law 5): it would not compile, and a relationships file that does not compile reads as holding nothing. A dangling Ref already in the file, or carried in as `incoming`, is kept as it is.
  - **One bare-`-` rule.** `reverseBareOneToOne` (`dbmlAttach.ts`, exported) is the §2.3 case 2 rule `attachRelationships` and `editRelationshipsDbml` both call.
  - **`editTableDbml`'s `rename` means something.** Without `rename: true`, a name that differs from the declared one only in case keeps the declared spelling, and any other difference is refused; with it the name is spliced.
  - **Writers refuse instead of crashing.** A parser that throws on the table file is refused like a file that does not read, and an overlap of a writer's own edits (a writer bug) becomes a `DbmlEditRefused` through `refuseOverlaps` (`splice.ts`). Two such overlaps are fixed: a table rename that also removes a column with a `Metadata Column` block, and a column reorder that also moves to a composite key with a body `Note` among the columns (the new `indexes` block goes into the rebuilt region, before the Note).
  - **A one-line settings list with a block comment** is spliced element by element, so the comment survives (Law 4); one without stays rebuilt as before.
  - **Law 4 is tested on tokens**: every `//` and block comment of the input outside the cut span of a node the edit removes is still in the output, and named constructs ERD Studio does not model (an Enum, DBML-only settings, other index lines, a Metadata block, the Project's unknown keys, a `use *`, typed values) survive wherever their node stays. The generators now decorate relationships files (comments, trailing comments, block-form Refs) and diagrams (comments on `use` lines and Notes), rename tables, write `Metadata` blocks, move the body Note among the columns, add block comments, and list composites with their pairs reversed; the relationships generator skips only `DbmlEditRefused` and asserts how many cases ran. The hand-written law project holds an 11.0-only typed-value table (held to 11.0.0 by Law 5), and `renderNewTableDbml` is checked over every YAML fixture table (read back and compiled in all three parsers). The writer tests' inline outputs moved into the case lists, so `dbmlMultiParser.test.ts` compiles them too.
- 2026-10-28 (S4 implementation): deviations and additions, each minimal.
  - **Two acceptance commands as written cannot pass, so S4 runs their closest equivalents.** `export … --all` without `--format` is a usage error (exit 2: `--format` has no default), so S4 runs `export --project test/fixtures/dbml-native --all --format <f>` for each of the four formats (all exit 0 and list both diagrams). `diff` has no `--no-dbt` option and needs a dbt project, while §7.6 makes `dbml-native` logical-only, so the literal command exits 2; S4 instead holds `cli.diff.test.ts` "end to end on native DBML storage": a copy of `dbt-project` whose logical model is written as DBML (`renderNewTableDbml`, `editRelationshipsDbml`, `renderNewSubjectAreaDbml`) from `inventory`, and `diff --domain .erd-studio/silver/orders.dbml` exits 0 with every relationship matched (and `diff --all` too). S8 may give `diff` a logical-only answer; the acceptance line should then be revisited.
  - **`doctor` gains `erd.storage` and `erd.diagrams`** (`[{file, format}]`, additive) in S4, so "lists every diagram" is checkable; §7.1's other doctor fields stay S8. Human output adds "storage DBML" (and "storage mixed, …"), and keeps the YAML line as it was.
  - **Moved earlier from S8**, because `listSubjectAreas` lists `.dbml` diagrams from S4: `cli.noVscode.test.ts` is inverted (the CLI bundles the root `@dbml/parse`, never a test alias), and `inventory` reads members through `subjectAreaTableNames`. Delete Subject Area also deletes the diagram's `.dbdiagram` (§5.7). Organise Table Library and Give Duplicate Its Own Name leave `.dbml` tables alone, and Rename Subject Area refuses a DBML diagram, until S6 writes them. `usesLibraryRelationships`' DBML clause (write routing) and `relationshipsInLibrary` stay S5; `context.ts` needs no change (doctor calls `projectStorageOf` directly).
  - **Table writes are refused too.** Besides the diagram refusal ("Editing DBML diagrams is not available yet…", `EditRefused` before any mutation), `TableLibraryService` refuses every write to a `.dbml` table (`DbmlTableWriteRefused`, an explained refusal for telemetry), so a JSON diagram in a mixed project cannot regenerate a DBML table as YAML. The ready load never persists a DBML diagram's computed positions (layout writes are S5).
  - **The codec's shape.** `parse(text, filePath, layoutText?)` throws core's errors (and `NotASubjectAreaObject`); the provider words them as before (`EditRefused`). `render(p, text, filePath)` takes the file path instead of a resolver until S5 adds one; the DBML codec's `render` throws. The v6 `WeakSet` and `serialiseSubjectArea` moved into the codec module.
  - **Host goldens.** `errors.dbml-*` join the host's `ERROR_CASES`. `errors.dbml-not-a-diagram` gains `kind: 'not-a-domain'` (the page with Open as Text, which §5.9 asks for a `git:` table file; core's test reads that as a `SubjectAreaValidationError`, unchanged). `errors.dbml-syntax` is regenerated in the host's wording ("has a mistake at line L, column C: <parser message> [code].") with the additive payload field `fileType: 'DBML'`, which the webview's "isn't valid <JSON|DBML>" reads (the payload carries no file path). The host twin checks compare the posted Display through each case's rows, and the Unified shape through rows (showcase and missing-positions add `convertDiagramRelationships` + `convertLinkStoredTwice`, since a DBML diagram's library relationships are drawn into the stage's list) or, for `missing-model` and `library-relationships`, through own goldens `dbml-missing-model.unified.json` and `dbml-library-relationships.unified.json`.
  - **Listing and lookup details.** `findTableFile` matches the listing per candidate directory (exact spelling first, then any case), for YAML too, so the listed spelling is returned on every file system. Within `tables/`, any pair involving a `.dbml` is matched without case for shadowing; YAML pairs stay exact. JSON diagram listing keeps its old rule (every `.json` in a layer folder) except in a DBML-library `tables/`; `.dbml` diagrams go through the classifier with their first line.
  - **The foreign-format toast** compares against the storage the `erdStudio.storage` key last held: the created `.yml` or `.json` itself makes the project `mixed`.
  - **Import DBML takes a file URI** (the banner's `importEmbeddedTables` runs it on the canvas's own file); from the palette it still asks for a file.
  - **Manual checks 1 and 6** have automated stand-ins (`semanticEditorProvider.dbmlRead.test.ts` reroute rows for `file:` and `git:`, and `dbmlManifest.test.ts` for the `.dbdiagram` language); the dev-host runs stay for the PR.
- 2026-10-28 (S4 review, round 1): fixes and two decisions.
  - **The attachment memo** (§5.1) is keyed on the relationships files' signatures and, for every listed table file, its attach fingerprint (name, folder, storage, DBML alias, column names and keys — what `attachRelationships` reads), checked when the generation counter that every change to a table cache entry bumps (a read that finds a file changed, a drop, `invalidateCache`, `invalidatePaths`) has moved: a table re-read for a description keeps the memo. A quick key checked first holds the same relationships signatures, `layers.json` and every library directory's own `mtime:size` (an add, remove or rename changes it), so a memo hit is a few stats and no listing. A table edited in place and not yet re-read is picked up by the watcher's invalidation or by its next read, which is what "memoised against the set of cache keys" means here. `listTables()` attaches once per call.
  - **`lineAt` indexes line breaks** (core, internal): reading a 30,000-Ref relationships file asked for every Ref's line by scanning from the start, about 15 s; now about 1.3 s.
  - **`test/unit/dbmlPerformance.test.ts` starts in S4** with the two read budgets of §7.6 at the spec's size (10,000 tables, 30,000 Refs; measured about 3.4 s cold and 0.9 s for a warm 50-table canvas load). Each budget fails above 3× (the CI margin) and prints any time over it. S5 adds the relationship-edit budget.
  - **Until S5:** a DBML diagram asks for no ELK pass (its position save would be refused), and the canvas's Delete Table File never offers a `.dbml` table (its D16 cascade comes with the writes). The foreign-format toast skips a path New Diagram or Rename marked as their own. A layout event carries `layout: true`, and only it redraws the canvas from the watcher.
  - **Deferred, not changed:** the Export Save As refusal inside the semantic dir stays in S6 as §5.7 and §10 schedule it; the branch ships as one PR, so no build between S4 and S6 is released.
- 2026-10-28 (S5 implementation): deviations and additions, each minimal.
  - **The YAML/JSON path keeps its WorkspaceEdit.** `applySubjectAreaEdit` takes the new path (`planTableWrites`, codec render, settle pass, `applyFileWrites`) when the diagram is DBML, the library holds a DBML table or relationships file (`hasDbmlLibrary`), or an `otherDomains` rewrite would reach a DBML diagram. A pure YAML/JSON project keeps today's `addTableFileEdits` shape, a rename's create + delete included (§5.3 sent that through `applyFileWrites`): the existing provider tests pin its op order, and S5 must leave them unmodified. A mixed project's YAML writes go through `applyFileWrites` with the DBML ones.
  - **Cross-file duplicates (§4.6 step 5) are checked for the links this plan writes.** A link held twice that the plan does not touch (already a reader warning and a `doctor` report) does not block an unrelated edit; a link the plan inserts, regenerates or moves that is still held elsewhere after the plan is refused, in two files or twice in one.
  - **The snapshot's table entry** carries `primaryKey` and `dbmlAlias` besides §4.6's fields, so the planner orients a bare `-` Ref by keys and resolves an aliased end exactly as `attachRelationships` does (the S3 note on `DbmlResolvedTable.primaryKey`). Planner paths are posix and relative to the semantic dir; `planTableWrites` returns absolute paths.
  - **The primary diagram refreshes its relationships `use` lines** when the plan creates the relationships file of one of its members' folders (the settle pass covers only the other diagrams).
  - **Not computed yet: `foreignMetadata`** (D25 blocks in another file targeting a table). The planner passes none, so a property set by such a block is edited inline and the block still wins on read. ERD Studio never writes one; `doctor` (S8) can report them.
  - **Delete Table File** offers every table file again; for a `.dbml` table the prompt adds "This removes the table's file, its N relationships and its place in M other diagrams." and runs the D16 cascade (`planDbmlLibraryWrites` with `dropRelationshipsTo` saves for DBML owners, plus a codec re-render of every DBML diagram listing it) as one `applyFileWrites` edit. JSON diagrams that list it are left as today (a placeholder). The `deleteLogicalModel` command is S6 (brought forward for `.dbml` tables in the S5 review, below).
  - **S4 tests that pinned the temporary refusals were rewritten**: `semanticEditorProvider.dbmlRead.test.ts` (an edit writes; a fresh layout asks for ELK; Delete Table File runs the cascade) and `logicalModelService.dbml.test.ts` (saveTable / renameTable / deleteTable write DBML). No pre-branch test changed. The vscode mock gained `applyEditPrefixes` (additive) to apply a prefix of an edit.
  - **`relationshipStateSpace.dbml.test.ts`** projects the main universe's states (`relationshipStateSpace.dbmlHarness.ts`: `dim` at the top of `tables/`, `fct` in `tables/gold/`, diagrams `silver/D1..D3.dbml`) and checks one link per key, FK ownership, home-folder placement, representability against the planner's decision for the projected world, Law 5 on every file and Law 4 on the table files; Laws 1–3 are core's (S3). The group and self universes are not projected (added in the S5 review, below). CI samples every 151st small-scope state (about 750 runs, 10 s; `STATESPACE_DBML_EVERY=1` for all), with a floor of 300 runs.
  - **`addModelsFromDbt`** is covered through `addExistingModels` (both are `applyDbtModels`); the dbt picker is not driven.
  - **Manual check 2** has an automated stand-in for the flush half (rewinding the documents and pressing the toolbar's Undo puts every file back, layout files included); VS Code's own undo stack for a layout-only edit, and a rename's file operations, stay a dev-host check for the PR. The §5.8 fallback (`lastEditLayoutOnly`) is not built: a layout-only edit is grouped with an identical-text replace of the diagram, the mechanism YAML table edits already rely on.
  - **The relationship-edit budget** (§7.6) is in `dbmlPerformance.test.ts`: `planTableWrites` for one owner over the 30,000-Ref file, measured about 1 s.
- 2026-10-28 (S5, manual check 2 recorded): run in a real VS Code 1.139.1 dev host rather than by hand. A throwaway harness (not committed) launched VS Code with `--extensionDevelopmentPath` (a copy of the S5 build whose only change exposes each panel's webview message handler) and `--extensionTestsPath`, on a copy of `test/fixtures/dbml-native/`, opened `gold/sales.dbml` in the custom editor with the real webview loaded, and sent the canvas messages for (a) a drag (`updatePositions`, writes only `gold/sales.dbdiagram`), (b) a column edit (`updateColumn` on `fct_order`, writes `tables/gold/fct_order.dbml`), (c) a relationship add (writes `tables/gold/_relationships.dbml`) and (d) a rename (`dim_region` → `dim_area`: the table file renamed, the diagram, its layout and the relationships file rewritten). Each was undone twice over: by the toolbar's Undo message and by VS Code's own `undo` command, the command Cmd+Z runs, with the canvas the active editor. Every case passed: every file back on disk byte for byte, no dirty document, no error toast, Redo restored the edit exactly and a second Undo rewound it again. **The §5.8 fallback (`lastEditLayoutOnly`) is not needed and is not built.** Typing Cmd+Z on a focused canvas by hand stays a two-minute confirmation for the PR.

- 2026-10-28 (S5 review, round 1): fixes and the deviations they record.
  - **The GROUP and SELF universes are projected too** (§9.5): `relationshipStateSpace.dbml.test.ts` projects them (`projectGWorld`: diagram copies dropped, entries on their foreign-key table, a composite kept as its grouping) onto `tables/dim.dbml` + `tables/gold/fct.dbml` and `tables/gold/emp.dbml`, runs each distinct projected library once (the projection collapses most states) with every canvas edit `checkGroupState` / `checkSelfState` make, and checks one link per key, home-folder placement, Law 5, Law 4 on the table files and representability against `planRelationshipWrite` (`gWrite`); a refusal must leave the library unchanged. About 160 GROUP runs (composites written as `fct.(k, k_x)` Refs) and 50 SELF runs, 3 s, each with a floor. Every universe also re-sends each accepted edit and asserts no byte changes (Laws 1 and 2 at the canvas; Law 3 is the representability check).
  - **The §5.3 rows that had no case now have one**: Turn Round (a backwards many-to-one stored in `tables/_relationships.dbml` moves to `tables/gold/_relationships.dbml` the right way round, one edit), the `ready` position save (a partially positioned diagram writes only its `.dbdiagram`, the `.dbml` byte-identical) and removeModels of a folder's last member (its relationships file's `use` line goes). The addRelationship row asserts its exact path set.
  - **The ready load never fails on a DBML layout save.** `autoPositionNewTables` skips a DBML diagram that is not writable (a second Project, a repeated Note name) and treats an `EditRefused` / `DbmlEditRefused` / `DbdiagramLayoutRefused` (layout open with unsaved changes, layout not a JSON object) as "not saved": logged, and the canvas loads with the computed positions. A JSON diagram's ready save is unchanged.
  - **Relationships files are the ones on disk** (D1, §2.3): the planner names each folder's relationships file as the snapshot lists it (`_Relationships.dbml` in any case) and creates `_relationships.dbml` only for a folder that has none; new tables and moves use a folder's listed spelling. `relationshipsFileFor` and `planTableWrites`' folder do the same.
  - **The reserved name is refused by the planner** for a new table, a rename target and a move, with the §2.1 message (`RESERVED_TABLE_NAME_MESSAGE`, moved to `src/types/naming.ts`), so every caller is covered, the fs paths included. The handlers' own reserved checks for a typed name (Add Table, Rename) were removed: the authoring rule (a letter first) always refuses `_relationships` there first, so they could not run; the tests pin that rule's message. Add Existing and Add from dbt keep `validateNewDbmlTableName`.
  - **One D16 cascade, DBML owners only.** `TableLibraryService.dbmlDeleteCascadeOps(names)` builds the delete plus the other DBML owners' saves for both the canvas (`deleteTablesWithCascade`) and `deleteTable`, so a YAML owner's relationship to the deleted table stays in its yml (as deleting a YAML table leaves it) instead of failing the planner. The prompt counts only what the cascade removes. The cascade re-renders DBML diagrams only (`rewriteOtherSubjectAreaWrites(..., { dbmlOnly: true })`), so an open, dirty JSON diagram no longer refuses it, and a file it could not save is reported (`describeUnsaved`, with the save-failure telemetry codes).
  - **`deleteLogicalModel` for a `.dbml` table is brought forward from S6**: the Table Library's Delete Table runs the provider's D16 cascade (`deleteTablesWithCascade`, now public with `describeDbmlDeleteCascade`) with the confirm text "This removes the table's file, its N relationships and its place in M diagrams.", so no diagram is left importing a deleted file. The YAML path keeps its text until S6 makes it format-neutral.
  - **`newSubjectAreaWriter` snapshots every file a save writes** (§5.7): before each changed table is saved it asks `planTableWrites` which files that save writes (a DBML table's relationships files too) and records each one's bytes, or its absence; the rollback restores them or deletes the ones it created. The rest of §5.7's storage-aware writer stays S6.
  - **`usesLibraryRelationships` gets the DBML evidence from every caller** (`cli/diff.ts`, `importDbml.ts`, `drawFromDbt.ts` pass `hasDbmlLibrary()`), so a mixed project whose library holds DBML routes relationships and fixes to the library. Tested through Import DBML (`importDbml.test.ts`, one added case).
  - **`applyFileWrites`' reconcile deletes only what the edit created**: the prior state of a planned create is recorded too, so a create that failed because its file was already there (with the planned bytes) never deletes that file. When the reconcile could not put files back, the caller's "nothing was changed" label is not posted (the modal lists them); when the caller has no label, the plain "The edit could not be applied; nothing was changed." is posted.
  - **Other diagrams are read without their byte-order mark** (`openOrDiskText`), as the library snapshot already was, so a re-render never carries a second one into the document (VS Code keeps the BOM as the encoding).
  - **A routed relationship a DBML diagram cannot store is named**: when an add-tables edit routes a relationship whose many-side table's file cannot be read, the success note says "Not stored, because a table's file could not be read: …" instead of a console warning only.
- 2026-10-28 (S6 implementation): deviations and additions, each minimal.
  - **The switch-over lives in `TableLibraryService`.** `writesDbml()` (`writesDbml(projectStorage())`) decides every new table: `newTablePath` / `pathForNewTable` name `tables/[folder/]<name>.dbml` (a folder on disk in its listed spelling), `saveTable` of a new table and `planTableWrites`' default for a new table are DBML, and `newTableLibraryDirName()` is `tables`. A renamed YAML table still passes its own library and stays `.yml`; an existing table keeps its format.
  - **`newSubjectAreaWriter` keeps `documentText` for JSON and adds `document()`** (the diagram's v5 object) for DBML, instead of one `buildNewSubjectArea(storage)`: the writer picks by the diagram path's extension, which each caller chooses from `writesDbml()`. The DBML branch plans everything first (library plan, `renderNewSubjectAreaDbml`, the layout only when something is placed, and the settle pass through the new vscode-free `src/services/dbmlDiagramSettle.ts`), then applies it with `writeFilesWithRollback` (an injectable `io` for tests). A DBML diagram routes every relationship to the library (no diagram copies are honoured, D5); a routed one whose owner's file cannot be read is named in Import from dbt's notice and in Import's "Left out" list (S6 review, below).
  - **Import DBML refuses, rather than skips**, a plan that would reuse a YAML library table or create a table named `_relationships` in a DBML project (`dbmlImportRefusal`, the D20 / §2.1 sentences): skipping a table inside `planDbmlImport` would also have to drop every Ref and position naming it. Import from dbt skips both as specified (`DraftSkipReason` gains `yaml-table` and `reserved-name`, additive), each named in the notice.
  - **Give Duplicate Its Own Name for a `.dbml` copy** does not go through `planDbmlLibraryWrites`: the snapshot lists winners only, and its rename op re-spells every Ref naming the table, which would take the remaining copy's Refs with it. `planDbmlDuplicateRename` (`src/commands/dbmlLifecycle.ts`) splices the copy with `editTableDbml(copyText, …, {rename: true})` (alias set), deletes the old copy, and repoints only the DBML diagrams whose `use` line resolves to the copy's path (members and layout keys) through `editSubjectAreaDbml`; no Ref is touched. Same outcome as §5.7's row.
  - **Organise Table Library**: when any move is a `.dbml` table, the whole organise is one `applyFileWrites` edit, its YAML moves carried as file renames in that edit (S6 review, below); a YAML-only organise keeps its `renameFile` edit.
  - **Move Relationships to Table Library in a mixed project** stops with a named message when a target table is DBML ("… moves relationships into YAML table files only. Convert the project to DBML … to move them."), instead of writing DBML owners through `planDbmlLibraryWrites`; Convert (S7, §6.3) moves diagram-held relationships. In a DBML project it says "Nothing to move: …" as specified. Both commands are hidden by `erdStudio.storage != dbml` in the Table Library menu and the palette.
  - **Set Up keeps making the layer folders** (as today); it makes no `logical-models/` in a DBML project. New Diagram writes `layers.json` when it is missing in a DBML project (and with the folder, as before).
  - **The naming migration offer is skipped when storage ≠ `yaml`** (brought forward from §5.7's row; the "DBML offer eligible" half is S7).
  - **Export**: a Save As target (or an Export All folder) inside the semantic dir shows "Save the export outside .erd-studio/: files there are your diagrams' own storage." with Choose Another Location / Choose Another Folder, which reopens at the project root; nothing is written. The default-folder rule applies when `defaultSaveFolder` is unset (the extension already passes the workspace root).
  - **Sync plans**: `newTableFilePath` (semantic-dir relative, tolerant of an unsafe name) and `relationshipsFile` options; `TableContext.relationshipsPath` is additive.
  - **`commandErrors`**: `classifyWriteFailure` and `failedPath` look through a `cause` (a `FileWriteRollbackFailed`), so a DBML write that could not be put back still says what the disk refused. `isRefusedWrite` includes `DbmlEditRefused`, with `refusalLocation` for its Open File button.
  - **Tests changed for the switch-over** (each only seeds YAML evidence where its intent is the YAML/v6 path, or asserts DBML where its intent is a new project): `dbmlRoundTrip.test.ts` (a v6 JSON seed diagram for the v6 modes), `extension.activate.test.ts` (New Diagram, Open Example, Import from dbt in a new project and the foreign-format toast now assert `.dbml`), `importDbml.test.ts` (`makeProject('v6')` seeds a v6 diagram; the no-ERD-folder cases assert DBML; the mixed case asserts a `.dbml` diagram; the failed-write case fails the write's own plan), `importDbml.activate.test.ts` and `openExampleDiagram.test.ts` (a new project writes DBML), `tableNaming.host.test.ts` ("no library folder" writes `tables/dim_first.dbml`), `libraryRelationships.test.ts`, `modelMeta.test.ts`, `moveRelationshipsToLibrary.test.ts` and `relationshipStateSpace.harness.ts` (an empty `logical-models/`, the YAML evidence `createTempWorkspace` uses). `logicalModelService.dbml.test.ts` is new on this branch (its S5 "until the switch-over" case now asserts the switch-over). The listed `drawFromDbt.writes`, `migrationService`, `dbmlImport`, `domainService`, `domainTreeProvider`, `gettingStartedPanel` and `semanticEditorProvider.integrity` tests needed no change; `logicalModelService.test.ts` needed none. The other existing tests `git diff --stat origin/develop -- test/unit` lists were changed (additively) by S1–S5 and are named in their entries above.
  - **New tests**: `test/unit/lifecycle.dbml.test.ts` (the switch-over, the DBML writer with its settle pass and a rollback after each write, Draw/Import refusals, the lifecycle planners, sync-plan paths, the Export refusal) and `test/unit/lifecycle.dbml.activate.test.ts` (the commands through `activate()`, plus automated stand-ins for §9.7 checks 5 and 7: New Diagram in an empty folder, a dropped single-file `.dbml` imported from its own URI). The dev-host runs of checks 5 and 7 are recorded below (S6 review).
- 2026-10-28 (S6 review, round 1): fixes and the deviations they record.
  - **The DBML New Subject Area write checks every file it plans for unsaved edits, settled diagrams included** (§5.7, §5.3 step 4). `writeNewSubjectArea` takes `readText` (open documents first, `openOrDiskText`, now shared from `src/providers/dirtyDocuments.ts`) and `dirtyFiles` hooks; after planning the library writes, the diagram, its layout and the settle pass, it refuses with `UnsavedFilesRefused` before the first write when any planned path is dirty. Import from dbt, Import DBML and Open Example Diagram name the file ("… has unsaved changes. Save or revert it, then try again. Nothing was changed."), as Organise and Give Duplicate do.
  - **A relationship a DBML diagram cannot store is named, never dropped silently**: Import from dbt's notice adds the S5 sentence ("Not stored, because a table's file could not be read: …", `describeUnstoredRelationships`, shared with the canvas), and Import DBML plans with `diagramHoldsNoRelationships`, so such a relationship is listed under "Left out" in the confirm ("not stored, because its table's file could not be read.") and not counted.
  - **Import's multi-file check finds `use` only at the top level**: `firstUseDeclarationLine` tracks bracket depth outside comments and strings, so a column or an enum value named `use` imports. The refusal text carries no Markdown (a notification shows it as plain text).
  - **Give Duplicate Its Own Name repoints a relationships file that imports the copy**: its `use` line for the name is re-resolved to the table the library uses by the planner's relationships-file writer (`editRelationshipsDbml` with `pathChanged`, `use` lines only, every Ref byte for byte), so the deleted copy is never left imported; the confirm lists the file with the diagrams it repoints.
  - **Organise in a mixed library moves YAML files byte for byte**: `applyFileWrites` gains `renames` (after the creates and replaces, before the deletes, moved back by the reconcile), so a YAML file in any encoding is renamed in the same edit, not re-encoded.
  - **"Nothing was changed" only when it is true**: `applyLifecycleWrites` returns `unrestored`, and Organise, Give Duplicate and the DBML Rename Subject Area post their failure label only when the reconcile put every file back (its modal names the rest).
  - **Rename Subject Area for a `.dbml` refuses a dirty `.dbdiagram` by name**; the diagram itself is read from disk after `handleUnsavedChanges` (saved, or the user chose Discard).
  - **Tests**: the S6 compile assertions run in 9.1.1, 10.3.1 and 11.0.0; new `test/unit/drawFromDbt.dbml.test.ts` (Draw end to end in a DBML project: `.dbml` diagram, Ref in the library, the settle of another diagram, the skip and not-stored sentences, a dirty settle target refused); a mixed Organise in one edit with a non-UTF-8 YAML file kept byte for byte; an `applyEdit` → false case for Organise, Give Duplicate and Rename (reconcile modal only); `recordDelete` of the layout file on Delete Subject Area; `applyFileWrites` rename order and reconcile.
- 2026-10-28 (S6, manual checks 5 and 7 recorded): run in a real VS Code 1.139.1 dev host, as S5's check 2 was. A throwaway harness (not committed) launched VS Code with `--extensionDevelopmentPath` (a copy of this build whose only changes expose each panel's webview message handler and answer the quick pick, input boxes and modals from the test runner) and `--extensionTestsPath`.
  - **Check 5** (a new, empty folder): New Diagram (layer Gold, name `orders`, description `Orders`) wrote exactly `.erd-studio/gold/orders.dbml` (a Project with its Note and `erd_schema_version: '7'`) and `.erd-studio/layers.json`. Opening it in the custom editor and adding the first table (`addModel` `dim_x`) created `tables/gold/dim_x.dbml`, added `use { table dim_x } from '../tables/gold/dim_x.dbml'` to the diagram and wrote its `.dbdiagram`; no error, no dirty document, and the project compiles clean.
  - **Check 7** (a dbdiagram.io single-file `gold/pulled.dbml` with its `.dbdiagram` dropped into a project): opening it posted `dbmlEmbeddedTables` after `domainLoaded` (the banner). The banner's Import (`importEmbeddedTables`) ran Import DBML on that file: the layer pick, the name `pulled-2`, then the confirm ("Import 2 tables into a new diagram "pulled-2" in the Gold layer."). It wrote `gold/pulled-2.dbml`, `gold/pulled-2.dbdiagram` (the source positions, 40/60 and 420/60), `tables/gold/customers.dbml`, `tables/gold/orders.dbml` and `tables/gold/_relationships.dbml`, left `pulled.dbml` as it was, opened the new diagram, and the project compiles clean. Seeing the banner's pixels by hand stays a one-minute confirmation for the PR.
- 2026-10-28 (S7 implementation): deviations and additions, each minimal.
  - **`planDbmlConversion` is async** (`Promise<DbmlConversionPlan>`): its step 8 self-check builds both displays with core's `loadDisplaySubjectArea`, which is async. It takes an optional second argument, `{ compile }`, the test seam for the forced self-check failure (§9.6). The command and `doctor` await it.
  - **The self-check's loader sees every library folder.** `loadDisplaySubjectArea` probes only layer folders and a DBML diagram's `use` folders, so the self-check hands it a `layers.json` with every library folder added as a layer (before and after alike): with that, its probe finds every table and relationships file wherever it is, which is the host's semantics (§3.4), and a library folder that is not a layer gives no false refusal. A moved relationship (`movedRelationships`) that a diagram now also draws is taken out of that diagram's after-display, with the foreign-key mark it puts on its column, before the comparison.
  - **One comparator row added to §2.8**, `emptyPositions` (an empty positions map is the same as none), with its row test: a JSON diagram with no `positions` (the dbt-project fixture's empty v4 diagrams) reads back from DBML as `positions: {}`.
  - **A diagram member with no table file is a named refusal** ("… lists dim_missing, which has no table file, and a DBML diagram names each table by its file. Add the table, or remove it from the diagram, then convert."): its `use` line would point at no file, which the compile self-check would otherwise refuse with the generic "does not compile" message.
  - **Unreadable DBML files are refused only when the plan needs them** (§6.1 "an existing DBML file the plan must edit"): a table file another relationship or a diagram member names, a relationships file in a folder the plan writes to (the planner refuses to edit it, and Convert never creates a second one beside it in another case). A broken file the plan does not touch is left as it is, and the compile self-check ignores diagnostics the project already had before the plan (only new ones refuse).
  - **The comment block holds the lines Convert cannot carry**, not the whole file: every line holding a YAML comment (whole-line or trailing, found from the CST, never a `#` inside a value), every line of an unknown key at the table, column, relationship or `rationale` level (`meta` is carried as DBML), and every line holding an anchor or alias; a JSON diagram's unknown keys at the top, `logical` and `viewConfig` levels as `"key": <JSON>` (nested keys dotted, `"logical.viewConfig"`). Each kind has its note.
  - **v4 files**: a v4 diagram with inline tables is listed in `v4SubjectAreas` (the command chains `migrateToV5`, then plans again); a v4 file with no inline table (`gold/finance.json` in the dbt-project fixture) converts directly, as the naming migration treats it (`namingMigration.ts`), since the v4 step has nothing to move in it.
  - **A link stored twice where one copy is a Ref an earlier run wrote** (a half-applied run: the yml and the Ref it became) is merged silently, with no "stored twice" note. A duplicate sticky-note id's new id is derived from a hash of the diagram, the id and its index (a UUID v4 shape), so a re-plan and a resume write the same bytes.
  - **`finish-dbml-conversion` has `command: null`**, not `'erdStudio.convertProjectToDbml'`: `NextStep.command` is a shell command to run from the project root, and every other VS Code step (`migrate-v5`, `update-harness`) leaves it null; the `why` names the command. While it is raised, `resolve-naming-conflicts` leaves out a yml beside the DBML file the unfinished run wrote for it (finishing the conversion settles it). `erd.dbmlConversion` also carries `resumed` (additive). Human output adds one line with the counts and any refusal.
  - **The offer** uses the existing offers' button capitalisation (`Convert…`, `Not Now`, `Don't Ask Again`) and is made once a session, like the naming offer; the naming offer is skipped for the session once the DBML offer was eligible.
  - **Two small additions found in the dev host** (below): the command reads the canvas tabs to reopen **before** the edit applies (VS Code closes a deleted file's custom-editor tab itself, so reading them afterwards found none), and the foreign-format toast skips a `.yml` or `.json` that Convert deleted this session (an Edit > Undo brings it back; it is not an AI helper's file).
  - **`migrateNaming.ts` applies through `applyFileWrites`** (renames for moved-as-is table files, create + delete for rewritten ones, text replaces for subject areas), so a partial `false` is reconciled; its "VS Code didn't accept the file moves, so nothing was changed" is shown only when the reconcile put every file back (otherwise `applyFileWrites`' modal names the files). `migrateNaming.test.ts` gains that case.
  - **The twins are now Convert's output, byte for byte** (as the S2 entry planned): `composite-and-self` and `library-relationships` gained the `// Kept from …` blocks of their YAML sources' comments (`showcase` and `missing-positions` have no YAML comments, so their twins did not change; corrected in S7 review, round 1); every twin golden, codec-law and compile test still passes unchanged. `library-relationships` is compared through the variant fixture `test/fixtures/dbml-convert/library-relationships-variant` (the domain copy removed; a test pins that it is the only difference). The mixed and half-converted fixtures are `test/fixtures/dbml-convert/{mixed,half-converted}`.
- 2026-10-28 (S7, manual checks 3 and 4 recorded): run in a real VS Code 1.139.1 dev host with the S6 harness (a throwaway copy of this build whose only changes expose each panel's webview message handler and answer the modals from the test runner; not committed).
  - **Check 3** (a copy of `test/fixtures/dbt-project`, with its v4 `gold/finance.json`): opening `silver/showcase.json` showed the YAML offer (answered Not Now). ERD Studio: Convert Project to DBML showed the modal "Convert this project to DBML?" whose detail lists every create and delete, "7 relationships kept in diagram files move to the table library and show in the same diagrams as before.", the notes, the teammate line, the git-history line and the undo line. Convert wrote 9 tables, 7 diagrams (finance included), 3 layout files and `tables/_relationships.dbml`, deleted every `.yml` and diagram `.json` (`templates/`, `layers.json` and `.sync-plan.json` untouched), closed the `showcase.json` canvas and reopened `showcase.dbml` in the canvas; no dirty document, and the project compiles clean. VS Code's own `undo` command (what Cmd+Z runs), with the reopened canvas active, then put **every file back byte for byte**, with no dirty document. The only toast after the undo is the existing "7 subject area files deleted. Regenerate dbt selectors.yml …" one (the undo deletes the `.dbml` diagrams outside the own-write tracker).
  - **Check 3, mixed copy** (`test/fixtures/dbml-convert/mixed`, opened on `silver/visits.json`): the mixed offer ("This project is stored as DBML, but 3 files are YAML or JSON …"), then Convert: created `tables/_relationships.dbml`, `tables/fct_visit.dbml`, `tables/gold/fct_refund.dbml`, `silver/visits.dbml` and `.dbdiagram`, **replaced** `tables/gold/_relationships.dbml` and `gold/sales.dbml` (saved, not dirty), deleted the two `.yml` and the `.json`, reopened `visits.dbml`; compiles clean. `undo` with the canvas active put every file back byte for byte (replaced files included, saved), and no foreign-format toast (the fix above).
  - **Check 4** (a YAML copy of `dbt-project`): nothing under the project was written on activation, nor by opening two diagrams; the offer appeared once (answered Don't Ask Again) and not on the second open, and the naming offer was not shown in that session. Whether Don't Ask Again holds **across a restart** could not be checked in a test host (VS Code keeps a test host's workspace storage in memory); the unit test holds it through `workspaceState` (`convertProjectToDbml.test.ts`), and a restart by hand stays a one-minute confirmation for the PR.
  - **Undo wording**: kept as written ("Undo: Edit > Undo while VS Code stays open, or restore from source control." in the modal; "Edit > Undo, straight away, puts every file back." after it), which is what was observed.
- 2026-10-28 (S7 review, round 1): fixes, each with its test in `dbmlConversion.test.ts` ("S7 review, round 1"), `storageEquivalence.test.ts` and `convertProjectToDbml.test.ts`.
  - **Dangling relationships whose owner a diagram draws no longer trip the self-check.** The §2.8 dangling row now also drops the foreign-key mark only that relationship gave its column, and a relationship whose from table has no file; the note names the mark. Covers a yml-held and a diagram-held relationship to a missing column, a composite with one dangling member, and a diagram-held relationship from a table with no file (written into its target's folder file).
  - **Resume is idempotent with dangling relationships**: a comment block already in the relationships file is not appended again, and a relationships file holding what the plan writes there from YAML sources still present is `resumed`, so `doctor` raises `finish-dbml-conversion` when only that file landed.
  - **The stage-level `logical.viewConfig`** older versions wrote is read (core's new `subjectAreaViewConfig`, which `buildUnifiedSubjectArea` now calls too), so the `no-layers` core fixture converts with its positions and sticky note; malformed positions and sticky notes the loader drops are kept as `//` lines with a note (one with no `id` crashed `doctor`, which now also turns a planner failure into a refusal in its preview instead of failing).
  - **Named refusals** for a diagram member spelled in another case than its table, two columns of one name in a yml, and a stale `.dbdiagram` beside a diagram with no layout; the yml with no `name:` and the yml whose `name:` differs from its stem stay refused, recorded in §6.1 as justified.
  - **Values the reader ignores are kept** as `//` lines with a note (D22).
  - **An empty rationale** is a new §2.8 comparator row, `emptyRationale`.
  - **The self-check's `readFile`** resolves a path the listing holds in another case to the listed file.
  - **An existing DBML table that is not writable** and that the plan must change is refused by name (the library writer's refusal, with a guard in the planner); the dead line that reassigned its text is gone.
  - **Telemetry**: a failure after the edit applied records `convertToDbml`, not `convertToDbmlFailed`.
- 2026-10-28 (S7 review, round 2): a dangling relationship whose **from** column is gone (a column renamed in the yml without its relationship) no longer trips the self-check when a diagram draws both tables. The §2.8 dangling row now drops a relationship when either end's column is gone, not only the target's (`normaliseList`), matching what the planner already commented out. The note no longer says such a relationship "was not drawn before": 1.x drew a gone-column relationship as a line between the two tables in a diagram that shows both, so the note says that, and keeps "not drawn before" for a missing table. Tests in `dbmlConversion.test.ts` (a yml-held one with a diagram, a diagram-held one beside a live Ref) and `storageEquivalence.test.ts`.
- 2026-10-28 (S8 implementation): deviations and additions, each minimal.
  - **`doctor`'s `dbmlProblems`** live in the new vscode-free `src/cli/dbmlProblems.ts` (`collectDbmlProblems`). Codes beyond the §7.1 table's names: `mergeConflict` (the conflicted file's one entry; its parser diagnostics are dropped), `orphanedRef`, `danglingRef`, `unreadableRef`, `declaredInDiagram` (Table / Ref / TableGroup / … in a diagram), `declaresOwnTables` (the "diagram declaring Tables with no table use lines" row, which raises `import-dbml-file`), `yamlTableInDbmlDiagram` (D20's member warning), `diagramWarning` (the reader's other diagram warnings, the layout file's included) and `formatConflict` (the "table in both formats" row, also for a diagram in both formats). `structure:metadataTarget` is a warning, as D25 says. Parser messages are shown without the compile's virtual root. `foreignMetadata` (D25 blocks in another file targeting a table, S5 note) is not reported yet.
  - **Two small core exports, additive**: `outlineDbmlFile(text, path)` in `@erd-studio/core/dbml` (a file's `use` lines and Enums from the AST, for `missingUse`, `missingRelationshipsUse`, `usePathMismatch` and `duplicateEnum`; types `DbmlFileOutline` / `DbmlUseOutline`), and `findConflictMarkers` from the main entry. Their changelog lines are S9's (§8.3).
  - **Routing.** `fix-model-yaml` now covers YAML files only; an unreadable `.dbml` table is reported once, as DBML problems (human output too). `fix-dbml-file` is raised by every error that is not a merge conflict or a format conflict (`tablesLayerConflict` included). `resolve-naming-conflicts` keeps only same-format pairs; a YAML/DBML pair is `resolve-format-conflicts`, which is not raised while `finish-dbml-conversion` is (a source beside its converted target is exactly what finishing settles).
  - **The harness block** keeps its fields and gains `outdated` and `newer` (target labels, additive). A newer marker is a human-output line ("Update ERD Studio: these helper files are from a newer version: …") and `harness.newer`, not a next step, so no new id. `FileState` `'newer'` counts as set up in the Welcome panel's state and in `installRecommended`, and `install()` never replaces a newer file (primary, companion, setup skill or Codex region), whoever calls it.
  - **The guide's split.** `SKILL.md` holds what to write, the DBML layout, the edit rules and every format-neutral rule (the team's modelling approach and metadata list, table roles and rationale fields with both spellings, building from a source, naming, the physical stage, sync); `LEGACY.md` holds every YAML/JSON-specific rule of the old text verbatim (the role and rationale tables moved to `SKILL.md`, the rest unchanged apart from cross-references and the new-project line, which now says DBML). `HarnessService.schemaSkillFiles()` (additive) returns the four skill files as installed. Measured: `SKILL.md` 244 lines / 22.7 KB, `DBML.md` 136 / 14.3 KB, `LEGACY.md` 308 / 22.6 KB, `SYNC.md` 139 / 9.7 KB.
  - **CI smoke**: `export --all` needs `--format` (S4 note), so the step runs `export … --all --format dbml`; `doctor` on `dbml-native` runs without `--no-dbt` (a logical-only folder probes nothing).
  - **The e2e script** compares `diff --all` after mapping a relationship fix's file to its owner (the owner's yml in YAML, its folder's `_relationships.dbml` in DBML) and treats a relationship Convert moved out of a diagram file as the documented move; the dbt-project copy's empty v4 diagrams (`needsMigration` before, plain DBML diagrams after) are checked only for that. A diagram the plan touches (a moved relationship, a note, or its own file holding relationships) is compared line for line (relationship order, §2.8) instead of byte for byte, rather than not at all.
  - **One parser copy** is asserted in `cli.noVscode.test.ts` on in-memory bundles of the CLI, the extension and the MCP server against a bundle of the parser alone (the marker occurs 3 times in each built `dist` file).
- 2026-10-28 (S8 review, round 1): `doctor` and the e2e script, each fix with a test in `cli.doctor.test.ts`, `dbmlConversion.test.ts` or `harnessService.test.ts`.
  - **A table file that does not read** (a merge conflict, a parse error, a Metadata-target error) no longer makes its Refs `danglingRef` or `orphanedRef`: the dangling check skips a Ref when either end's table does not read, and `orphanedRef` is reported only for a YAML owner that reads (or an owner with no file); that file's own problem is the one to fix. Every other reason a table file does not read (`structure:notOneTable`, `structure:nameMismatch`, `structure:unsupportedElement`, an empty file's `read`, a code-less `dbmlInvalid`) is an **error** naming the table file, so `fix-dbml-file` is raised for it (the §7.1 "does not parse / is invalid" row); only D25's `structure:metadataTarget` stays a warning.
  - **D25**: the parser's raw `[4000] cannot find metadata target element` for that block is dropped, so the Metadata-target problem is one warning with the reader's precise text (no repeated hint) and raises no next step.
  - **Reported once.** The parser's import and binding diagnostics (`[4000]`, `[4001]`) on a `usePathMismatch` use line, and the `[4000]` "Table 'x' does not exist" for a table a `missingUse` warning names, are dropped: those rows are §7.1 warnings that ERD Studio heals on its next write, and the warning carries the line to write. The relationships reader's copy of a syntax error the compile already reported (same code and line) is dropped too. **Deviation:** a dangling Ref (a gone column) and an orphaned Ref with no table file keep the parser's binding error on their line beside ERD Studio's warning, so they raise `fix-dbml-file`: ERD Studio does not heal them, and every other DBML tool fails the whole file (and every diagram importing it). The §7.1 rows' "warning" is ERD Studio's own row; S9's §7.1 text says so.
  - **`resolve-format-conflicts` vs `finish-dbml-conversion`.** A conversion is unfinished only when the plan resumes something (`resumed` not empty); a format-conflict pair is left out of `resolve-format-conflicts` only when the plan resumes its target (it holds exactly what Convert writes). A YAML/JSON file beside a DBML twin with other contents (Convert refuses it), or a twin in another folder, raises `resolve-format-conflicts`, never `finish-dbml-conversion`. This replaces the S8 note's "not raised while `finish-dbml-conversion` is".
  - **Human output** prints `storage YAML, file naming vN` for a YAML project (§7.1's `storage DBML|YAML|mixed`), replacing S4's note that kept the YAML line as it was.
  - **Harness**: a hand-written `SYNC.md`, `DBML.md` or `LEGACY.md` (no marker) is never replaced by Update All (`install()` skips it unless `replaceUnmanagedCompanions`, which only the Welcome panel's confirmed Replace passes), and `installRecommended` lists it for confirmation like a hand-written `SKILL.md`.
  - **e2e script**: a note touches a diagram when it names the diagram's file or one of its tables as a whole name, and a "kept as // lines" note (comments no export holds) touches nothing, so `silver/scroll-test` is now compared byte for byte; the script fails when no export was compared byte for byte, and counts byte and line comparisons apart. **Deviation:** a diagram under `movedRelationships` has its `diff` compared without the moved relationships' fixes and its counts, and its exports are not compared (logged by name); its display is checked by recomputing the expected output as §7.6 says. No such diagram exists in the dbt-project fixture (every moved relationship lists `diagrams: []`).
  - `cli.noVscode.test.ts` measures the parser baseline inside the test that compares against it.
  - `mcp-server/README.md` names the current commands (ERD Studio: New Subject Area, ERD Studio: Set Up My AI Helper).
- 2026-10-28 (S9 implementation): deviations and additions, each minimal.
  - **`redactPaths` extended**, as §8.1 allows when a case fails: an extension may be nine characters (so `{layer}/{domain}.dbdiagram` keeps its `.dbdiagram`; it lost it at the old eight-character limit), and `tables/[<folder>/]_relationships.dbml` is kept as `tables/_relationships.dbml` (a fixed name, like `layers.json`; the folder is dropped as for `tables/{table}.yml`). Cases in `feedbackRedaction.test.ts`.
  - **No `release.mjs changelog --dry-run` exists**, so the acceptance runs the equivalent `release.test.ts` case (the real `CHANGELOG.md` pins 2.0.0, `resolveReleaseVersion('1.7.2', '1.7.2', pin)` is 2.0.0, and the renamed heading's notes hold the Convert line) plus `node scripts/release.mjs next-version`, which reads the changelog and writes nothing ("changelog pins v2.0.0").
  - **The core changelog's host note does not name the downstream app**: `packagesBoundary.test.ts` forbids the product name under `packages/`, so the §1 bump note reads "For hosts that render committed projects". The PR body names it.
  - **Two more setup-skill lines** say the storage is DBML (`references/without-dbt.md`'s greeting, which said "plain YAML and JSON files", and `references/dbt-explained.md`'s domain and logical model file rows). `HARNESS_VERSION` stays 35: it is unreleased on this branch, and no installed file changes meaning.
  - **The walkthrough SVG** gains rows rather than only re-labelled text nodes: the four DBML names do not fit the card's width as full paths, so the file list became a tree (`gold/` → `sales.dbml`, `sales.dbdiagram`; `tables/` → `customer.dbml`, `_relationships.dbml`). Same file, same size, checked rendered.
  - **The format reference** keeps its file name and leads with the DBML section; the YAML/JSON material moved under "YAML/JSON projects (schema v4–v6, still read and edited)" with its headings demoted one level (anchors unchanged), and the sections both formats share (team modelling approach, layers, templates, naming, physical stage, editor support) moved to a closing "Shared by both formats". The complete DBML example points at `test/fixtures/dbml-native/` rather than repeating it in full.
  - **The first S9 grep returns nothing**, which meets "only the existing Agent Skills sentence": that sentence is only in `docs/dev/onboarding-and-cli.md`, which the grep excludes (checked by eye: it and the wording rule are the file's two hits).
- 2026-10-28 (closing pass): the completeness critic's eight gaps, each closed in code, tests and docs (its ninth, the manual dev-host checks, media re-shoots and PR-body items, stays with "After S9: the PR").
  - **§4.7 in the lifecycle commands.** Organise Table Library, Give Duplicate Its Own Name and Rename Subject Area show a `DbmlEditRefused` as a modal with the refusal's sentence, the file and line as its detail and **Open File** at that line (`showRefusedWrite` in `src/commands/openModelFile.ts`, built on the shared `refusalLocation`); other errors keep their toast. Import from dbt and Import DBML keep their Open File toast. Tests in `lifecycle.dbml.activate.test.ts`.
  - **Deviation (§7.3): a Codex install writes the guides its `AGENTS.md` points at.** Codex reads only 32 KiB of `AGENTS.md`, so its region carries the skill part alone (S9 review) and points at `.agents/skills/erd-studio/DBML.md` and `LEGACY.md`; installing the `codex` target now writes those two files as well (`CODEX_COMPANIONS`, the Agent Skills copies byte for byte, under the companion rules: a hand-written one is kept unless Replace was confirmed, a newer one is never replaced, a re-install without overwrite repairs a missing or outdated one), and a missing or older one makes Codex `outdated` in `harnessStatus()` and stale in `detectStale()`. `codexManagedFiles()` is new (additive). `HARNESS_VERSION` stays 35 (unreleased); the region's "if they are missing" line now names the Codex install. §7.3's text says so. Tests in `harnessService.test.ts`.
  - **D23: three more paths through `applyFileWrites`.** The YAML branch of Give Duplicate Its Own Name (create + delete + the repointed JSON diagrams, saved and recorded through `applyLifecycleWrites`, which gains an `onSaveFailure` so the rename's save-failure telemetry is kept; it now refuses a file with unsaved edits by name, as the DBML branch does), the JSON Rename Subject Area (create + delete, own writes recorded, tree refreshed as for a DBML diagram) and the canvas's YAML Delete Table File. Each says "nothing was changed" (or "no table file was deleted") only when the reconcile put every file back; otherwise only the reconcile's modal speaks. The recorded exceptions stay the provider's pure-YAML path (S5) and a YAML-only organise (S6); D23, §5.3 and §5.7 say so. Partial-apply tests in `extension.activate.test.ts` and `semanticEditorProvider.batching.test.ts`.
  - **§4.1 rule 4 is tested**: an in-memory bundle of `webview/index.tsx` has no `@dbml/parse` input and zero parser markers (`cli.noVscode.test.ts`, about 0.4 s; checked to fail on a planted import). **Measured sizes** (minified esbuild bundles of this branch against the merge base with `origin/main`, b73f2e5, both on this branch's `node_modules`): the webview grows by 1,868 bytes (640,079 → 641,947; within §7.6's 5 KB) and the CLI by 704,485 bytes (525,455 → 1,229,940; the bundled parser and core's DBML readers, which the CLI did not carry before). The PR body repeats them.
  - **D10: the library asks the classifier.** `listTableFiles`, `findTableFile` and `listRelationshipsFiles` classify each listed file with `classifySemanticFile` (`tables/` read as the library, which it is whenever they list it) instead of their own extension and reserved-name checks. Differences, all outside what 1.x or 2.0 writes: a dot-file (`.x.yml`) is no longer a table, and a relationships file needs the exact `.dbml` extension, as the watchers already required. `readSubjectAreaRelationships` skips a DBML diagram by `summary.storage` instead of by its JSON parse failing. Tests in `logicalModelService.dbml.test.ts` and `moveRelationshipsToLibrary.test.ts`; the YAML library and relationship suites are unchanged.
  - **Wording.** "Table … not found in your dbt .yml files, the manifest or the table library" (adding a table found nowhere); the provider's `libraryRelativePath` fallback names `pathForNewTable` (`tables/<name>.dbml` in a DBML project); Organise's preview ("Staying at the top of the Table Library"), Move Relationships' "no readable file in the Table Library" lines, `ModelLibraryTreeProvider`'s header and the core README's `SubjectAreaFileError` row (`'invalid-dbml'`). Core's `describeTableLoadError` says "table file could not be read" for the `read` kind (the S1 note left this to S4; core changelog line). The other `logical-models/` and YAML strings left in `src/`, `webview/` and `packages/*/src` are about YAML/JSON projects (the naming migration, the YAML table reader, `LEGACY.md`) or internal fallbacks the hosts never reach.
  - **D25 in `doctor`: `foreignMetadata`.** A `Metadata Table t` / `Metadata Column t.c` block in a diagram or a relationships file is one warning at the block's line, naming the target table (and column) and its table file, with the fix (move the properties inline into the table file); for a diagram it replaces the reader's `declaredInDiagram` note for that block. Core's `outlineDbmlFile` gains the optional `metadata` targets (additive). The harness's "Check your work" list and the setup skill's troubleshooting name it (fixture copy regenerated), as do §7.1, `docs/dev/onboarding-and-cli.md`, `docs/dev/dbml.md` and both changelogs. The writer still receives no `foreignMetadata` (S5 note): a canvas edit of such a property is written inline while the block keeps winning for other tools, which the warning now tells the user. This replaces the S8 note's "not reported yet".
  - **Spec body**: D23, §4.1 rule 4, §5.3, §5.7 (Rename Subject Area, Organise, Give Duplicate, Move Relationships and the command refusal modal), §6.1 (the diagram-member-with-no-table-file refusal, S7), §7.1 (`orphanedRef` / `danglingRef` keep the parser's binding error beside them, S8 review; `foreignMetadata`; `structure:metadataTarget`) and §7.3 now describe what ships.
  - **Found, not fixed here:** Organise Table Library (and any library move or rename) does not edit a relationships file that does not parse, by design ("never rewrites a file it cannot read"), but neither does it refuse: a moved table's `use` line in such a file is left pointing at the old path. The file was already broken (doctor reports it as an error), but the move makes the fix larger. A follow-up should refuse the move, naming the file, when an unreadable relationships file names the table.
- 2026-10-28 (closing review): two reviewers of the closing pass; five MINOR findings, each fixed.
  - **`foreignMetadata` skips a block on a Table the same file declares** (a single-file DBML in a layer folder, already `declaresOwnTables`): core's `outlineDbmlFile` gains the optional `tables` (the last name part of each Table the file declares; additive), and such a block's reader note is not repeated either. A target with no table file reads "Add the table, or remove the block" (the old "its table file" wording stays only when the library itself cannot be read). A YAML target's fix says to set the values in its `.yml` (or convert first); the harness's "Check your work" line and the setup skill's troubleshooting now say to do what the message says (fixture copy updated; `HARNESS_VERSION` unchanged, still unreleased). Tests in `cli.doctor.test.ts` and `dbmlOutline.test.ts`.
  - **Rename Subject Area (JSON and DBML) issues the watcher's side effects itself** (`afterSubjectAreaRename` in `extension.ts`): its own writes are skipped by the watcher, so it now refreshes the Table Library, the open canvases' file presence and the context keys, and drops its `subjectAreasCreatedHere` mark (also on a failed apply), which nothing would otherwise consume. Test in `extension.activate.test.ts` (checked to fail without the fix).
  - **§4.5.x "Other files"** and the §9.3 Metadata line now say the cross-file refusal is not computed in 2.0 (the S5 note): the edit is written inline and `doctor`'s `foreignMetadata` is the only signal.
  - **CHANGELOG**: Fixed lines for the D23 paths (Give Duplicate Its Own Name, Rename Subject Area, Delete Table File put back a partial apply; Give Duplicate refuses a diagram with unsaved edits; Rename no longer shows the "Subject area file deleted" toast), the `foreignMetadata` wording and the Table Library refresh after a rename.
- 2026-10-28 (after pre-release 1.9.0 feedback): Liam tried 1.9.0 on a real project (100+ files) and asked for two changes to Convert Project to DBML.
  - **The offer is a dialog the user must answer** (§6.4): `showInformationMessage(title, { modal: true, detail }, 'Convert…', "Don't Ask Again")`; VS Code adds Cancel, and Cancel, Escape or closing it is Not now (`convertToDbmlNotNow`). Once a session, the same eligibility and the same yaml / mixed wording.
  - **The plan is a scrollable list** (§6.2 steps 3 and 6): the modal's detail could not scroll and was unreadable for a real project. The **Convert to DBML** panel (`src/providers/ConvertToDbmlPanel.ts`, pure half `src/services/dbmlConversionReview.ts`) shows a header, counts and collapsible sections with sticky Convert / Cancel; Convert runs the existing apply path unchanged (same re-plan check, one `applyFileWrites`, same undo, toasts and telemetry), is disabled after its first click, and the panel closes before Convert opens the editor Undo works from. One panel at a time: running the command again reveals it with a fresh plan, and the earlier run ends uncounted.
  - **Refusals go in the same panel**, each naming its file and line with **Open** (an index into the host's list, never a path from the webview; the file must exist under the semantic dir) and **Check Again**, which plans again in the same panel; notes stay below. The refusals are plain strings, so `locateDbmlRefusal` reads the first existing file and the line they name; `refusalLocation` is for `RefusedWrite` errors and does not apply. The plan's v4 diagrams are listed there too.
  - The panel's messages are its own validated union (`isConvertPanelToHost`), not part of the canvas protocol, so `src/types/messages.ts` is unchanged. `erd-studio doctor`'s text preview (`describeDbmlConversion`) is unchanged.
- 2026-10-28 (review of the Convert panel): one MAJOR and five MINOR findings, each fixed.
  - **Convert can no longer run twice**: running the command again while a conversion applied reused the panel with a fresh Convert button, both runs applied the plan, and the first run's reconcile undid the second's conversion. A module-level in-flight flag is set from the Convert click until that run returns; a run started meanwhile reveals the panel, shows "a conversion is already running" and returns. Test gates `applyEdit` (checked to fail without the flag).
  - **An unsaved fix**: Check Again plans from disk, so a problem whose file has unsaved edits is tagged "unsaved edits: save, then Check Again", and the intro says "Fix these and save".
  - **Self-check refusals** (`DBML_SELF_CHECK_REFUSAL_END`, `isDbmlSelfCheckRefusal`) get their own heading and intro ("a problem in ERD Studio, not in your files") and a **Send Feedback** button (`erdStudio.reportBug` with `feedbackPrefill` of the refusals), instead of "Fix these".
  - **The v4 row** names Migrate Subject Areas to the Central Table Library and, when that already ran this run, says the diagram is still v4 after it; the page no longer claims every v4 subject area was converted.
  - **Moved relationships** list each diagram as the `.dbml` it becomes, project-relative, in the monospace path style.
- 2026-10-28 (Convert, smoother and deterministic; Liam after pre-release 1.9.0 on a real project: "make the migration deterministic but much smoother; handle errors more gracefully"). On his project (`.erd-studio` v5, ~70 YAML tables, layers gold/silver) Convert refused on a YAML file with a duplicate key, then on 14 members of `gold/commercial.json` that exist only as dbt models. His decisions: (A) a member with no table file stays as missing, drawn as before, recorded in the DBML diagram; (B) a file with a real problem stays untouched as YAML, the rest converts, Convert again finishes; (C) lossless fixes are applied and listed, nothing ambiguous is guessed.
  - **D26 (`erd_unlinked_tables`) and D27 (pending lines)** are new; §2.5's key table, §6.1 (the refusal table, which classifies every former refusal, and the dangling rule), §6.2 (panel sections), §6.4 (no offer for a plan that writes nothing), §6.5 and §7.1 (`unlinkedTable`, `pendingRelationship`) say so. Core: `parseSubjectAreaDbml` reads the key (members after the `use` members, `unlinked`) and the diagram's pending lines (`logical.relationships`, `pending`); `readRelationshipsDbml` returns `pending`; `attachRelationships` attaches them; the writers keep both in sync (`renderNewSubjectAreaDbml`'s `unlinked` / `pendingRefs`, `editRelationshipsDbml`'s `writePending`, `pendingLineCuts`). All additive.
  - **The planner** leaves instead of refusing, re-plans until it settles, sorts `leftAsIs`, and keeps the self-check: two compiles and two loads per diagram through `normaliseForStorageEquivalence`, plus two Convert-only rules of its own, each documented in the code: the members with no table file are compared after the others (their order on read, D26; the same tables in the same places), a table read once from identical duplicate keys has no duplicate-key warning, and the relationships to or from a missing table's placeholder (which the comparator's `convertDangling` row drops on both sides) are compared on their own (`danglingDifference`). JSON diagrams left as JSON are compared too (the library changed under them).
  - **A case-different member keeps its position keys.** Liam's (C) said "positions key too", but core's loader (and the canvas) place a table by the key in its own spelling, never the listed one: renaming `Dim` → `dim` would move a table the canvas auto-placed, so the self-check refuses it. The member is respelled; the keys are kept as written (the old one stays a stray, as before).
  - **Add from dbt** offers a member the diagram already lists when it has no table file, makes its file and leaves it listed once (JSON and DBML diagrams); the library plan's new `createdTables` reaches the settle pass, so every DBML diagram that lists the table moves it to a `use` line, and the relationships writer turns a pending line naming it live in the same edit. A diagram's own pending line (its FK table had no file) stays until Convert moves it to the library; doctor says so.
  - **The panel** gains a summary line, the three sections and **Check Again** beside Convert when files are left; the command plans again on it. The command's success toast says how many files stay as they are.
  - **Verified** on a copy of Liam's project (`/tmp`, never his repo): 71 tables and 4 diagrams convert, 15 members kept missing (14 in `gold/commercial.dbml`, 1 in `gold/hse.dbml`), 35 relationships pending (26 of them `commercial.json`'s own, owned by its missing members), the self-check passes, the plan is identical twice, and it plans in about 1 s. The duplicate-key file of the 1.9.0 run was no longer in his checkout.
  - **Not done:** a diagram's own pending line is not moved to the library by a canvas edit when its FK table gains a file (Convert does it; `doctor` asks for it). Positions of a case-different member are not renamed (above). New Table on the canvas still refuses a name the diagram already lists; Add from dbt is the route.
- 2026-10-29 (pre-release feedback: moving a table was slow and reloaded the sidebar "over and over" on a ~1,100-table project; Lane A step 2):
  - **A layout-only edit** (positions and sticky-note boxes only) no longer goes through `applyStorageEdit`: `applyLayoutOnlyEdit` writes the `.dbdiagram` alone, with no library plan, attachment, settle pass or diagram render, and `onDidWriteSubjectArea` says `layoutOnly`, so the sidebar trees are not refreshed. Housekeeping a full edit does on any change (a member in `erd_unlinked_tables` whose table now has a file gains its `use` line) waits for the next non-layout edit or Convert.
  - **The §5.8 undo anchor stays, smaller.** VS Code's Undo on the canvas undoes the last edit of the canvas's own document, so an edit that writes only the layout must still touch the `.dbml`. It is now one character replaced by itself (`undoAnchor`), not a full-range replace of the whole diagram; `applyFileWrites` drops every other replace that changes nothing. Checked in a real VS Code 1.139.1 dev host (a throwaway `--extensionTestsPath` script, not committed, on a copy of `test/fixtures/dbml-native/` with this build): with the `sales.dbml` canvas active, an edit made of the one-character anchor plus a `.dbdiagram` change, saved, was rewound by VS Code's own `undo` command (what Cmd+Z runs), the layout was saved back to disk by the native-undo flush, no document was left dirty and no tab opened; the control (the same layout change without the anchor) was **not** rewound by `undo`, so the anchor is required. The flush saved the layout although it was not in the panel's `editedTablePaths` (the edit came from the script), which is the closed-and-reopened case the `flushUndoRedo` change covers.
  - **Own writes are matched by content**, not by a 5 s window, and the editor announces its saves (`expectWrite`) so a watcher that fires mid-save waits; a busy host no longer turns our own save into an outside change. Queued drags fold into one edit (`queuePositions`), and the renderer keeps unchanged node and edge objects (`reuseUnchanged`).
  - **Measured** (synthetic 1,100 tables, 500-table diagram, host benchmark through the vscode mock): a move went from ~30–40 ms handler + ~40 ms Table Library re-render (after step 1; ~10.5 s before it) to 8–16 ms handler and no tree render for DBML, 2–4 ms for YAML; a 12 s-late watcher callback reports 0 outside changes; 5 queued drags write once.
- 2026-10-29 (pre-release feedback: "Canvas disconnected" on almost every open, then the diagram after ~10 s; Lane A step 3):
  - **`ready` is answered at once.** The host posts `loading` (then `loading { tables }`, counted from the diagram's own text) and yields a turn of the event loop before it reads, so the message leaves before the read blocks; the webview waits `LOADING_STALL_MS` (2 min) instead of 5 s once it has heard `loading`.
  - **§5.1's attach is scoped on open.** `TableLibraryService.readingTables(members, fn)` gives each member the list `attachRelationships` would give it over the whole library, from the Refs that name a member or a member's DBML alias (`memberAttachment`): a table's list depends only on those Refs (a link stored twice is the same pair of tables; a composite is one Ref; `libraryCopyRank`'s index keeps its order on a subsequence). Ends are resolved as `dbmlTableLookup` would by name; a library with YAML, a dangling end, an alias end or an unreadable file falls back to the whole-library attach. A valid whole-library memo is used as it is.
  - **The diagram is compiled once per open.** Diagram compiles have their own cache in core (`compileOne(…, { diagram: true })`), and the host keeps the last few readings by layer, stem, text and layout (`dbmlDiagramReadings.ts`), shared by the read, the embedded-tables check, the telemetry survey and the edit pipeline.
  - **The Add Existing Table rows** come from the caches; with more than `EXISTING_TABLES_READ_AT_MOST` (100) unread files they go out by name with `detailsPending`, and the dialog asks (`requestExistingTables` → `existingTables`). The telemetry survey runs 3 s later, only with telemetry on. `LibraryWarmUp` reads the library in 12 ms slices after activation and steps aside for any canvas message.
  - **Measured** (synthetic, fresh copies, `open-bench` through the vscode mock): 1,100 DBML tables, 500-table diagram: first open 1.18 s → 0.77 s (0.48 s in the step-2 host benchmark), again 97 → 33 ms, after the background read 30 ms; the first message leaves after 3–4 ms instead of with the payload. YAML 1,100: 0.54 s → 0.24 s cold, 82 → 27 ms warm. The drawn payload is identical before and after for every size.
  - **Not done:** the two-step (skeleton first) load and parsing in a worker thread: with the above, a cold open of the 500-table diagram is well under the 1.5 s threshold that would justify them.
- 2026-10-29 (the speed-up measured end to end, and locked in):
  - **Measured** on fresh copies of the synthetic projects (100 / 500 / 1,100 tables, YAML and DBML), median of three, f9a5bee (the 1.9.2 pre-release) against this branch: the numbers are in `docs/dev/dbml.md` → "Performance on a large library". At 1,100 tables every target holds: both trees under 0.5 s, the 500-table diagram under 0.4 s cold and 0.05 s warm, a move under 10 ms with no tree refresh, and Convert's plan at 4.9 s (just under 5 s; what is left is @dbml/parse's own compile of each file and diagram).
  - **`doctor` compiles file by file too.** `collectDbmlProblems` now uses `compileDbmlFilesSeparately`, as Convert's self-check does, and reports the parser's diagnostics in the project's file order (the separate compile keys its result in another order). `test/unit/cli.doctor.fileCompile.test.ts` checks the report is identical to the whole-project compile's on a project broken across files. `doctor` at 1,100 DBML tables: 54.6 s (f9a5bee) → 11.1 s (before this change) → 4.6 s. At 100 tables the file-by-file compile costs about 0.1 s more than one whole-project compile (0.65 → 0.76 s; 1.5 s at f9a5bee), which was left as is: one code path, exercised by every doctor test.
  - **Locked in by counting work:** `test/unit/largeLibraryScaling.test.ts` generates a 1,100-table library and bounds the directory listings, table-file reads and DBML compiles of lookups, both tree renders, a cold and a warm open and a move. With the index's validity check disabled, 7 of its 8 tests fail; with the layout-only path disabled, 2 fail.
- 2026-10-29 (the layer-first tree, decisions D28–D33):
  - **Why.** Pre-release testers (a user first) work within one layer at a time, and the 1.9 tree mixed tables and diagrams (`gold/` meant two things) and kept positions in a vendor format (`.dbdiagram`). Liam settled the tree on 2026-10-29: layer first, `Table <schema>.<name>`, positions in the diagram's `Project`, two-step Ref placement, exact imports, no read path for 1.9.
  - **Probes behind it** (9.1.1, 10.3.1, 11.0.0): a `Project` anywhere in the file reads the same; `erd_layout` read from the AST decodes `\'` and `\\` (rawDb keeps the last key, so the first is taken from the AST); conflict markers inside a triple-quoted string compile; a non-string `erd_layout` fails the diagram; a line ending in `\` inside the string joins the next; a `Table` header spelled differently from a `use` specifier fails with `[4000]`; a stale `use` line breaks every importing diagram (`[4001]` / `[4000]`).
  - **2026-10-30 additions:** reserved layer names are `tables`, `templates` and `logical-models` only (`relationships` and `diagrams` are valid layers, the grammar being by depth); layer folders stay lower-case ids with a `label`; canvas dbt adds use dbt's configured schema, never the built one; the `Project` is written last; a pending relationship keeps its relationships file imported on every diagram that draws both ends, so Convert, the editor and `doctor` agree.
  - **Not in this build:** moving a diagram between layers has a tested planner but no command; the Confluence app must find diagrams at `*/diagrams/*.dbml` (a follow-up in the private repo); a stable 1.7.x guard that recognises the 2.0 tree is Liam's call.
- 2026-11-28 (sample rows, D37; one branch, `feat/dbml-sample-data`, in four stages: the old shape pinned, the writer and the leak, showing the rows, Import and the rich export). Every owner decision took its recommended default: a broken block loads its table without rows; rows only when a caller asks; a block with no list gets one on an add or reorder; a drop cuts the column from the list and every row, `null` fills a one-value row left empty, and a drop that would start a later row with a sign is refused; 100 rows in core and 10 in the panel; Format Document unchanged; a top-level `Records` stays refused; the Import draft shows the rows; a reused library table's rows are not imported; the rich export carries rows; a transposed grid on the logical stage only; no telemetry field; an enum value becomes its last segment as text.
  - **Old shape first.** `packages/core/test/fixtures/dbml/sample-rows-2.0/` (a valid block, and a stale list as 2.0.10 left it) was pinned with the unchanged code; its stale table is in `UNCLEAN_TWINS`. Its display golden then changed on purpose with the broken-block load (the placeholder became the table without rows). The new `sample-rows/` fixture (list, no list, one name, `records ()`, empty fields in later rows, an enum value, a negative non-lead value) has `.display.json` (rows off), `.rows.display.json` (rows on), `.dbml`, `.mmd` and `.rich.dbml` goldens and joins `CLEAN_TWINS`. No other golden changed.
  - **Where the code went, against the plan.** The sanitiser is its own module, `dbml/diagnosticText.ts` (`dbmlMessageSanitiser`, `parserStoppedMessage`, `messageSourceOf`); `renderRecordsBlock`, `sampleCellAsText` and `sampleRowsWriteOrder` are in the parser-free `sampleRows.ts` on the main entry (the rich export may not reach `dbml/`); `readRecordsBlocks` and the splices stay in `dbml/records.ts`. `DbmlImportPlan.sampleData` is keyed by the plan's new `SemanticTable`s, not by planned name, and the draft attaches rows to the drawn tables after `toDisplaySubjectArea` (a reused table stays rowless). The writer's splices are built from the AST it already has; the safety net refuses a new problem only when it is an error or lies inside a block (every table-file problem is a warning, so "errors only" would never fire, and a Move that keeps an old `schema:` setting must not be refused); the cut guard skips block comments. The broken-block path blanks every nested block once it engages and reports a block only where an error lies; when the second compile fails, the reader takes the path it took before. Readers quote nodes through `messageSourceOf`, which closed a second leak: a `records` block nested in a `Ref` reached the `refInTableFile` and `unreadableRef` messages. `getWarnings`, `validatePrimaryKey` and `validateUnique` joined the forbidden parser APIs of the boundary test.
  - **Behaviour worth knowing.** A rename that also moves a column is read as a drop plus an add, as for Refs, so its values are cut. A row the user wrote starting with a sign (row 2 or later) is shown and kept, and the table stays editable, though DBML 9 and 10 reject the file; ERD Studio never creates one. The rich export puts the block after the Table's `Note`, as its last element; its data-lint allowance (`dataLints: 'records'`, only in `test/unit/dbmlRoundTrip.test.ts`) counts every line from the keyword to the `}`. The codec laws' Law 5 ignores warnings on a block's lines (9.1.1 raises data lints on the user's rows; the writer never changes a value). A table that now loads without its rows is no longer counted as an unreadable file in telemetry (`modelFileParse`, `modelFileDbmlBinding`); no key changed. On a valid table the rows cost about 1% of a read, and `doctor` takes the same time with them on and off.
  - **Not done:** a `'''` value holding both a raw CRLF and an escaped `\r\n` reads both as LF; `readRelationships.ts` still builds its own "The DBML parser stopped: …" rather than `parserStoppedMessage` (only a parser that throws reaches it; a one-line change); the generated round trip (`test/unit/generated/dbmlRoundTrip.ts`) exports without rows (the hand-written round trip carries them); the downstream reader keeps rows off until it opts in, which needs its own cache-key bump.
