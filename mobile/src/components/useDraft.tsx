/**
 * The composer's draft, and the message on its way out (#335, #336).
 *
 * The draft lives in the composer and not in the store, for the frame budget
 * (`Composer.tsx` says why). This hook holds the rules about it:
 *
 * - The box empties when the store says the daemon has the message
 *   (`draftRev`), never before. A send that fails keeps the text and the
 *   chips, and the store gives the one line that says so.
 * - The text is read through a ref after every await. The reader types
 *   through a pick and an upload, and the closure's text is the text of the
 *   render that started them.
 * - A press of send while a file is still on its way waits for the file,
 *   and the message then goes with it or not at all (`afterUpload`).
 */
import { useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import { UPLOAD_FAILED_REASON, UPLOAD_WAIT_LINE } from "@covey/client";
import { SIZE, T } from "../theme";
import { afterUpload, type Chip } from "../outbox";

export interface DraftProps {
  machine: string;
  threadId: string;
  initial: string;
  attaching: string | null;
  sendLine: string | null;
  sending: boolean;
  draftRev: number;
  chips: () => Chip[];
  onDraft: (text: string) => void;
  onSend: (text: string) => void;
  onRefuse: (reason: string) => void;
  leftInset?: number;
}

export function useDraft(p: DraftProps) {
  const [text, setText] = useState(p.initial);
  /** The text as it is now, for the code after an await (#336). */
  const textRef = useRef(p.initial);
  textRef.current = text;
  /** Where the caret is, so a tag lands where the reader was typing. */
  const caret = useRef(p.initial.length);
  /** The reader pressed send while a file was still on its way (#336). */
  const sendAfter = useRef(false);
  const [waiting, setWaiting] = useState(false);

  const reread = () => {
    textRef.current = p.initial;
    setText(p.initial);
    caret.current = p.initial.length;
  };

  // A different thread is a different draft. Without this, opening a second
  // conversation would show the first one's half-written message.
  const key = `${p.machine}\n${p.threadId}`;
  const shown = useRef(key);
  useEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    reread();
  }, [key, p.initial]);

  // covey rewrote the draft: a confirmed send took the sent text out (#335).
  const rev = useRef(p.draftRev);
  useEffect(() => {
    if (rev.current === p.draftRev) return;
    rev.current = p.draftRev;
    // The counter is one for every composer: another thread's send moves it
    // too, and then this draft is unchanged and the caret stays where it is.
    if (p.initial !== textRef.current) reread();
  }, [p.draftRev, p.initial]);

  const change = (next: string) => {
    textRef.current = next;
    setText(next);
    p.onDraft(next);
  };

  /** Send the draft, or hold the send while a file is on its way. */
  const send = (picking: boolean) => {
    const out = textRef.current.trim();
    if (!out) return;
    if (picking) { sendAfter.current = true; setWaiting(true); return; }
    if (p.sending) return;
    p.onSend(out);
  };

  /** The attach ended: send what waited for it, or say why it cannot go. */
  const afterAttach = (added: string[] | null) => {
    const next = afterUpload(sendAfter.current, added, p.chips());
    sendAfter.current = false;
    setWaiting(false);
    if (next === "send") p.onSend(textRef.current.trim());
    else if (next === "refuse") p.onRefuse(UPLOAD_FAILED_REASON);
  };

  return { text, textRef, caret, change, send, afterAttach, held: p.sending || waiting, status: sendStatus(p, waiting) };
}

/**
 * One short line about the message in flight: held for an upload, going, or
 * failed with the draft kept. "Sending" stands aside while the strip already
 * says how many bytes go.
 */
function sendStatus(p: DraftProps, waiting: boolean) {
  const line = waiting ? UPLOAD_WAIT_LINE : p.sending && p.attaching ? null : p.sendLine;
  if (!line) return null;
  const failed = !waiting && !p.sending;
  return (
    <Text
      style={{ color: failed ? T.danger : T.muted, fontSize: SIZE.small, paddingHorizontal: 14 + (p.leftInset ?? 0), paddingTop: 6 }}
      accessibilityLiveRegion="polite"
    >
      {line}
    </Text>
  );
}
