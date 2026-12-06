/**
 * What the phone does with a send the reader made while a file was still
 * being read or uploaded (#336).
 *
 * The composer holds the send and says so (`UPLOAD_WAIT_LINE`), because a
 * reader on a phone taps send and puts the phone away. When the file has
 * landed, the message goes with it. When the file did not land, the message
 * does not go without it: the draft stays, and one line says why.
 */

/** A chip as the composer knows it. */
export interface Chip {
  tag: string;
  failed?: boolean;
}

/**
 * What to do when the attach that a send waited for has ended.
 *
 * - `none`: no send waited.
 * - `send`: every new file landed; send the draft, which now holds its chips.
 * - `refuse`: a file did not land, or the reader declined it; keep the draft.
 *
 * @param waited whether the reader pressed send during the attach
 * @param added the tags the attach put into the draft, or null for none
 * @param chips the chips the draft holds now
 */
export function afterUpload(waited: boolean, added: string[] | null, chips: Chip[]): "none" | "send" | "refuse" {
  if (!waited) return "none";
  if (!added?.length) return "refuse";
  const failed = new Set(chips.filter((c) => c.failed).map((c) => c.tag));
  return added.some((t) => failed.has(t)) ? "refuse" : "send";
}
