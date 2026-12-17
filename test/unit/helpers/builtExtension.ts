/**
 * An extension install folder with a built canvas page (an empty
 * dist/webview.js), for tests that open a canvas but are about something
 * else. Without one the canvas draws the static "ERD Studio was updated"
 * page and offers Reload Window in a notification (#442), and CI runs the
 * tests before any build. Made once per test file; the OS cleans the tmp dir.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let made: string | undefined;

export function builtExtensionRoot(): string {
  if (made && fs.existsSync(path.join(made, 'dist', 'webview.js'))) return made;
  made = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-built-ext-'));
  fs.mkdirSync(path.join(made, 'dist'));
  fs.writeFileSync(path.join(made, 'dist', 'webview.js'), '');
  return made;
}
