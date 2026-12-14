/**
 * The canvas's own control labels that messages elsewhere name, so a message
 * always says what the canvas shows (#409: the draft's Not drawn line named
 * "Add Existing Model" long after the control was renamed). Shared by the
 * host and the webview; `test/unit/canvasLabels.test.ts` fails if the canvas
 * or a message stops using them.
 */

/** The toolbar's add menu (a + before it). */
export const ADD_MENU_LABEL = 'Add';

/** The add menu's item, the empty canvas's button and the dialog's title: adds a Table Library table or a dbt model (seeded on the way in). */
export const ADD_EXISTING_TABLES_LABEL = 'Add Existing Tables';

/** How a message tells the way to it on a diagram that has tables. */
export const ADD_EXISTING_TABLES_PATH = `+ ${ADD_MENU_LABEL} → ${ADD_EXISTING_TABLES_LABEL}`;
