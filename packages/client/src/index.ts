export { decisionRows, decisionMissing, thresholdChoices, thresholdLabel, DECISION_THRESHOLD_CHOICES, decisionProviderLabel, DECISION_HOSTS, DEFAULT_DECISION_SECRET, type DecisionRow, type DecisionRowId } from "./decisions.js";
export { MachineClient, TRIES, type ClientEvents, type ClientOptions, type ConnState, type SocketLike, type Dial } from "./client.js";
export { uuid } from "./uuid.js";
export { COVEY_COMMANDS, acceptCommand, commandLabel, commandMenu, commandToken, coveyCommand, shellCommand, shellEnd, shellFailed } from "./commands.js";
export { LINK_STREAM_CHARS, MAX_RUN_LINKS, RUN_KEYS, RunAttach, RunSizing, liveShellRun, pasteData, shellStatus, terminalLinks, type RunKey, type RunSize } from "./shellPanel.js";
export { projectPool } from "./projects.js";
export { PANEL_AWAY, panelBoxes, panelLine, panelPlain, type MachinePanels, type PanelBox, type PanelLine } from "./panels.js";
export { extensionNotes, sourceNotes, type MachineExtensions } from "./extensionRevs.js";
export {
  DEFAULT_FLEET, MAX_FLEET_NAME, cleanFleet, fleetKey, fleetNameError, fleetOf, fleetScope,
  isDefaultFleet, sortFleets,
} from "./fleets.js";
export { hiddenPanel, type HiddenPanel } from "./hidden.js";
export {
  IDLE_CHOICES, LIVE_CHOICES, budgetValue, idleChoices, idleLabel, idleValueLabel,
  liveChoices, liveValueLabel, sessionMemoryLabel, type BudgetChoice,
} from "./sessionBudget.js";
export {
  CLAUDE_UPDATE, claudeChoices, claudeNotice, claudeValue, claudeValueLabel,
  type ClaudeChoice,
} from "./claudeVersions.js";
export { ACTION_PREFIX, actionPrompt, actionTarget, findActionLinks, liveActions, type ActionSpan, type LiveAction } from "./actions.js";
export { MAX_FORGE_DIGITS, MAX_REFERENCE_DIGITS, findReferences, forgeForms, referenceForms, type LinkForm, type ReferenceHit } from "./references.js";
export { tableAt, tableCells, type Align, type Table } from "./markdown.js";
export { firstSentence, replyLead, threadActivity, type Activity, type ActivityState } from "./digest.js";
export { threadNews, type AttentionMark, type ThreadNews } from "./attention.js";
export { askRouteLabel } from "./askRoute.js";
export { parseTimer, timerLabel, timerLeftLabel, timerLeftMs, timerLine } from "./timer.js";
export {
  CLEAR_MODEL, CLEAR_MODEL_ROW, modelApplyNotice, modelScopeOption, modelScopeTitle, modelScopes, modelSourceLabel,
  type ModelHover, type ModelScope, type ScopeFacts,
} from "./modelScope.js";
export { limitLabel, limitLeftLabel, limitLeftMs, limitLine, limitResetLabel, limitSpanLabel } from "./limit.js";
export {
  NOTE_LEAD, chainLabel, chainsOf, foldsChains, noteFold, timelineRows,
  type ChainRow, type FoldOpts, type ItemRow, type SaidRow, type TimelineRow,
} from "./timeline.js";
export {
  applyDrop, chipLabel, cutTag, keepTagged, makeTag, megabytes, revealDrop, sendableAttachments,
  spliceTags, tagAttachments, tagSpanAt,
  type FailedDrop, type TaggedAttachment,
} from "./attach.js";
export {
  PASTE_CHIP_LINES, applyPaste, chipsPaste, expandPastes, pasteLabel, pasteLines, pastedAlready,
  revealPaste, type PastedText,
} from "./paste.js";
export {
  inFlightNotice, largeDropPrompt, readUploadAnswer, splitInFlight, tooLargeToUpload, uploadUrl,
  uploadingLabel, type LargeDropPrompt, type LargeFile, type UploadAnswer,
} from "./upload.js";
export {
  LOCAL_LINGER_MS, Outbox, SENDING_MARK, UPLOADING_REASON, UPLOAD_FAILED_REASON, UPLOAD_WAIT_LINE, WAITING_MARK,
  failedLine, isLocalItem, localItem, localItemMark, localMark, mergeDraft, sendUnsure, unsentLine, withLocal,
  type LocalMessage, type LocalState, type LocalUserItem, type RetryVerb,
} from "./outbox.js";
export { IMAGE_HEADER_BYTES, imageSizeOfBytes, overImageEdge, type ImageSize } from "./imageSize.js";
export {
  ADPCM_BLOCK_BYTES, ADPCM_BLOCK_SAMPLES, DEVICE_DOWNLINK_UUID, DEVICE_NAME_PREFIX,
  DEVICE_PROTOCOL, DEVICE_SERVICE_UUID, DEVICE_UPLINK_UUID, DeviceState, Down, FRAME_HEADER,
  MAX_TEXT_BYTES, MAX_THREADS, MAX_TITLE_BYTES, MIN_PAYLOAD, Reassembler, SAMPLE_RATE, TextKind,
  Up, adpcmFromPcm, fragments, loudness, pcm16FromWav, pcmFromAdpcm, readAck, readAudio,
  readHello, readSelect, readState, readStatus, readText, readThreads, usablePayload,
  wavFromPcm16, writeAck, writeState, writeText, writeThreads,
  type DeviceMessage, type DeviceStatus, type DeviceThread, type DownType, type Hello,
  type Selection, type UpType, type Utterance,
} from "./device.js";
export {
  CHAT_CHOOSE, CHAT_OFFLINE, chatAwayError, chatChoose, chatName, chatOfflineError, chatOpenCall, chatOpenError, chatProjectOf, chatTarget, chatThreadOf,
  describeDestructive, type ChatMachine, type ChatScope, type ChatTarget,
} from "./chat.js";
export { cleanRemote } from "./remote.js";
export { MAX_CHAT_MOVE_BYTES, MAX_CHAT_MOVE_FILES, moveChat, planChatMove, readChatFiles, type ChatCall, type ChatMoved, type ChatMovePlan, type ChatSide } from "./chatMove.js";
export { conflictName, planShared, syncShared, type SharedEnd, type SharedResult, type SharedStep } from "./sharedSync.js";
export { SETUP_CAUSE, SETUP_TURN, claudeReady, setupAction, setupLine, setupMark, setupNote, setupPickLine, setupTodo } from "./setup.js";
export { ASK_PREFIX, CHECK_IN_PREFIX, approvalFold, askTurnLead, supervisorTurn, type ApprovalFold } from "./approval.js";

export { CONTINUE_WAIT_MS, continueNo, continuePrompt, continueYes, continuedLine, findCopy, foldCopy, machineIsAway, waitingLine, type CopyHolder, type HeldCopy } from "./copies.js";

export { checkInEveryError, checkInEveryLabel, isCheckInEvery, parseCheckInEvery } from "./checkInEvery.js";
