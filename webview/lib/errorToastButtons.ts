/**
 * The buttons of a host error's toast over a live canvas: **Send Feedback**
 * when the failure is ERD Studio's (#319: the host sends its prefill), then
 * **Open File** when the host names the file it is in (#409: the sample-rows
 * safety net, which says to make the edit there by hand). None when the host
 * sent neither, as for any refusal in the user's own words.
 */

import type { ErrorMessage } from '../../src/types/messages';
import type { ToastActionButton } from '../components/Toast/Toast';

export const SEND_FEEDBACK_TOAST_LABEL = 'Send Feedback';
export const OPEN_FILE_TOAST_LABEL = 'Open File';

type Feedback = NonNullable<ErrorMessage['payload']['feedback']>;
type OpenFile = NonNullable<ErrorMessage['payload']['openFile']>;

export function errorToastButtons(
  feedback: Feedback | null,
  openFile: OpenFile | null,
  run: { sendFeedback: (prefill: Feedback) => void; openFile: (at: OpenFile) => void },
): ToastActionButton[] | undefined {
  const buttons: ToastActionButton[] = [];
  if (feedback) buttons.push({ label: SEND_FEEDBACK_TOAST_LABEL, onClick: () => run.sendFeedback(feedback) });
  if (openFile) buttons.push({ label: OPEN_FILE_TOAST_LABEL, onClick: () => run.openFile(openFile) });
  return buttons.length > 0 ? buttons : undefined;
}
