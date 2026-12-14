# Glossary

ERD Studio's screens say **table**, **Table Library** and **diagram**. Older releases said *model*, *Model Library* and *domain*, and until 2.0 the commands on a diagram said *subject area*, the word the files still use.

Since ERD Studio 2.0 a new project is stored as **DBML**, an open format, with every file under a layer folder: one `.dbml` file per table in `{layer}/tables/{schema}/`, the relationships in `{layer}/relationships/` files, and one `.dbml` file per diagram in `{layer}/diagrams/`. A project from before 2.0 keeps its YAML tables and JSON diagrams, in the new file naming (schema v6) or the old one (schema v5); every file written by any release keeps loading and stays editable. **ERD Studio: Convert Project to DBML** moves a YAML/JSON project to DBML in one undoable step (and **ERD Studio: Migrate to the New File Naming** moves a v5 YAML project to v6).

This page matches each word on screen to the name you'll find in the files and in the code. The on-disk column shows DBML first, then YAML/JSON (new naming · old naming).

| On screen | On disk (new naming · old naming) | In the code | Meaning |
|---|---|---|---|
| **Table** | DBML: one `Table {schema}.{name}` in `.erd-studio/{layer}/tables/{schema}/{name}.dbml`. YAML: one file in `.erd-studio/tables/` · `.erd-studio/logical-models/` (`{name}.yml`, or one folder down) | `SemanticTable` (core types), `DisplayTable` (what the canvas draws), `TableNode` (the canvas node) | One table in your design: its columns, keys, grain and other fields. A DBML table is its schema and its name, so two schemas may each have a table of one name; a YAML table's `name` is its identity everywhere. |
| **Table Library** | DBML: every `{layer}/tables/` folder. YAML: `.erd-studio/tables/` (new naming) · `.erd-studio/logical-models/` | `TableLibraryService`, `TableLibraryTreeProvider` (view id `erdStudio.modelLibrary`) | Every table in the project, each stored once and shared by every subject area that uses it. |
| **Diagram** (*subject area* in the files) | DBML: `.erd-studio/{layer}/diagrams/{name}.dbml`, named by its `Project`, listing its tables as `use { table {schema}.{name} } from '…'` lines (`erd_schema_version: '7'`). JSON: `.erd-studio/{layer}/{name}.json`, named by its `subjectArea` · `domain` field, listing its tables in `logical.tables` · `logical.models`; `schemaVersion` is 6 · 5 | `SemanticSubjectArea` / `UnifiedSubjectArea` (the file as read), `DisplaySubjectArea` (one stage, ready to draw), `SubjectAreaService` | One area of the business (sales, finance…): the tables it shows, its layout and, in older projects, its relationships. |
| **The data model** | Everything under `.erd-studio/` | — | All of it together: every subject area, every table and the relationships between them. |
| **dbt model** (meaning unchanged) | dbt's own files: `.sql` / `.py` under `models/`, schema `.yml`, `target/manifest.json` | `ManifestService`, `YmlParserService`, `CatalogService` | A model in your dbt project. **Import from dbt** and **Add Tables from dbt** turn dbt models into tables. |
| **Canvas** | DBML: the diagram file's `erd_layout` (positions, in its `Project`) and its `Note` blocks (sticky notes). JSON: the `viewConfig` section of the subject area file | `ErdCanvas` (`@erd-studio/renderer`), `SemanticEditorProvider` (the VS Code editor) | The picture of one subject area that you edit. |
| **Layer** | `.erd-studio/layers.json`; the `{layer}` folder a subject area file sits in, and the `layer` field | `Layer`, `LayerConfig`, `LayerService` | A stage of your warehouse (bronze, silver, gold). In DBML, the top folder of every file; its folder is the lower-case id and its display name the `label`. In YAML, optionally also a folder in the Table Library. |
| **Logical stage** | The table files (`.dbml` or `.yml`), the relationships, and the diagram files | `Stage` = `'logical'`, `buildLogicalDisplaySubjectArea` | Your design, in blue. The stage you edit. |
| **Physical stage** | Nothing: it is never saved | `Stage` = `'physical'`, `SubjectAreaService.buildPhysicalSubjectArea` | What your dbt project has, in green, read from dbt every time. Read-only. Its tab shows only when the open folder has a `dbt_project.yml`. |
| **Relationship** | DBML: a `Ref` line in a `{layer}/relationships/` file (`Ref: sales.fct_order.customer_key >? sales.dim_customer.customer_key`), stored once. YAML: a `relationships:` entry in the table YAML that holds the foreign key, pointing at `toTable` · `toModel` (no from end, since that is the file's own table), or a `logical.relationships` entry with `fromTable` / `toTable` · `fromModel` / `toModel` in a subject area file | `Relationship`, `DisplayRelationship` | A line between two tables, from the foreign key to the key it points at. |
| **Field** (*rationale* and *meta* in the files) | DBML: one setting named after the field, `<key>: '<value>'`, on the `Table` line or on a column (`purpose: '…'`, `owner: 'crm-team'`; the 2.0 pre-releases wrote `rationale_purpose`, `meta_owner`, still read). YAML: a built-in text field is a `rationale:` key in camelCase (`openQuestions`), any other field a `meta:` key | `FieldDefinition`, `FieldRow`, `resolveTableFields` / `resolveColumnFields` (core `fields.ts`); the values stay in `rationale`, `meta`, `grain`, `modelRole` and the column flags | One thing your team records about a table or a column: its grain, purpose, decisions, an owner, whether it holds personal data. Built-in fields come with ERD Studio; your own are listed in the field list. |
| **Field list** | `.erd-studio/fields.yml` (optional; without it, the starting set) | `FieldList`, `STARTING_FIELD_LIST`, `parseFieldsText` (core), `FieldsService` (the extension) | The fields this project records on tables and on columns, in the order the Detail panel shows them, and optionally the data types its columns can be given (`data_types:`). **ERD Studio: Customise Fields…** opens it. |
| **Sample data** | DBML: one `records (<column>, …) { … }` block at the end of a table's `Table` (one row per line). YAML: none | `SampleData`, `SampleCell`, `DisplayTable.sampleData` (core); `SampleDataSection`, `SampleDataTable`, `SampleRowsPeek`, `TableNodeData.sampleRowCount` (renderer) | A few example rows that show what each column holds, shown read-only on the Logical tab in the Detail panel and in the card that opens from the grid icon in a table's header on the canvas. ERD Studio keeps them in step when you rename or remove a column, and never edits a value. They may be real data. |

Other renamed keys: a table's role is `role` in DBML, `tableRole` · `modelRole` in YAML (such as `conformed-dim`), and a note's linked table is `linked_table` in DBML, `linkedTable` · `linkedModel` in JSON. Names that keep the old word in both: `modelFolder` (it is dbt's `models/` path filter), and the `--models` option of the `erd-studio` command-line helper. That helper takes `--diagram <path>`; `--domain <path>` still works as its older name.

## Marks in VS Code's Explorer

In a DBML project, each folder and file under `.erd-studio/` has a mark on the right of its name in VS Code's Explorer. Hover over a folder or file to see what it is.

| Mark | What it is |
|---|---|
| `1≡` `2≡` … | A layer folder, numbered in `layers.json` order |
| `⊞` | A layer's `tables/` folder (each table file keeps its DBML Table icon) |
| `◫` | A schema folder in `tables/` |
| `⇄` | A layer's `relationships/` folder, and each relationships file in it |
| `◇` | A layer's `diagrams/` folder, and each diagram file |

## Filtering the sidebar

The **Diagrams**, **Table Library** and **Relationships** views each have a filter icon in their title bar (**Filter Diagrams…**, **Filter Table Library…**, **Filter Relationships…**); **Cmd+F** (**Ctrl+F** on Windows and Linux) opens it too while the view has focus. The view filters as you type: only the rows that match show, under their layers and schemas, with the matched text highlighted. Every word must match, case doesn't matter, `"order line"` keeps a phrase together and `-stg` leaves out what matches it. Enter keeps the filter, Escape puts back the one you had, and the filled filter icon (**Clear Table Library Filter** and so on) shows everything again. **ERD Studio: Go to Table…** takes the same keys as the Table Library.

| Key | Views | Matches |
|---|---|---|
| plain words | all | Diagrams: a diagram's name, layer, description or a table it shows. Table Library: a table's name, warehouse name, schema, layer, owner, role or description. Relationships: either table, a column, a layer or the file that stores it |
| `layer:gold` | all | The layer, by its folder name or its label |
| `schema:sales` | all | A table's schema (Diagrams: a diagram showing a table in it) |
| `table:dim_customer` | all | A table's name (Diagrams: a table it shows; Relationships: either end) |
| `diagram:sales` | Diagrams, Table Library | A diagram's name (Table Library: the tables on it) |
| `owner:finance` | Table Library | The table's owner (its `owner` field) |
| `type:fact` | Table Library | The table's role: `fact`, `dim`, `conformed`, `snapshot`, `bridge`… |
| `col:customer_id` | Table Library, Relationships | A column name |
| `file:sales` | Relationships | The relationships file that stores it |
| `is:unused` | Table Library | A table on no diagram |
| `is:problem` · `is:cross-layer` · `is:composite` | Relationships | Needs attention · joins two layers · has more than one column pair |

A value with spaces goes in quotes (`owner:"data team"`), and `-` works before a key too (`-layer:bronze`). A key a view doesn't know is searched as plain text, and the view says so above its rows.

## Command and setting ids

Only the words on screen changed. The ids of commands, settings and views keep their old names, so your keybindings, `settings.json` and `when` clauses keep working. For example, **ERD Studio: New Diagram…** (called *New Subject Area* before 2.0) is still the command `erdStudio.createDomain`, and the folder setting is still `erdStudio.semanticDir`.

For the file formats in full, see the [file format reference](semantic-domain-json-reference.md).
