/**
 * What a composer says about a message on its way out (#335, #336).
 *
 * One rule for the TUI, the page and the phone: the draft stays in the
 * composer until the daemon confirms that it has the message. A send that
 * fails keeps the text and the chips, and one short line says so. People read
 * the last sentence of a message, so each line is one sentence and the reason
 * comes first.
 *
 * The rule is here, and not in each client, because three copies of a sentence
 * drift (`hiddenPanel`'s lesson).
 */

/** What the composer says while it waits for the daemon. */
export const SENDING_LINE = "Sending…";

/** What the phone says when the reader sends while a file still uploads. */
export const UPLOAD_WAIT_LINE = "Sends when the upload ends.";

/** Why a send that waited for an upload did not go. */
export const UPLOAD_FAILED_REASON = "the file did not attach";

/** Why a send was refused while a file still uploads. */
export const UPLOADING_REASON = "a file is still uploading";

/**
 * Whether the daemon may have the message after all.
 *
 * A socket that closed after the send, or an answer that did not come in
 * time, says nothing about the message: the daemon may have it. "not
 * connected" and a refusal from the daemon say that it does not.
 */
export function sendUnsure(reason: string): boolean {
  return reason === "disconnected" || /timed out$/.test(reason);
}

/**
 * The one line a failed send leaves in the composer.
 *
 * An unsure failure does not say "not sent", because the message may be in the
 * conversation already, and a reader who sends it again gets it twice.
 */
export function unsentLine(reason: string): string {
  const why = reason.trim().replace(/[.\s]+$/, "") || "no answer";
  return sendUnsure(why)
    ? `Not confirmed: ${why}. Your message is still here.`
    : `Not sent: ${why}. Your message is still here.`;
}

/**
 * The draft after the daemon confirmed a send.
 *
 * `sent` is the draft as it stood when the reader sent it, and `now` is the
 * draft as it stands when the answer arrives. The reader may have typed on in
 * between, so only the sent part goes. When the reader changed the sent part
 * itself, nothing goes: a duplicate line is a thing the reader can delete, and
 * a lost line is not.
 */
export function afterSend(now: string, sent: string): string {
  if (now === sent) return "";
  if (now.startsWith(sent)) return now.slice(sent.length).replace(/^\s+/, "");
  return now;
}
