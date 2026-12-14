/**
 * The error every DBML writer throws when it will not edit a file: the file
 * does not parse, breaks a rule the reader reports, or the edit itself would
 * write something DBML refuses. The provider shows it as the existing
 * "can't edit" toast; commands show it as a modal with the file and an Open
 * File button.
 */
export class DbmlEditRefused extends Error {
  constructor(
    /** The file refused, as the caller named it. */
    readonly file: string,
    message: string,
    /** 1-based line of the problem, when there is one. */
    readonly line?: number,
    /**
     * Why, when a host needs to tell: `overlap` when a writer's own edits
     * overlapped (a writer bug, refused by `refuseOverlaps`) rather than
     * anything in the file; `sampleRows` when the sample-rows safety net
     * stopped the edit (a row cut that reached outside its row, or an output whose
     * rows did not read back in step: a writer bug too, whose message says
     * so). Optional; absent from older cores and from every other refusal.
     * The message is the same either way.
     */
    readonly reason?: 'overlap' | 'sampleRows' | 'other',
  ) {
    super(message);
    this.name = 'DbmlEditRefused';
  }
}
