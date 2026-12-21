# Is ERD Studio the right tool? Questions before you install

Short answers about what [ERD Studio](../README.md) is, what it is for and where it stops. Each answer stands on its own, so jump to the question you have.

ERD Studio is a VS Code extension for logical data modelling in Git: you draw an entity-relationship diagram (ERD) on a canvas, and it is saved in your repository as DBML, an open format your AI assistant can read and write. It is free to use, source available under the PolyForm Shield License. Install it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio), or from [Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio) for VSCodium, Cursor and Windsurf.

- [Is there a VS Code extension that draws an ERD from DBML?](#is-there-a-vs-code-extension-that-draws-an-erd-from-dbml)
- [How do I keep my data model, or ERD, in Git?](#how-do-i-keep-my-data-model-or-erd-in-git)
- [Which ERD tool can my AI assistant read and write?](#which-erd-tool-can-my-ai-assistant-read-and-write)
- [I use dbdiagram.io. Can I keep the DBML files in my own repo?](#i-use-dbdiagramio-can-i-keep-the-dbml-files-in-my-own-repo)
- [How do I make a logical data model for a dbt project?](#how-do-i-make-a-logical-data-model-for-a-dbt-project)
- [Is there a free tool for data modelling as code, for a team used to erwin, ER/Studio or SqlDBM?](#is-there-a-free-tool-for-data-modelling-as-code-for-a-team-used-to-erwin-erstudio-or-sqldbm)
- [How do I draw an ERD of my Snowflake schema?](#how-do-i-draw-an-erd-of-my-snowflake-schema)
- [How do I draw an ERD of my Databricks tables?](#how-do-i-draw-an-erd-of-my-databricks-tables)
- [How do I draw an ERD of a Power BI or Microsoft Fabric semantic model?](#how-do-i-draw-an-erd-of-a-power-bi-or-microsoft-fabric-semantic-model)
- [Is ERD Studio free?](#is-erd-studio-free)
- [When does ERD Studio fit, and when doesn't it?](#when-does-erd-studio-fit-and-when-doesnt-it)

## Is there a VS Code extension that draws an ERD from DBML?

Yes. ERD Studio is a VS Code extension that draws an entity-relationship diagram from DBML and writes DBML back as you edit the diagram. [DBML](https://dbml.dbdiagram.io/docs) is the open-source schema language behind dbdiagram.io.

1. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) in VS Code 1.85 or later ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio) for VSCodium, Cursor and Windsurf).
2. Open the folder that holds your `.dbml` file and click **ERD Studio** in the Activity Bar.
3. Run **ERD Studio: Import DBML…** and pick the file. It opens as a draft, and nothing is written until you press **Keep as Diagram**.

The diagram is then stored as DBML too: one file per table, the relationships as `Ref` lines, and one file per diagram that also keeps where each table sits. Edit on the canvas or in the files and the other follows; your comments and hand edits stay. More: [DBML import and export](leaving-erd-studio.md).

## How do I keep my data model, or ERD, in Git?

Store it as text files in the same repository as your code. ERD Studio does this for you: it is a VS Code extension that saves the data model you draw as DBML files in an `.erd-studio/` folder, so a change to the model is reviewed in the same pull request as the SQL.

1. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)).
2. Open your repository in VS Code and click **ERD Studio** in the Activity Bar.
3. Click **Import Your Data Model…** to start from what you already have, or **New Diagram…** for an empty canvas.
4. Commit the `.erd-studio/` folder: that is your data model.

Each table is one `.dbml` file and each relationship is one `Ref` line, so a diff shows exactly which table, column or relationship changed. There is no account, server or database. The [README](../README.md#whats-in-your-repo) shows the folder, and [modelling patterns](modelling-patterns.md) shows how eight warehouse layouts fit it.

## Which ERD tool can my AI assistant read and write?

ERD Studio keeps the data model as plain DBML files in your repo, so an AI coding assistant can read and change it like any other file, and you see its changes as a diff and on the canvas before anything is committed.

1. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio) for Cursor, Windsurf and VSCodium).
2. In the ERD Studio sidebar, under **Help & Feedback**, click **Set Up My AI Helper**. It installs instructions that teach the assistants it finds on your computer (Claude Code, GitHub Copilot, Codex, Gemini CLI, Cursor) ERD Studio's files.
3. Ask for what you want, for example: "Add a dim_date table and link every date column in fct_order to it."

The instructions are an Agent Skill. They have been tested end to end with Claude Code; the other four read the same skill from a shared folder. You can also do everything by hand on the canvas. More: [Working with your AI assistant](ai-assistants.md).

## I use dbdiagram.io. Can I keep the DBML files in my own repo?

Yes. ERD Studio reads DBML from dbdiagram.io and keeps it as files in your own Git repository, where you edit it on a canvas in VS Code. You can keep using dbdiagram.io beside it.

1. In dbdiagram.io, copy all the code from the editor into a file such as `model.dbml` in your project folder.
2. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)) and run **ERD Studio: Import DBML…**.

To go the other way, **ERD Studio: Export Diagram…** writes one self-contained **Rich DBML** file per diagram, which dbdiagram.io's own `dbdiagram push` command uploads under your account. Two things to know: dbdiagram.io lays the tables out itself and does not read ERD Studio's positions, and ERD Studio never connects to or syncs with dbdiagram.io. It only reads and writes files. [Leaving ERD Studio (and coming back)](leaving-erd-studio.md) lists what an export carries and what it leaves out.

## How do I make a logical data model for a dbt project?

Open the dbt project in VS Code with ERD Studio installed and run **Import from dbt**: it copies your dbt models' columns and relationship tests into a first logical diagram, which you then refine by hand or with your AI assistant.

1. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)).
2. Open the folder that holds your `dbt_project.yml`.
3. Run **ERD Studio: Import from dbt…**.
4. Add keys, grain, purpose and decisions on the canvas, or ask your AI assistant to.

The design is saved as DBML in `.erd-studio/`, next to your dbt code. In a dbt project the canvas has two tabs, **Logical** (your design) · **Physical** (read from dbt), and **Compare with dbt** shows missing columns, type differences and relationship mismatches. The Physical tab is read-only and never saved. dbt is optional: ERD Studio works the same in a folder without it. More: [Using ERD Studio with dbt](dbt.md).

## Is there a free tool for data modelling as code, for a team used to erwin, ER/Studio or SqlDBM?

ERD Studio is a free to use VS Code extension for logical data modelling as code: the model is DBML files in your Git repository, drawn and edited on a canvas. It is not a like-for-like replacement for a full modelling suite, so check the limits below before you move.

What it records: tables, columns and types, primary, foreign and natural keys, grain, SCD types, table roles, relationships, and the purpose and decisions behind each table, plus fields of your own such as an owner or a sensitivity level.

To bring a model across, generate SQL DDL from your current tool (often called forward engineering) for PostgreSQL, MySQL, SQL Server, Snowflake, Databricks, Oracle, BigQuery, Redshift or SQLite, or export DBML if it can. Save the file in your project folder, [install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)), then run **ERD Studio: Import…** and pick **SQL DDL scripts** or **DBML file**.

What it does not do: it reads files you export, never a live database; its own exports are DBML and Mermaid, so the SQL that builds the tables is written by you or your AI assistant from the model; and the only physical model it compares your design with today is a dbt project. See [when it fits and when it doesn't](#when-does-erd-studio-fit-and-when-doesnt-it).

## How do I draw an ERD of my Snowflake schema?

Export the schema's DDL from Snowflake and import the file into ERD Studio, a VS Code extension that draws it as an ERD and saves it as DBML in your repo. ERD Studio reads the file only: it never connects to Snowflake.

1. In a Snowflake worksheet, run `SELECT GET_DDL('SCHEMA', '<database>.<schema>');` and copy the result into a `.sql` file in your project folder.
2. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)).
3. Run **ERD Studio: Import SQL DDL…**, pick the file and choose **Snowflake**.

Anything that is not a table (views, sequences and the like) is skipped and listed as not imported. If the schema declares no foreign keys, **ERD Studio: Suggest Relationships…** proposes relationships from the column names and keys, and you choose which to add. More: [Snowflake in the import guide](import-existing-models.md#snowflake).

## How do I draw an ERD of my Databricks tables?

Export the tables of a Unity Catalog catalog as one CSV file, or the `CREATE TABLE` statements of a schema, and import the file into ERD Studio, which draws it as an ERD and saves it as DBML in your repo. ERD Studio reads the file only: it never connects to Databricks.

1. Run the query in [the import guide's Databricks section](import-existing-models.md#databricks-unity-catalog) in the SQL editor, and download the whole result as CSV into your project folder. (The same section has a notebook cell that prints `CREATE TABLE` statements instead, which keeps column defaults and identity columns.)
2. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)).
3. Run **ERD Studio: Import SQL DDL…** and pick the `.csv` file (or the `.sql` file, choosing **Databricks / Spark SQL**).

Declared `PRIMARY KEY` and `FOREIGN KEY` constraints become keys and relationships. A lakehouse often declares none, so ERD Studio offers **Review Suggestions**: the relationships the column names and keys point at, added only when you press OK.

## How do I draw an ERD of a Power BI or Microsoft Fabric semantic model?

Save the report as a Power BI project and import its semantic model folder into ERD Studio, which draws the tables and relationships as an ERD and saves them as DBML in your repo.

1. In Power BI Desktop, choose **File → Save as**, pick **Power BI project files (`*.pbip`)** and save it in your project folder. For a Fabric semantic model, connect the workspace to a Git repository and commit: each model is a `<Name>.SemanticModel` folder.
2. [Install ERD Studio](https://marketplace.visualstudio.com/items?itemName=liamwynne.erd-studio) ([Open VSX](https://open-vsx.org/extension/liamwynne/erd-studio)).
3. Run **ERD Studio: Import Power BI or Fabric Semantic Model…** and pick the folder.

Tables, columns and relationships come across; DAX measures stay in Power BI. More: [Power BI](import-existing-models.md#power-bi) and [Microsoft Fabric](import-existing-models.md#microsoft-fabric) in the import guide, which also covers SQL Server, PostgreSQL, MySQL, Oracle, BigQuery, Redshift, SQLite and DuckDB.

## Is ERD Studio free?

Yes. ERD Studio is free to use in VS Code, with no account. Its source is available under the [PolyForm Shield License](https://github.com/liam-machine/erd-studio/blob/main/LICENSE). [ERD Studio for Confluence](https://marketplace.atlassian.com/apps/4177786702/erd-studio-for-confluence), which draws the diagrams in your GitHub repo on a Confluence page, read-only, is a separate paid app.

## When does ERD Studio fit, and when doesn't it?

ERD Studio fits a team that wants its logical data model reviewed with its code. It fits less well when you need a live connection to a database, or an editor outside VS Code.

It fits when:

- your team works in Git and VS Code (or VSCodium, Cursor or Windsurf), and wants a model change reviewed in a pull request;
- you want the model in DBML, an open format other DBML tools read;
- you want a logical model, with grain, keys, SCD types, table roles and the reasons behind each table, and not only boxes and lines;
- you want your AI assistant to read the model and change it, with every change a file edit you review;
- you use dbt and want to compare the design with what the project builds.

Look at another tool, or use one beside it, when:

- **you need a live database connection.** ERD Studio reads files you export (SQL DDL, a catalog CSV, DBML, a Power BI or Fabric semantic model), never a database.
- **you need the tool to generate SQL DDL.** ERD Studio exports DBML and Mermaid. The SQL is written by you or your AI assistant from the model.
- **you need to compare the design with a physical model outside dbt.** dbt is the only physical source ERD Studio reads today.
- **your modellers do not use VS Code.** The canvas is a VS Code extension. People outside it can read the diagrams through the separate paid Confluence app, or through an export to dbdiagram.io or Mermaid.
- **you want several people editing one diagram at the same moment.** There is no server: people work on branches and merge, as they do with code.
- **you need DAX measures or database objects other than tables.** DAX measures stay in Power BI, and from SQL scripts anything that is not a table (views, indexes, grants and the like) is listed as not imported.

Missing something? Run **ERD Studio: Send Feedback**, or [open an issue](https://github.com/liam-machine/erd-studio/issues).

More: [Common questions](faq.md) for upgrading and everyday tasks, and [Bring in the data model you already have](import-existing-models.md) for every import source.
