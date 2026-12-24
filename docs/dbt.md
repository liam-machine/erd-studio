# Using ERD Studio with dbt

ERD Studio is a logical modelling tool first: your design lives in `.erd-studio/` whether or not you use dbt. When the folder you open has a `dbt_project.yml` (or a dbt project below it, or sits inside one, such as its `models/` folder), ERD Studio also reads the dbt project and adds three things:

- **Import from dbt**, which turns your existing dbt models into a first diagram;
- a read-only **Physical** stage, drawn in green, showing what your dbt project has. The canvas then has two tabs, **Logical** (your design) · **Physical** (read from dbt);
- the **Compare with dbt** overlay, which shows where your design and dbt disagree.

In a folder without dbt the canvas shows only your logical design: there is no Physical tab, no **Compare with dbt** and nothing to install or run. Started your design in a folder without dbt? Move its `.erd-studio` folder into the dbt project, then open that folder to compare your design with what dbt has.

![Your data model lives in the repo, as DBML, and the canvas is a view over it. Left: the VS Code Explorer for a dbt project. Its .erd-studio folder, marked design, holds the logical model as DBML files in a silver layer folder: the orders diagram (diagrams/orders.dbml), the relationships (relationships/silver.dbml), one file per table (tables/silver/dim_customer.dbml and fct_order.dbml) and layers.json. Below it, the models and target folders, marked code and warehouse, hold the dbt SQL, schema.yml, catalog.json and manifest.json, and fct_order.sql is modified. The DBML files render and save as the ERD Studio Logical canvas, in blue: dim_customer joined one to many to fct_order, which has order_total, with the Logical · your design tab and a Compare with dbt button. The dbt project derives the read-only Physical canvas, in green, never written to disk, with the Physical · read from dbt tab and a Stop comparing button. The comparison finds two differences: order_amt is highlighted as only in the warehouse and order_total struck through as logical only, because the column was renamed in the SQL but not in the design. The fix is a one-line change to silver/tables/silver/fct_order.dbml in the same pull request.](https://raw.githubusercontent.com/liam-machine/erd-studio/main/media/readme-workflow.png)

A table drawn from a dbt model with a custom schema (`+schema` or `config(schema=…)`) goes in a schema folder of that name, the same on every machine; otherwise in a folder named after its layer.

<a id="your-first-diagram-from-dbt-no-ai-needed"></a>

## Your first diagram from dbt

1. Open your dbt project in VS Code. On a first install the **Get started with ERD Studio** walkthrough opens and takes you through the next steps.
2. Run **Import from dbt**, from the walkthrough or the Command Palette (**ERD Studio: Import from dbt…**). ERD Studio copies your dbt models' columns and relationship tests into a logical draft and opens it, laid out automatically. It draws the models that list their columns in a schema `.yml` file; if none of yours does yet, see [Models that list no columns](#models-that-list-no-columns).
3. Edit the draft by hand on the canvas, or ask your AI assistant to add keys, grain, purpose and decisions (run **ERD Studio: Set Up My AI Helper** first: see [AI assistants](ai-assistants.md)). Switch between **Logical** and **Physical** to compare your design with what dbt has.

The draft is a starting point for your design: it is saved as ordinary ERD Studio files you can change, and the Physical stage is still read from dbt every time, never saved. An empty diagram offers an **Add Tables from dbt** button that does the same for one diagram, and the **ERD** count in the status bar (for example **ERD 3**) takes you back to your diagrams at any time. Rather start blank? **New Diagram…** (in the sidebar's Diagrams view, or **ERD Studio: New Diagram…** in the Command Palette) and **Import DBML…** work in a dbt project too.

**Prefer to watch first?** The [tour](https://cdn.jsdelivr.net/gh/liam-machine/erd-studio@main/docs/assets/getting-started.mp4) (2:48), recorded in VS Code's light theme, imports a data model you already have, shows its DBML files next to your code, edits it by hand and with your AI assistant, holds on what your AI changed (the lines it wrote and the new table on the canvas), shows those DBML lines and the SQL that builds the table in one pull request, then, in a dbt project, shows **Import from dbt** and clicks **Run dbt parse**, the Physical tab and **Compare with dbt**, and ends with ERD Studio for Confluence and a short card: free to use in VS Code. The **ERD Studio Tour** tab has the same video and a short checklist. Open it any time from **Watch the Tour** in the sidebar's **Help & Feedback**, or run **ERD Studio: Watch the Tour**.

### Models that list no columns

A dbt model needs no `columns:` to run, so a young project often lists none. **Import from dbt** then tells you how many models it found, and there are two ways on.

**Draw what the warehouse has.** Once dbt has built your models, `dbt docs generate` writes their real columns and types to `target/catalog.json`. Run it, then **Import from dbt** again and choose **Draw from catalog**. The message and the draft say when the file was written, because a table changed since then has changed columns too. This is offered only while no model lists its columns.

**List the columns yourself,** in a `.yml` file beside your models:

```yaml
version: 2

models:
  - name: dim_customer
    columns:
      - name: customer_id
        data_tests: [unique, not_null]
      - name: customer_name

  - name: fct_order
    columns:
      - name: order_id
      - name: customer_id
        data_tests:
          - relationships:
              to: ref('dim_customer')
              field: customer_id
```

The `relationships` test is what draws the line between the two tables. `catalog.json` holds no relationships, so a diagram drawn from it starts without lines: draw them on the canvas, or add the tests. (`data_tests:` is `tests:` before dbt 1.8.)

## No dbt project yet? Try the sample

The [ERD Studio sample project](https://github.com/liam-machine/erd-studio-sample) is a small Kimball-style dbt project with fake coffee-shop data (DuckDB, no account needed). It ships its dbt artifacts, so both the Logical and Physical stages work without installing dbt. Run **ERD Studio: Try the Sample Project** (also on the ERD Studio Tour tab) and VS Code clones it to a folder you choose and offers to open it, or use **Code → Download ZIP** on GitHub and open the unzipped folder.

## What the Physical stage reads

The Physical stage has no file of its own. It reads three files, and only the first is required:

- your **schema YAMLs**, always on disk, so the stage works before you have ever run dbt;
- **`manifest.json`**, written by `dbt parse`, `dbt compile`, `dbt run` or `dbt build` (ERD Studio's **Run dbt parse** button runs `dbt parse` for you);
- **`catalog.json`**, written by `dbt docs generate`: the only one of the three that has seen your warehouse.

Each table shows where its shape came from, so a `varchar` on the canvas is never a guess: types are read from the warehouse when the catalog is there, otherwise from the `data_type:` you wrote, otherwise left blank rather than invented. A greyed-out table means it is genuinely not in your dbt project, not that you have not run dbt lately. The edges are the tests you already run (`relationships` for the links, `unique` for the cardinality), so the canvas shows what dbt enforces rather than a second copy that can drift. Nothing is ever written to disk.

## Run dbt parse

A fresh clone has no `manifest.json`, so the Physical stage cannot show your dbt models' columns and tests yet. **Run dbt parse** writes it. You find the button on the Logical stage's "no dbt manifest" strip, in the Physical stage's notice, and in the "no dbt manifest" notifications.

- **Which dbt it uses.** The dbt in your project's own virtual environment (`.venv`, `venv` or `env`) if it has one, or in one in a folder above it, up to the folder you opened in VS Code (a repository that keeps one `.venv` at its root with the dbt project in a subfolder), otherwise the dbt you would run in a terminal. A dbt inside the project that your shell would not run is used only after you agree, because a cloned project can ship any program there. The dbt Cloud CLI cannot run `dbt parse` on your machine: ERD Studio says so, and uses dbt Core instead when it finds one in the project's virtual environment or an environment activated before VS Code started (`VIRTUAL_ENV`, conda, pyenv, `~/.local/bin`). To be sure it is found, install dbt Core with your adapter in the project's `.venv`.
- **Where it runs.** In a **dbt parse** terminal you can watch, and stop with Ctrl+C or by closing it. dbt runs as its own program, with the environment VS Code started with. ERD Studio doesn't activate the project's virtual environment: it runs the environment's own dbt (`bin/dbt`, or `Scripts\dbt.exe` on Windows) directly, so it works in PowerShell too, and nothing the activate script sets is seen. Anything you set in `terminal.integrated.env.*`, or export or activate in a terminal after VS Code started, is not seen: set it before VS Code starts (on macOS and Linux your shell's startup files count) and restart VS Code.
- **When it fails, it says why.** ERD Studio reads dbt's exit code and output on your machine and names the cause in one line: no dbt profile or one dbt can't read, a missing target or environment variable, an adapter that isn't installed, packages that need `dbt deps`, a problem in the project's files, or a dbt version the project does not accept. The notification offers the next step: **Parse without your credentials**, **Run dbt deps** (then dbt parse runs again), **How to install an adapter**, **How to set up a profile** or **Show output**.
- **When it works,** the diagram refreshes, and **Open Physical view** switches it to the Physical stage in one click.

**Run dbt compile** (the Compare panel's button when the manifest is out of date) runs the same way, and also asks before it uses a dbt inside the project.

### Parse without your credentials

`dbt parse` never connects to your warehouse, but it still reads your dbt profile, so on a machine with no `profiles.yml` it stops. **Parse without your credentials** runs it with placeholder connection details instead:

- the placeholder profile is kept in ERD Studio's own storage, never in your project, and holds no secrets: nothing in it connects anywhere;
- ERD Studio never reads your `profiles.yml` (it only checks whether one exists), and with Parse without your credentials dbt doesn't read it either;
- it needs dbt Core installed with one of these adapters: DuckDB, Postgres, Redshift, Snowflake, Databricks, BigQuery, Microsoft Fabric, SQL Server, Trino or Spark (Spark needs `dbt-spark[PyHive]`). When more than one is installed and the project does not say which it uses, ERD Studio asks;
- schema names are left out of the Physical stage, because they would come from the placeholder details. A `catalog.json` from `dbt docs generate` still supplies them;
- models that depend on `target.name`, `target.schema` or a custom `generate_schema_name` may come out differently from your real target;
- the next `dbt parse` with your own profile replaces the manifest (it parses the whole project again, because the profile changed). Before it replaces a manifest written with a real profile (yours, or one committed to the repo or copied from CI), ERD Studio asks.

## Compare with dbt

Open the **dbt** menu on the toolbar and choose **Compare with dbt**. The differences show on the diagram, and a panel beside it lists them in three groups:

- **Missing from your design:** columns and relationships only dbt has. **Add** puts one into your design at once, **Add all** takes the lot, and **Undo** takes them back out.
- **Different type:** choose **Use** to take dbt's type, or **Keep** to have dbt changed to yours.
- **Missing from dbt:** what your design has and dbt does not. Tick what dbt should gain. If the design is wrong instead, a row's **…** menu has **Remove from your design**.

ERD Studio never edits your dbt files. **Ask Copilot to update dbt** writes the changes you ticked as a request, names the files they belong in, and opens Copilot Chat with it ready to send. The arrow beside the button lists the other assistants (Claude Code, Codex, Gemini CLI, Cursor), and lets you read or copy the request first. Rows clear from the panel as your dbt files change.

The [AI assistants](ai-assistants.md) page has the guided setup that builds and checks the design against dbt for you.

**Metadata from dbt.** Fields your dbt models already record in `meta:` (an owner, a `pii` flag) can be copied onto your design: list them in `.erd-studio/fields.yml` with `filled_by: dbt`, and your AI assistant copies each value exactly from the dbt model, never types one in, and writes nothing when dbt has no value. List another tool's settings (Lightdash's `dimension` or `metrics`, say) under `left_out` and they are never copied. The setup guide proposes this list from what your models already record. ERD Studio itself never compares metadata with dbt or syncs it back. See [Your fields](ai-assistants.md#your-fields).

## Run a whole diagram together

**Copy a dbt command.** Open the **dbt** menu on the diagram's toolbar and choose **Copy dbt build**, **Copy dbt run** or **Copy dbt test**. ERD Studio copies a command such as `dbt build --select dim_customer dim_date fct_order` for every table on the diagram, or only for the tables you have selected. The command is built from the diagram when you click, so it needs no `selectors.yml` and matches the diagram on whatever branch you are on. Tables that are not in dbt yet are left out, and the note on the canvas says how many. ERD Studio runs nothing: paste the command into your terminal when you are ready. If the list would be too long for the Windows command prompt (over 8,000 characters), you get `dbt build --selector …` instead when `selectors.yml` is up to date and nothing is selected; otherwise the note warns you.

**Or keep a selector.** ERD Studio can keep a dbt selector for each diagram in `selectors.yml`, so you can build every dbt model in a diagram with one command, for example `dbt build --selector domain_silver_customer_360`. A selector lists each table by its name on the diagram. That is the name of its dbt model in most projects, but not always: where dbt names the model something else (`orders_fact` for the diagram's `fct_order`), or spells it in another case, the selector may leave that model out of a build. **Regenerate dbt selectors.yml** tells you which tables those are, going by dbt's files on your machine, and the toolbar's **dbt** menu copies a command with dbt's names for them.

Run **ERD Studio: Regenerate dbt selectors.yml** once to create the file. After that, ERD Studio updates it whenever you edit a diagram. Opening VS Code or switching branch never changes it. After a pull, a merge or an edit by your AI assistant, the status bar shows **selectors.yml out of sync** when the file no longer matches your diagrams; click it to update the file. Commit `selectors.yml` with the diagram change that updated it.

ERD Studio only touches the `domain_*` selectors it manages; everything else in the file is left alone.

## More than one dbt project

See [Choosing the project folder](project-folder.md).

## Other stacks

dbt is the only physical source ERD Studio reads today. If you model somewhere else, [contribute an integration or propose one](https://github.com/liam-machine/erd-studio/issues). Your logical table files stay exactly as they are as support grows, and [DBML export](leaving-erd-studio.md) works with any stack.
