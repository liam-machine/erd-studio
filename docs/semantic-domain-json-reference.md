# File format reference

> On screen ERD Studio says **table**, **Table Library** and **diagram** (only the two commands for older projects say *subject area*). A **DBML project** (ERD Studio 2.0, the default for every new project) uses those words in its files too. A **YAML/JSON project** from before 2.0 keeps its own names (`logical-models/` or `tables/`, `logical.models` or `logical.tables`, `domain` or `subjectArea`); see [YAML/JSON projects](#yamljson-projects-schema-v4v6-still-read-and-edited) and the [glossary](glossary.md).

> Context document for AI agents writing ERD Studio files. **Run `erd-studio doctor --json` and read `erd.storage` first:** `dbml` (or no `.erd-studio` folder yet) means write DBML, as the next section says; `yaml` means follow [YAML/JSON projects](#yamljson-projects-schema-v4v6-still-read-and-edited); `mixed` means new tables and diagrams are DBML and an existing file keeps its format. Never convert a project by hand: **ERD Studio: Convert Project to DBML** does it in one undoable step. The authoritative, always-current copy of this guidance is the `SCHEMA_CONTENT` string in `src/services/harnessService.ts`, which **Set Up My AI Helper** installs (`SKILL.md`, `DBML.md` and `LEGACY.md`).

## DBML project (2.0, the default)

DBML is an open format, the schema language behind dbdiagram.io. ERD Studio stores a project as plain `.dbml` files that DBML parsers 9.1 and 11+ read as a multi-file project (10.x too, unless a folder in the project's path has a space; `doctor` warns `pathWithSpace`). The canvas edits these files in place: comments, formatting and every DBML setting ERD Studio does not use survive, and a save that changes nothing leaves a file byte for byte as it was. Each diagram keeps its table positions in its own file, as an `erd_layout` setting in its `Project`, which other DBML tools ignore.

### Layout

Every DBML file lives under a **layer folder** (one per id in `layers.json`), at one of three fixed depths:

```
.erd-studio/
├── README.md                          what the folders are (written once, never overwritten)
├── layers.json                        JSON, the same in both formats (see Layers File)
├── fields.yml                         optional: the fields this project records (see Field list)
├── templates/*.json                   JSON, optional table templates
├── modelling-approach.md              optional: the team's modelling rules, for AI assistants
├── silver/                            a layer folder
│   ├── tables/
│   │   └── calendar/                  a schema folder
│   │       └── dim_date.dbml          Table calendar.dim_date
│   ├── relationships/
│   │   └── calendar.dbml              Refs, split out by hand
│   └── diagrams/
│       └── staging.dbml               a diagram (no erd_layout yet: opening lays it out; the first move, add or remove of a table saves it)
└── gold/
    ├── tables/
    │   └── gold/
    │       ├── dim_customer.dbml
    │       ├── fct_order.dbml
    │       └── bridge_empty.dbml      a table with no columns yet (placeholder column)
    ├── relationships/
    │   ├── gold.dbml                  the layer's default relationships file
    │   └── customers.dbml             a hand-made split; ERD Studio never moves a Ref out of it
    └── diagrams/
        └── sales.dbml                 a diagram, its positions in its Project's erd_layout
```

| Path | Kind |
|---|---|
| `<layer>/tables/<schema>/<name>.dbml` | a table file |
| `<layer>/relationships/<file>.dbml` | a relationships file (flat: no subfolders) |
| `<layer>/diagrams/<name>.dbml` | a diagram |
| any other `.dbml` | not read; `doctor` warns (`dbmlOutsideKnownFolders`, with where it belongs) |
| a `.dbdiagram` | not read. At `<layer>/<name>.dbdiagram` it marks an ERD Studio 1.9 pre-release tree (`doctor`'s one error, `legacyDbmlTree`); anywhere else `doctor` warns (`unexpectedFileInDbmlFolder`) |

- **A layer folder** is a lower-case layer id (letters, digits, `-` and `_`, starting with a letter); its display name is the layer's `label` in `layers.json` (`{ "id": "silver", "label": "Silver" }`). A `Silver/` folder is not a layer: `doctor` says to rename it `silver/` and set the label. `tables`, `templates` and `logical-models` are never layers (Add Layer and Convert refuse them, in every project); `relationships` and `diagrams` may be. A layer folder holding tables or relationships that `layers.json` does not list is still read (`dbmlLayerNotConfigured`, a warning); a diagram opens only in a configured layer, and `doctor` reports a diagram folder in any other (`dbmlLayerNotConfigured` too).
- `tables`, `relationships`, `diagrams` and `.dbml` are spelled exactly, in lower case.
- **A table is its schema folder and its name**, compared case-insensitively: two schema folders may each hold a table of one name (`bronze/tables/bqs/addresse.dbml` and `bronze/tables/ccc/addresse.dbml` are two tables), but one schema folder and name in two layers, or in two folders that differ only in case, is a duplicate (`duplicateTableName`: the first is used; give the other its own name, with the warehouse name in `alias`, or move it to its own schema folder). See [Two tables of one name](#two-tables-of-one-name).
- **The schema folder** is the table's schema, written as its qualifier (`Table calendar.dim_date`). It is free: a source system, a domain, the warehouse schema. A table ERD Studio creates goes into the layer of the diagram it was added to, in the schema folder the New Table dialog's **Schema** field names (filled in with the schema most of that diagram's tables in the layer already use, else the layer's name), the schema folder of dbt's configured schema when it comes from a dbt model with one (`+schema` or `config(schema=…)`; never the built schema in `manifest.json`, which differs per target), the source's qualifier for Import DBML…, and otherwise a folder named after the layer. An existing schema folder of that layer that differs only in case is reused, spelling and all.
- **README.md** is written only when ERD Studio creates the folder (a new diagram, Set Up, Import from dbt, Import, Open Example) or by Convert, and never replaces one. It lists the project's layers in layers.json order, each with its label and folder (Convert, with no layers.json, names the usual ones instead); an older README without the list is still a README like any other.

A new project also needs `.erd-studio/layers.json` (see [Layers File](#layers-file-erd-studiolayersjson)).

### Table file (`<layer>/tables/<schema>/<name>.dbml`)

**Exactly one `Table`**, plus optional comments and `Enum` declarations (self-contained column types); the Table may end with one `records` block of sample rows ([below](#sample-rows-records)). Nothing else: no `use` line, no `Ref` line and no inline `[ref: …]` setting (relationships go in a relationships file), and no `Project`, `TableGroup`, top-level `Note`, `TablePartial`, top-level `Records` (sample rows go inside the Table) or `DiagramView`. A table with a `use`, `Ref` or `[ref: …]` still loads, with a warning that gives the exact line to move, but ERD Studio refuses to save it until that line is moved; any other extra construct makes the file unreadable.

```dbml
// Order lines from the shop. Hand-written comments like this one survive every save.
Table gold.fct_order [
  role: 'transaction-fact',
  grain: 'One row per order line',
  alias: 'orders',
  purpose: 'Revenue reporting by day, customer and region',
  decisions: 'Order lines, not orders: a refund cancels one line',
  measures: 'amount is additive',
  owner: 'sales-data',
  meta_json: '{"pii":false,"tags":["finance"]}'
] {
  Note: 'Order lines'

  order_line_id BIGINT          [pk, note: 'Line id from the shop']
  customer_key  INT             [foreign_key: 'true']
  amount        "DECIMAL(18,2)" [additive_type: 'additive', note: 'Line total']
  order_number  VARCHAR         [natural_key: 'true'] // the business key
  loaded_at     timestamp       [not null, default: `now()`] // DBML's own settings: kept as written, read into meta.dbml
}
```

A composite primary key is an `indexes` block, and a table with no columns yet holds ERD Studio's placeholder column (DBML needs at least one):

```dbml
Table gold.dim_customer [role: 'conformed-dim'] {
  customer_key        INT     [note: 'Surrogate key']
  valid_from          DATE    [scd_type: '2']
  customer_id         VARCHAR [natural_key: 'true']
  parent_customer_key INT     [foreign_key: 'true']
  segment             VARCHAR [scd_type: '1']
  indexes {
    (customer_key, valid_from) [pk]
  }
}
```

```dbml
Table gold.bridge_empty {
  _erd_no_columns unknown [
    erd_placeholder: 'true',
    note: 'ERD Studio: this table has no columns yet, and DBML needs one'
  ]
}
```

**Quote every custom value, even `'true'` and numbers** (`natural_key: 'true'`, `scd_type: '2'`). ERD Studio reads an unquoted `true` or `2` (DBML 11), but DBML 9 and 10 tools reject the whole file and every diagram that imports it, so `doctor` warns (`unquotedValue`) with the quoted line. An unquoted word or phrase (`role: fact`, `grain: one row`) is an error in every parser, ERD Studio's included: "Quote the value, as in grain: 'One row per order line'."

**Setting names** (each also accepted with an `erd_` prefix on read, which wins: a team whose DBML already uses a name for something else writes ERD Studio's as `erd_<name>`). Every **field** ([Field list](#field-list-erd-studiofieldsyml)), built-in or the team's own, is one quoted setting named after it, on the `Table` line or on the column: `<key>: '<value>'`.

| ERD Studio field | DBML |
|---|---|
| table name | the name in `Table <schema>.<name>`; the file stem equals it |
| `schema` | the qualifier in `Table <schema>.<name>`, spelled exactly as the schema folder (each part double-quoted when it is not a plain identifier: `Table "SAP FI".afih`) |
| description | the body's `Note: '…'` (or a header `note:` setting, edited where it is) |
| `modelRole` | `role: 'transaction-fact'` (values in [TableRole](#tablerole-enum)) |
| `grain` | `grain: '…'` |
| `alias` (warehouse table name) | `alias: 'orders'` (never DBML's own `as`, which ERD Studio reads but never writes) |
| a built-in text field (`rationale.<key>`) | its key: `purpose: '…'`, `decisions: '…'`, `open_questions: '…'`, `scd_strategy: '…'`, `measures: '…'`, … |
| a field of the team's own (`meta`) | its key, `owner: 'crm-team'`, for a text value under a lower-case key (letters, digits, `_`) that is not reserved and not a built-in's; `meta_<key>: '<text>'` for a text value under a reserved or built-in key (`meta_retention`, `meta_role`: kept apart from the built-in field of that name); everything else (numbers, true/false, lists, maps, any other key) in **one** `meta_json: '<JSON>'`, in the map's key order (`meta_json` stands where its first entry is, and a text value between two of its entries goes into it) |
| column name, type | `<name> <type>`; a type that is not a plain identifier is quoted (`"DECIMAL(18,2)"`) |
| primary key | `pk` on one column; two or more as `indexes { (a, b) [pk] }` |
| column description | `note: '…'` |
| foreign key flag | `foreign_key: 'true'` (stored as the flag says, never derived from Refs) |
| natural key | `natural_key: 'true'` |
| SCD type | `scd_type: '0'` / `'1'` / `'2'` |
| additive type | `additive_type: 'additive'` / `'semi-additive'` / `'non-additive'` |
| column fields (`business_rule`, the team's own) | as on a table: `business_rule: '…'`, `pii: 'true'` |

**The schema is the qualifier.** An unqualified `Table fct_order` in `gold/tables/sales/` reads with schema `sales` and a warning (`unqualifiedTable`: other DBML tools read it as `public.fct_order`; none under `public/`). A qualifier that differs from the folder reads with the qualifier and a warning (`schemaFolderMismatch`: move the file or change the qualifier, since other DBML tools resolve `use` lines by the qualifier). The `schema` table setting of the 1.9 pre-releases (`[schema: 'gold']`) is no longer read as the schema: it is kept byte for byte and, when it differs, reported (`schemaProperty`: remove it). Moving a table to another schema folder or layer (**Move Table…**, or **Organise Table Library by Layer** for a layer) rewrites its qualifier, every Ref end and every `use` line that names it in the same edit; **Move Diagram to Layer…** re-derives a moved diagram's own `use` paths. A file moved or renamed in the Explorer is followed the same way, after a question (`erdStudio.dbml.updateReferencesOnMove`); renaming a table file renames the table.

A column's `not null`, `unique`, `increment` and `default` are DBML's own settings for what Import DBML keeps in `meta.dbml` (below): they read into `meta.dbml.not_null`, `.unique`, `.increment` and `.default` (an expression in backticks, as Import DBML keeps it), are kept as written, and a change is made in the setting. A new table file, and every import into a DBML project, writes them so; a `default` whose text reads as a number, `true`, `false` or `null` stays in `meta_json`, where nothing can mistake its type. **Still read:** a table an earlier 2.0 build imported holds them in `meta_json` (`meta_json: '{"dbml":{"not_null":true}}'`); it reads exactly as before, and ERD Studio leaves that `meta_json` as it is until that value changes. DBML's other settings ERD Studio does not model (`headercolor`, `check`, other `indexes`), Enums and comments are never read and are kept byte for byte. Any other setting with a lower-case name is a field: one the field list does not name (another tool's property, or a field someone removed from the list) is read as one of the team's own, shown under **Not in your list**, and kept byte for byte until it is edited. A name with a space in it is not a field and is never read. A `Metadata Table x { … }` / `Metadata Column x.c { … }` block (DBML 9.1+) in a table file is read like an inline setting and edited where it sets a value; ERD Studio never writes one, A block whose target the file does not declare makes the table unreadable ("A Metadata block on line N targets …"; the table shows as unreadable until you rename or remove the block); `doctor` lists it as a warning.

**Old spellings (still read).** Tables written by ERD Studio 2.0 pre-releases spell the same fields with a prefix, and every spelling is the same field: `rationale_<key>` (`rationale_purpose` is Purpose), `meta_<key>` (`meta_owner` is the team's `owner`), and an entry inside `meta_json` (the field with that key). When a table holds more than one spelling of a field, the first of `erd_<key>`, `<key>`, `erd_rationale_<key>`, `rationale_<key>` that has text is used for a built-in text field, and the first of `erd_<key>`, `<key>`, `erd_meta_<key>`, `meta_<key>`, `rationale_<key>`, the `meta_json` entry for a team field; `doctor` warns (`fieldSpelledTwice`). An edit changes a value where it is (one line of diff), a new value is always written bare, and clearing a field removes every spelling of it. ERD Studio never renames a spelling; `doctor` counts the old ones (`fieldOldSpellings`), and an AI assistant renames them in one change when you agree. The retired fields keep their names (`rationale_design`, `rationale_role_choice`, `rationale_grain_choice`, or bare `design`, `role_choice`, `grain_choice`): still read and shown, marked **Retired**.

**Layout.** ERD Studio writes every new `.dbml` in one layout. An edit of an existing file changes only the lines it touches, so nothing else is re-aligned (a save that changes nothing, and moving tables on the canvas, never touch a file at all): in a file that is in the layout, the lines it writes are in it too, lined up with their group where they fit (a name longer than the rest of its group goes in with single spaces, and the group keeps its padding); in a file laid out any other way (by hand, or by 1.9.x) they go in as written. Deleting a line from between two blank lines takes one of them with it. **Format Document** (Shift+Alt+F, ⇧⌥F on a Mac) puts a file into the layout in the text editor, except that it adds no blank lines between foreign-key tables' Refs (below). Two-space indents and at most one blank line; a table's `Note` first, then a blank line, then the columns; consecutive columns aligned (names padded to the group's longest name, a name over 32 characters not widening it; types padded to the longest type of a column that has settings, a type over 24 characters not widening it; then the settings; a blank line or an own-line comment starts a new group); a column's settings in the order `pk`, DBML's own (`not null`, `default`, …), ERD Studio's (`natural_key`, `scd_type`, `additive_type`, `foreign_key`), the fields (`business_rule`, a team's `pii`, `meta_json`), then `note`, and one per line once the column's line would pass 100 characters (a Table with two or more settings lists them one per line too); when ERD Studio writes a new relationships file, or adds a Ref to one, one blank line between the Refs of each foreign-key table, never between Refs a file already has (Format Document keeps the blank lines a file has but adds none); a new `use` line goes below the comment lines a relationships file starts with; consecutive `use … from` lines aligned (a `use { … }` part over 48 characters does not widen the alignment). Only spacing changes when a file is formatted, never a value, a comment or the text of `erd_layout`, and an existing file keeps the order of its lines and settings (a hand-written `Note` after the columns reads exactly the same). A `records` block's lines are re-indented like any other (its rows four spaces in), and no value in it changes.

#### Sample rows (`records`)

A table may show a few example rows: one DBML `records` block **inside** the Table, after the columns and any `indexes`. ERD Studio shows them read-only in the Detail panel's **Sample data** section and, without selecting the table, in a card that opens when you point at the small grid icon in the table's header on the canvas (the Logical tab only; the panel shows the first 10 rows and the card the first 5, and at most 100 are read), and never adds, edits or checks a row. Write them only on purpose: rows may be real data, and a team's AI helper is told to write invented ones unless it is given real ones.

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

- **The header names the columns** the values are for, in any order and any subset: `records (order_id, status) {`. `records {` with no list means every column in file order; `records ()` holds nothing and is never touched.
- **One row per line**, values comma-separated: text in single quotes (`'O\'Brien'`: a quote is escaped `\'`, never doubled as SQL does; `'''…'''` for a line break), numbers, `true` / `false`, `null` (an empty field reads as `null` too), an expression in backticks, or an enum value (`order_status.shipped`). Never a bare word: `jane.doe` reads as an enum value, and `jane doe` does not read at all. A row after the first must not start with `-` or `+`: DBML 9 and 10 tools reject it.
- **ERD Studio keeps the block in step with the columns.** Renaming a column re-spells it in the list (exact case); removing one removes it from the list and its value from every row (a row left with only an empty value gets `null`), and the whole block goes with the last listed column; adding or reordering columns changes nothing when the block names its columns, and otherwise first writes the current column names after `records`. A removal that would start a later row with a sign is refused, naming the column, the row and the line. Every save of such a file is read back, and refused if the rows would not be exactly the old rows with the edit applied.
- **A block that does not read** (an unescaped `'` in a value, SQL's `''`, a bare word with a space, a short row, a list naming a column the table lacks, two blocks in one Table) loads the table **without its rows** and read-only: the canvas's **Not shown** strip names the file and line, `doctor` reports `recordsUnreadable` (an error, `fix-dbml-file`), and ERD Studio refuses to edit the table until the rows are fixed or removed. A block left open to the end of the file (an unclosed `'''`), or an error outside it, makes the file unreadable as any other parser error does. Error messages never quote a row's values: a parser message inside a block reads "a value in the sample data (records) does not read as DBML" (or "the header of the sample data…"), with its line, column and code.
- **A top-level `Records`** (`Records sales.fct_order(order_id, status) { … }`, DBML's form for rows outside a Table) is not allowed in a table file: the file is unreadable, and the message says to move the block into the Table and write its header as `records (column, …)`.
- **Import DBML…** keeps the rows of each table it creates in a DBML project (up to 100; an enum value becomes its plain text); the **Rich DBML** export writes them; the plain DBML and Mermaid exports never do.

**Still read:** a table whose block does not read was a "DBML error" placeholder in ERD Studio 2.0.11 and earlier (core 0.5.1 and earlier); it now loads with its columns, without its rows, and still refuses edits. Those versions also broke a table on a column rename or removal: with a column list, the list was left naming a column the table no longer had (such a file now loads without its rows until the list is fixed); without one, an added or removed column left every row a value too long or short (such a file also loads without its rows), and a reorder left the values under the wrong columns (that file reads as it is: fix the rows by hand).

### Relationships file (`<layer>/relationships/<file>.dbml`)

Each relationship is **one `Ref` line, stored once, in one relationships file**, in any layer. Every layer has a default file, `<layer>/relationships/<layer>.dbml`; a team may split Refs across more files in that flat folder however it likes, and ERD Studio never moves an existing Ref out of the file that holds it. The file needs one `use { table <schema>.<name> } from '<path>'` line for **every table its Refs name** (`use` is not transitive: without the line, other DBML tools fail the file and every diagram importing it).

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

| Relationship (`from` = the foreign-key side) | Written as |
|---|---|
| many-to-one | `Ref: from.fk >? to.pk` |
| one-to-one | `Ref: to.pk ?- from.fk`: **the key end first, the foreign key second**, as DBML and its SQL export read it. Writing it foreign key first (`Ref: fct.fk - dim.pk`) is read by the keys and may be misread |
| many-to-many | `Ref: from.fk <>? to.pk` |
| composite foreign key | **one** Ref: `Ref: s.fct.(a, b) >? s.dim.(a, b)` |

- **Content.** Only `use` lines, Refs, comments and pending lines. A diagram imports the whole file, so a `Table`, `Enum` or `TableGroup` here reaches every importing diagram in other DBML tools: it is kept, and reported (`relationshipsFileHoldsOther`).
- **`use` paths** are the shortest relative path, with `.dbml`: `../tables/<schema>/<name>.dbml` in the same layer, `../../<other layer>/tables/<schema>/<name>.dbml` across layers, spelled exactly as the target is (case included), sorted by path.
- **Ends are qualified** exactly as each table declares itself (`gold.fct_order.customer_key`); an unqualified table's ends stay unqualified.
- **Where a new Ref goes**: the relationships file, in any layer, that already holds the most Refs of its foreign-key table (ties: the first path in byte order); otherwise its schema's own file, `<layer>/relationships/<schema>.dbml`, when that file already exists; otherwise that table's layer default file, created when missing. ERD Studio never creates a schema's file: create one (it may start with just a comment) to keep that schema's new relationships apart, for example for a team's CODEOWNERS rule. Convert Project to DBML follows the last two rules, so a fresh Convert writes one file per layer.
- The `?` marks the foreign-key end as possibly null (ERD Studio records no nullability, and DBML reads a bare `>` as NOT NULL). It never changes the cardinality; it only says which end of a one-to-one is the foreign key. ERD Studio reads every operator, including `<` and a bare `>` / `-` / `<>`.
- **Name a Ref only to give it a role; the name is shown on the line** (`Ref "order date": …`). Two Refs may share a name. A constraint name such as `fk_orders_customer` is shown too.
- Spell each end with the table's and column's real names, in their real case (DBML is case-sensitive).
- **One Ref per pair of column sets, in one file only**: the same link in two relationships files, or twice in one, is an error in every DBML tool (`duplicateRef`), and ERD Studio refuses to add a link any relationships file already holds ("… already holds the relationship …; edit it there").
- A self-reference is an ordinary Ref (`gold.dim_customer.parent_customer_key >? gold.dim_customer.customer_key`); a column pointing at itself is refused.
- A Ref is edited in place in the file that holds it (a cardinality, role or column change included). A Ref whose foreign-key table has no `.dbml` file is *orphaned* and not drawn.
- Settings on a Ref (`[delete: cascade]`, `[color: …]`) are kept.
- **Pending relationships** (since 2.0): a whole-line comment `// erd-studio pending: Ref: gold.fct_order.risk_key >? gld_fct_risk.risk_key`, after the Refs, is a relationship ERD Studio keeps and draws but cannot write as a live Ref yet: an end has no `.dbml` table file (none yet, or a table still in YAML) or no such column. A live Ref there would break the whole file in every DBML tool, so it is a comment, and other DBML tools do not show it. It belongs to its foreign-key table like a Ref, and every diagram that draws both its tables imports its file (below). ERD Studio turns it into a live Ref, with its `use` line, on its next write to the file once both ends have table files with those columns (Add from dbt makes the table; Convert Project to DBML does it too). Keep these lines as they are; delete one to delete the relationship. `doctor`: `pendingRelationship` (a warning).
- A relationships file is never deleted automatically. Once its last Ref goes it keeps its header and no `use` lines.

### Diagram file (`<layer>/diagrams/<name>.dbml`)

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
  erd_layout_options: '{"elk.direction":"RIGHT"}'
  erd_layout: '''
    dim_customer 40 40
    dim_date 40 360
    fct_order 400 200
    note/3f2b6c1e-8a4d-4f7e-9c1b-2d5e6f7a8b9c 1120 40 220 120
  '''
}
```

1. **Table `use` lines**: the diagram's tables, in order, one `use { table <schema>.<name> } from '<path to the table file, relative to this diagram, with .dbml>'` each. The table is the **file name** of the path; ERD Studio resolves the path first and the name second, so a wrong path draws the table anyway, with a `doctor` warning (`usePathMismatch`), and the next edit rewrites the line.
2. **Relationships `use` lines**: `use * from '…'` for **exactly** the relationships files that hold a Ref between two of the diagram's tables, or a pending line between two tables it draws, sorted by path. ERD Studio draws only the relationships in files the diagram imports, keeps these lines up to date on every diagram an edit touches, and warns about a missing one (`missingRelationshipsUse`; on the canvas, a note above the diagram with **Add the import**, which ERD Studio does for you when the relationships file is saved in the VS Code window where the diagram is open; a file changed by git or another program keeps the button) or one that holds nothing for the diagram (`extraRelationshipsUse`). Any other `use *` line (a hand-written import of a file outside `relationships/`) is kept as written.
3. **The diagram's own pending relationships**, if any (below).
4. **Sticky notes**: `Note "<id>" [color: <hex>, linked_table: '<table>'] { '<text>' }`, one per note.
5. **`Project <name>`**, last in a file ERD Studio writes (a hand-written file keeps its `Project` where it is; any position reads the same): the diagram's name, its description as `Note`, and ERD Studio's keys, each a quoted string, in this order: `erd_schema_version: '7'` (always; `'8'` while the diagram lists two tables of one name from different schema folders), `erd_model_folder`, `erd_show_fk_edges` (`'true'` / `'false'`), `erd_layout_options` (JSON), `erd_stub_columns` (a JSON list), `erd_unlinked_tables` (below), then `erd_layout`. Other Project keys (`database_type`, a team's own) are kept. The layer is always the folder the file is in.

**Positions (`erd_layout`).** The first `erd_layout` key of the `Project` (any case) holds the positions as one triple-quoted string: a line per table, `<name> <x> <y>`, sorted by name, then a line per sticky note, `note/<id> <x> <y> <width> <height>` (`note/<id> <x> <y>` when it has no size). Numbers have at most two decimals; a name may contain spaces (the numbers are read from the end of the line), and `\` and `'` in a name are written `\\` and `\'`. A table or note with no line is placed automatically when the diagram opens; opening writes nothing, and a table's position is saved with the first edit that changes the layout (a drag, **Layout**, adding or removing a table). Leave the key out for a fully automatic layout. Every write rewrites the whole value, sorted. A drag on the canvas changes only this value, one native undo step. A line for a table the diagram does not show is kept until that table is removed.
- **Never end a line inside `erd_layout` with `\`**: DBML joins it with the next line.
- A line that is not `<name> <x> <y>` is skipped and that table placed automatically (`layoutBadLine`); a second `erd_layout` key is ignored (`layoutDuplicateKey`); a value that is not a string makes other DBML tools reject the file (`layoutBadValue`, an error).

**Tables on the diagram with no table file** (since 2.0): `erd_unlinked_tables: 'gld_fct_risk_child, gld_fct_risk_parent'` on the Project lists them, as one comma-separated string (DBML Project keys take no lists), after the `use` members. They are tables with no `.dbml` file to `use` yet: none at all (a dbt model not drawn yet), or one still stored as YAML. ERD Studio reads each by name, like any member: with no table file it is drawn as missing, at its position in `erd_layout`, exactly as a JSON diagram draws a missing table; a YAML table is drawn from its file. When the table gets a `.dbml` file through ERD Studio (Add from dbt, New Table, Import, Convert), the name moves to a `use` line; removing the table from the diagram removes the name; the key is never written empty. Other DBML tools do not show these tables (a `use` line to a file that does not exist would break the diagram for them). `doctor`: `unlinkedTable` (a warning).

**The diagram's own pending relationships** (since 2.0): `// erd-studio pending: Ref: …` lines after the `use` lines hold relationships the diagram itself drew whose foreign-key table has no `.dbml` file, so they cannot live in the library yet. ERD Studio draws them in this diagram only, as a JSON diagram drew its own relationships, and Convert Project to DBML moves each to the library once its table has a file. Keep them as they are.

A diagram holds **no** Refs (only those pending lines) and no Tables. A Table, Ref, TableGroup, Enum or Metadata block written in a diagram is kept but not drawn (a warning). A `.dbml` in `diagrams/` that declares Tables and has no table `use` lines is a single-file DBML (a dbdiagram.io download or an export): the canvas offers **Import these tables…** and `doctor` raises `import-dbml-file`. A `.dbml` opened on the canvas that is not in a `diagrams/` folder shows a page saying what it is and how to reopen it as text.

### DBML editing quick reference

| To… | Edit |
|---|---|
| Add a table | create `<layer>/tables/<schema>/<name>.dbml` holding `Table <schema>.<name>`, add its `use { table <schema>.<name> } …` line to each diagram that shows it, and the `use *` line of every relationships file holding a Ref between it and another table of that diagram |
| Change columns, keys, grain, role, description or any field (purpose, decisions, a team's owner, …) | the table's `.dbml`, in place: one `<key>: '<value>'` setting per field, an old spelling (`rationale_purpose`) changed where it is. Renaming or removing a column also changes its `records` list and every row ([Sample rows](#sample-rows-records)) |
| Add sample rows | one `records (<column>, …) { … }` block at the end of the Table, only when asked, with invented values unless real ones are given ([Sample rows](#sample-rows-records)) |
| Change which fields the project records | `.erd-studio/fields.yml` ([Field list](#field-list-erd-studiofieldsyml)) |
| Add a relationship | first check no relationships file holds that link; then a `Ref` line in the file that already holds the most Refs of the **foreign-key table**, else `<layer>/relationships/<schema>.dbml` if that file exists, else `<layer>/relationships/<layer>.dbml` of its layer, plus the `use` lines that file needs, and the `use *` line of that file in every diagram showing both tables |
| Change a relationship | the `Ref` line, in the file that holds it |
| Remove a table from a diagram | delete its `use` line and its `erd_layout` line in that diagram (the table file stays in the library) |
| Delete a table | prefer **Delete Table** in the Table Library: it removes the file, its Refs, other Refs to it, every `use` line naming it and its `erd_layout` lines, in one undoable edit |
| Rename or move a table | prefer the canvas or the Table Library: it moves the file and rewrites every `use` line, Ref end, `erd_layout` line and sticky note's `linked_table` |
| Check your work | `erd-studio doctor` and `erd-studio export --domain .erd-studio/<layer>/diagrams/<name>.dbml --format dbml` |

Edit in place and never reformat a file: ERD Studio keeps whatever it does not change.

### Names and case

- The file stem and the declared table name must match; ERD Studio compares them without case, so `Dim_Customer.dbml` holding `Table gold.dim_customer` loads, with a `doctor` warning (`nameCaseDrift`: `git mv` it to match). A diagram, `use` line or Ref must spell a table (and its schema) as it is declared.
- The qualifier and the schema folder are spelled the same, case included: a `use` specifier spelled differently from the `Table` header fails every DBML parser.
- Names ERD Studio creates start with a letter or a digit (a name that starts with a digit is quoted in DBML: `Table dbo."10_customer"`) and hold only letters, digits and `_`; any name dbt allows is read.

### Two tables of one name

A DBML table is its schema folder and its name (ERD Studio 2.0.4 and later; compared without case), never its name alone, so a warehouse's `bqs.addresse` and `ccc.addresse` are two tables: `bronze/tables/bqs/addresse.dbml` (`Table bqs.addresse`) and `bronze/tables/ccc/addresse.dbml` (`Table ccc.addresse`), each with its own columns, Refs and place in the Table Library. A bare name is a valid reference wherever only one table has it.

- **Refs** name each end qualified, as always (`ccc.kunde.addresse_id >? ccc.addresse.addresse_id`), and a Ref between the two (`ccc.addresse.id >? bqs.addresse.id`) is an ordinary Ref. An end is resolved by the relationships file's own `use` line for its spelling, then by its qualifier (the schema folder, then the declared schema), then by a name only one table has. An unqualified end naming a table two schema folders hold goes to the one in `tables/public/`, if any; otherwise it is not drawn (`doctor`: `ambiguousTableReference`).
- **A diagram that shows one of them** is written exactly as before: its `use` line, and its bare name in `erd_layout` (`addresse 40 60`), `linked_table` and `erd_stub_columns`.
- **A diagram that shows both** names each of the two `<schema>.<name>`, the schema spelled as the folder in its `use` path, in `erd_layout` (`bqs.addresse 40 60`, `ccc.addresse 400 60`), `linked_table` and `erd_stub_columns`, and says `erd_schema_version: '8'`; every other table on it keeps its bare name. ERD Studio rewrites both lines and the version on the edit that adds the second table, and goes back to bare lines and `'7'` on the edit that leaves one; nothing is rewritten when a diagram is opened. Versions before 2.0.4 (and readers on an older `@erd-studio/core`) refuse an `'8'` diagram with "Please update the extension", rather than drawing one table twice. `doctor` warns about a diagram that shows both at version 7 (`twinDiagramVersion`, written by hand or by an older version).
- **Never import two tables under one spelling.** When both files declare the table without a schema (`Table adresse` in `tables/bqs/` and in `tables/ccc/`), DBML reads both as `public.adresse`, so `use { table adresse } from '../tables/bqs/adresse.dbml'` beside `use { table adresse } from '../tables/ccc/adresse.dbml'` is refused by every DBML parser ([3003]) and dbdiagram.io shows one table. Declare each in its folder's schema (`Table bqs.adresse`, `Table ccc.adresse`) and spell its `use` lines and Ref ends the same way. ERD Studio never writes the shape: an edit that would (Add Existing, a drop, a relationship) asks to **Qualify Tables**, which does all of it in that one edit (where a Ref end's columns do not say which table it means, because both tables have them, it asks you which, one question per end; Cancel writes nothing), opening a diagram already in it offers the same, and `doctor` reports `sharedUseSpelling` on the later line with the line to write.
- **Still a duplicate:** one schema and name in two layers (no Ref can say which layer), two schema folders that differ only in case, and two files of different folders that declare one `schema.name` (`duplicateDeclaredTable`: other DBML tools cannot import both). A YAML table's name is unique across the whole project, and a YAML table of a name shadows every DBML table of it.
- **JSON diagrams** (a project part-way through Convert) name tables by name alone, so a name two schema folders hold reads the first of them in Table Library order; an edit or relationship there that would have to pick one is refused, naming both schema folders.
- **Import DBML…** keeps tables of one name from different schemas under their own names, each in its schema folder. A table with no schema is the project's one table of its name when only one has it (#269 asks about its columns as before), and its own table otherwise.
- **The CLI's JSON** keeps `model` and `name` bare and adds an optional `schema` where two schema folders share the name; on a diagram that shows both, its table names and relationship ends are `<schema>.<name>`. Such a name is never split at its dot: it is matched against the diagram's `use` lines.

**Still read:** everything written before this rule reads as it did. A relationships file that imports two unqualified tables under one spelling (as ERD Studio 2.0.4 and older wrote one) still reads: a Ref end of that spelling is the one of those tables that has every column it names (before, it was always the first line's, which drew a Ref to the second table on the first, or a Ref between them as a self-loop), and an end whose columns do not say which (both tables have `id`, say) is not drawn (`ambiguousTableReference`) until Qualify Tables writes the table you pick for it. A bare name in a diagram, a `linked_table` or a Ref end is the one table of that name; a bare `erd_layout` line on a diagram that shows two tables of its name (written by hand or by an older version) places the first of them in `use` order that has no qualified line, and the next edit writes the qualified lines; a project that gave two tables distinct names with the warehouse name in `alias` (`ccc_addresse`, `alias: 'addresse'`) keeps them as they are, and Import reuses such a copy instead of adding a second table; a version-7 diagram that shows both reads (with the `twinDiagramVersion` warning) and gets `'8'` on its next edit.

### DBML validation rules

1. **Any parser error makes that file unreadable**, and only that file: a table file renders as a placeholder ("DBML error on line N"), a diagram opens on an error page, and a relationships file's broken Ref is skipped. Other DBML tools fail the whole project, so `doctor` lists every problem with its line.
2. Quote every custom value (above).
3. Every table a relationships file's Refs name needs a `use` line in that file; every table a diagram shows needs a table `use` line there, except one with no table file, which `erd_unlinked_tables` names instead. A relationship to a table with no file is a pending line, never a live Ref.
4. A schema folder holds a table name once, across every layer (two schema folders may each hold it), and each link is one Ref, in one file.
5. Every table has at least one column (the placeholder for an empty one).
6. A table's sample rows are one `records` block inside its Table, every row as long as the list; a block that does not read loads the table without its rows and read-only, and a top-level `Records` makes the table file unreadable ([Sample rows](#sample-rows-records)).
7. `erd_schema_version` above 8 is refused: "Please update the extension". ERD Studio writes `'7'`, and `'8'` only while the diagram lists two tables of one name from different schema folders (each then named `<schema>.<name>` in `erd_layout`, `linked_table` and `erd_stub_columns`); it writes `'7'` again when the diagram no longer holds such a pair, and never touches the version line of a diagram that holds none. `'8'` reads exactly as `'7'` does.

**Unresolved git merge conflicts.** A `.dbml` file that still holds git's conflict markers is reported as a merge conflict with its line (`doctor`: `mergeConflict: true`, routed to `resolve-merge-conflicts`). In a relationships file **keep both sides' Ref lines and both sides' `use` lines**, then run `doctor`: a Ref that now appears twice is reported (`duplicateRef`). In a table file keep one side of each conflict. **When only a diagram's `erd_layout` conflicts** (`layoutMergeConflict`), only positions differ: keep either side whole, never a mix of lines. Until then the diagram opens with the first copy of each line, and ERD Studio saves no position change to it.

**Large libraries.** A layer's Refs land in its default relationships file unless a team splits it, so merge conflicts concentrate there, and other DBML tools load every table that file names for any diagram that imports it. Split a big file by hand in `relationships/` (by subject, say): ERD Studio keeps each Ref where it is and sends new Refs to the file that already holds their table's Refs.

**ERD Studio 1.9 pre-releases** wrote DBML in another layout (`tables/[<folder>/]<name>.dbml`, `tables/**/_relationships.dbml`, `<layer>/<name>.dbml` diagrams with a `.dbdiagram` layout file beside them). 2.0 reads none of it (**still read: nothing of the 1.9 pre-release tree**, Liam's decision): ERD Studio, `doctor` (`legacyDbmlTree`, next step `reconvert-dbml-project`) and the canvas say to restore the YAML/JSON files from git (the commit before the conversion) and run **ERD Studio: Convert Project to DBML** again. Convert refuses while the 1.9 files are still there. A 1.9 pre-release cannot read a 2.0 project.

### A complete DBML example

The project in [`test/fixtures/dbml-native/`](../test/fixtures/dbml-native) is a complete, logical-only DBML project: `README.md`, `layers.json`, `silver/tables/calendar/dim_date.dbml` with `silver/relationships/calendar.dbml` (a self-reference) and `silver/diagrams/staging.dbml` (no `erd_layout`: the canvas lays it out on first open and saves the positions as one undoable edit; a cross-layer import); `gold/tables/gold/` with five tables (a composite key, SCD types, an Enum, DBML-only settings, an empty table), `gold/relationships/gold.dbml` (a composite, roles, a cross-layer Ref) and the hand-split `gold/relationships/customers.dbml` (a one-to-one, a many-to-many, a self-reference), and `gold/diagrams/sales.dbml`, hand-written with its `Project` first, with `erd_layout` and two sticky notes. The snippets above are taken from it, with its fields in the bare spelling ERD Studio writes today; the fixture keeps the `rationale_` / `meta_` spellings of the 2.0 pre-releases, which read the same.

## YAML/JSON projects (schema v4–v6, still read and edited)

A project created before ERD Studio 2.0 keeps YAML tables and JSON diagrams. Everything below describes them, and ERD Studio still reads and edits every shape listed, including the "still read" notes. Run **ERD Studio: Convert Project to DBML** to move one over (a dry run first, one undoable edit, a preview in `erd-studio doctor`); never convert by hand. Convert never guesses: a file it cannot read or write as DBML stays exactly as it is (the project is then `mixed`) and is listed with its problem; running Convert again after fixing it finishes the job. A table a diagram lists that has no table file stays on the converted diagram (`erd_unlinked_tables`), drawn as missing as before.

### File Layout

ERD Studio keeps a **central Table Library**. Each table is a YAML file in `.erd-studio/logical-models/` — `.erd-studio/tables/` in the v6 naming — (at the top level or one folder down); subject area JSON files reference tables **by name** and hold the layout. Relationships are defined once, in the YAML of the table holding the foreign key, and drawn by every subject area holding both tables — or, in a project that keeps them per subject area, in each subject area JSON (see [Where relationships live](#where-relationships-live)).

```
.erd-studio/
  layers.json                 ← layer definitions
  modelling-approach.md       ← optional: the team's modelling rules, for AI assistants
  logical-models/             ← the Table Library: one YAML per table, shared across subject areas
    dim_customer.yml          ← top level (flat libraries keep working)
    bronze/                   ← optional per-layer folders
      sap__mara.yml
    silver/
      fct_order_line.yml
  templates/                  ← optional table templates
    dimension.json
  silver/                     ← one directory per layer id
    sales.json                ← subject area file
  gold/
    reporting.json
```

There are two stages. **Logical** is the editable stage stored in the subject area file and table YAMLs. **Physical** has no files — it is derived at runtime from the dbt project (source files, schema YAMLs, `{target-path}/manifest.json`, `{target-path}/catalog.json`); see [Physical Stage](#physical-stage-derived-read-only) below for the full resolution rules. Table and column names match case-insensitively. Do not create files for the physical stage; the only writes allowed while a canvas shows it are to the shared `viewConfig` (positions, annotations).

#### Table file location

- A table file lives at `logical-models/{name}.yml` **or** exactly one folder down at `logical-models/{folder}/{name}.yml`. By convention the folder is a layer id (`bronze`, `silver`, `gold`). Deeper nesting and dot-folders are not scanned.
- The folder is organisational only: subject area files reference tables by **name**, and names are **unique across the whole library**, as dbt model names are across a project.
- **Lookup:** the top-level file first, then each folder in alphabetical order. A second file with the same name elsewhere is *shadowed* — ignored, flagged in the Table Library view, and named in a warning when a canvas that uses the name opens. **Give Duplicate Table Its Own Name** fixes it: the ignored copy becomes `{folder}_{name}` with `alias: {name}`, and the subject areas of that folder's layer are repointed at it in the same edit.
- **The same warehouse table name in two layers** is two tables with the same `alias`: `silver/silver_date.yml` and `gold/gold_date.yml`, both `alias: date` — the pattern a dbt project uses for two `date` tables (unique dbt model names, `alias` + `schema` for the relation). The canvas labels each node `date`, or `silver.date` / `gold.date` when both are on one canvas.
- **Folders are opt-in per project.** A library uses layer folders once any table file sits in a folder named after a layer in `layers.json` (or while it is empty); a hand-made folder such as `Staging/` does not count. Then a new table created from a canvas is written to the folder of the layer of the subject area it is added to (`gold/reporting.json` → `logical-models/gold/`). A flat library stays flat: new files go to the top level until someone runs **ERD Studio: Organise Table Library by Layer**. Opting in is a team decision — a teammate on ERD Studio before 1.2.0 only reads the top level and would see tables in folders as missing. A rename keeps the file in its folder.
- **Organise Table Library by Layer** moves each file into the folder of the one layer whose subject areas reference it: top-level files, and files sitting in *another* layer's folder (the subject areas that use it moved layer). A table used by several layers, or by none, stays where it is. Folders that are not a layer in `layers.json` (a hand-made `Staging/`, or a layer id since removed) are never touched and are named in the confirmation. Re-running it is always safe.
- Hosts that cannot list directories (the `@erd-studio/core` `loadDisplaySubjectArea` viewer) probe the top level, then every layer folder alphabetically (the extension's order), so they see only folders named after a layer.

The base directory name (`.erd-studio`) is configurable via the `erdStudio.semanticDir` setting.

<a id="domain-file-erd-studiolayerdomainjson"></a>

### Subject Area File (`.erd-studio/{layer}/{domain}.json`)

One JSON file per subject area. The file and its `domain` field keep the old name.

#### Top-Level Schema

```jsonc
{
  "schemaVersion": 5,                    // REQUIRED. Must be 5.
  "domain": "sales",                     // REQUIRED. Slug; matches filename without .json.
  "layer": "silver",                     // REQUIRED. Must match a layer id from layers.json and the parent directory.
  "description": "Sales subject area",   // Optional. Defaults to "".
  "modelFolder": "models/silver",        // Optional. Filters the "Add Existing Tables" dialog.
  "stubColumns": ["dim_date"],           // Optional. Tables whose physical-only columns are ignored in sync comparison.
  "logical": {
    "models": ["dim_customer", "fct_order_line"],   // REQUIRED. Table NAME STRINGS (refs to logical-models/[folder/]*.yml).
    "relationships": []                             // REQUIRED. Array of Relationship objects.
  },
  "viewConfig": {}                       // REQUIRED. Root-level UI state (positions, annotations, layout options).
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `schemaVersion` | number | Yes | Must be `5`. |
| `domain` | string | Yes | The subject area's slug. Should equal the filename without `.json`. |
| `layer` | string | Yes | Must match an `id` in `layers.json` and the parent directory name. |
| `description` | string | No | Human-readable subject area description. |
| `modelFolder` | string | No | Path prefix filter for the "Add Existing Tables" dialog (e.g. `"models/silver"`). |
| `stubColumns` | string[] | No | Table names (typically conformed dimensions / reference tables) that define only key columns. Missing-column discrepancies for these tables are hidden; extra and type-mismatch discrepancies still surface. |
| `logical.models` | string[] | Yes | Table **name strings**. Each must correspond to `.erd-studio/logical-models/{name}.yml` or `.erd-studio/logical-models/{folder}/{name}.yml`. |
| `logical.relationships` | array | Yes | Array of `Relationship` objects. |
| `viewConfig` | object | Yes | Persisted UI layout. Must be at the root, not inside `logical`. |

#### Format detection and supported versions

The extension decides how to read a file with a single detector (`detectSubjectAreaFormat` in `packages/core/src/types/semantic.ts`). Every reader and writer uses the same rules:

| Format | Shape | Behaviour |
|--------|-------|-----------|
| `v6` | `schemaVersion: 6`, `logical.tables` is all strings (or empty), the v6 names throughout | **Read and written** ([below](#schema-v6-the-table-naming)): the naming a new or migrated project writes. |
| `v5` | `schemaVersion: 5`, `logical.models` is all strings (or empty) | Current format, and the one ERD Studio writes. Fully supported. |
| `v4` | `schemaVersion: 4`, `logical.models` is all inline table objects | Deprecated but still loads. On activation the extension prompts to run **ERD Studio: Migrate Subject Areas to the Central Table Library**, which extracts each object to `logical-models/{layer}/{name}.yml` (the subject area's layer folder; the top level when the library already holds flat files, or when several layers inline the table) and replaces it with its name. |
| `hybrid` | `schemaVersion: 5` with inline objects, a mix of strings and objects, or entries that are neither | **Rejected** with an error pointing at the migration command. Migration repairs it (inline objects are extracted — existing YAML files are never overwritten). |
| `hybrid` (names) | v5 and v6 names in one file (`logical.models` beside `logical.tables`, or `domain` beside `subjectArea`), v6 names under `schemaVersion` 5 (an older reader would draw it empty), or v5 names under `schemaVersion` 6 | **Rejected** with an error naming the mix. The migration leaves it alone; keep one set of names. `erd-studio doctor` gives it a `fix-subject-area-naming` step. |
| `legacy` | `schemaVersion` below 4, and/or a top-level `models` array instead of `logical` | **Rejected** with an error. Migration lifts `models`/`relationships` under `logical`, drops `stage`, and converts to v5. |

Never produce hybrid or legacy files. When adding a table to a subject area, add its **name string** to `logical.models` and create the YAML file if it does not exist.

A `schemaVersion` higher than the extension reads (7 and up, today) is refused with "Please update the extension", never drawn as an empty diagram.

<a id="schema-v6-the-table-naming-read-only"></a>

#### Schema v6: the table naming

Schema v6 ([#162](https://github.com/liam-machine/erd-studio/issues/162)) renames every on-disk key that names a *model* or a *domain*. ERD Studio reads it from the release after 1.6.9 ([#181](https://github.com/liam-machine/erd-studio/issues/181)) and writes it from the release after that ([#182](https://github.com/liam-machine/erd-studio/issues/182)). **Write the naming `erd-studio doctor` reports** (`erd.naming`): a v5 project keeps writing v5 until it migrates; a v6 project, a mixed one and a new one write v6.

| v5 (still read, and written by a v5 project) | v6 |
|---|---|
| `.erd-studio/logical-models/` | `.erd-studio/tables/` (top level or one folder down, as before) |
| `logical.models` | `logical.tables` |
| `domain` (top-level field) | `subjectArea` |
| `fromModel` / `toModel` (subject area JSON; `toModel` in table YAML) | `fromTable` / `toTable` |
| `modelRole` (table YAML) | `tableRole` |
| `linkedModel` (an annotation in `viewConfig.annotations`) | `linkedTable` |
| `schemaVersion: 5` | `schemaVersion: 6` |

Unchanged: `modelFolder` (it is dbt's `models/` path filter), the `.erd-studio/{layer}/{name}.json` path, `layers.json`, templates, and every other key.

- **Reading.** A v6 file is read into exactly what its v5 twin reads into, so the canvas, `erd-studio diff` / `export` and the Confluence viewer show the same diagram. A table YAML is read by key, wherever it is: `tableRole` and `toTable` win over `modelRole` and `toModel` when a file writes both.
- **Library lookup.** `logical-models/` first (top level, then each folder alphabetically), then `tables/` in the same order. The Confluence viewer, which cannot list folders, probes the same paths.
- **Writing.** Every edit keeps the naming its file already uses: a v6 subject area is written back in v6, a v5 one in v5, and a table file in `tables/` (or one that already uses a v6 key) gets v6 keys, so a key the edit adds (a role, a relationship) is written as `tableRole` / `toTable`. New tables go to `tables/` and new subject areas are written in v6 when the project's naming is `v6` or `mixed`, or when the project has no table library yet; a v5 project's go to `logical-models/` in v5, byte for byte as before. **Move Relationships to Table Library**, **Organise Table Library by Layer** (within each folder), **Give Duplicate Table Its Own Name**, **Rename Subject Area**, **Delete Table** and **Import from dbt** do the same.
- **The migration.** **ERD Studio: Migrate to the New File Naming** moves a v5 project to v6 in one undoable step (**Edit > Undo** straight after, while an editor is open, restores every file byte for byte; after that, use source control): every table file from `logical-models/` to `tables/` (a folder one level down moves with its files), and in each file only the renamed keys and `schemaVersion` change — comments, key order, quoting, anchors, unknown keys, number text, line endings and every relationship as stored (`one-to-many`, a backwards `many-to-one`) are kept. A second run has nothing to do. It shows the whole plan first and refuses, saying why, a project with a layer called `tables`, a table name in both folders, two files whose paths differ only in case, and a subject area file that does not load. A subject area still in v4 with inline tables goes through **Migrate Subject Areas to the Central Table Library** first, which carries straight on into the new naming (a v4 file with no inline table is renamed in place). `erd-studio doctor` previews it under `erd.namingMigration`; the CLI never runs it. Opening a canvas on a v5 or mixed project offers it once a session (**Review the Migration…**, **Not Now**, **Don't Ask Again**), before any other offer on that open; nothing is written without the user's choice.
- **Mixed projects** (both folders, or v5 and v6 subject area files side by side) read everything and write v6 for new files. A table name found in both folders (ignoring case) is a **conflict**: the `logical-models/` copy is used, the canvas warns, and `erd-studio doctor` lists it under `erd.namingConflicts` with a `resolve-naming-conflicts` step. Keep one of the two files.
- **A layer called `tables`.** A project made before v6 may already have one. `tables/` is a **layer folder**, never the library, when `layers.json` lists a layer with id `tables` or the folder holds a subject area file (`tables/*.json`), and it is never the library until it holds a table file (so an empty `tables` layer folder stays a layer); it keeps loading as before, the project stays on the v5 naming, and `erd-studio doctor` says `file naming v5 (tables/ is a layer folder)`. The migration refuses until that layer is renamed. **Add Layer** refuses the id `tables`.
- **Don't mix the names in one file.** A table YAML holding both `modelRole` and `tableRole` (or both `toModel` and `toTable` in one relationship) is read — the v6 key wins — but ERD Studio refuses to edit it until one is removed. An empty `tables/` folder does not count: `tables/` is the library once it holds a table file.
- **Case.** A name that differs only in case between the two folders is a conflict like any other, and the extension reads the `logical-models/` copy on every file system. The Confluence viewer cannot list folders, so it probes exact file names and may read the other copy on a case-sensitive host: resolve the conflict.
- **The project's naming.** `erd-studio doctor` reports `erd.naming`: `v5`, `v6` or `mixed` (core's `detectProjectNaming`), from the folders and subject area files on disk. An empty `logical-models/` keeps a project v5 unless `tables/` is the library; a project with neither folder is `v6`.
- **Older versions.** 1.6.9 and earlier refuse a v6 subject area with "Please update the extension"; they do not see a `tables/` library at all, so a table that lives only there is missing for them. Teammates need the release that reads v6 before a project migrates, so a team moves to v6 together.

<a id="model-files-erd-studiological-modelsfoldernameyml"></a>

### Table Files (`.erd-studio/logical-models/[{folder}/]{name}.yml`)

```yaml
name: dim_customer
schema: silver
description: "Customer master data for all sales channels"
grain: "One row per customer"
modelRole: conformed-dim
rationale:
  purpose: "Central customer entity shared across sales, marketing, and support"
  decisions: "customer_id is a surrogate key because the CRM reuses ids after two accounts merge"
  scdStrategy: "SCD1 for mutable attributes; customer_code and customer_id never change"
meta:
  owner: crm-team
  lineage:
    upstream: [stg_salesforce__account]
    refreshed: daily
columns:
  - name: customer_id
    dataType: "INTEGER"
    description: "Surrogate key"
    isPrimaryKey: true
    scdType: 0
  - name: customer_code
    dataType: "STRING"
    description: "Business identifier from the source system"
    isNaturalKey: true
    scdType: 0
  - name: email
    dataType: "STRING"
    description: "Primary email address"
    scdType: 1
    meta:
      pii: true
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Table name. Must equal the filename without `.yml`. |
| `schema` | string | No | Target schema the table materialises in. |
| `alias` | string | No | Warehouse table name when it differs from `name` — dbt's `alias` config. A plain identifier (letters, digits, underscores; case kept). `name` stays the identity everywhere; the canvas shows the alias, qualified by `schema` when two tables on one canvas share it. Set from the detail panel's **Warehouse name** row. |
| `description` | string | No | Human-readable description. |
| `grain` | string | No | Grain statement: "One row per ___". |
| `modelRole` | string | No | Role in the warehouse architecture. See TableRole enum. |
| `columns` | array | No | Array of `ColumnDef`. |
| `rationale` | object | No | The built-in text fields (purpose, decisions, …). See [Rationale](#rationale). Omit entirely if empty. |
| `meta` | map | No | The team's own fields and free-form, dbt-style metadata (owner, source system, lineage…). See [Metadata](#metadata-meta). Omit entirely if empty. |
| `relationships` | array | No | Relationships leaving this table — it holds the foreign key: `Relationship` objects without `fromModel` (it is this table). Shared by every subject area holding both ends. See [Where relationships live](#where-relationships-live). Omit entirely if empty. |

Tables are defined once and can be referenced from several subject areas. Editing a table from any subject area's canvas updates the shared YAML.

**YAML quoting.** A table file that does not parse loads as an empty placeholder (the canvas warns; `erd-studio doctor` and `erd-studio diff` report it as a blocking `fix-model-yaml` with the file and line). Write each key once per block. A key written twice is the one exception to "does not parse": the table loads with the **last** copy's value, as dbt's PyYAML reads it, and the canvas shows a warning naming the key and line. The file is still reported as `fix-model-yaml`, and ERD Studio refuses to write it until one copy is removed. (Older releases loaded such a file as the placeholder; it is still read either way.) Wrap every `description`, `grain`, `rationale` and `dataType` value in double quotes (escape an inner `"` as `\"`), or use a `|` block for multi-line text. Always quote a value that contains `: ` or ` #`, or starts with any of `` ` @ * & ! % [ { - | > ' " ``. Indent with spaces, never tabs. One YAML document per file: no `---` separators, no markdown code fences, no `{{ doc() }}` — paste the text itself. (A byte-order mark and CRLF line endings are fine.)

#### Column Definition (ColumnDef)

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Column identifier. |
| `dataType` | string | Yes | SQL data type: `STRING`, `INTEGER`, `INT`, `BOOLEAN`, `DATE`, `DECIMAL(18,2)`, `TIMESTAMP_NTZ`, `VARCHAR`, etc. |
| `description` | string | Yes | Human-readable column description. |
| `isPrimaryKey` | boolean | No | Primary key flag. Only include when `true`. |
| `isForeignKey` | boolean | No | Foreign key intent flag. Only include when `true`. |
| `isNaturalKey` | boolean | No | Business identifier (email, SKU, customer_code). Only include when `true`. |
| `scdType` | `0` \| `1` \| `2` | No | Dimension columns: 0 = never changes, 1 = overwrite, 2 = track history. |
| `additiveType` | string | No | Fact measures: `"additive"`, `"semi-additive"`, or `"non-additive"`. |
| `meta` | map | No | The column's own fields (`business_rule`, the team's) and free-form, dbt-style metadata. See [Metadata](#metadata-meta). Omit entirely if empty. |

**`data_type` (still read).** A column whose type is spelled the way dbt's schema.yml spells it, `data_type:`, is read as `dataType` (#144). When a column has both keys, `dataType` wins whenever it holds a value (even `""`); `data_type` is used only when `dataType` is absent or null. ERD Studio writes `dataType` only: the next time it writes that table's file — any canvas edit to that table or to a relationship stored in it (including one Import from dbt or Add Existing Table adds there, and a rename elsewhere that reaches it); moving nodes and **Move Relationships to Table Library** leave the file's columns as written — it renames each `data_type` the reader used to `dataType` in place (its value and comment unchanged; an empty `dataType:` beside it is dropped), and leaves a `data_type` that sits beside a `dataType` holding a value alone. When the empty `dataType` (its key or value) or the `data_type` key carries a YAML anchor (`dataType: &x`), neither key is renamed or dropped — an alias such as `*x` would lose its anchor or change meaning — and the column's type is written to `data_type`, where the reader takes it from. `erd-studio doctor` lists the files and columns that use it (`erd.dataTypeAliasFiles[].columns`), and separately the columns where `data_type` sits beside a winning `dataType` and is ignored (`.ignored`) — those stay listed until the `data_type` is deleted — and the anchored ones kept as written (`.anchored`). Write `dataType`; the JSON schema still flags `data_type` as an unknown key.

#### TableRole Enum

| Value | Use Case |
|-------|----------|
| `conformed-dim` | Shared dimension reused across subject areas |
| `domain-dim` | Dimension specific to this subject area |
| `transaction-fact` | Discrete event fact |
| `periodic-snapshot` | Recurring measurement per period |
| `accumulating-snapshot` | Lifecycle with milestones |
| `factless-fact` | M:M bridge table, FKs only |
| `reference` | Low-cardinality lookup |
| `gold-fact` | Pre-joined Gold view |
| `gold-dim` | Flattened Gold dimension view |

#### Rationale

Optional map holding a table's built-in text fields ([Field list](#field-list-erd-studiofieldsyml)), each under its **camelCase** key (a `.dbml` table spells the same field in snake case: `openQuestions` here is `open_questions` there). All are optional strings; a blank one is no value. If all would be empty, omit `rationale` entirely. Keys it does not know are kept in the file and not read.

| Key | Field | Status |
|-------|-------------|------|
| `purpose` | Purpose: who uses this table and the question it answers | starting |
| `decisions` | Decisions: a choice a later editor might undo, and why | starting |
| `openQuestions` | Open questions: what is still undecided | starting |
| `scdStrategy` | History: how this dimension keeps history | starting, dimensions |
| `measures` | Measures: how the measures add up | starting, facts |
| `sourceOfTruth` | Source of truth: the system this data is mastered in | optional |
| `freshness` | Freshness: how fresh it must be, and how often it loads | optional |
| `knownIssues` | Known issues: data problems a consumer should know | optional |
| `retention` | Retention: how long rows are kept, and why | optional |
| `design` | Design (**still read**; retired: move it to Decisions or Purpose) | retired |
| `roleChoice` | Role choice (**still read**; retired: move it to Decisions) | retired |
| `grainChoice` | Grain choice (**still read**; retired: move it to Decisions) | retired |

`decisions`, `openQuestions`, `sourceOfTruth`, `freshness`, `knownIssues` and `retention` are new in 2.0: an ERD Studio from before 2.0 does not read them, and when it clears the last of the six keys it knew it removes the whole `rationale:` map, these keys included, so a team should upgrade together. ERD Studio 2.0 removes a cleared key only, and the map only when no key at all is left.

#### Metadata (`meta`)

Optional map on a table and on any column, named after and shaped like dbt's `meta:`. Keys are strings; values may be text, numbers, booleans, `null`, lists or nested maps (`MetaValue = string | boolean | null | MetaValue[] | { [key]: MetaValue }`; numbers are read as their source text, like every other field). A `meta` that is not a map, or is an empty map, is ignored.

- **Never compared with dbt.** `meta` is logical-only: the physical stage does not read dbt's `meta:`, and discrepancy reports, `erd-studio diff` and sync plans ignore it.
- **Fields.** A `meta` key is a field of the team's own: [`fields.yml`](#field-list-erd-studiofieldsyml) gives it a label, a type and guidance, and a key the list does not name still shows, under **Not in your list**. The column field `business_rule` lives here too. A yes-no field is a YAML boolean (`pii: true`).
- **Canvas.** The Detail panel's fields (for the table, and inside each expanded column row) list every entry. Top-level text values can be added, edited and removed there, and a choice or yes-no field gets a dropdown; nested maps, lists and `null` are shown read-only — edit them in the file.
- **Writes are surgical.** A canvas edit rewrites only the top-level key that changed; comments, unquoted numbers, nested values and aliases elsewhere in `meta` stay byte-identical. Removing the last key removes `meta`.
- **Hover.** On the canvas, hovering a table's name lists its `meta`; hovering a column shows the column's under its description.
- **AI assistants** keep every existing entry. They fill the fields `fields.yml` lists (copying a `filled_by: dbt` field from dbt's `meta:`, never a `left_out` key; a `filled_by: people` field only with a value the user gives); without a list they add or change only the keys the user asks for and never copy dbt's `meta:` unasked. A team's older metadata list (a `## Metadata` section in `modelling-approach.md`, below) is still followed until it moves into `fields.yml`.
- **dbt's own `meta:`** is read only by `erd-studio inventory` — `models[].meta` / `columns[].meta` (the schema yml over the manifest per key, and `config: meta:` over `meta:`, as dbt merges them) plus the project-wide `conventions.meta` summary of keys, counts, kinds and examples — so the setup guide can offer to carry it across. The physical stage still never shows or compares it.
- **`meta.dbml` (written by Import DBML…).** Not a new field: an ordinary `meta` entry under the key `dbml`, holding what an imported DBML file said that ERD Studio has no field for, so a later DBML export carries it back out (inside `meta_json`). On a column: `not_null`, `unique`, `increment` (each `true`), `default` (the value as text; an expression in backticks; in a `.dbml` table these four are DBML's own `not null`, `unique`, `increment` and `default` settings), `checks` (a list of expressions, or `{ name, expression }`), `enum` (the enum type's values), `name` (the original name, when it had to change) and `properties` (the file's own custom properties, by their original key). On a table: `indexes` (each `{ columns, unique?, name?, type?, note? }`; the primary key is `isPrimaryKey` instead), `checks`, `header_color`, `alias` (DBML's `Table x as y` alias, not the warehouse `alias`), `name` (the original name, when it had to change and could not be the warehouse `alias`) and `properties`. ERD Studio reads nothing from it and it is never a field: the Detail panel shows it read-only as **Kept from DBML import**, and AI assistants keep it as it is. The import writes nothing else that is new: tables, columns, relationships and the subject area file are the usual format. The DBML mapping itself is in [Leaving ERD Studio](leaving-erd-studio.md).

### Relationships

A relationship is stored in exactly one place: the YAML of the table holding its foreign key (`relationships:`) or a subject area JSON (`logical.relationships`). See [Where relationships live](#where-relationships-live).

```jsonc
{
  "fromModel": "fct_order_line",
  "fromColumn": "customer_id",
  "toModel": "dim_customer",
  "toColumn": "customer_id",
  "cardinality": "many-to-one"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `fromModel` | string | Yes | Table containing the FK (the "many" side for many-to-one). |
| `fromColumn` | string | Yes | FK column name on the from table. |
| `toModel` | string | Yes | Referenced table (PK side). A relationship whose `toModel` has no table file is not drawn. |
| `toColumn` | string | Yes | Referenced PK column on the to table. |
| `cardinality` | string | Yes | One of `"many-to-one"`, `"one-to-one"`, `"one-to-many"`, `"many-to-many"`. `"one-to-many"` is deprecated in a table YAML: still read, but ERD Studio never writes it there (see the direction convention), and the JSON schema marks it. |
| `role` | string | No | A label for what the link means, e.g. `"order date"` and `"ship date"` for two columns pointing at the same date dimension. Trimmed, at most 60 characters, drawn on the line. A label only: not part of the identity. |
| `compositeKey` | string | No | Groups entries into one composite foreign key (see [Composite foreign keys](#composite-foreign-keys)). Trimmed, 1–64 characters, compared without case. A blank or non-string value is ignored (the entry reads as a single link and the bytes stay). Grouping only: not part of the identity. |

**Spelling:** table and column names in a relationship match the tables' and columns' real names ignoring case, and are drawn with the real spelling; ERD Studio writes the real spelling the next time it changes that entry.

**Identity key:** the composite `(fromModel, fromColumn, toModel, toColumn)` must be unique within the subject area — and the same two columns may not be joined twice in opposite directions either: that is one link, drawn once.

**Direction convention:** `fromModel` holds the FK (the "many" side), `toModel` holds the PK. A `one-to-many` is the same relationship read from the other end, so it is stored with its ends swapped as `many-to-one` (`canonicalRelationship` in `@erd-studio/core`, issue #133). `one-to-one` and `many-to-many` keep the direction they were drawn in. **Keys win:** a `many-to-one` whose `fromColumn` is its table's whole primary or natural key, pointing at a column of a table whose own whole key is a different column, contradicts the keys (that column holds each value once, so it cannot be the many side). The canvas refuses a ⇄ that would write one and the New Relationship dialog warns before creating one (**Create anyway**); the move command turns one round. One already saved — ERD Studio 1.6.7 could save it — is **never turned round on read** (a user may keep one on purpose): it is drawn as stored and flagged (`keysContradict: true` on the `DisplayRelationship`, a `one-to-many` read as the `many-to-one` it means, a composite judged on its column sets and flagged on every member, logical stage only). The canvas shows an amber ⚠ on the line and in the details panel ("This starts at dim_customer's key (customer_key), so it was probably drawn backwards.") with **Turn round** (⇄, one undo step); opening such a diagram offers to turn them all round once a session (**Turn Round**, **Review…**, **Not Now**, **Don't Ask Again**), writing nothing until a pick; the DBML and Mermaid exports carry the same sentence as a `//` / `%%` comment above the link; `erd-studio doctor` lists them (`erd.backwardsRelationships`) with a `turn-round-relationships` next step. The Confluence viewer shows no ⚠. Without a key flagged on the target (or, on the canvas, the CLI and exports, a dbt `unique` test) there is no certainty, and nothing is turned round or flagged.

**Which side holds the key** comes from evidence, never from the order a line was drawn in: first the tables' own key flags (a column set equal to a table's full `isPrimaryKey` set, or its full `isNaturalKey` set, is its whole key; in a table that flags any key, any other set is not), then — only for a table that flags no key — dbt's tests (a `unique` test, a `unique_combination_of_columns` equal to the set, a column a `relationships` test leaves). Flags always win over dbt. With neither, the New Relationship dialog asks which side holds the foreign key.[^winner]

Entries missing any of the four string endpoints are dropped on read with a console warning; an unrecognised `cardinality` falls back to `many-to-one`.

[^winner]: When the same link is stored twice, the copy drawn is chosen with the same evidence (the canvas and `erd-studio diff` pass dbt's tests; the read-only viewer cannot). The only state where they can differ is a link stored twice in the Table Library, with neither end flagged, in disagreeing directions — an ERD Studio 1.6.7 leftover that **Move Relationships to Table Library** settles.

#### Self-references

A table may point at itself, e.g. an employee's manager. It is stored in the table's own file, and a column never points at itself:

```yaml
# logical-models/employee.yml
relationships:
  - fromColumn: manager_id
    toModel: employee
    toColumn: employee_id
    cardinality: many-to-one
    role: manager
```

#### Composite foreign keys

A foreign key over several columns (a Data Vault PIT or bridge, a multi-column natural key) is one entry per column pair, all sharing one `compositeKey`, stored together on the FK side like any relationship:

```yaml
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
    role: as of          # the group's role is the first entry's, and is written on every entry
```

Entries sharing a `compositeKey` (without case) form one composite — in one table file from one table, or in one subject area file from one `fromModel` — when there are 2–8 of them, all point at the same `toModel`, all have the same cardinality (`many-to-one` or `one-to-one`, never `many-to-many`), and no column is used twice at either end. A valid composite is drawn as one line listing its pairs; otherwise each entry is drawn as a single link and a warning is logged. ERD Studio names a new one `fk_<toModel>` (then `_2`, `_3`, … in that file). An edit, ⇄ or delete of the line acts on every entry; removing one of its columns removes the whole composite.

**Older versions.** ERD Studio 1.6.7 and earlier read each entry as a separate relationship, and drop `compositeKey` and `role` when they save that table — every column pair is kept. Editing one of those links and adding the other pairs back groups them again.

**dbt.** The physical stage reads a composite foreign key from a dbt ≥ 1.9 model-level `foreign_key` constraint (`columns`, `to: ref(...)`, `to_columns`) or a `dbt_constraints.foreign_key` test (`fk_column_names`, `pk_table_name`, `pk_column_names`), from schema yml and the manifest. Compare to Physical matches each pair as its own link; a composite dbt does not declare is one informational difference, and `erd-studio diff` reports it as an advisory `declare-composite-foreign-key` fix (blocking only with `--strict`).

#### Where relationships live

**In the Table Library (the default for a new project, issue #126).** A relationship is written once, into the YAML of its `fromModel` — the table holding the foreign key — with the same fields minus `fromModel`. Adding a new fact therefore only ever changes the fact's own file:

```yaml
# logical-models/gold/fct_order_line.yml
name: fct_order_line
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
```

Every subject area whose `logical.models` holds both `fct_order_line` and `dim_customer` draws it; a subject area missing either does not. Editing it on any canvas changes every diagram that shows it, and deleting it deletes it everywhere. The same two columns stored in both tables' files (either way round, as ERD Studio 1.6.7 could leave them), or twice in one file, are drawn once, from the copy on the many side; an edit, ⇄ or delete acts on the link, folding every copy into one entry in its home with the line's role (⇄ is refused while two copies carry different roles). Deleting a link another diagram still draws from a copy of its own names that diagram; its copy is left for you. Renaming a table or column, or removing a column, rewrites the entries in other table files that point at it. Removing a table from one subject area leaves its relationships in the library.

**Per subject area.** A project whose subject area files already hold relationships keeps adding them there, so teammates on a version before this one go on seeing every edge. It opts in with **ERD Studio: Move Relationships to Table Library**: every v5 subject area's relationships are stored once in the YAML of the table holding each one's foreign key and taken out of the subject area files, writing the files directly (undo with source control). The same command moves a library entry stored on its "one" side (a `one-to-many`, written before issue #133, or a `many-to-one` ERD Studio 1.6.7 saved backwards: from its table's whole primary or natural key to a column of a table whose own whole key is a different column — see "Keys win") to the table on its many side, as `many-to-one`, keeping its role. It moves that one entry, never another copy of the link in the same file. When another copy of the link, in either file, disagrees, both are left in place and listed; a table file whose `relationships:` list has comments, YAML anchors or aliases, or entries ERD Studio cannot read is not rewritten, and is named instead. Opening a diagram in such a project offers the move (once a session, with **Don't Ask Again**) when at least one relationship's two tables sit together in more than one subject area. Before writing, the command explains why and where each relationship goes; a relationship the subject areas define with different cardinalities is a **conflict**, and the user picks the cardinality every diagram will use (naming the diagrams behind each) or leaves it in the subject area files for a later run. A definition is the cardinality, the role, and — for a `one-to-one` — which end holds the foreign key, so two diagrams labelling a link differently, or drawing a one-to-one from opposite ends, is a conflict too; a `many-to-many` drawn opposite ways round is one link, stored from its lower `table.column` end. Diagram copies the keys contradict are stored turned round, so a second run has nothing to do. A diagram copy of a link the Table Library already defines is taken out, and listed when it says something different (the library's version is the one every diagram already draws); a role only a diagram gives it moves onto the library entry. Every entry turned round is listed in the preview.

**Which one applies** is decided by what is on disk, like layer folders: the library is used once **any** table file holds a `relationships:` list, or when **no** subject area file holds a `logical.relationships` entry.

**Reading.** A subject area draws its own `logical.relationships` first, in order, then the library relationships between its tables. When both define the same endpoints (ignoring case) it is drawn once, with the library's cardinality, and a warning names the disagreement. A subject area file holding the same link twice draws it once, from the same copy whatever the entry order. When they join the same two columns in opposite directions, it is drawn once, as the library stores it.

### View Config (`viewConfig`)

Persisted UI layout state. Safe to leave as `{}` — the extension auto-positions tables that lack a position entry. When **no** table in the subject area has a position (a brand-new subject area written with `viewConfig: {}`), the canvas instead runs its ELK auto layout when the subject area opens. Opening writes nothing: that layout is saved with the user's first edit of the layout (a drag, **Layout**, adding or removing a table), in that one undoable edit, or at once when the user just created the subject area with an ERD Studio command (**New Diagram…**, an import, **Import from dbt**). The user can re-run it any time with **Layout** / Shift+L.

```jsonc
{
  "showFkEdges": true,
  "layoutOptions": { "elk.algorithm": "mrtree", "elk.direction": "DOWN" },
  "positions": {
    "dim_customer": { "x": 100, "y": 200 },
    "fct_order_line": { "x": 400, "y": 50 }
  },
  "annotations": [
    { "id": "uuid", "text": "Build note", "x": 300, "y": 50, "color": "yellow", "linkedModel": "dim_customer" }
  ]
}
```

| Field | Description |
|-------|-------------|
| `showFkEdges` | Whether FK edges are drawn. |
| `layoutOptions` | ELK layout options as string key/value pairs. |
| `positions` | Node positions keyed by table name. Each entry must have finite numeric `x` and `y`; malformed entries are ignored on read and the table is auto-positioned. |
| `annotations` | Free-form canvas post-it notes. `id`, `text`, `x`, `y` required; `color` is one of `yellow`, `blue`, `green`, `pink`, `orange`; `linkedModel` draws a dashed edge to that table. |

> **Preserve existing positions.** When adding tables to an existing subject area, do not clear or rewrite `viewConfig.positions`. The extension computes positions for new tables automatically.

### Editing Quick Reference

| To... | Edit |
|-------|------|
| Add/remove/rename a column, change type or PK/FK/NK/SCD flags | the table's yml (`logical-models/{name}.yml` or `logical-models/{folder}/{name}.yml`) |
| Change grain, modelRole, description, rationale, meta | the table's yml |
| Add a table to a subject area | Subject area `.json` → append the name to `logical.models` **and**, if no file for the name exists in any folder, create `logical-models/{layer}/{name}.yml` for the subject area's layer |
| Remove a table from a subject area | Subject area `.json` → remove the name from `logical.models` and its relationships from `logical.relationships` |
| Add/remove/edit a relationship | The FK table's `.yml` → `relationships:` when the project keeps relationships in the Table Library, else subject area `.json` → `logical.relationships` |
| Rename a subject area | Rewrite `domain` in the raw JSON and rename the file; never re-serialise a resolved subject area (that inlines table bodies and produces a hybrid file) |

### Validation Rules

1. Write `schemaVersion` `6` with the v6 names, or `5` with the v5 names, as `erd-studio doctor`'s `erd.naming` says (see [Schema v6](#schema-v6-the-table-naming)). Versions below 4 and top-level `models` arrays are rejected; version 4 is accepted only until migrated.
2. `layer` must match an `id` in `layers.json`.
3. Every entry in `logical.models` (v6: `logical.tables`) must be a string. Mixed string/object arrays are rejected.
4. Each referenced table should have a `logical-models/{name}.yml` or `logical-models/{folder}/{name}.yml`; a missing file renders as a placeholder with a warning.
5. Relationship identity `(fromModel, fromColumn, toModel, toColumn)` must be unique, in either direction, and both tables should be in `logical.models`.
6. `viewConfig` must be at the root of the document.

**Unresolved git merge conflicts.** A subject area or table file that still holds git's conflict markers — a `<<<<<<<` line, then `=======`, then `>>>>>>>` (a diff3 `|||||||` section between the first two is fine) — and so does not parse is reported as a merge conflict, with the line of the first `<<<<<<<`, rather than as invalid JSON or a YAML error: the canvas says so (and loads by itself once the file is resolved and saved), a table file's node reads "Unresolved git merge conflict on line N", `erd-studio diff` / `export` report the error code `merge-conflict`, and `erd-studio doctor` lists the file under `conflictedDomainFiles` (a table file under `unreadableModelFiles`, with `mergeConflict: true`). A file that parses is never reported, whatever its text contains. Keep one side of each conflict, save, then `git add` the file; when only `viewConfig.positions` conflicts, either side is safe to keep.

**A JSON mistake or an empty file.** A subject area file that is not valid JSON (a trailing comma, a missing comma, a file cut short) opens on a screen that names the file within the project and the line and column of the mistake, with **Open at Line N** to go straight to it; a file that stays empty says so. Both are problems in the file, not in ERD Studio: fix it and save, and the diagram reloads by itself.

### Complete Example

File: `.erd-studio/silver/sales.json`

```json
{
  "schemaVersion": 5,
  "domain": "sales",
  "layer": "silver",
  "description": "Sales subject area covering customers, products, and order transactions",
  "modelFolder": "models/silver",
  "logical": {
    "models": ["dim_customer", "dim_product", "fct_order_line"],
    "relationships": [
      { "fromModel": "fct_order_line", "fromColumn": "customer_id", "toModel": "dim_customer", "toColumn": "customer_id", "cardinality": "many-to-one" },
      { "fromModel": "fct_order_line", "fromColumn": "product_id",  "toModel": "dim_product",  "toColumn": "product_id",  "cardinality": "many-to-one" }
    ]
  },
  "viewConfig": {}
}
```

File: `.erd-studio/logical-models/silver/fct_order_line.yml`

```yaml
name: fct_order_line
schema: silver
description: "Order line items capturing each product sold in a transaction"
grain: "One row per order line item"
modelRole: transaction-fact
rationale:
  purpose: "Core transactional fact for revenue, volume, and margin analysis"
  measures: "line_amount and quantity are additive; unit_price is non-additive"
columns:
  - name: order_line_id
    dataType: "INTEGER"
    description: "Surrogate key"
    isPrimaryKey: true
  - name: customer_id
    dataType: "INTEGER"
    description: "FK to dim_customer"
    isForeignKey: true
  - name: product_id
    dataType: "INTEGER"
    description: "FK to dim_product"
    isForeignKey: true
  - name: quantity
    dataType: "INTEGER"
    description: "Units ordered"
    additiveType: additive
  - name: unit_price
    dataType: "DECIMAL(18,2)"
    description: "Price per unit at time of sale"
    additiveType: non-additive
  - name: line_amount
    dataType: "DECIMAL(18,2)"
    description: "Net line total"
    additiveType: additive
```

## Shared by both formats

`layers.json`, the field list (`fields.yml`), table templates, `modelling-approach.md`, the naming conventions and the physical stage are the same in a DBML and a YAML/JSON project.

### Team modelling approach (`.erd-studio/modelling-approach.md`)

An **optional**, free-form markdown file recording how the team models data: the technique (Kimball dimensional modelling, Data Vault 2.0, Inmon/3NF, One Big Table, Activity Schema, dbt's staging/intermediate/marts layering, or house rules), the user's own description in their words, the concrete rules, how each rule maps onto the fields (`role`, `grain`, `scd_type`, `additive_type`, `natural_key`, `decisions`, …; the list itself is [`fields.yml`](#field-list-erd-studiofieldsyml)), the sources consulted and the date. The `/erd-studio-setup` guide writes it after asking the user; it can also be written or edited by hand.

It is guidance for AI assistants only. **The extension never parses it**: it is not a subject area, a layer or a table, the canvas and the diff ignore it, and a project without one is valid. AI assistants editing ERD Studio files should read it first when it exists and follow it (the harness skill says so); where a rule conflicts with a request, they should say so and ask which wins. An optional **Target-design backlog** section lists improvements the team wants in the dbt project; differences between logical and physical listed there are intentional, and assistants report them as backlog items instead of "fixing" them. The logical fields still describe what dbt does today — a target that no diff can show (history, keys, grain) is kept in the table's Decisions and the backlog, not in `scdType` / key flags, because the physical stage copies those flags from logical.

**The team's metadata list now lives in [`fields.yml`](#field-list-erd-studiofieldsyml).** A **Metadata** section written by an earlier setup guide (a table of **Key**, **On**, **Values** and **Source**) is **still read** by AI assistants, and followed while `fields.yml` lists no field of the team's own; the assistant offers once to move it into `fields.yml`, shows the result, and removes the old section on a yes. Each of its columns has a place there: **Key** is `key`; **On** is the list it sits in (`tables`, `columns`, or both); **Values** is `type: choice` with `values`, or `type: yes-no`; **Source** `dbt` is `filled_by: dbt` and `the team` is `filled_by: people`; a **Left out** line is `left_out`. A file holding only a title is valid: no technique agreed yet, so the guide still detects the style.

### Field list (`.erd-studio/fields.yml`)

A table's grain, purpose and decisions, its owner and how sensitive it is: the **fields** a project records, in one optional YAML file directly in `.erd-studio/`, committed with the model so every teammate's canvas and every assistant use the same list. ERD Studio ships a catalogue of built-in fields; the file picks from it, rewords what it likes and adds the team's own. **Without the file a project uses the starting set**: on tables `grain`, `purpose`, `decisions`, `open_questions`, `role`, `scd_strategy`, `measures`; on columns `natural_key`, `scd_type`, `additive_type`. ERD Studio never writes `fields.yml`: write it by hand, let the `/erd-studio-setup` guide propose one, or run **ERD Studio: Customise Fields…**, which opens it (with no file, it opens the starting set as an unsaved file, with examples of fields of your own, personal data among them, as comments to uncomment).

```yaml
version: 1
tables:
  - grain                          # a bare name: a built-in, as shipped
  - purpose
  - key: decisions                 # a built-in, in your own words
    guidance: Choices finance signed off, and why.
  - open_questions
  - role
  - scd_strategy
  - measures
  - key: owner                     # your own fields from here
    label: Owner
    type: value
    guidance: The team that owns it, e.g. crm-team.
    filled_by: dbt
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
    filled_by: dbt
left_out: [dimension, metrics]     # dbt meta: keys that are another tool's settings
data_types:                        # optional: the data types a column can be given
  short_string: varchar(10)        # a name the type list shows: the type written to the file
  long_string: varchar(255)
  money: decimal(18,2)
```

| Key | Meaning |
|---|---|
| `version` | `1`. Leave it out and it reads as 1; a newer one is read for what this release understands (`doctor` warns) |
| `tables`, `columns` | The fields on tables and on columns, in the order the Detail panel shows them. Leave a list out to use the starting set's for it (a file that only adds table fields keeps the column flags); `tables: []` means none |
| a bare name (`- purpose`) | a built-in field exactly as ERD Studio ships it, so a later release's better label or guidance reaches it |
| `key` | the setting's name in the table file: lower case letters, digits and `_` (DBML lower-cases setting names), not a reserved name (below). A built-in's key with `label`, `guidance` or `filled_by` rewords that built-in; its type, values and `show_for` never change |
| `label` | what the canvas calls it. Built-ins have one already |
| `type` | `text` (the default: a sentence or two, a text box with the guidance as its placeholder), `value` (one short value with no fixed list, like a team: a one-line box), `choice` (one of `values`: a dropdown) or `yes-no` (true or false: a yes or no dropdown) |
| `values` | for a choice: the only values allowed, in dropdown order (at least two) |
| `guidance` | one sentence: what to write. The canvas placeholder and the assistant's instruction, so the two never drift apart |
| `filled_by` | `anyone` (the default: people or the AI), `people` (an assistant writes only a value the user gives it) or `dbt` (copied from the dbt model's `meta:`, never typed in; with no value in dbt, nothing is written). A hint for people and assistants: the canvas edits every field the same way |
| `show_for` | `all` (the default), `dimensions` or `facts`, read from the table's role (dimensions: `conformed-dim`, `domain-dim`, `gold-dim`, `reference`; facts: the five fact roles). A table with no role shows both. A field with a value always shows |
| `left_out` | dbt `meta:` keys that are another tool's settings, never copied or offered. A table that has one still shows it |
| `data_types` | Optional. The data types a column can be given: `<name>: <type>`, in the order the canvas lists them. With at least one, the column type list (on a table, in the Detail panel, in New Table) offers these **in place of** the built-in types; without the section it offers the built-in ones. Picking `short_string` writes `varchar(10)` to the table file, and the canvas shows `varchar(10)`: the name is only how the list offers it. A list works too, where an entry is a type on its own (`- decimal(18,2)`) or one `name: type` pair. The type list always has a box for any other type, and a column keeps whatever type its file already has. Quote a type that holds a colon and a space (`"struct<a: int>"`) or starts with a symbol, as YAML needs. Still read: a file without it, exactly as before; a release before `data_types` ignores the section |

**The built-in fields** (`role`, `grain` and the column flags are the settings of the same names; the text fields are the YAML `rationale` keys):

| Field | Key | Type | Default | Guidance |
|---|---|---|---|---|
| Grain | `grain` | text | on | One row per ___. The one sentence that says what a row is. |
| Purpose | `purpose` | text | on | Who uses this table and the question it answers. |
| Decisions | `decisions` | text | on | A choice a later editor might undo, and why. |
| Open questions | `open_questions` | text | on | What is still undecided. Assistants ask about these and never guess. |
| Table role | `role` | choice | on | Which kind of table this is: conformed-dim, transaction-fact, … |
| History | `scd_strategy` | text, dimensions | on | How this dimension keeps history: which columns track changes and which overwrite. |
| Measures | `measures` | text, facts | on | How the measures add up: which sum across every dimension and which do not. |
| Source of truth | `source_of_truth` | value | off | The system this data is mastered in. |
| Freshness | `freshness` | text | off | How fresh it must be, and how often it loads. |
| Known issues | `known_issues` | text | off | Data problems a consumer should know before trusting a number. |
| Retention | `retention` | text, people only | off | How long rows are kept, and why. |
| Natural key | `natural_key` (columns) | yes-no | on | The business identifier, like an order number or a customer code. |
| SCD type | `scd_type` (columns) | choice `0`, `1`, `2`, dimensions | on | 0 never changes, 1 overwrites, 2 keeps history. |
| Additivity | `additive_type` (columns) | choice, facts | on | Additive, semi-additive or non-additive. |
| Business rule | `business_rule` (columns) | text | off | How the value is worked out, in business terms. |
| Design, Role choice, Grain choice | `design`, `role_choice`, `grain_choice` | text | **retired** | still read and shown, marked Retired, never offered: move the text to Decisions (Design also to Purpose) |

- **Where values live.** A `.dbml` table holds one quoted setting per field that has a value, `<key>: '<value>'`, on the `Table` line or on the column ([Table file](#table-file-layertablesschemanamedbml)); an empty field is not written. A YAML table keeps the built-in text fields in `rationale:` (camelCase keys) and every other field in `meta:` ([Metadata](#metadata-meta)).
- **Reserved names** can never be a field's key: DBML's own settings (`note`, `headercolor`, `color`, `pk`, `primary key`, `unique`, `ref`, `not null`, `null`, `increment`, `default`, `name`, `type`, `check`, `update`, `delete`, …), ERD Studio's (`schema`, `alias`, `role`, `grain`, `foreign_key`, `natural_key`, `scd_type`, `additive_type`, `meta_json`, `linked_table`, `json`, `dbml`), `constructor` and `__proto__`, and anything starting `erd_`, `rationale_` or `meta_`.
- **Nothing is hidden.** A field with a value always shows, on the list or not: a retired field marked **Retired**, any other setting or `meta` key under **Not in your list**. Removing a field from the list never deletes a value.
- **On the canvas.** A mistake in the file is said in the strip above the diagram, with the line to open: a file that does not read (the canvas then shows the built-in fields and data types until it is fixed), or an entry that is skipped. Warnings are only in `doctor`.
- **Checks.** `erd-studio doctor` reports the file's problems (`erd.fields`: a reserved, misspelt or duplicated key is an error, with the next step `fix-fields-file`; a name that is not a built-in is a warning naming the closest one) and the values' (a choice value outside its list, a field under two spellings, old spellings, retired fields, fields the list does not name). With a custom `erdStudio.semanticDir`, the file is `<that folder>/fields.yml`.
- **Updates.** A new release never edits the file: a bare name picks up a built-in's improved wording, a reworded built-in keeps yours, and a new built-in is not added to your list. With no file, the current release's starting set applies, so writing the file pins your choice.

### Layers File (`.erd-studio/layers.json`)

```jsonc
{
  "schemaVersion": 1,
  "layers": [
    { "id": "silver", "label": "Silver", "abbreviation": "SLV", "color": "#a0a0a0", "creatable": true, "order": 1 },
    { "id": "gold",   "label": "Gold",   "abbreviation": "GLD", "color": "#d4a800", "creatable": true, "order": 2 }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | Yes | Lowercase identifier. Alphanumeric, hyphens, underscores. Also the directory name for that layer's subject areas. |
| `label` | string | Yes | Display name. |
| `abbreviation` | string | Yes | Short badge label. |
| `color` | string | Yes | Hex colour. |
| `creatable` | boolean | Yes | Write `true`. Kept for older versions of ERD Studio, which offer **New Diagram** only in layers where it is `true`; the current version reads and keeps the value but offers New Diagram in every layer, whatever it says. |
| `order` | number | Yes | Display order (lower first). |

Defaults if `layers.json` is missing: `silver` (`#a0a0a0`) and `gold` (`#d4a800`); a brand-new folder without dbt starts with one layer, `main`. Layer folders found on disk (a `bronze/` folder, say) join the list once **Initialize Layer Configuration** or the "Detected layers" prompt saves them.

<a id="model-templates-erd-studiotemplatesidjson"></a>

### Table Templates (`.erd-studio/templates/{id}.json`)

Templates provide preset columns when creating a table from the canvas.

```jsonc
{
  "id": "scd2_dimension",              // REQUIRED. Unique across all template files — a duplicate id is skipped with a warning.
  "label": "SCD2 Dimension",           // REQUIRED.
  "prefix": "dim_",                    // Optional. Table name prefix.
  "description": "History-tracked dimension",
  "requiresLeftEntity": false,         // Optional. Bridge templates only.
  "requiresRightEntity": false,        // Optional. Bridge templates only.
  "columns": [
    { "name": "{name}_id", "dataType": "INTEGER", "description": "Surrogate key", "isPrimaryKey": true, "scdType": 0 },
    { "name": "{name}_code", "dataType": "VARCHAR", "description": "Business key", "isNaturalKey": true, "scdType": 0 },
    { "name": "name", "dataType": "VARCHAR", "description": "Display name", "scdType": 2 }
  ]
}
```

Template columns accept the full `ColumnDef` shape: `isPrimaryKey`, `isForeignKey`, `isNaturalKey`, `scdType` (0/1/2) and `additiveType` are all carried through to the created table; invalid values are dropped.

**Placeholders:** `{name}` is replaced with the table name minus its prefix (e.g. `customer` from `dim_customer`). Bridge templates also support `{left}` and `{right}`.

If no template files exist, built-in `dimension`, `fact`, `bridge`, `scd2` and `blank` templates are used.

### Naming Conventions

| Pattern | Prefix | Example | Use Case |
|---------|--------|---------|----------|
| Dimension | `dim_` | `dim_customer` | Entity/master data |
| Fact | `fct_` | `fct_order_line` | Transactional/event tables |
| Bridge | `brg_` | `brg_order_product` | Many-to-many junctions |
| Reference | `ref_` | `ref_country` | Lookup tables |

**PK naming:** `{entity}_id`. **FK naming:** matches the referenced PK name.

### Physical Stage (Derived, Read-Only)

The physical stage is not stored anywhere. Each name in `logical.models` is resolved
against the dbt project every time the stage is opened, from up to four sources:
source files under the configured `model-paths` / `seed-paths` / `snapshot-paths`,
dbt schema `.yml` files under `model-paths`, `{target-path}/manifest.json`, and
`{target-path}/catalog.json`. None of the four is required — a project that has
never been compiled still renders real tables.

**Existence.** A table is real (not a ghost) when **any** of these holds:

- a `<name>.sql`, `<name>.py` or `<name>.csv` file sits under a configured
  `model-paths`, `seed-paths` or `snapshot-paths` directory (so seeds and snapshots
  count), **and** dbt has not disabled the dbt model;
- a dbt schema `.yml` under `model-paths` declares it;
- the compiled manifest carries a node for it;
- `catalog.json` carries a relation for it.

All of those are looked up by the table **name** first. Only when the name finds
nothing does the table's warehouse relation — `schema` plus `alias` (or the name)
— get a second chance against the manifest's `schema` + `alias`, then the
catalog's `metadata.schema` + `metadata.name`. The pair is always matched
together, never the alias alone (a silver `date` is not a gold `date`), a table
with no `schema` never takes that route, and a relation two dbt models share is
ambiguous and matches neither. A table found this way keeps its logical name on
the canvas, and its relationship tests are drawn on it.
A table found in none of those is still emitted, as a **ghost** with no columns —
the design references something the dbt project does not have. A dbt model dbt has
**disabled** lands in the manifest's `disabled` section and `ref()` to it fails,
so a bare source file does not make it exist; with no other evidence it ghosts
with a "disabled" reason instead. Ghosting means "not in your dbt project", never
"you have not run `dbt compile` lately". Vendored directories (`dbt_packages`,
`dbt_modules`, virtualenvs) are excluded from the file walk.

A table known **only** by the file that defines it is a real node with **zero**
columns — nothing has stated its shape, and seeding it from the logical design
would invent one. Sync comparison skips such a table rather than reporting every
logical column as missing; that suppression is automatic and separate from
`stubColumns`, which is the user's own switch for deliberately partial tables.

**Columns** come from two *kinds* of source:

| | Source | Role |
|---|--------|------|
| Declared | schema `.yml` when present, otherwise the manifest's copy of it | One source — the manifest's column list is a compiled copy of the same yml patch, so where they disagree the manifest is merely stale. |
| Observed | `catalog.json` | An independent look at the warehouse relation, so where it disagrees with the yml that is information. |

When a catalog relation resolves, the rendered list is their **union**: catalog
order first, then any declared column the catalog has not seen. With no catalog it
is the declared list alone. A column present in both keeps the **declared**
spelling — Snowflake reports UPPERCASE column keys and they never win the label.

The catalog is only as fresh as the last `dbt docs generate`, which is exactly why
it never *replaces* the declared list: a column added to the SQL and the yml an
hour ago would otherwise vanish from physical and be proposed for deletion by a
sync plan. The union's opposite cost is milder — a yml documenting a column the
warehouse does not have renders a physical column nothing has verified.

**Per-column fields.**

| Field | Precedence |
|-------|-----------|
| `dataType` | `catalog.json` → declared `data_type:` → the manifest's copy of it → blank |
| `description` | `.yml` description → manifest description → catalog column `comment` (`persist_docs` writes the dbt description *into* that comment, so it ranks last) |
| PK/FK/NK, `scdType`, `additiveType` | Carried forward from the logical table — dbt yml does not carry them |
| `meta` | Carried forward from the logical table, shown only (never read from dbt, never compared, never saved) |

A column typed on only one stage is reported as **`undeclared`**, not as a type
mismatch; writing `data_type:` into the schema yml, or running
`dbt docs generate`, is what fills it in.

**Table-level fields.** `alias` is the manifest's `alias` when dbt builds the dbt model
under another name, then a catalog relation named otherwise, then the logical
`alias`. `schema` is the manifest's `schema`, then the catalog's
`metadata.schema`, then blank — it cannot be derived from the filesystem (it needs
`generate_schema_name` and `profiles.yml`). The node badge always names the ERD
**layer** the table lives in; the schema is in its hover card and, when it is not
the layer's name, a dim prefix of the table name (`analytics_gold.fct_order`). With
neither artifact the hover card says no dbt schema was resolved. Every real physical table
also carries **provenance**: which sources contributed its columns, and which one
supplied its types. That is runtime state shown on the node and in the detail
panel; it is never written to disk.

**Relationships** are derived from **dbt relationship tests** — the union of those
declared in `.yml` files and those in the manifest, deduped, never copied from
logical. Cardinality comes from `unique` / `dbt_utils.unique_combination_of_columns`
tests merged from the same two sources (no `unique` test = "many" side). Only
relationships between tables **within the same subject area** appear. `catalog.json`
holds no constraint or foreign-key information, so it contributes no edges.

**Comparing without the canvas.** Nothing in this file format changes for tooling,
but there is a headless equivalent of the canvas's **Compare**. The `erd-studio` helper
(`dist/cli.js`, installed to `~/.erd-studio-cli/bin/erd-studio` by **ERD Studio: Set Up My
AI Helper**) is read-only. `erd-studio diff --domain .erd-studio/{layer}/diagrams/{domain}.dbml --json` (the `.json` diagram in a YAML project),
or `--all`, builds both stages exactly as described above and runs the same comparison
as the canvas, because both call the same code. It reports each difference as a fix
that brings the logical side in line with dbt, naming the file to change: the table's
`.dbml` file (`{layer}/tables/{schema}/{name}.dbml`) or `logical-models/{name}.yml` for columns and types, and for relationships the relationships file that holds the Ref (or, for a new one, the file a new Ref of the FK table goes in), the FK table's yml or the subject area file, wherever the project keeps them. A relationship matches whichever end dbt tests it from. It exits `0` when there are no blocking differences and `1` when there are.
A column that dbt has no type for yet is advisory, not blocking, unless you pass
`--strict`. `erd-studio inventory --models a,b --json` prints the physical shape of the
named dbt models, as a starting point for new table files. The `/erd-studio-setup` Claude Code
skill uses both commands. It writes the files described in this reference with the
assistant's normal Edit/Write tools, never through the helper, and runs `diff` until it is
clean.

### Editor Support (JSON Schemas)

Each hand-editable JSON or YAML file (`layers.json`, `fields.yml`, templates, and the YAML/JSON files of projects from before 2.0) has a JSON Schema (draft-07) in [`schemas/`](../schemas). It gives completion, hover descriptions and warnings for undeclared properties and invalid values. `.dbml` files have none: the DBML parser and `erd-studio doctor` check them instead.

| File | Schema |
|------|--------|
| `.erd-studio/{layer}/{domain}.json` | [`domain.schema.json`](../schemas/domain.schema.json) |
| `.erd-studio/logical-models/[{folder}/]{name}.yml` | [`logical-model.schema.json`](../schemas/logical-model.schema.json) |
| `.erd-studio/tables/[{folder}/]{name}.yml` | [`logical-model.schema.json`](../schemas/logical-model.schema.json) |
| `.erd-studio/layers.json` | [`layers.schema.json`](../schemas/layers.schema.json) |
| `.erd-studio/fields.yml` | [`fields.schema.json`](../schemas/fields.schema.json) |
| `.erd-studio/templates/{id}.json` | [`template.schema.json`](../schemas/template.schema.json) |

**In VS Code** the extension associates them by path (`contributes.jsonValidation` / `yamlValidation`), so nothing needs to be added to your files. JSON validation is built into VS Code. YAML needs Red Hat's [YAML extension](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml). Subject area files open in the diagram editor by default; use **Open With… → Text Editor** to edit one as JSON. Schema problems are warnings, never errors: the extension still loads what it can, as described above.

The association uses the default `.erd-studio` directory. With a custom `erdStudio.semanticDir`, or in another editor, point at the schemas yourself. Either map them in settings (`json.schemas` / `yaml.schemas` in VS Code), or add a reference to the file. ERD Studio ignores the reference. Subject area files keep a `$schema` key, and table files keep the comment, when the canvas saves them. `layers.json` is rewritten whenever layers are edited from the sidebar, which drops the key, so map that one in settings:

```jsonc
// subject area / layers / template JSON: a top-level key
{ "$schema": "https://raw.githubusercontent.com/liam-machine/erd-studio/main/schemas/domain.schema.json", "schemaVersion": 5, ... }
```

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/liam-machine/erd-studio/main/schemas/logical-model.schema.json
name: dim_customer
```

The schemas describe both namings — `schemaVersion` 6 with the v6 keys and `tables/` YAML, and `schemaVersion` 5 with the v5 keys — and still accept a version 4 subject area until it is migrated. A file mixing the two namings is flagged, because it does not open. A subject area that mixes table names with inline table objects is flagged, because it does not open. The schemas are slightly stricter than the reader: a quoted `scdType: "1"` or `isPrimaryKey: yes` still loads, but is flagged, so hand edits end up in the form the canvas writes.

Red Hat YAML matches paths with dot-folders skipped, so a project inside a hidden folder (`~/.work/shop/…`) gets no table file validation from the built-in association; map it in `yaml.schemas` instead.
