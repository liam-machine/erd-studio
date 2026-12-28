/** Refusals of a DBML write that a host words for the user by their kind. */

import { DbmlEditRefused } from '@erd-studio/core/dbml';

/**
 * A write stopped because a file it would have to change does not read (a
 * syntax mistake, conflict markers), so the edit cannot tell what the file
 * names. The message quotes the parser; a host that says it in plain words
 * uses `file` and `line` (#482).
 */
export class UnreadableDbmlFileRefused extends DbmlEditRefused {}
