# Verify and fix

Stage 5 compares the logical model you wrote with the physical dbt project and fixes the logical
side until they match. The comparison is the **same code** as the canvas's **Compare with dbt**
(on the Logical tab it compares against Physical), so a clean result here means a clean result
on the canvas.

## Contents
1. Reading `diff --json`
2. Fix kinds → exact edits
3. Who decides: the fix rules
4. The loop
5. Adding dbt relationship tests
6. Fallback A — the canvas writes a sync plan
7. Fallback B — manual comparison

---

## 1. Reading `diff --json`

```
~/.erd-studio-cli/bin/erd-studio diff --domain .erd-studio/<layer>/diagrams/<domain>.dbml --json --semantic-dir .erd-studio
```

In a `yaml` project the diagram is the `.json` file. Exit code 0 means clean, 1 means differences were found (not a failure), 3 means the domain
file or project could not be read (the JSON `error` says why).

Top level:

| Field | Meaning |
|---|---|
| `inputs.manifest`, `inputs.catalog` | `ok` / `missing` / `stale` / `unreadable` — how much dbt information the comparison had. A missing catalog means fewer types to compare, not a broken result |
| `clean` | Every domain checked has zero blocking differences |
| `domains[]` | One entry per domain checked |

Per domain (`domains[i]`):

| Field | Meaning |
|---|---|
| `file`, `domain`, `layer` | Which diagram this is |
| `error` | Set when this one domain could not be checked; explain it and move on. Code `merge-conflict`: the diagram file holds git conflict markers — follow troubleshooting.md → "Merge conflicts" |
| `needsMigration` | The domain uses the older (v4) format. There are no fixes; suggest **ERD Studio: Migrate Subject Areas to the Central Table Library** from the Command Palette, then re-run |
| `clean` | No blocking differences in this domain |
| `counts.blocking` / `counts.advisory` | How many differences of each kind |
| `counts.matchedModels` / `matchedColumns` / `matchedRelationships` | What matched — use these in the success line |
| `phantoms[]` | Models in the diagram that dbt does not have: `reason` is `absent` (not in the project at all) or `disabled` (dbt has it switched off). They are left out of the comparison |
| `missingModelFiles[]` | Names in `logical.models` with no model file (at the top of `logical-models/` or in any folder) |
| `unreadableModelFiles[]` | Model files that exist but are not valid YAML: `name`, `file`, `line`, `code` (e.g. `BLOCK_AS_IMPLICIT_KEY`), `kind`, `message`. ERD Studio sees these models as empty, so each gets one `fix-model-yaml` fix instead of its column fixes. `mergeConflict: true` means the file holds git conflict markers (`line` is the first `<<<<<<<`) |
| `fixes[]` | What to change, already sorted: blocking first, then by model and column |
| `report` | The raw comparison — you rarely need it |
| `plan` | The same content as a canvas sync plan, with dbt as the source of truth everywhere |

Each fix:

| Field | Meaning |
|---|---|
| `severity` | `blocking` — must be fixed or explained for a clean result. `advisory` — dbt has no type for this column yet; not drift you can fix in ERD Studio |
| `kind` | What to do (section 2) |
| `model`, `column` | Where |
| `file` | The file to edit, relative to the project folder: the model's yml under `logical-models/` (its real folder, when the library is grouped by layer) or the domain JSON. For a relationship it is wherever that relationship is defined — the yml of the model holding the foreign key when it is stored in the model library |
| `from`, `to` | Current logical value and the dbt value, for types and cardinalities. **Write `to`** |
| `relationship` | The connection, for relationship fixes — the entry exactly as it belongs in `file` (in a yml, always on its many side, never `one-to-many`) |
| `movesFrom` | `set-cardinality` only: the file the relationship is stored in now, when the fix moves it to `file` |
| `explain` | One plain-English sentence — use it when describing the fix to the user |

## 2. Fix kinds → exact edits

| kind | Edit |
|---|---|
| `fix-model-yaml` | **Fix these first.** The file at `file` does not parse (`line` says where). Almost always an unquoted value: wrap it in double quotes (see the quoting rule in building-the-model.md). A tab → spaces; a key written twice → delete the copy you don't want (the entry has `readable: true` and `key`: the model still loads with the last copy, but ERD Studio won't change the file until one copy is gone); `---` or a code fence → remove it. Re-run the diff before any other fix — until the file parses, every other difference for that model is noise. **Except when the file's `unreadableModelFiles` entry has `mergeConflict: true`:** git left two versions in the file, and that is not a YAML slip — do not edit it; ask the user, as troubleshooting.md → "Merge conflicts" says |
| `add-column` | Append `{ name, dataType, description }` to `columns` in `logical-models/<model>.yml`. `dataType` is `to` (the dbt type), in double quotes; if that is empty, use the SQL cast or `STRING` and add it to "types to confirm". Description: the inventory's text copied verbatim **inside double quotes** (escape any inner `"` as `\"`), or a draft ending in "(draft)" |
| `remove-column` | Delete the column from the yml, **and** delete every relationship that names it: in the domain JSON (`fromModel`/`fromColumn` or `toModel`/`toColumn`), in this model's own `relationships:` (`fromColumn`), and in any other model yml's `relationships:` that points at it (`toModel`/`toColumn`) |
| `set-type` | Set the column's `dataType` to `to` |
| `add-relationship` | Add `relationship` (with its `cardinality`) where the project keeps relationships — the `fromModel`'s yml `relationships:` (without `fromModel`) or `logical.relationships` in the domain JSON, by the `/erd-studio` skill's "Where relationships live" — then set `isForeignKey: true` on the `fromColumn` in that yml if it is not already. `relationship` is already on its many side; if you ever see a `one-to-many`, swap the ends and write `many-to-one` in the other model's yml |
| `remove-relationship` | Remove the entry `relationship` names from `file` — a model yml's `relationships:` or `logical.relationships` — and any other copy of the same two columns (either way round) in the other model's yml. A relationship in a yml is shared by every diagram holding both models, so say so. This is always a question first — see section 3 |
| `set-cardinality` | Write `relationship` (its `cardinality` is the one to store) in `file`, replacing the entry for the same two columns there. When `movesFrom` is set, take the entry for those two columns out of that file too — the fix moves it to the model on its many side. A yml change shows in every diagram holding both models |
| `resolve-phantom` | Always a question: rename it in `logical.models` (and its relationships — in the domain JSON and in any model yml's `relationships:` whose `toModel` names it) to the real dbt model name, or remove it from this domain. **Never** delete its `logical-models/*.yml` — other domains may use it |
| `fix-dbml-file` | **Fix these first**, like `fix-model-yaml`: the `.dbml` table file at `file` does not read (`line` says where). Usually an unquoted text value: quote it (`grain: 'One row per order line'`). An unquoted `true` or number (`natural_key: true`) is only an `unquotedValue` warning, but quote it too (`natural_key: 'true'`): other DBML tools reject it. doctor's `dbmlProblems` gives each problem with its line, and the exact line to write where one is missing or wrong. A merge conflict is the user's (troubleshooting.md → "Merge conflicts") |

**In a DBML project** (`file` ends in `.dbml`; the fix ids are the same). Edit in place, quote every custom value, and keep every other line:

| kind | Edit (DBML) |
|---|---|
| `add-column` | Add a column line to the Table block in `file`, after the last column (before any `indexes` block): `name TYPE [note: '…']`, the type double-quoted when it is not a plain identifier (`"DECIMAL(18,2)"`) |
| `remove-column` | Delete the column's line from `file`, **and** every Ref in a relationships file (`<layer>/relationships/`) that names it |
| `set-type` | Change the column's type to `to` |
| `add-relationship` | Add one Ref line to `file` (the relationships file a new Ref of the foreign-key table goes in), each end spelled as its table declares itself (`gold.fct_order.customer_id`): `Ref: from_table.from_col >? to_table.to_col` for `many-to-one`, `Ref: to_table.to_col ?- from_table.from_col` for `one-to-one` (key end first), `<>?` for `many-to-many`; a composite as `from_table.(a, b) >? to_table.(x, y)`. Add a `use { table s.x } from '…'` line there for each table it names that the file does not import, `foreign_key: 'true'` on the foreign-key column in its table file, and a `use * from '…'` line for `file` in every diagram that shows both tables and lacks it |
| `import-relationships-file` | The Ref is already in `storedIn`; the diagram `file` just does not import that file. Add the line `useLine` (`use * from '…'`) to `file`, beside its other `use *` lines. **Never** add the Ref again: a second copy is a duplicate that breaks every diagram importing the file |
| `remove-relationship` | Delete the Ref line `relationship` names from `file`, the relationships file that holds it (either way round). It is shared by every diagram holding both tables, so say so — always a question first (section 3) |
| `set-cardinality` | Rewrite that Ref's operator for the new cardinality in place in `file`, the file that holds it (a DBML fix has no `movesFrom`; a turn-round is written from the other end in the same file) |
| `resolve-phantom` | The same question; renaming means rewriting its `use` line in the diagram (and its Refs). **Never** delete its table file |

For `missingModelFiles`: if the model exists in dbt, write its table file (`.dbml`, or `.yml` in a
YAML project) from `inventory --models <name>` (building-the-model.md). If it does not, treat it
like a phantom and ask.

Edit the files with Edit, keeping everything else in the file untouched — comments, key
order, other columns, and especially the positions (a DBML diagram's `erd_layout`, or `viewConfig.positions`).

## 3. Who decides: the fix rules

Physical (the dbt project) is the source of truth by default, but *how* you apply that depends on
who owns the model.

**Models created this session** (in your "created this session" list): apply blocking fixes
without asking — you just wrote them from dbt, so a difference is your mistake or a detail the
inventory could not show. Batch all edits to one file into one Edit where you can.

Exception — **a relationship only logical has** (`remove-relationship`) between models you
created: ask, because the link may be real and simply untested in dbt:

> "dbt doesn't test the link from `fct_order.customer_id` to `dim_customer` yet. I can add a
> `relationships` test to your dbt yml so it shows up in both views (recommended), or drop it
> from the diagram. Which would you like?"

**Models that existed before this session:** they may be someone's deliberate design. Do not
change them silently. Group every blocking fix for them into one plain-English summary and ask
once:

> "Your existing `dim_customer` design differs from dbt in 3 places: it has a `loyalty_tier`
> column dbt doesn't, and `email` is `TEXT` in the design but `VARCHAR(255)` in dbt, and … Match
> dbt (recommended), or keep your design as it is?"

If a pre-existing model appears in other domains, say so — its file is shared, so the change
shows everywhere. If they keep their design, stop fixing those items and list them as "kept by
choice" at the end; they do not count against you.

**Intentional differences — the Target-design backlog.** Before applying or recommending any
fix, read the "Target-design backlog" section of `.erd-studio/modelling-approach.md`, if there is
one. Differences listed there are intentional: report them as backlog items, recommend **keep**,
and never apply the matching fix — whether the
model was created this session or existed before, and whether the difference is a column, a
relationship or a phantom. They count as "kept by choice", not against a clean result.

**Merge conflicts** are always the user's: a `fix-model-yaml` whose file's entry in
`unreadableModelFiles` has `mergeConflict: true`, or a `merge-conflict` error, means git left two
versions of the file. Show the file and line, ask which
side to keep, and never pick one or run a git command yourself (troubleshooting.md → "Merge
conflicts").

**`fix-fields-file`** is a doctor step, not a diff fix: `.erd-studio/fields.yml` has an error.
Fix the line doctor's `erd.fields` names before writing tables (troubleshooting.md →
"`fix-fields-file`"); the diff never compares fields.

**Advisory fixes** are never applied. List them once at the end: "dbt doesn't know these column
types yet. Generating the catalog (Stage 2) will fill them in."

## 4. The loop

1. Run the diff.
2. Fix every `fix-model-yaml` first, then run the diff again — the other fixes for that model
   only mean something once its file parses. One whose `unreadableModelFiles` entry has
   `mergeConflict: true` is a question for the user, not a fix (section 3): settle it with them
   first, then run the diff again.
3. Apply or ask about the fixes, following section 3.
4. Run the diff again.
5. Repeat — **at most 3 rounds.** Each round should shrink the list; if it does not, something
   is off that edits will not solve (a stale manifest, a model dbt disables, a case the rules do
   not cover). Stop, list what remains using each fix's `explain`, and suggest opening the domain
   and choosing **Compare with dbt** in the canvas toolbar's **dbt** menu to look at it together.

Success line, from `counts`:

> ✓ Logical and physical match (5 models, 41 columns, 4 relationships)

Be honest about what was compared. A model whose only evidence is its SQL file has no columns
in dbt, and the comparison skips its columns — so if any chosen model had `columnCount` 0, add:
"2 models have no column information in dbt yet, so there was nothing to compare for them."
Never say "everything matches" over empty models.

## 5. Adding dbt relationship tests

Only with the user's yes — this is the one place the walkthrough edits dbt files. It is worth
offering because a connection dbt tests appears in **both** views, and dbt then checks it on
every run.

Add the test to the model's schema yml — the inventory's `ymlFile` for the from-model. If the
model has no yml, create one next to its SQL file (`models/marts/fct_order.yml`) with
`version: 2` and a `models:` list. Match the file's existing style: `data_tests:` or `tests:`,
and the `arguments:` nesting if the file already uses it. Use `arguments:` for dbt 1.10+ and
Fusion:

```yaml
models:
  - name: fct_order
    columns:
      - name: customer_id
        data_tests:
          - relationships:
              arguments:
                to: ref('dim_customer')
                field: customer_id
              config:
                severity: warn
```

Older style (dbt before 1.10):

```yaml
      - name: customer_id
        tests:
          - relationships:
              to: ref('dim_customer')
              field: customer_id
              config:
                severity: warn
```

Explain `severity: warn` in one line: "I've set these to warn rather than fail, so if the data
has a few orphan rows today your dbt runs keep working — you can make them strict later."

Cardinality comes from `unique` tests: without a `unique` test on `dim_customer.customer_id`, dbt
sees the link as many-to-many. If the target column has no `unique` test, offer to add `unique`
and `not_null` (also `severity: warn`) in the same change.

Afterwards run `dbt parse` if dbt is available (ERD Studio also reads the yml directly, so the
link appears even without dbt), then run the diff again.

## 6. Fallback A — the canvas writes a sync plan

Use this when the helper cannot run. Ask the user to:

> 1. Open the domain from the ERD Studio sidebar.
> 2. On the **Logical** tab, choose **Compare with dbt** in the toolbar's **dbt** menu.
> 3. In the comparison panel that opens, click **⊕ Sync**.
> 4. In the window that opens, click **Keep all** in the **Physical** column for each model, and
>    pick the Physical side for any row still waiting (relationships have their own rows). Then
>    click **Apply Changes** at the bottom.
> 5. Come back here and tell me when it's done. (If VS Code offers **Execute with Claude**, you
>    can skip that — I'll take it from here.)

That writes `.erd-studio/.sync-plan.json`. Read it. Its `columns[]`, `relationships[]` and
`models[]` entries carry an `action` and, for types, `resolvedDataType` — always write
`resolvedDataType`, never `sourceDataType`/`targetDataType`. The logical-side actions map to the
edits above:

| Sync-plan action | Same as |
|---|---|
| `add-column-to-logical` | `add-column` |
| `remove-column-from-logical` | `remove-column` |
| `update-type-in-logical` | `set-type` (write `resolvedDataType`) |
| `add-relationship-to-logical` | `add-relationship` |
| `remove-relationship-from-logical` | `remove-relationship` (ask first, section 3) |
| `update-cardinality-in-logical` | `set-cardinality` (write `targetCardinality`) |
| `add-to-logical` / `remove-from-logical` | ask first — adding or removing a whole model from the domain |

Apply the same rules from section 3 about who decides. Delete `.erd-studio/.sync-plan.json` when
you are done, then ask the user to choose **Compare with dbt** again to confirm. Treat the canvas's result as the
check, up to the same 3 rounds.

## 7. Fallback B — manual comparison

Only when neither the helper nor the canvas is available. Tell the user plainly that this is
best-effort and less exact than ERD Studio's own check.

For each model: read its dbt schema yml (and the manifest's node, if `target/manifest.json`
exists), list its columns and `data_type:` values, and compare them with the logical yml by name,
ignoring case. Compare `relationships` tests between two models in the domain with the
relationships the domain draws: its own `logical.relationships` plus every model yml
`relationships:` entry whose two models are both in the domain. Fix the logical side as in section 2, and recommend opening the canvas
and choosing **Compare with dbt** as soon as they can.
