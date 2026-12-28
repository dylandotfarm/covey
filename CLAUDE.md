# covey — notes for agents working in this repo

- pnpm workspaces (version pinned via `packageManager`; install once with
  `npm i -g pnpm@12.4.0`, no corepack), TypeScript project
  references. Build everything with `pnpm run build` (`tsc -b`). No bundler, no native deps.
  Node ≥ 22 (uses `node:sqlite`).
- Packages: `protocol` (types only) → `client` (the `MachineClient`, node and browser) →
  `daemon`, `tui` and `web` → `cli`. Change the protocol first, then both sides.
- `packages/web` is the phone's client, served by the daemon at `/` (`packages/daemon/src/web.ts`)
  when `settings.webEnabled` is on — the machine control panel sets it, `COVEY_WEB=1` seeds
  it for a throwaway daemon, and the TUI keeps it to one machine (`store.setWebServer`).
  The page dials every machine in the fleet; the TUI hands the serving daemon that list
  (`store.fleetFor`, `machine.fleet`) and the page reads it from `machine.access`.
  `machine.settings { bind }` moves the daemon's listeners while it runs (`EngineOptions.rebind`
  in `main.ts`); a `--bind` flag wins at start and is never written to `daemon.json`.
  No bundler: `tsc -b` writes browser ES modules and the import map in `static/index.html`
  names `@covey/protocol` and `@covey/client`. Nothing in `client` or `protocol` may import
  a node module, or the page stops loading. `web/src/state.ts`, `commandMenu.ts` and `markdown.ts`
  hold no DOM and node tests them; `render.ts` and `main.ts` are DOM and are checked by `tsc` only,
  so try a change against a real daemon in a browser. `packages/daemon/test/web.test.ts`
  fetches every module the page names.
  The page has two layouts (#342). Below `LayoutPrefs.wideFrom` (default `WIDE_MIN_PX`,
  700 px) it is the phone layout, one screen at a time. From there the list is a sidebar and
  the main pane is beside it. The breakpoint, the sidebar width and a hidden sidebar are the
  reader's, kept on the device (`covey.layout` in `localStorage`, `readLayoutPrefs`) and set
  on the settings page. `layoutOf` in `state.ts` decides which screens show, and `main.ts`
  sets `State.wide` from `matchMedia`. The CSS reads the `wide` class and never a width, so
  the sheet and the 860 px column follow the reader's breakpoint. A hidden sidebar hides only
  beside an open screen. A change to one layout must leave the other as it was, so try both
  widths.
- `pnpm run setup` (`scripts/setup.mjs`) is the one-machine install: it installs, builds, and
  links `bin/covey` into a directory on the PATH. The launcher follows its own symlink back
  to the checkout, so a linked `covey` always runs that checkout — keep it that way.
- `packages/cli/src/index.ts` sets `NODE_ENV=production`, for React and for nothing else.
  React reads it when its module body runs, and the development reconciler calls
  `performance.measure()` per commit — entries node never drops, which grew the client to
  4.2 GB (#61). Keep the entry free of static imports: node evaluates every static import
  before the first statement in the file, so one import there undoes the line.
  `packages/cli/src/nodeEnv.ts` hands the setting back once React has read it. Nothing covey
  starts may inherit it: the daemon spawns the Claude sessions, and a command such as
  `npm install` under `NODE_ENV=production` installs without the devDependencies and says
  nothing. `clientEnv.test.ts` and `nodeEnv.test.ts` hold both halves.
- Ink 7 batches fast keystrokes and pastes into one `useInput` call; `onInput` in `app/keys.ts` splits them.
  Two rules come out of that, and #128 is what happens without them. A handler that runs
  inside one chunk sees state from the render before it, so the overlay's field is read from
  `ovFilterRef`, never from `ovFilter` — write both, decide on the ref, paint the state. And
  every key of a chunk but the last carries `pasted`, so a one-line prompt can tell a newline
  inside a paste from the enter that ends the chunk; the last key of a chunk is never marked,
  or a fast typist loses their enter. A masked prompt keeps a pasted newline, so a private
  key pastes whole. Outside the composer a chunk is replayed key by key, so a paste
  there is caught first (`isPasteChunk`, three different characters): in the sidebar it
  goes to the composer, and where no text goes it goes nowhere — a dropped path once
  made threads with its `n` and archived them with its `x`, and a `y` answers an approval.
  Test the TUI in tmux with small delays between `send-keys`, and capture with
  `tmux capture-pane -p -e` to see colours.
- A dropped file is read on the machine the *client* runs on, and its bytes go inline over the
  wire, so a TUI on a laptop can attach to a daemon anywhere. The daemon writes them into the
  thread's file store, `<cwd>/.covey/threads/<id>/files`, inside the worktree the session runs
  in — so the agent opens a drop with a path it can guess, the files go when the worktree
  goes, and `.covey/.gitignore` (`*`) keeps them out of `git status` and out of a checkpoint.
  Everything from the wire is cut down first (`safeSegments`): a name must not write outside
  that store. Three caps, and never a fourth: `MAX_ATTACHMENT_BYTES` is what covey carries
  *inline* on one drop and bounds the socket frame with it; `MAX_UPLOAD_BYTES` is what covey
  carries at all; `MAX_IMAGE_BYTES` is what the model may be shown. An image over the last is
  shrunk — `shrinkImage` scales the long edge to
  `SHRINK_LONG_EDGE` with `sips`, `magick`, `convert` or `ffmpeg`, whichever the machine has,
  and that constant is the API's own, so scaling to it costs nothing; scaling comes before
  quality because heavy JPEG is what makes a screenshot's text illegible. An image no tool
  could shrink still travels, with a warning that the model will read it as a file. Over 1 MB
  a file goes `gzip`ped when that saves more than a tenth.
  **Over the first cap covey asks the reader, and then the file does not go inline at all.**
  Inline is base64 in the `turn.send` command, which is about four times the file in memory on
  each end, and a phone with a video of a bug cannot pay that — shrinking, covey's answer for
  a photograph, is no answer for a recording. So the bytes go up on their own first, streamed
  to `POST /upload` on the daemon that holds the thread
  (`packages/daemon/src/threadUpload.ts`), which writes them straight into that thread's store
  and answers with the path; the `turn.send` behind it carries that path and no `data`.
  Neither end ever holds the file, which is the whole reason the ceiling can be as high as it
  is — it bounds a worktree's disk and the reader's patience, never a frame. The route is
  gated by `authenticate` and by nothing else, as `/file` is and for the same two reasons: a
  client that may open a shell in that directory may already write every file in it, and the
  daemon holding the thread is often not the one serving the page. `content-length` decides
  nothing — the body is counted as it arrives, because the header is the client's claim about
  the body — and a write that is refused or cut short takes its half-written file with it, or
  the agent would read a truncated video as whole. The stream opens `wx` and never `w`:
  `reserveUploadPath` creates nothing, so two clients uploading one name at one moment are
  both handed `clip.mp4` and the second would truncate the first — and `EEXIST` is then the
  one failure that must *not* remove the file, because this request wrote none of it. The question is one question in three
  places, so its words are `largeDropPrompt` in `@covey/client` (`hiddenPanel`'s rule); the
  *asking* is each client's own — a pick in the terminal, `confirm` on the page, an `Alert` on
  the phone — and so is the upload, because only the platform can stream a file it holds
  without reading it (`uploadDrop` from a path, `uploadInBrowser` from a `File`,
  `uploadFromDevice` from a `content://` URI). Every one of them reports progress: four
  minutes of one unchanging line reads as a client that hung. **Nothing of a large file is
  ever read to decide this** — the size the picker reported is what decides, and the bytes are
  the net under a picker that reported none. A dropped *directory* over the cap is still
  refused rather than uploaded: a tree of two hundred files is not the one video this is for.
  Two rules a reader cannot undo. The chip an upload leaves **carries the paths it stands
  for**, like every other chip, or `revealDrop` can never match it — and then the gesture for
  *undoing* a drop (paste the path again) is the gesture that uploads the whole file a second
  time, at the one size where that costs minutes and leaves a `clip-2.mp4`. And a file
  already on its way up is **not a new drop** (`splitInFlight`): there is no chip until the
  bytes land, so that window is exactly where the reveal cannot save the reader and the only
  thing that can is remembering what is in flight.
  And the agent is told on receipt, in `attachmentBlocks`: a file over the first cap gets its
  size on its own line and the message gets one `largeFileNote` naming the two costs a reader
  cannot see — the repository, which keeps the bytes in every clone for good, and anywhere
  outside the store, which the worktree's cleanup does not reach. Said once for the message
  and never once per file. A dropped *directory* goes as one
  attachment per file, each with the path it had inside and all sharing one `dir`, so the tree
  arrives whole and the composer shows one chip; never an archive, because the agent would
  have to unpack it. When a read fails, say which of the four things went wrong — not there,
  no permission, over the cap, or anything else — in the chip as well as the notice (#132);
  one word for four problems is what made a screenshot read as "unreadable" for weeks.
  `pasteText` reads a chunk twice: whole, then joined onto the seam the last paste left
  (`readSplitDrop`, #130), because a terminal can write one path in two goes — and a path that
  ends at a separator is never a directory drop, because that is exactly what the front half
  of a cut path looks like. Both routes end at the same `attach`, so a change to one wants the
  other. A chip is one key to delete, not one key per character (`tagSpanAt`, `cutTag`),
  and one arrow key to walk over.
  A path is also the thing a reader writes *about*, so there are two ways back from the
  file to the path and neither attaches anything. **Paste the same path again and the chip
  becomes the path** (`revealDrop`), which is `revealPaste`'s rule for a drop; the chip
  records the paths it stands for (`TaggedAttachment.paths`, client only — `sendMessage`
  strips it with the tag), so the test is the paths a chunk *names* and a path cut in two
  reveals from the join as readily as whole, and the reveal comes before any read because
  `droppedPaths` is a `stat` and `readDroppedFiles` is megabytes. And shift+cmd+v reads the
  clipboard as text alone (`readClipboardText`, which shares `findClipboard` with the
  attaching read and asks it for `textOnly`): a copied file gives its path and a picture is
  never *read*, because the answer is one sentence either way and every failure of that read
  is the other key's — a size limit nobody asked about reads as the key having attached the
  thing. A key the reader pressed is not a terminal finishing a chunk, so that paste neither
  joins the seam nor leaves one. The key arrives only under the kitty protocol — the terminal's own
  paste carries characters and no modifier — which is why paste-again is the route every
  terminal has. Every row added to the keyboard help costs a row of the reader's screen,
  so the clipboard keeps the three lines it had.
- **A send empties the composer at once, and a failure never loses the message**
  (#335, #336), on all three clients. The message goes into the transcript as a *local
  message* (`Outbox` in `@covey/client`), with a quiet `sending…` mark. The daemon names
  its own item `u:<turnId>`, and the local item has that id, so the daemon's item takes
  its place by id and never by text: no flicker and no copy, in either order of the
  answer and the item (`withLocal`, `settle`). The page and the phone send through
  `sendDraft` in `@covey/web`, and the TUI through `Store.sendMessage`. A failure leaves
  the message in the transcript with its text, its files and its pastes, and a short mark
  whose action comes last, `localMark`: "Not sent. Tap to retry" ("Click" on the page and
  in the TUI), and "Not confirmed" for a socket that closed or an answer that timed out,
  because the daemon may have the message. The reason is said once, where that client
  says every failure (`failedLine`). A retry goes under a **new** turn id, because under
  the old one a message the daemon did get would be replaced and run twice. "Edit"
  takes the message back into the composer, before the draft typed since and a blank
  line (`mergeDraft`), so a new draft is never touched by a send. "not connected" means
  nothing went, so the message waits ("Sends when connected") and goes by itself when
  that machine connects again (`waiting`); an unsure failure never goes by itself. The
  TUI's mark is two click targets (`Span.local`), ctrl+r sends the newest failed message
  again, and the palette offers both. A `!` command and `/clear` still keep the draft
  until the daemon takes them, because they are not messages. A send while a file is
  still read or uploaded never goes without it: the phone holds the send until the file
  lands (`afterUpload`), and the page and the TUI refuse it and keep the draft, with
  `unsentLine`. Code that runs after an await reads the draft again and never carries it
  across the await, because the reader types through an upload.
- A paste of more than two lines is a chip as well: the draft gets `[pasted 200 lines]`
  and `AppState.pendingPastes` holds the lines, which `sendMessage` puts back where the chip
  stood (`expandPastes`). The rules are `packages/client/src/paste.ts`, beside the drop's
  own, because a chip is a chip whatever stands behind it — one tag, ordinary text, one key
  to delete. Three lines is the floor because one line and two are something the reader
  writes *with*: a path, a branch, a two-line error. Nothing of a paste is a file — no
  bytes on the wire, no cap, no file store — so it is held beside the attachments and
  never inside them. Two rules a reader cannot undo: **paste the same block again and the
  chip becomes the text**, in place, which is the only way back to what it holds; and that
  reveal is decided *before* the seam, because two pastes inside `PASTE_SEAM_MS` is exactly
  what a person does when they want to see one, and the seam would have joined them into
  one chip of twice the lines.
- The agent shows its own work the same way the reader drops one (#160): `covey show
  shot.png --text "…"` copies the file into that one store and writes a `note` carrying
  `SystemNoteItem.files`, which the web client paints inline and the TUI names with an
  OSC 8 link to the daemon's `/file` route (`threadFileUri`, `httpBaseFor`) — the daemon
  that holds the thread serves it, so a TUI on a laptop opens a screenshot made anywhere.
  A note carries no `groupId`, so a picture never folds away into a chain row. The store's
  boundary does not move: `thread.showFiles` copies *into* it, and `/file` still serves
  that one thread's own files. The command answers a loopback connection only, as
  `secrets.env` does, because `path` names a file on the daemon's machine. This is not
  `covey pr --attach`, and never becomes it: one shows a thing to the person reading now,
  the other puts it on a pull request. Change `packages/cli/src/show.ts` and the `/covey`
  skill together, as with the loop and `covey env`.
- A terminal that speaks the kitty graphics protocol paints that picture, over the
  transcript, on a plain click (#163). `media.ts` is pure and holds the escapes; the route
  is *Unicode placeholders* and may never become a plain placement: ink erases the rows it
  rewrites and `relTime` re-renders the client every `CLOCK_MS`, so a picture anchored to
  the screen is a picture the next frame deletes. A virtual placement belongs to cells
  instead — covey sends the bytes once with `U=1`, then paints a rectangle of `U+10EEEE`
  whose foreground colour carries the image id, and every repaint re-composites for free.
  The measurements are the whole reason it works, and `mediaPaint.test.ts` holds them
  against the real ink: the graphics escape costs 17 columns, so it goes out of band to
  the stream ink owns and never inside a span; a placeholder cell costs 1 and a combining
  mark 0, so a painted row measures exactly the cells it covers. Every escape carries
  `q=2`, because the terminal's answer would arrive on stdin and `useInput` would read it
  as typing — which is also why every `CSI … t` the terminal writes back, covey's own
  cell size answer and the window reports some terminals send unasked, is taken out in
  `app/keys.ts` (`takeWindowReports`) before the mouse parse. Match one whole and you match
  nothing: ink splits a chunk into one event per escape sequence and then drops that
  event's *leading* escape, so the answer arrives as `[6;34;16t`, and the guard that
  wanted the escape put thirty-eight of them in a reader's composer. It is read from
  anywhere in the chunk all the same, because a bracketed paste is the one chunk that
  carries text around a report — covey registers no `usePaste`, so ink hands the whole
  of a paste to `useInput` — and a report inside pasted text goes with nothing said.
  The question is asked once the resize stops (`CELL_SIZE_DELAY_MS`), because a window
  dragged by its corner resizes tens of times and every question is answered.
  Inline in the transcript is the next step. Since #24, `width()` measures a
  placeholder cell as one column, but the colour escape must go in `Span.color` and
  never in the text, or `wrapSpans` counts it. The overlay builds its own rows and
  never calls it. kitty takes PNG and raw RGB alone, so
  `mediaView.ts` converts with the four tools `attachments.ts` already looks for, and a
  video becomes its first frame — never a stream of frames, which is the paint budget
  gone. `graphicsEnabled` is asked at the click and not read into a constant beside
  `HYPERLINKS`: one click cannot pay for a module that has to load after the environment
  is set, which is the `NODE_ENV` trap again.
  The arrow keys walk every picture of the conversation (#165), in transcript order, and
  stop at each end rather than wrap — the `n of m` beside the name is what says there is
  no more. The list is `Overlay.files`, frozen when the preview opens, because a reader
  looks at what was on the screen when they clicked. `showMedia` is the one route a click
  and an arrow both take, and its guard is `at` *and* the list's identity, so a slow fetch
  can never paint over a later one. Walking on must forget the picture walked away from —
  the `useEffect` keyed on the image id is what sends `a=d,d=I`, and `mediaClick.test.ts`
  holds it, or every picture a reader stepped past stays in the terminal for the session.
  `PreviewCache` bounds by bytes and never by count, because one screenshot is a hundred
  times another, and never holds a failure: a machine away for a moment must not be away
  for the session.
- `mobile/` is the React Native client (#168), a *third* client beside the TUI and the
  page, and a pnpm workspace of its own outside the repository's: `tsc -b` never sees it
  and Metro never inherits install rules written for a node project. It is mostly a
  paint, because `@covey/client` and `@covey/protocol` import no node module and
  `packages/web/package.json` already named `state.ts` its entry — so the app imports the
  same `State` the page keeps and applies it with the same functions. Never write a second
  copy of a decision: `projectRows` (and `projectPool` under it), `timelineRows`,
  `sheetRows`, `tableAt`, and `readPicked` for the caps and the four failure words (#132)
  are all shared, and the web package names `./attach` and `./markdown` in its exports for
  exactly that. The one thing the app parses itself is the markdown *layout*, because a
  `<Text>` is not HTML — and `mobile/src/markdown.test.ts` holds it against
  `markdownToHtml` on every input, not against a fixture, because the page applies its
  patterns in order to one flat string and so bold may hold a link *and* a link's label
  may be bold. A recursive descent gets one or the other.
  The bundle comes over the air from the daemon (`packages/daemon/src/updates.ts`, the
  Expo Updates protocol v1 on `/updates`), gated by `authenticate()` and by nothing else —
  the machine that serves bundles is chosen when the app is built and is very often not
  the machine that serves the page. The signature is a header on the manifest *part* and
  signs that part's exact bytes, so serialise the manifest once; an asset is named by the
  base64url SHA-256 of its own bytes; and a runtime version that does not match gets a
  directive, never a manifest, which is what stops a bundle built against other native
  modules from launching. `expo export` records no runtime version, so
  `mobile/scripts/export.mjs` writes `covey-update.json` beside the bundle. A machine
  update does *not* refresh that bundle — it runs `git pull`, `pnpm install` and
  `pnpm run build`, and none of those touch `mobile/` — so putting a change on the phone
  is a second act, `pnpm run export` on the machine that serves updates.
  The update URL is baked in at build time and the token is not: a run-time URL needs
  Expo's `disableAntiBrickingMeasures`, which gives up the one measure that lets a later
  update repair a broken one, so covey rebuilds instead. That URL is
  `EXPO_PUBLIC_COVEY_UPDATES_URL` in `mobile/.env` and is read from the environment in
  both halves — never from `Constants.expoConfig`, because `expo prebuild` writes the
  native manifest and the gradle build writes `assets/app.config`, and a variable set for
  one step and not the other ships an app that updates itself while telling the reader it
  cannot. `pnpm run apk` is the build, and its three flags are all load-bearing: the
  template's gradle runs out of metaspace, release lint fails inside `expo-modules-core`,
  and one ABI is four times less native compilation. Two screens are screens on
  purpose — a picture, which is #167's lesson, and the settings sheet, which fixes a bug
  the page still has — and the transcript is an inverted `FlatList`, this platform's
  answer to #114. A thread the app has just asked for does not exist on the daemon
  yet — `thread.create` is awaited over a fetch and a `git worktree add` — and the
  list opens the conversation the moment it has an id, because a tap must not wait
  on a clone. So everything that names that thread to that daemon waits in
  `store.whenMade` first: a subscription sent ahead of the worktree is answered
  `thread not found`, and the view keeps that error until the reader leaves the
  screen and comes back, which reads as a conversation the daemon lost.
  A reader may hold a **volume key** to talk instead of the button on the glass,
  because a thumb held still on glass does not stay still and the press ends
  mid-word. `src/talk.ts` is the choice — the button, the keys, or both — a
  preference of the device like the level of detail, node-tested, and
  `button` unless the reader says otherwise: while covey holds the keys they do
  not change the volume, which is not a thing to hand somebody who never asked.
  So the composer takes them as it mounts and gives them back as it goes, and
  `talkButton` keeps the microphone whatever is stored when the build cannot read
  them — a bundle lands in whatever app is installed, and an app older than
  `modules/covey-keys` would otherwise paint nothing and listen to nothing.
  That module is the second native one, so the runtime version moved to `0.5.0`
  and every install needs one more sideload. An Expo module cannot see a key
  press, so the reading is a `ReactActivityHandler` (`onKeyDown` / `onKeyUp`,
  which consume the event so `PhoneWindow` never sees it); autolinking finds it
  by the file's name ending `Package.kt` *and* its import of
  `expo.modules.core.interfaces.Package`, the state is an `object` because the
  handler is built with the activity and the module is replaced on every reload,
  and it fails open — no listener is no consumption, because a key covey ate
  with nothing behind it is a phone whose volume stopped working. **A local
  module's `build.gradle` applies `expo-module-gradle-plugin`**, never a
  hand-rolled `kotlin-android`: the plugin pins Kotlin to the version
  `expo-modules-core` was built with, and the module DSL passes its argument and
  return types as *reified* parameters that exist only while the compiler
  inlines them. Build it any other way and the marker survives into the
  bytecode, the module throws while the registry is built — before any
  JavaScript, so before the error boundary — and the app closes on launch with
  nothing on screen. A `Function` taking no argument survives the mistake, which
  is why `covey-link` has not shown it and will the day it takes one.
  What a press and a release mean is `keyHold`, pure and node-tested: a squeeze
  of the rocker is one hold, a release of a key covey never saw pressed does
  nothing, and a press that arrives while nothing is held starts from an empty
  hand — Android can take a release away, and a key left down costs every later
  hold.
  **A hold ends when the reader lets go, never at a pause.** Persisting a
  recording puts Android in segmented session mode, whose silence
  `expo-speech-recognition` sets to two seconds — a breath, and a person
  thinking out loud pauses for longer. `useDictation` widens both
  `COMPLETE_SILENCE` and `POSSIBLY_COMPLETE_SILENCE` to `MAX_RECORDING_MS`
  through `androidIntentOptions`, which the module applies after its own. Four
  things follow, and the first two are what three minutes costs that two seconds
  did not. **Nothing between the press and the recording may be awaited**: Android
  puts its permission dialog up inside the await, the dialog takes the focus and
  the keys, and the release never arrives — while `stop()` before the recogniser
  exists posts `stopListening` to a recogniser the module has not built and does
  nothing at all. So the permission is read at mount and a hold that still has to
  ask records nothing. **A hold covey ended is not sent**: the cap is reached by a
  key against a table far more often than by a sentence, and `phoneRecording`'s
  refusal is the net under that rule rather than the rule. A hold may arrive as
  several segments, each carrying its own words, so they are joined rather than
  replaced — and a final result that already contains them stands in their place,
  because nothing behind a microphone can test which kind a given Android is. And
  `continuous: true` is *not* the way to do this however much it reads like it,
  because with a recording it keys the session on the audio source, whose only
  end is the recorder closing — which `stop()` does not do.
  Relative imports carry no `.js`: Metro does not follow TypeScript's
  convention. There is no device in this loop, so `pnpm run web` renders the app in a
  browser through `react-native-web` — not a platform covey ships, just a way to *look*:
  the components, the styles and the gestures are the real ones, the two packages are
  devDependencies Metro resolves for platform web alone, and the android bundle is the same
  with or without them. Every layout bug this client has had is one a look would have
  caught. `pnpm run export` is the integration test that matters and CI runs it,
  because it is the only thing that proves Metro still resolves the three shared packages
  from outside the workspace.
  The app **tells the reader when a thread needs them**, which is the one thing a
  page cannot do and the best reason this client exists. The notifications are
  *local*: the phone already holds a socket to every machine and a thread's whole
  state arrives on it as `thread.upserted`, so covey hears the change and posts
  the row itself — no push service, no Firebase, no token to leak, and a fleet
  with no route to the internet notifies as well as one with it. **What counts as
  news is `threadNews` in `@covey/client` and is read by the TUI too**, which
  rings its bell and marks its row from the same answer; a thread the terminal
  calls done and the phone says nothing about is one reader with two answers, and
  that is what the rule living inline in `tui/src/store.ts` had already produced.
  It reads a *change* and never a state — two threads in, and a client with
  nothing to compare against says nothing, which is what keeps a reconnect from
  announcing an hour of history. The phone's own four rules are `src/notes.ts`:
  the conversation on screen is silent but only while the app is in front,
  covey's reviewers are silent through `threadIsHidden` (whose third term still
  lets a blocked one through), a row whose reason has gone comes down, and one
  row per conversation because the notification id is Android's tag. The socket
  has to be awake to hear any of it, so `modules/covey-link` is now **held for
  reasons and stopped when the last is released** — the device and the watch are
  separate switches and neither may take the other's service down, so the set and
  the words both live in `CoveyLinkService`. Its type is **`specialUse`** and must
  not go back to `connectedDevice`: from Android 14 a type is checked against the
  permissions the app *holds*, and that one wants Bluetooth or Wi-Fi — which the
  reader grants for the device and not for notifications, so the ordinary case
  threw `SecurityException` out of `onStartCommand` and closed the app (seen on an
  API 35 emulator; Android 11 has no such check, which is why the test phone could
  not). `specialUse` needs a normal permission and a subtype property, and names
  what the service actually does: it holds covey's process. `dataSync` is the
  other way out and is what Android 15 caps at six hours a day. `startForeground`
  is wrapped whatever the type, because a refusal must cost the background and
  never the launch.
  A tap on a notification navigates **before `store.start()` has dialled
  anything** — `onReady` is inside the navigator's own mount effect and React
  runs a child's effects first — so two rules hold and each is one line from
  being undone. `showThread` never refuses: it opened no view when the machine
  was not in `clients` and the screen painted "Nothing here yet" over a
  conversation the daemon held whole. And *subscribing* is a separate decision
  `watchView` makes again at each moment the answer can change — a view opening,
  a machine connecting, a machine giving up, and the saved machines being read —
  because a client with no socket rejects an rpc at once with `not connected`, a
  client out of dials settles on `offline` and calls nobody back, and a machine
  this device does not have must be told from one still being dialled
  (`store.loaded`). The client's own half is `openThreadSub`, which opens **one
  subscription per thread per socket**: `setState("connected")` is raised before
  `resubscribe` is awaited, so a caller that watches a thread from the state
  callback races `resubscribe`'s own re-open, and the loser was orphaned for the
  life of the socket — every item of that conversation pushed and painted twice. The channel is made at `HIGH`, and
  that is a decision with one chance — a channel's settings are fixed when it
  first exists on a device. `expo-notifications` is native, so the runtime version
  moved to `0.6.0` and every install needs one more sideload; `covey-link`'s
  `hold` now takes an argument, which is exactly what `covey-keys`' `build.gradle`
  warns about, so that module moved to `expo-module-gradle-plugin` in the same
  change. `docs/MOBILE.md` holds the reasoning and the rules.
- `firmware/` is the covey device (#178), a Waveshare ESP32-S3 1.54inch e-Paper
  board: 200x200, two buttons, an ES8311 microphone, ESP-IDF 5.5 and its own
  toolchain outside the pnpm workspace. It is a *peripheral
  of the phone* and never a fourth client: it holds no covey state, no socket
  and no token, so unplug the app and it is a screen with two buttons. Hold
  talk and it records, let go and the utterance goes to the phone; the phone
  passes it to the daemon, which writes out the words (#180), sends them to the
  thread as an ordinary turn, and sends the answer back to be painted. The chip has
  Bluetooth Low Energy and no Classic, so the link is GATT and never a serial
  port profile. One wire definition, in `packages/client/src/device.ts`, which
  node tests — the other end is C that can never run beside it, so the device
  prints its own encoder's bytes over USB (`console.py key t`) and
  `device.test.ts` holds them; if that fails the two drifted and the words
  stopped arriving. Audio is IMA ADPCM at 16 kHz because 16-bit samples are ten
  times the radio time BLE has, and it is *block based* so a block lost on the
  air costs its own 32 ms and not the sentence. The last block is padded, so
  the message carries the **count of samples** — without it the recogniser is
  handed up to 31 ms of sound nobody made at the end of every utterance. Android
  transcribes a file and takes one shape of it, 16 kHz 16-bit mono PCM in a WAV,
  and answers `audio-capture` to everything else — which reads as a broken
  microphone rather than a wrong header, so `wavFromPcm16` writes that one shape.
  Never write a second copy of a decision: the menu is `projectRows` flattened,
  busy is `threadIsBusy`, and the reply is `replyLead`'s rule. The device answers
  a pick with a *position and the generation it belonged to*, never a thread id,
  and a pick against a list that has since changed is refused. A `MachineClient`
  holds one thread subscription, so the device and the phone cannot look at
  different threads and the device wins — it is a remote control for the phone,
  which is why it needs no credentials. A refresh is 300 ms partial and 2 s full
  and the panel ghosts, so one task paints, nothing paints from a radio callback,
  nothing animates, and the reply lands once when the turn ends rather than forty
  times a second while it streams. The talk button is PWR and not BOOT because
  GPIO0 is sampled at reset and the button held for seconds must not be the one
  that lands a reader in the bootloader. `tools/console.py` drives the device
  over USB and `>` plus base64 is one downlink message — the real protocol over a
  second transport, not a fixture, which is how a change is tried with no phone
  in the room and how every picture of a screen was made. `react-native-ble-plx`
  is native, so `mobile/app.config.ts` moved to `0.3.0` and every install needs
  one more sideload. **The daemon writes out speech, not the phone** (#180): the
  `transcribe` RPC takes the device's own ADPCM — a quarter of the bytes of the
  samples — and `packages/daemon/src/transcribe.ts` hands a WAV to a service at
  `COVEY_TRANSCRIBE_URL` (default `http://127.0.0.1:8790`; the *empty string*
  turns it off, which is not the same as unset). It is the daemon's job because
  the key is a secret and secrets live on the machine that runs the work, and
  because a service can then change with no new app. `unavailable` is the one
  code that makes a client fall back to its own recogniser; every other failure
  carries the service's own sentence to the screen, because those sentences were
  written for it. **Every microphone covey has takes that route**, the device's
  talk button and the one beside the composer both, and `mobile/src/transcribe.ts`
  holds the decision for the two of them — node tests it, because both callers
  sit behind hardware this loop cannot start. The composer still runs the phone's
  own recogniser on the same held button and puts its words in the draft as they
  are spoken, so it reports them as *provisional* and the machine's answer
  replaces them about a second later; report either as final and the second one
  would be added to the draft rather than correct it. It records with
  `recordingOptions.persist`, which wants Android 13 and takes the start and stop
  beep away, and sends `pcm16` rather than ADPCM — the protocol keeps that codec
  for a caller that already holds samples, and better words are the whole reason
  the machine is asked. `MachineCapabilities.transcribes` is read one way only:
  `false` is a machine that turned the feature off by name, and `undefined` is a
  daemon too old to say, but `true` is merely "a URL is set" — the default on a
  machine that has never heard of this and will answer `unavailable` to the first
  recording. So the phone remembers that answer against the client that gave it
  (`quiet`, a `WeakSet`, which needs no key and goes when the machine does), or
  it would upload every sentence it ever heard to a machine that refuses all of
  them.
  Android stops a *background* app from receiving Bluetooth scan results while
  the screen is off and kills a swiped-away process, so the device is
  unreachable with a locked phone (#184): `mobile/modules/covey-link` is a
  foreground service that **does nothing** — `ble.ts` still owns the scan and the
  connection, and the service only keeps the process alive. From Android 14 the
  service type is declared twice, in the manifest and again at `startForeground`,
  and a mismatch throws. Load it with `requireOptionalNativeModule`, never the
  strict one: a bundle sent over the air can land in an app built before the
  module existed, and the throw would be at import time. The firmware records
  even with no link and **holds** the utterance until one returns, sent from the
  status sweep rather than the connect event, because a phone is connected a
  moment before it subscribes. A native module moved the app to `0.4.0`, so the
  daemon serves the binary it built at `/apk` and the settings screen links to
  it (#185, `MachineInfo.appBuild`) — gated like `/updates`, with the token on
  the URL because a download carries no header. That is *not* the update channel
  and never becomes it: `/updates` ships JavaScript into an installed app,
  `/apk` hands a whole binary to somebody who chose to install it. The same row
  *asks* for a new one (`machine.buildApp`, `AppBuilder` in the daemon): the
  three commands of the build on that machine, one run at a time, with every
  step broadcast as a `machine.appBuild` push — because a machine update never
  touches `mobile/`, so the binary a machine offers can be weeks older than the
  code it runs. It refuses before the first step when nothing names
  `EXPO_PUBLIC_COVEY_UPDATES_URL`, because `app.config.ts` then leaves the
  `updates` block out and the app that comes out is off the channel until
  somebody sideloads another one — a file is one line to write, a binary on a
  phone is not. It refuses there for a missing **Android SDK** as well, and
  that one is the trap: the daemon starts from a login shell with no
  `ANDROID_HOME`, the SDK tools record the path in `android/local.properties`
  instead, and step two *deletes* that file with the rest of `android/` — so
  gradle answered `SDK location not found` two seconds into step three and the
  row said only that gradle had failed. `androidSdk` reads the file before
  `prebuild` runs because afterwards there is none, hands the answer to every
  step as `ANDROID_HOME`, writes the file back for the reader at a terminal,
  and guesses last from the list `expo run:android` checks and the lowercase
  spelling beside it — two lists that disagree is one machine with two
  answers. A path somebody named is trusted as far as being a directory and
  gradle judges the rest, because covey reading the contents would refuse a
  `cmdline-tools` install the terminal builds from; a path covey guessed has
  to look like an SDK, because volunteering a directory nobody named is covey
  inventing an answer. A name covey could not use is quoted in the refusal
  rather than folded into "no SDK here", which is #132 again. And because nothing paints the
  step output, a failed step puts its reason in the one sentence a client
  shows: `gradleReason` takes the *last* `>` under gradle's
  `* What went wrong:`, which is the fault rather than the project that held
  it. The progress goes at a step's boundary and never per chunk:
  gradle is forty minutes of output nothing paints, and a client that arrives
  mid-build is sent the record once on connect instead. `pnpm run export` is
  never one of those steps: a bundle lands in every installed app of that
  runtime version unasked, and an APK is installed by a person who chose to.
  `docs/DEVICE.md` holds the reasoning and the rules.
- A Rust desktop client was tried in #142 and removed in #341, because it fell behind the
  protocol. Do not start another client without a decision from the reader.
- ctrl+` opens a shell in the thread's working directory (#10), in place of the
  transcript as the diff panel is. The shell runs on the *daemon's* machine, because
  that is where the directory is, and the bytes cross the same socket: `terminal.open`
  / `input` / `signal` / `resize` / `close`, and a `terminal` push that carries no seq
  and no replay, because a stream is not a timeline. There is no pty and there will not
  be one cheaply — `node-pty` is native and this repo blocks install scripts — so
  `packages/daemon/src/terminal.ts` drives bash through four pipes. Commands go in on
  **fd 3** and the exit status and `$PWD` come back on **fd 4**, which keeps fd 0 as the
  *command's* own stdin, so `read` works and a command cannot swallow the command queued
  behind it. Three characters in `DRIVER` are the whole thing and each is one edit from a
  bug a reader finds with their finger: `eval` runs in the shell itself, so `cd` lasts;
  `trap ':' INT` keeps the shell alive through the ctrl+c that kills what it runs, where
  `trap '' INT` would be inherited as ignored and kill nothing; and a `read` cut short by
  that signal returns above 128, which has to be told from the 1 that means the pipe
  closed, or a ctrl+c pressed at an idle prompt ends the shell. One shell per thread, and
  shutting the panel does not end it — `cd` and a running `pnpm test` survive, and
  `TerminalInfo.scrollback` paints the screen the reader left. The shell gets no secrets
  (`covey env exec` is the route, and it runs on the right machine), and its output is
  redacted like a timeline item anyway. A shell dies with its thread's worktree. The
  client parses the escapes rather than passing them to Ink: `packages/tui/src/ansi.ts`
  is a *scrolling log*, never an emulator — SGR, `\r`, `CSI K`, `\b` and `\t` are
  honoured and every cursor move is dropped — because an escape left in the text is
  columns `width()` would count, which is the invariant `resize.test.ts` holds. ctrl+`
  needs no ctrl fallback, unlike covey's cmd bindings: under the kitty protocol it is
  codepoint 96 with ctrl, and without it the terminal sends a bare NUL that Ink's legacy
  parser turns into `String.fromCharCode(0 + 96)` — the backtick either way.
- A draft that starts with `!` runs a command (`shellCommand` in `@covey/client`): in the
  thread's directory, on the daemon's machine, **in a pty**, and its output goes to the
  agent as a turn of its own, with the `shell` item standing where a message would.
  `!claude /login` is the reason it exists. The pty is `packages/daemon/pty/covey-pty.py`,
  standard library only, and not a native module: the rule is nothing compiled at install
  and nothing native loaded into the node process, and a separate Python process is
  neither. No `python3` falls back to pipes. The daemon keeps the screen with
  `@xterm/headless` (`shellRun.ts`) so the text kept is the text shown, and **keeps what
  the reader typed only where the terminal showed it**: `noecho` is a password prompt, whose output is kept because the
  screen shows none of the answer, and `raw` or the alternate screen is a program that can
  draw the keys, whose output is not kept at all (`drew`). Read the alternate screen at
  the escape sequence, never after the chunk. The TUI paints a program that takes the
  panel with the same emulator (`termScreen.ts`), every key goes to it, and ctrl+` is the
  one key covey keeps — never esc, which is vim's. The page (xterm.js through the import
  map, `web/src/runPanel.ts`) and the phone (`@xterm/headless` as rows of `<Text>`,
  `mobile/src/run.ts`) run one too (#253), with a key bar, a line to paste into, and the
  addresses on the screen as buttons, because a login on a phone is exactly those three.
  Every client attaches with `shell.attach` whoever started the command, and again on
  reconnect; the shared rules are `client/src/shellPanel.ts`. Eleven App tests fake the store with
  the methods a mount calls, so a new method called on every mount breaks all of them:
  call it only while a command runs. A daemon that stops under a command writes its item
  as closed (`shutdown`), and one that starts finds any still `running` and does the same,
  or every client paints the block running for good and the TUI keeps a dead panel.
  `docs/DESIGN.md` holds the rest.
- `components/App.tsx` is a shell of a few lines. `app/model.ts` builds the model of one
  render (`useAppModel`, a chain of hooks called in a fixed order, so every effect runs
  where it ran when they were one function), and every handler in `src/app` is a plain
  function that takes that model as `app` first. A handler reads the model of the render
  that made it, which is what a closure inside `App()` read — so a callback an overlay
  holds still sees the state of the render that opened it, and a value that must be read
  *now* comes from `store.getState()` or a ref, as before. `app/view.tsx` paints, with
  plain functions and never new components, so the React tree stays one level deep.
  Add a handler to the module of its area, not back into `App()`.
- `pnpm run check:code` (`scripts/check-code.mjs`) holds two rules over every `.ts` and
  `.tsx` file: a function has 80 lines or less, with its closures counted, and no `any`.
  It is a ratchet over `scripts/check-code-baseline.json`, which records the breaks that
  were in the code before the check: a new break fails, a recorded one that grows fails,
  and one that shrinks fails until `--update` writes the lower number down. Never raise a
  number in that file to make a change pass; split the function.
- Ink cannot paint under `position="absolute"`; overlays render in place of the transcript.
- **A resize repaints the whole screen** (#340, `packages/tui/src/repaint.ts`). Ink writes a
  frame relative to the cursor and rewrites only the lines its record calls changed, and a
  terminal may move its rows on a resize (macOS Terminal reflows them). So a handler added
  *before* `render()` runs before Ink's own: it homes the cursor, clears the screen, and empties
  Ink's record, which Ink does not export (`loadInkInstances`). Keep it before `render()`, and
  never put `CSI 3 J` in the clear: it erases the reader's shell scrollback in macOS Terminal.
- A paint is the client's dearest act — 30–45 ms of its one thread on this project's
  Pi, at 120×45 with a 200-item transcript — and the keyboard waits behind it. So the
  store has two ways to change state: `set` paints at once and is for what the reader
  did, `setFromMachine` paints on a frame boundary and is for everything a daemon said.
  Every `MachineClient` callback is on the second side of that line, and so is `notify`,
  because most notices are raised from those callbacks. `frames.ts` paces the boundary
  off the lateness its own timer measures, so a loaded machine paints less and types the
  same; `FRAME_MS` is Ink's own throttle period, so move it with `maxFps` or not at all.
  Four things hold the budget up. Don't notify React per event (`typing.test.ts`). Don't
  tick the spinner with nothing to animate — but do keep ticking at `CLOCK_MS`, because
  `relTime` dates every sidebar row from `Date.now()` and nothing else re-renders an idle
  client. Ask `threadIsBusy` on both sides of that, never a restatement of it: a thread
  the store calls still and a component draws moving is a spinner that never advances.
  And don't lay out two hundred timeline items to follow one of them changing
  (`ItemLines` in `lines.ts`, keyed on item identity — sound only while the daemon keeps
  re-sending items whole).
- The palette is one object every pane reads (`T` in `packages/tui/src/theme.ts`), and
  `setTheme` rewrites it *in place* — so a module that imported `T` never holds a stale
  theme and nothing has to be re-imported. A theme is the *device's* preference, like the
  level of detail: `prefs.theme`, no command carries it, no daemon hears it. Two things
  follow. Never read a colour into a module-level constant; it would freeze at the theme
  the process started in. And anything that memoises painted lines — `ItemLines`, the
  `useMemo`s in `app/model.ts` — has to watch `themeGeneration()`, because an item does not
  change when the colours do, and a frame repainted around a stale transcript is what that
  number exists to prevent. `theme.test.ts` measures every theme, not just the default:
  a palette that fails the contrast rules is one a reader cannot use.
- A message covey wrote itself is marked (`UserMessageItem.system`, set by the daemon for
  the pull-request news and the turn it restarts after an authentication failure) and the
  wire refuses the claim from a client (`server.ts`). The TUI paints it as its own block
  with a rail, on the left; the reader's own messages go to the right edge. `lines.ts`
  keeps `isSystemMessage`, whose text-prefix fallback is what makes a transcript already
  on disk read right — keep it in step with `integrate/news.ts`.
- The transcript's scroll is a count of lines from the bottom, and a streaming item is
  re-sent whole and longer, so the bottom moves under it. `setScroll` therefore also takes
  an anchor — the item under the top row and the offset into it — and App resolves the
  anchor against the layout it is about to paint (`scroll.ts`). Read `scrollFromBottom`
  from that resolved number, never from `state.scrollFromBottom`, or a reply that streams
  drags the screen away from the reader again (#114). A count of 0 is "follow the bottom"
  and has no anchor.
- Screen rows are not row indices: the sidebar puts a blank line above each top-level
  row after the first and windows a long tree. `sidebar.ts` builds the painted line list and `app/model.ts` gives
  the same array to the renderer and to the mouse hit test — change both or neither.
  **The window is the reader's, and the cursor pulls it only when the cursor moves**
  (#204). It was the other way for a year — `sidebarCells` centred the list on the
  cursor — and that one line cost both of a reader's ways to move: a click re-laid
  the tree under the hand that made it, and the wheel could not touch the sidebar at
  all, because the only window there was *was* the cursor and the cursor opens the
  thread it lands on. So `sidebarTop` takes the line the reader left and moves it as
  little as it can, the `useEffect` that asks for that pull is keyed on `cursorKey`
  and never on the index — the index changes whenever a turn re-sorts the tree, and
  a window that followed it would drag the screen away from the reader, which is
  #114 in the other pane — and a notch passes `follow: false`, so the cursor may sit
  off screen. A sidebar that fits the screen still hands the notch to the
  conversation, because that is what a notch does everywhere else.
- A project may be **archived** rather than deleted (#204): `x` on the row, a
  confirmation, and it moves into one furled `ARCHIVED` section at the foot of its
  fleet, above the machines. `Project.archivedAt` is the whole of it — the clone,
  the threads, the branches, the secrets, a session that runs and a watch that
  watches are all untouched, which is exactly what `project.delete` is not. Three
  rules. The row is the pool, so `archiveProject` writes to every machine of it and
  `ProjectGroup.archived` is true only when *every* member says so: showing the
  project is the safe direction, because nothing is then hidden by a write that did
  not land. The fold may not hide that something inside is working or waits on a
  person — the rule the fleet row and the project row already keep — because
  archiving stops nothing. And covey never puts new work inside a fold the reader is
  not in: **`n` and a move both bring it back first**, because those are the only two
  doors into a project and a move is the one where the reader cannot see the state
  they are choosing — so the destination pick names it `archived` as well, the way
  `kin` names the base it works from. **Inside the section a project is one row
  and nothing else**: no threads, no runs, no archived folder, no caret and no
  blank line above it, so twenty projects put away cost twenty lines rather than
  a tree of each (`pushProject`'s `inArchive`, and `sidebarCells`, which gives a
  blank line only to a row that heads something). What the row keeps is the dot
  and the count, which is the whole of what a fold may not hide; what a reader
  wants to *read* is the summary pane, which still lists the threads; and the
  way in is still to work there, which is why `n` had to bring it back first
  before this was tolerable. The page and the phone paint no archived
  project at all (`projectRows`, and its threads go with it): they cannot add or
  remove a project either, so what they owe a reader is the list the TUI shows them.
  A machine of the pool that did not answer is **named** in the notice, with what
  the row does meanwhile: `threadCommand` has already said `not connected`, which
  names neither the machine nor the project, and beside a row that did not move
  those two words are #132 again.
- The daemon can be exercised without the TUI: run `node packages/daemon/dist/main.js
  --bind loopback --port 3799` with `COVEY_HOME=/tmp/x`, then speak JSON over ws (see
  `docs/DESIGN.md` → Protocol).
- A project is a bare clone the daemon owns, at `<projectsDir>/<owner>/<repo>/repo.git`, and
  each thread's worktree sits beside it. `projectsDir` is `COVEY_PROJECTS`, else
  `<COVEY_HOME>/projects` when `COVEY_HOME` is set, else `~/.covey/projects`. A test that makes a project clones a
  scratch remote from `packages/daemon/src/scratch.ts`; nothing in `pnpm test` reaches a
  real remote. What makes two projects one row is the repository *and* the base branch —
  `projectPool` in `@covey/client`, which the TUI (`projectGroups`, `placementMachines`) and
  the web client (`projectKey`) both key on. The same repository on `main` and on a feature
  branch is two projects that share one bare clone, and the daemon refuses only a second
  project on a base another one already holds. Never key any of this on
  `repositoryIdentity` alone: a thread would start from the wrong commit and open its pull
  request against the wrong base.
- A **fleet** is the line between two sets of machines on one tailnet — the ones at work
  and the ones at home. The machine declares its own (`MachineSettings.fleet`, `null`
  for the default `covey`), so the terminal, the page and the phone group it the same
  way and no client can put one machine in two fleets; `SavedMachine.fleet` is a
  *cache* and nothing else, and it is what holds a machine that is away in its fleet
  rather than dropping it into the default one. The rules are
  `packages/client/src/fleets.ts`, pure and node-tested. The line is real and not a
  heading, which is the whole reason the feature exists: `projectGroups` pools a
  repository inside one fleet, `ghMachines` and `listRepos` read the repository list
  from a `gh` in that fleet — a work login lists work repositories, and offering them
  at home is exactly the confusion fleets remove — and `placementMachines` places a
  run's members inside its own fleet. **covey never chooses a machine across the line;
  the reader may still name one.** So `moveThread` offers every connected machine — a
  move names both the machine and the project it lands in, and it is how a machine is
  retired — while `moveMember` is scoped, because the store refuses a member placed
  outside its run's fleet and a pick that offered one would report "no checkout" about a
  machine that holds one. The sidebar grows one level of fold above the
  projects, **and only when there is more than one fleet**: a reader who never makes a
  second one sees the tree they always saw, at the depth they always saw it. For the
  same reason the default fleet scopes no fold key (`fleetScope` is empty for it) — a
  project's key lives in the client's config, and a key that changed would unfurl the
  whole tree the first time covey learned the word. `machine.peers` is what
  `machine.fleet` used to be, the machines the phone's page dials, which is *every*
  machine and never one fleet; the daemon still answers the old name for an older TUI
  and reads the old `fleet` key out of `daemon.json` once more, so an update does not
  leave a phone dialling one machine.
- The **covey chat** (#247) is the thread the covey title row opens, on every client: the
  TUI's sidebar header (row zero of `rows`, painted in the header and never in `cells`), the
  page's title and the phone's header. Its subject is covey itself. It is an ordinary thread of
  a local project the daemon makes on `chat.open`, whose `localId` is `COVEY_CHAT_LOCAL_ID`
  (`.covey`) — a leading dot `localProjectId` strips, so no name a reader types can make it —
  and `isChatProject` is the one test. No client paints that project as a row. There is one
  covey chat for all the fleets, and `chatTarget` in `@covey/client` says which machine to ask: the one that
  holds it, else the only one, else the reader picks, because the chat's files and its tier
  stay where it starts. Three rules. **The admin tier is a key the daemon makes at start**
  and gives to the chat's session alone (`COVEY_ADMIN_KEY`, `chat.ts`); `covey admin` hands it
  back at `hello`, and the server accepts it over loopback alone, so it is the daemon's own
  fact and never the client's word — `callerThread` is self-declared and decides nothing here.
  Every verb asks `admin.check` first, so an ordinary thread is refused by name even for a
  verb that only reads. **A delete asks the reader**: `adminCommand` puts an `ApprovalItem`
  in the chat's conversation and waits (`daemonAsks`), `approval.respond` answers it before
  any session is asked (`answerAsk`), and a `covey admin` that goes away expires it. A plain
  `command` that deletes is refused from any connection that named a thread, so the approval
  is not one socket call from being skipped. **The tier is a gate on covey's verbs and not a
  sandbox**: an agent is the reader's own user on the reader's own machine. `admin.command`
  takes the ordinary commands in `ADMIN_COMMANDS` and nothing else, and acts on the chat's
  own machine. **`covey admin --on <machine>` acts on another machine the chat reaches**,
  because its admin work must not stop at the box it runs on.
  No daemon dials a daemon for it: the CLI asks its own daemon `admin.check` first, then
  `machine.access`, and dials that machine with the fleet's token, as `covey threads` does —
  so the other machine sees an ordinary client, which may already send every command there,
  and its key would gate nothing. A delete there is asked *here* (`admin.ask`, which raises
  the approval in the chat and runs nothing), in `describeDestructive`'s words naming the
  machine, and is sent only on a yes. Only the `hello` is bounded, never the work, because a
  `project create --url` clones. `covey threads --fleet` is how the chat reads the fleet. **A move across machines is the CLI's too** (#258), on the same model:
  `covey admin thread move <thread> --to <machine> [--project P]` dials the source
  (this machine, or `--on`) and the destination (`--to`) with the fleet's token, and runs
  `thread.export`, `thread.import` and `thread.markMoved` itself, as `Store.moveThread`
  does — no key is shared between daemons, and no daemon dials one. **The destination
  accepts the request because the CLI holds that fleet's token and the source's own
  `admin.check` passed here first; the destination's admin key gates nothing**, as for
  `--on`. The TUI's rules hold: a busy thread is refused before the reader is asked, a
  destination project in the archive comes back first, and the reader is asked
  (`admin.ask`) because the thread leaves its machine. A credential in a remote URL never crosses a machine: `cleanRemote` in `@covey/client` is the one rule, and `exportThread` and `project copy` both read it. **A project is copied and never
  moved** (`covey admin project copy <project> --to <machine>`): the destination joins
  the pool by the same `project.create` the reader would send, so nothing is taken
  away and nobody is asked. Retiring a machine is a thread move per thread and then
  a `project delete`, which asks. Change `packages/cli/src/adminMove.ts` with the skill.
  **The chat itself moves** (#270): `covey admin chat move --to <machine>`, and the palette's
  *Move the covey chat to another machine* in the TUI. A chat lives where it started, and
  a laptop that sleeps makes a chat that wakes late. `planChatMove` and `moveChat` in
  `@covey/client` (`chatMove.ts`) are the one rule, read by both. Six rules.
  **The target makes its own chat**: `thread.import` of an export whose project is the chat
  goes to `Engine.importChat`, which makes the target's chat project with the same
  `ensureChatProject` that `chat.open` uses, so its session gets *that daemon's* admin key
  and no key crosses. The ordinary import would have made a project called `covey` that no
  client reads as the chat, because the chat's id (`.covey`) is one no reader can type.
  **A chat has one holder, an archived one included**, so a target that holds a chat
  project is refused by name by the plan and again by the daemon. A target in another
  fleet and a target that does not answer are refused by name before the reader is asked
  (`reachTarget` dials any machine this one knows, so it can say *which* fleet).
  **The old copy goes by `project.delete`, and `chatTarget` is untouched**: the three
  clients read `projects` alone, so deleting the old chat project is what stops the old
  machine counting as the holder, on every client and with no new field. It is the last
  step, after the target holds the conversation and every file, and it is a plain
  `command` from a connection that names no thread, because the daemon refuses a delete
  from the chat's own connection and the reader's yes was asked before (`admin.ask`, in
  the chat, naming what is deleted). A failure before it leaves the old chat whole, and
  the error says what the target holds. The old directory is left on disk, as for any
  deleted local project. **The files go in `moveChat`'s order**: all read first
  (`readChatFiles`, with its caps, so a file that cannot go refuses while nothing has
  changed), then `thread.import`, then `chat.putFile` for each, then the delete.
  `chat.putFile` is the twin of `thread.readFile`, bounded by the same root, and writes
  into the chat project only. Of `.covey` only the thread's own store goes, under the new
  thread's id, and `importChat` rewrites the paths in the items to match. **A chat cannot
  move during its own turn**, because the export would miss the answer being written, and
  `exportThread` and the plan both refuse a busy thread. So the reader's "move yourself to
  box" is a command that *defers*: it checks, asks the reader while the turn is live, and
  starts itself again detached (`--finish`, `AdminEnv.defer`) before it returns, so the
  turn can end. **`--finish` is not a way round the question**: the reader's yes is a one-time
  token (`admin.ask` with `grantMove` returns it; the daemon keeps it in memory for
  `CHAT_MOVE_TOKEN_MS`, for one chat thread and one target machine id), the command
  passes it to the background step as `--token`, and the daemon checks it before the
  delete. `--finish` with no token is refused at parse, and with a token the daemon
  refuses by name — missing, unknown (never made, or the daemon restarted), used,
  expired, or made for another target — before anything is copied
  (`chat.moveToken`, check only). The delete itself is `chat.moveToken` with `delete`,
  which uses the token up and deletes the chat project the token names; the token is
  the gate, so that call needs no admin tier and no thread. The TUI has no token: its own
  pick is the reader's yes, as its other deletes are. The background step waits until
  the chat has been idle for two polls, plans again, and moves. It holds no state, which is the reason it is not a field on the
  thread row: no daemon dials a daemon, so the daemon could not do the work at the end of
  the turn anyway, and a process that dies leaves the chat whole with nothing copied. A
  failure goes to the chat as a message, because nobody reads the output. The step is expected to die at its last call: it carries the chat's `COVEY_THREAD_ID` and `CLAUDECODE=1`, so `thread.delete` stops it as a process the thread left running, after the move is complete and before it can print. That is why the new chat's "Moved here" note, and not the step's output, is the record. The TUI refuses
  a busy chat instead of waiting. Change `packages/cli/src/adminChat.ts`, `chatMove.ts`,
  `COVEY_CHAT_PREAMBLE` and the skill's *The covey chat* section together.
  Change
  `packages/cli/src/admin.ts`, `COVEY_CHAT_PREAMBLE` and the skill's *The covey chat* section
  together.
- **There are three levels of chat**: the covey chat, a **fleet chat** (the fleet row) and a
  **project chat** (the project row). Each is the covey chat with a smaller scope, so never
  write a second copy of anything the bullet above names. The identity is the `localId` of
  the hidden project (`.covey`, `.covey-fleet`, `.covey-project-<id>` with `Project.chatOf`);
  `chatLevel` reads it and `isChatProject` is true for all three. `chat.openScoped` makes
  the two new ones and `chat.importScoped` moves them. Six rules. **The admin key is one per
  chat** (`chatKey`, an HMAC over the hidden project's id), because one key for the machine
  would let a project chat act as the covey chat; `server.ts` holds the chat's *project* for a
  connection and never a boolean. **The daemon holds the project line** (`projectReachError`,
  read in `Engine.adminCommand` before any prompt; `isWide` gates the token and the extensions),
  and **the CLI holds the fleet line** (`adminReach.ts`), because a daemon knows its own machine
  only. **The covey chat reaches every fleet**, and `remoteParent.everyFleet` is what lets the
  relay of its threads cross the line, and nothing else does. The page and the TUI choose the
  chat with `chatTarget(machines, scope)`: a project chat is asked only of the machines of
  its pool, by the project id each one holds. A project chat goes with its project
  (`deleteProject`). A command added to `ADMIN_COMMANDS` needs its answer in
  `projectReachError`, which refuses what it does not know. **A click or enter on a project or
  a fleet opens its chat and never folds it**; the arrow keys and the palette rows
  (`foldOptions`) fold, and on the page and the phone the caret does. The fleet's control
  panel is the palette with the cursor on the fleet. **Everything is open by default except
  the archives.** Change the three preamble heads in `plugin.ts`, `adminReach.ts` and the
  skill's *The covey chat* section together.
- **A prompt is never the first the reader hears of a thing** (#331). People read the last
  sentence or two of what an agent writes, which is why covey folds agent turns, so a
  question for the reader goes in the conversation, as the last sentence of the agent's
  message ("our JEV thread is stalled on something I need your permission for… is that ok
  with you?"), and the prompt itself is one line and yes or no. `Engine.adminAsk` holds it:
  a covey admin command that prompts runs only when the newest message of the chat's turn
  is the reader's own (`readerSpokeLast`), so a `covey ask:`, `covey setup:`, timer or
  watch turn cannot prompt, and refuses with `UNASKED`. The prompt is `summary`, one line,
  and `ApprovalItem.details` with the raw input folds under it (`approvalFold` in
  `@covey/client`, read by all three clients). A `covey ask:` turn is the supervisor's input
  and folds to one line with no choices (`askTurnLead`). Never put a block of context in a
  prompt. Change `COVEY_CHAT_PREAMBLE` and the skill's *The covey chat* section together.
- The **first run** (#252) sets a machine up with the reader. `machine.setup` answers a
  checklist the daemon reads on its own machine (`packages/daemon/src/setup.ts`): Claude Code,
  `gh`, Tailscale, `glab` and the Android SDK. Each row that is not ready names its cause —
  not installed, not logged in, login expired, not running, or could not read — because one
  word for five problems is #132 again. A login is always the tool's own flow as a `!`
  command, and a row never repeats the account a tool printed. The words of a row are
  `setupLine` in `@covey/client`, read by the TUI's pick, `covey setup` and the chat's note.
  The TUI asks once, the first time it meets its own machine with no project
  (`prefs.setupDone`, written as it asks, and set with nothing shown for a reader who already
  has a project): it opens the chat with `chat.open { setup: true }` and offers the checklist,
  where enter runs a row's `!` command in the chat. A *new* chat opened that way starts with
  the checklist as a note and, **only when Claude Code is logged in**, a system turn that asks
  the reader what to set up; otherwise the note names `!claude /login`, and the turn that
  login's output makes is where the chat starts. Change `packages/cli/src/setup.ts`,
  `COVEY_CHAT_PREAMBLE` and the skill's *The covey chat* section together.
- A **local project** is a project with no repository: one directory under
  `<projectsDir>/local/<name>`, named by the reader, where *every* thread of the project
  works. It is a place to chat, to automate and to keep files, so the second thread sees
  what the first wrote — `newWorktree` tests `kind === "local"` and never `isGitRepo`, or a
  reader who runs `git init` there would silently get a worktree per thread and a workspace
  that is empty from every one of them. The name is the identity (`localProjectId` in
  `@covey/protocol`, slugged once and never again) and `projectPool` keys on it, so the same
  local project on two machines is one row the way one repository on two machines is; the
  title is the reader's to rename and the identity never moves, or a rename on one machine
  would split the pool. Everything else a project does comes free: the machines, the
  secrets, the shell, the drops, a move. Four acts need a repository and are refused *by
  name* — an issue, a pull request, a base branch and a **run** — and the pull request's
  refusal comes before the branch test, because a thread there is on no branch *because*
  there is no repository. The run is refused twice, in `startRun` and in
  `Engine.assertRunnable` (`run.create`, `run.member.add`, and the `patch` that moves a
  member), because it is the one whose damage is done before a refusal could arrive:
  dispatch would put every member in the project's one directory with no branch and no
  checkpoint between them. A session is told which it is in before its first turn: `preambleFor` sends
  `COVEY_LOCAL_PREAMBLE`, not the loop's note, because every sentence of that note is false
  there; change it with the skill's *A local project* section, as with the loop and
  `covey env`.
  **`project.makeGit` upgrades one** rather than making the reader rebuild: `publishDirectory`
  ignores `.covey` first (the directory holds every thread's file store, and a dropped
  screenshot must not be the first commit), commits — `--allow-empty`, because a project
  nobody kept a file in still needs a branch to clone (#176) — pushes, and then the ordinary
  clone runs. The repository must be **empty**, because reconciling the reader's directory
  with somebody else's history is not covey's to decide, and `createRepo` grows `empty` for
  exactly that one caller. The push sets **no upstream**: what is left behind is a checkout
  of the base branch, and the thread still standing in it reads the loop's preamble from its
  next turn, so a bare `git push` there would land on the base branch. Then every thread
  moves to a worktree of its own, and **a busy thread keeps the directory it is in** — which
  is the agent that ran `covey project git`, so that command needs no deferral and no
  refusal — and **so does an archived one**, because a notes project chatted in for a month
  would otherwise make thirty checkouts and thirty branches nobody will push. Both write the
  path down rather than leave it `null`, or the thread would land inside `repo.git`.
  A pooled project is upgraded a machine at a time: `push` to the one whose files go up,
  `push: false` to the rest. Two faces, `g` on the project row and `covey project git <url>`;
  the agent makes its own empty repository with `gh repo create`, and the skill says so.
- **A spawned thread asks its supervisor first** (#54). A thread whose `origin.parentThreadId` names a live thread on this daemon sends its question or approval there: `Engine.withRoute` writes `route` on the item and `sendAsk` sends the supervisor a system turn starting `covey ask:`. The item stays on the member, so the reader can always answer it, and a routed item leaves `pendingApprovals` and counts in `routedAsks`, so the row is quiet (`threadAwaitsSupervisor`). Every dot, label and count paints `threadShownStatus`, never `status === "waiting"`: the session still says `waiting`, and a client that read that word called the quiet row loud. A routed request that no live session holds, as after a restart, expires on the watch tick and is never escalated, because the reader could not answer it. The supervisor answers with `covey answer`, which sends the ordinary `question.respond` or `approval.respond`; the daemon refuses a caller that names a thread and is not the member's parent (`pendingFor`). It is a gate and not a sandbox. **A request that cannot be answered escalates, and says so**: `fireRoutes` on the watch tick moves it to the reader when the supervisor is archived, moved or gone, and a supervisor that is gone at the start escalates at once. **A silent supervisor never escalates** (#310): the reader does not use the member thread, so a question box there is out of the blue. After `ROUTE_REMIND_MS` the supervisor gets one reminder turn (`route.remindedAt`, sent only when it is idle), and the request then waits on it with no time limit; the supervisor asks the reader in its own words. The covey chat supervises every thread it makes: `Engine.adminCommand` writes the chat as `origin.parentThreadId`, and `covey admin --on` writes it as `origin.remoteParent` (#306). The chat project is never painted, so the TUI leaves such a thread a top-level row. `route.state` is `escalated`, `route.reason` is the sentence, and every client paints it (`askRouteLabel`). A reviewer is never routed. **A supervisor on another machine of the fleet is the first of two places where a daemon dials a daemon (the other is *Copies*, below)** (#306): `remoteParent` names the machine and the thread, the daemon keeps it only for a peer it knows (`knownPeerParent`), and the member's daemon sends `ask.relay` to that machine with the peer list the TUI gave it (`peerRelay.ts`), checking the id and the fleet at `hello`. Keep that exception exactly this wide: the relay only puts a `covey ask:` turn in one thread, the receiving daemon writes the text itself (`relayIn`), and the answer still goes from the supervisor's CLI (`covey answer --on`), never from a daemon. **A machine that is away is not a supervisor that is gone**: the request stays `supervisor`, `route.away` says why, the watch tick tries again, and the reminder clock starts at `route.deliveredAt` — a laptop asleep for a night must not hand the reader a question box out of the blue. Only a `gone` answer from that daemon, or a machine that left the peer list, escalates. Change `packages/cli/src/answer.ts`, `routeAsk.ts`, `peerRelay.ts`, both preambles and the skill together.
- **A supervisor hears from the threads it spawned** through a `covey check-in:` turn: at once when a member finishes, fails or merges, and every `ThreadCheckIn.every` (15 minutes, or what the supervisor chose with `--check-in` or `covey check-in`: 1m to 24h, `done` for the end alone, `null` for off) while one works. `checkIn.ts` is pure and holds the rules, `checkInRun.ts` runs them on the watch tick, and the record is on the member's row, in the daemon that holds it. Five rules. A member that did nothing new sends nothing. A thread with no record gets one and no turn, or an update announces a month of history. All members of one supervisor on one machine share one turn. Progress waits while the supervisor's last reply ends with a question (`asksReader`), so the question stays on the screen. And `LatestTurn.by === "checkIn"` marks a turn that brought progress only: `threadNews` is silent about it and so is the supervisor above, unless the reply ends with a question. A supervisor on another machine gets the reports through `checkIn.relay`, the second command of the dial of `peerRelay.ts`; the daemon there writes the turn. Change `packages/cli/src/checkIn.ts`, both preambles, `CHAT_PROMPTS` and the skill together.
- A project is one row and several machines, and `covey threads` is how an agent reads
  across that line. Until it, a thread could see only the threads of the daemon it
  runs on: two machines held the same local project, each agent found one thread, and each
  reported the project empty. The CLI does the dialling, because **the CLI is a client**
  like the terminal and the page — `packages/cli/src/threads.ts` asks the local daemon for
  `machine.access`, dials every machine in `peers`, and keeps the projects whose
  `projectPool` key matches. No daemon ever dials a daemon, so there is no loop to get
  wrong. Three rules. The machine owns its fleet, so the line is drawn from what each
  machine says at `hello` and never from the list, and a machine on the other side is left
  out rather than reported as a failure — the reader drew that line on purpose. A machine
  that will not answer is one line naming it and why, #132 again, because a fleet member
  asleep must never read as a project with nothing in it — and the **whole exchange** is
  bounded (`askMachine`, `PEER_BUDGET_MS`) and never the dial alone, because a machine
  that answers the handshake and then sleeps would hang the command until TCP gave up and
  hold back every machine that did answer. A machine that is alone is not one that failed:
  that line closes the list rather than joining the misses, or a reader with one machine
  reads an error for ever. And it
  **reads and never writes**: no turn goes to another thread, because an agent that could
  type into another agent's conversation is a different feature with a different blast
  radius. `machine.peers` therefore now goes to *every* connected machine and not only the
  one serving the page — a machine that serves no page is exactly where an agent asks the
  question — so `syncPeerLists` is the one-line change that makes the list mean something.
  `thread.readFile` is the other half, the twin of `thread.listDir` and bounded by the same
  root; the socket is its whole gate, as it is for `terminal.open`, because a client that
  may open a shell in that directory may already read every file in it. Its cap bounds the
  **read** and not only the answer — a positional read of `cap` bytes, the rule
  `readFileAttachment` holds from the other end — because `readFileSync` cost the daemon a
  1.5 GB pack file to send 8 MB of it, and above 2 GiB node refuses with
  `ERR_FS_FILE_TOO_LARGE` rather than cutting the file short as this promises. Change
  `packages/cli/src/threads.ts`, the `/covey` skill and both preambles together, as with
  the loop and `covey env`.
- **Copies**: every machine keeps a copy of the conversations of its fleet, at all three levels
  of chat and in every thread, so a machine that goes away takes no conversation with it.
  `docs/DESIGN.md` → *Copies of the fleet's conversations* holds the reasoning. The parts:
  `syncHeads.ts` (what moved here), `copies.ts` (the store, `copies.db`), `copySync.ts` (the
  reader), `copyContinue.ts` (how a conversation goes on here), `client/src/copies.ts` (the
  offer, read by the TUI, and by the page and the phone through `web/src/copies.ts`). Nine rules.
  **This is the second place where a daemon dials a daemon**, because the copy must exist before
  the machine goes, also with no client open. Keep it this narrow: it reads, inside its own fleet
  (each answer names the fleet, and another fleet's copy is dropped), and its one write is
  `copy.settle`. **A copy is never passed on**: a machine answers for its own database only.
  **`sync_heads` is kept by triggers**, so no writer can forget it: `rev` moves on a write and
  `epoch` on a delete, and in one epoch the `rowid` is the cursor. Never turn on
  `recursive_triggers`, or each item that streams moves the epoch and the whole thread is read
  again. **What is left out is on purpose**: the lines of a subagent, the transcript of a thread
  that was archived before its copy began (its words come, and `conversation.md` gives them to
  the agent), a reviewer thread, and every secret. **Covey never continues by itself**: a link
  that blinks would make two conversations of one, so the reader says yes, and `machineIsAway`
  waits for three dials. **Continue is an import** (`ThreadExport.fromCopy`), so a chat gets its
  hidden project and its own admin key from the machine it lands on, and a second call answers
  the same thread. **`wentOn` also reads the copies of the other machines**, so a third machine
  refuses by name what a second one continued. An item id is one key for the whole database, so
  each import goes through `withFreeIds`, and a transcript is deleted by thread *and* session,
  because two threads of one copy share the session id. The watch, the timer and the wait on a limit do not come along, because the
  other machine may still run them; the watch starts here when that machine settles.
  **When the machine is back, `settleState` decides**: it puts its copy away (`moved`), or both
  stay with a note on each when it went on too (`diverged`). `gone` means that a third machine
  settled first: this one takes no watch over and its note names the other thread. A chat has one holder, so a chat is
  always `moved`, and its hidden project gets `Project.movedTo`: every "who holds the chat" test
  must skip such a project (`chatProjectOf`). **A copy fills only an empty machine in a client**
  (`foldCopy`), because rows the machine gave are newer. **A message is never lost**: it waits in
  the outbox through the question, and a yes takes it along under a new turn id (`rehome`).
  `MachineSettings.keepCopies` switches it off, and `null` reads as on. Change
  `packages/cli/src/sync.ts` and the skill's *A conversation that went on* section together.
- **Shared folders** are plain directories outside git, for one project, one fleet, or all of covey
  (`<COVEY_SHARED or ~/.covey/shared>`, `daemon/src/sharedFiles.ts`). A session gets their paths
  in `COVEY_FILES_*` and in `sharedNote`, and access through the *settings key*
  `permissions.additionalDirectories`. Never use the SDK option of that name for them: it loads
  the skills under each directory, so one thread could give a skill to every session. Each
  machine holds a copy, and `covey files sync` brings two together; the CLI dials, never a
  daemon. The rule is `planShared` in `@covey/client`, and it must never lose a file: a delete
  needs a record that *both* sides hold, a folder without the mark covey put there (`.covey-folder`) forgets its records (never test for
  the absence of the folder, because a session can make it again), a write names
  the hash it replaces, and a file the sync cannot carry is `skipped` by name, because a file
  left out in silence reads as deleted. Change `packages/cli/src/files.ts`, `sharedNote` and the
  skill's *Shared folders* section together. `docs/DESIGN.md` holds the rest.
- A project needs a commit to exist (#176). A repository with no commits has no branch,
  so `git remote set-head origin --auto` fails after a fetch that worked, and nothing
  could branch a worktree from it anyway — so `cloneBare` refuses it by name rather than
  pass on git's "Cannot determine remote HEAD", and `New repository…` passes
  `--add-readme` to `gh repo create` so covey never makes one it cannot use. A remote
  that has branches but no *default* is not that case: `remoteDefaultRef` falls back to
  main and then master, and that clone stands.
- A painted row is measured in grapheme clusters (#24, `packages/tui/src/width.ts`).
  `width()` gives each cluster the width `string-width` gives it, because Ink lays the
  row out with `string-width`, and two measures of one row overflow wherever they
  disagree. So a combining mark is 0 columns and a ZWJ family is 2. A tab is the one
  difference: no tab reaches the terminal, because `wrapSpans`, `truncate`, `elide` and
  `markdownToLines` expand it to stops of `TAB_STOP` from the start of the line. Cut a
  string with `cutTo`, `truncate` or `graphemes`, and pad it with `padTo`, never with
  `slice` or `padEnd`: those count code units, so they split a cluster and misalign a
  column. The caret moves by cluster too (`nextCaret`, `prevCaret`). `width()` runs on
  every painted row, so keep its fast paths: printable ASCII is its length, and the
  segmenter runs only on a run of other text, with each run's width cached.
- A notice is the only channel a failure has, and it lives on the title bar's one row.
  So it is measured before it is painted (`computeTitleBar` in `app/view.tsx`): an error or a
  warning takes the whole bar and the title steps aside, and what will not fit goes from
  the *middle* (`elide`), because a line reads "what failed: why" and the repository's
  name alone can be fifty columns. Never hand that row an unbounded `Text` — Ink wraps it
  inside the `height={1}` box, paints the remainder over the transcript, and the reader
  keeps the last two words of the sentence and none of the reason. A keybinding hint is
  ranked the other way round (#87): it takes only what the title leaves, in the longest
  of its forms that fits whole, and below the shortest it is not painted — a hint cut
  from either end is a hint nobody can read, and the composer's own status row says the
  same keys anyway. `titleBar.ts` shares the row out and node tests it; the boxes keep
  their own shrink as a net only because Ink measures with `string-width` and covey with
  its own `width`. Never let two children of that row both want more than there is: what
  flex settles there depends on a cached text measurement, which is how the width the
  client *mounted* at used to change this row and no other.
- **Extensions** (#248, step 1a) make covey the reader's own without a change to its code.
  An extension is a directory of plain files at `<COVEY_HOME>/extensions/<name>/`
  (`covey-extension.json`, `skills/` in Claude Code's plugin format), and **it never lives
  in a repository** and is never read from a worktree or from `.covey/`: an agent can write
  there, and a clone brings code of an unknown author. Three facts are kept apart in
  `packages/daemon/src/extensions.ts`. The files are the reader's user's and are trusted
  for nothing. The *scope record* (`extensions` table: covey, fleet or project, the `rev`,
  the approval) is the daemon's, so a file cannot change its own scope or approve itself.
  The *approval* is the hash of every file plus the hash of each one, and the scope it was
  given for; before each use the daemon hashes again, and a difference gives the session
  nothing and writes a note that names the file — `Extensions.useExtensions` reads the bytes
  once, hashes those bytes and builds the plugin (`<root>/.plugins/<name>-<hash>`) from the
  same bytes, so a file changed between the check and the copy cannot reach a session. A
  link in the directory is refused, never followed. A write is a compare-and-set on `rev`
  (`checkRev`): a stale writer is refused by name, a save that changes nothing is not an edit,
  and an approval carries the `rev` as well as the hash, so a scope change between the
  question and the answer cannot be approved by the old yes. `extension.approve` from a
  connection that names a thread is the chat's and asks the reader (`adminAsk`); from a client
  that names none it is the reader's own and does not — the daemon cannot tell the two
  apart on the wire, and says so (the token already opens a shell here). A manifest may name
  `secrets`, `sources`, `rules`, `forge` and `panels`; this version runs none of them and the
  approval says so. Change `packages/cli/src/adminExtension.ts` and the skill's
  *The covey chat* section together.
  **The fleet route** (step 1b) is the CLI's, as `--on` is for every admin verb: no daemon
  dials a daemon. `extension put <name> --on M` reads the source with `extension.export`
  (this machine, or `--from`) and writes the target with `extension.put`; the bundle carries
  the files, the scope and the **source's rev**, so the machines of a fleet can be compared,
  and the write is a compare-and-set on the rev the target held (a put that would lower the
  rev, or give other files at the same rev, is refused by name). Every path of a bundle is
  checked, the files are written aside and hashed, and the hash the sender gave must equal
  the receiver's own, before anything replaces the directory. **A put approves nothing**: the
  approval names a hash, so files at another hash are suspended and files back at the approved
  hash are approved again. `extension approve <name> --on M,N` reads each machine's files
  first, leaves out and names the one whose hash differs, asks the reader **once, here**
  (`admin.ask`, naming the machines and what runs), then sends `extension.approve <hash>` to
  each; the daemon hashes its own files and records only an equal hash, which is the real gate
  and the preflight is only courtesy. `extension sync <name> --on M` is put and then approve
  of the hash the source already holds approved, and asks nothing new; it refuses a source
  that is not approved. **Covey never pushes on reconnect**: a machine that was away keeps
  the set it has and runs it, and `extensionNotes` in `@covey/client` — read by the TUI's
  machine panel, the page's machine sheet and `covey admin extensions` from
  `MachineInfo.extensions` — says "rules at rev 3, the fleet is at rev 5". The phone paints
  none of it yet.
  **A machine secret** is a third `secrets` scope (`machine`, owner empty) set with
  `covey admin secret set NAME --machine` and the command `machine.setSecrets`. Two readers
  have the value and no others: `Extensions.commandEnv` gives a command of an extension exactly
  the names its manifest lists, and `Engine.decisionKey` reads the key of the decision model
  (#206). `threadEnv`, `secrets.env` and every session's environment never read the scope. Each machine holds its own value and it never crosses (an
  `ExtensionBundle` has none). An approved extension whose manifest names a secret this machine
  holds no value for is **suspended here**, with the secret and the machine in the reason; it
  does not run with an empty one. Step 1b still runs no command, so nothing reads them yet.
  `machine.setSecrets` is in `ADMIN_COMMANDS` and also goes through the plain `command` route, as
  `thread.setSecrets` does: an agent's connection can write one without `admin.check`. That is
  the gate-not-sandbox rule, since the agent is the reader's own user. `approve --on` also
  refuses a machine whose scope differs from the source's, because the hash covers the files
  and not the scope, and the daemon records the scope it holds.
- **An extension can be switched off** (`covey admin extension disable|enable <name>`), and
  the state is `disabled`. Every use of an extension already asks `state === "approved"`
  (skills, rules, forge, sources, panels, `commandEnv`), so the switch is one record field,
  `ExtensionRecord.disabledAt`, and no second check anywhere: never add a use that reads the
  approval and not the state. `stateOf` puts `disabled` after `unapproved` and before the
  hash test, so the approval, the files, the rev and the hash are all kept, and a file
  changed meanwhile shows as `suspended` at the next `enable` (it never approves anything).
  A switch is not an edit: it moves no rev. It is the machine's own: `put` and `sync` neither
  send nor clear it (`put` spreads the old record, `disabledAt` included). `disable` asks
  nobody, because it takes away what runs; `enable` asks the reader from the chat (`adminAsk`),
  because commands start again. A disabled extension is silent in the session notes
  (`useExtensions` only announces `suspended`): a person did it on purpose. `extensionNotes`
  says "switched off on <machine>". A disabled extension that provides a forge still *refuses*
  its projects and does not fall back to the built-in, the rule for any unapproved one.
  **The sample** is `examples/extensions/box-status/`: a panel with every row kind and tone,
  a failure flag in `os.tmpdir()`, a README. It is off because covey reads extensions only
  from `<COVEY_HOME>/extensions/`, never the checkout; a reader copies it and approves it.
  `sampleExtension.test.ts` holds it valid and portable (no `/home/`, no `/Users/`). Change it
  with the skill's *Read the sample* rule.
- **Sources, the owner and `newThread`** (#248, step 5; the design is the comment on #248). A source
  is a command in an extension's manifest (`id`, `run`, `every`, optionally `backfill` and `timeout`) that
  prints a JSON array of events, and `packages/daemon/src/sources.ts` runs it on the watch tick
  (`Engine.fireSources`, beside `fireTimers`). Five rules, each a way the step could go wrong for a
  reader. **One machine runs each source, the owner** (`ExtensionRecord.owner`), because no daemon
  dials a daemon and so a key alone cannot stop two machines from making one ticket into two
  threads. The reader chooses it at install (`put --owner`; the default is the machine the files
  come from) and moves it with `covey admin extension owner`, which asks; covey never moves it
  alone. A `put` of newer files never moves it, and moving it empties the record of the sources on
  both ends, so the new owner's first run makes no event. A machine that is not the owner holds the
  record and says "runs on <machine>" (`sourceNotes` in `@covey/client`, read by the TUI and the
  page beside `extensionNotes`), and "which is away" when the owner has no connection. **The key**
  is `source_seen (extension, source, key)` in the owner's database, so a thing the command prints
  on every run makes one event, also after a restart; the keys are written *before* the events go,
  as a timer is written down as fired before it goes, so a restart between the two loses an event
  and never makes one twice. **The first good run records its keys and emits nothing**, which is
  `threadNews`'s rule; `backfill: true` changes it. **One wrong event refuses the whole run** by
  name (`sourceConfig.ts` is strict about every field) and nothing is written down from it, or a
  half-read run could hide a ticket for good. **A run follows a `run` action's rules**: the approved
  hash, a copy of the bytes that were hashed, an argument list, a time limit, the secrets the
  manifest names, and the output through the redactor of those secrets. An event of a source has
  no thread (`SourceEvent`, `thread: ""`): its rules are those of its extension's own scope
  (`Extensions.scopeCtxOf`), a failed action leaves its note in the source's row
  (`SourceInfo.notice`) because there is no conversation to write it in, and a kind that begins with
  a word of covey's own (`pr.`, `timer.`, …) is never a source kind, so a typo of a covey kind stays
  an error. **`newThread` takes `data.brief` as the first message and there are no templates**; the
  project is named by the rule and found on the daemon's own machine (`newThread.ts`), and a rule
  that names another machine fails by name: a daemon never starts a thread elsewhere. Change
  `packages/cli/src/adminExtension.ts` and the skill's *The covey chat* section together. Panels
  (#249) are the next step and read a source's last answer, not its events.
- **Panels** (#249) are sources that print state, not events, and every client paints the
  same rows. A panel is a command in an extension's manifest (`id`, `run`, `every`, `place`,
  optionally `title`, `timeout` and `events`) that prints `{"title"?, "rows": [...]}`, and
  `panelConfig.ts` checks every row against the fixed shape of `@covey/protocol` (`PanelRow`:
  text, meter, status, link; at most 50 rows; no control character, because the TUI writes a row to
  the terminal as it is). Covey reads a wrong row by name and takes nothing
  from the run, so a panel never shows half an answer. Six rules. **A panel runs as a source
  runs** (`panels.ts`): the approved hash, a copy of the bytes that were hashed, an argument
  list, a time limit, the manifest's secrets and no others, the output through the redactor, on
  the owner machine alone, on the watch tick (`Engine.firePanels`). **The last good answer is in
  the owner's database** (`panel_state`) and a failure keeps it: the view says `failed` and
  carries the reason, so a panel that fails is never an empty box (#132). A machine that is not
  the owner holds the record and says `runs on <owner>`; moving the owner empties the answer
  with the rest of the source's memory. **The push is the whole list**: `panel.updated` carries
  every `PanelView` of the machine, is sent on connect (`tellCurrent` in `server.ts`) and again
  when the list is not what the last send said, so a panel that went away is a list without it
  and no client needs a second message for that. **What a client paints is decided once**, in
  `@covey/client` (`panelBoxes`, `panelLine`, `panelPlain`): which machine's answer a panel
  shows (the owner's, and when the owner is not connected, `runs on box, which is away` rather
  than a box with nothing in it), how a meter reads as a fraction, and the one line of plain
  text each row comes to. A client paints with its own parts and adds the dot, the bar and the
  underline; the words are `panelPlain` on all three, and every test holds a client to it. The
  fleet is part of a panel's key, so one extension on a work machine and on a home machine is two
  boxes. **The `refresh` action** (`{"refresh": "<panel>"}`, a panel of the rule's own extension,
  checked when the rules are read) runs the panel now; a refresh that arrives while the panel
  runs asks for one more run after it, so the answer is never older than the event. A refresh on
  a machine that is not the owner is a skipped action that names the owner. **A panel may read
  the journal of its own machine** (`"events": {"kinds": [...], "limit": N}` puts the newest
  events in its stdin); never another machine's, because no daemon dials a daemon. **Two
  places, and a short list on purpose**: `sidebar` is the top of the sidebar, the top of the
  list on the page and the top of the phone's list; `summary` is the head of the terminal's
  summary pane and, where a client has no such pane, the same list. A place is a place on every
  client, and a client that has none says so in the docs and paints it in the list. In the TUI
  the panel takes rows off the sidebar's window (`panelRows.ts`: at most a third of the screen
  and never more than ten), and `app.panel.length` is added to the hit test's top in
  `pointer.ts` — change the paint and the hit test together, as for every other row. **On the
  phone nothing new loads at start** (`mobile/src/panelLoader.ts` holds the one `require` of the
  painter, inside a function), each panel sits in its own error boundary, and a painter that
  does not load or paint says `the panel <title> could not be painted: <why>` in that panel's
  place: the gray screen of 2026-12-05 (#253) was a library read at start, and a panel must
  never be able to do that. `mobile/src/panelSandbox.test.ts` bundles the real painter with
  `react-native-web` and runs it in a `vm` with React Native's globals; it is not Hermes and not
  a device. Change `packages/cli/src/adminExtension.ts` and the skill's *The covey chat* section
  together.
- **Reference forms** (#277, slice 1) are the `references` key of an extension's manifest:
  `{"prefix": "ABC-", "then": "digits", "url": "https://…/ABC-{n}"}`, read by
  `daemon/src/referenceConfig.ts` (every field refused by name) and sent to clients in
  `ExtensionSummary.references`. **One finder reads them**, `findReferences` in
  `@covey/client`, and the TUI (`LinkContext.references`), the page (`linkReferences`) and
  the phone (`withReferences`) all call it, so the three cannot disagree. It is string work
  and never a pattern from a person: no text of an extension runs over a transcript. Only
  approved extensions that reach the thread's project give forms (`referenceForms`), so a
  suspended one links nothing. A token inside an address, a link, or before a `…` stays text (#276),
  and so does one in code: the page and the phone skip a code span, and the TUI skips a span
  coloured `T.code`, which is a code span, a fenced block and a tool's detail (a path there
  still links, as before). A dot that a letter, digit, `_` or `-` follows does not end a token. The action links of #277 (`covey:run/<id>`) are below.
  Change `referenceConfig.ts`, the finder and the skill together.
- **`#N` and `!N` follow the forge** (#282). A forge preset gives the two addresses in
  `forge.links` of its manifest: `issue` for `#N` and `change` for `!N`, each with `{n}`,
  `{host}` and `{path}` (`integrate/links.ts`). The built-in GitHub preset gives
  `https://github.com/{path}/issues/{n}`, and a literal host links only a project on that
  host, so a remote on another host gets no GitHub link. The local preset gives none, so
  `#N` there is text and never opens GitHub; GitLab is an extension that gives both. The
  daemon puts the project's repository in and sends the result as `Project.links`
  (`Engine.projectOut`, on every `project.upserted` and in the snapshot, never stored on
  the row), and sends a project again when an extension change moves its links
  (`resendLinks`). Every client reads them through the one finder: `forgeForms` makes
  them forms beside the extensions' own, and `findReferences` reads both. A `#N` opens
  the item screen on the page and the phone, as before; a `!N` and every `#N` in the TUI
  is the address. No forge form, no link: never fall back to GitHub in a client.
- **Action links** (#277, slices 2 and 3: the daemon, the TUI, the page and the phone).
  An action is a command in an extension's manifest (`id`, `label`, `run`, `timeout`;
  `actionConfig.ts`, and an `args` field is refused by name until a later version), and an agent's
  reply offers it as `[label](covey:run/<id>)`. Five rules, each a way a reply could run what a
  reader did not mean. **A link never runs on its own**: the TUI runs one on alt+click or
  ctrl+click, the gesture a link already has, and then asks (`actionPrompt`, `clickAction`); a
  plain click selects and says the gesture. **The reply names the id and nothing else**: the
  command is the manifest's, `Extensions.findAction` finds it among the approved extensions that
  reach the thread's project, and an id two extensions define is refused by name, so a click
  never picks between them. **Only the agent's own reply is live** (`agentOnlyActions` in
  `lines.ts`): a note, a tool result and the reader's message get a `LinkContext` with no
  `actions`, so a page the agent read cannot put a live link on the screen. **The route is the
  reader's** (`action.run`, `actionRpc`): a connection that names a thread is refused, as a
  delete is, so an agent cannot click for the reader. It is the same gate as every verb here:
  the agent is the reader's own user, so this is a gate and not a sandbox. **The run is a `run`
  action's** (`Engine.runActionLink`): the copy of the approved bytes, an argument list, a time
  limit, the manifest's secrets and no others, the output through the redactor, one click at a
  time for one thread and action. The click is `action.clicked` in the journal before the command
  starts, and the result is a note. The span carries `Span.action` and never `Span.link`: a link
  goes to the terminal as OSC 8, and the terminal would hand `covey:run/…` to the operating
  system. **The page and the phone paint the same rule with their own parts** (slice 3): the
  finder is `findActionLinks` in `@covey/client`, so the page's `linkActions` and the phone's
  `actionMarks` read one text one way, and `mobile/src/markdown.test.ts` holds the phone against
  the page. The page's anchor is `<a class="action" href="#" data-action="id">` and never has the
  `covey:` address, or the browser could follow it; the phone's span is `Span.action` and is
  never `Span.link`, or `Linking.openURL` would hand it to the system. Only an `assistant` item
  asks for actions (`renderItem`, `Markdown live`): a note, a result and the reader's message do
  not. The question is each client's own and its words are `actionPrompt` — `confirm` on the
  page, `Alert` on the phone (`askAction`) — and the run is `MachineClient.runAction`. A failure
  goes where every other failure on that client goes. `covey actions` and typed arguments are
  later steps.
- **The forge is a preset of verbs** (#251, step 2), and `githubForge` is gone. A forge is
  one command for each verb covey owns (`integrate/verbs.ts`), and each command prints JSON.
  GitHub is the built-in preset, an extension that lives in covey's own install at
  `packages/daemon/extensions/github/` and not in `<COVEY_HOME>/extensions/`; a reader who
  installs nothing gets it. Covey keeps every decision (news, review sign-off, merge
  readiness, signatures, round budgets) and `integrate/preset.ts` only does acts, joining
  small verbs where a method needs two. Five rules. **Covey owns the list of verbs, whether
  each reads or writes, and the schema of each answer** (`integrate/schema.ts`): a preset
  cannot call a merge a read, and a wrong answer fails with the field that is wrong and is
  never a default — the watch must not read empty facts that look like "no checks". "None"
  is `null` with exit 0 and a failure is a non-zero exit with its reason on stderr, so a
  `gh` that is logged out is never read as "no pull request". **A write is built into a
  `Forge` only when the caller asked for the act** (`ForgeOptions.allow…`, the same flags
  as before), and `covey forge test` never runs one. A verb the preset does not give is
  refused by name before anything else happens: `createPullRequest` checks it before the
  push. **No command gets a shell**: `extensionCommand.ts` starts a process from an argument
  list, the input is JSON on stdin, a command has a time limit and a byte cap, and
  `COVEY_ADMIN_KEY` never reaches it. **A preset runs from a copy of the bytes that were
  hashed** (`Extensions.forgePreset`, `<root>/.runs/<name>-<hash>`), and the narrowest scope
  wins; an extension that provides a forge and is not approved gives a *refusal* and never
  the built-in, because a project that chose its own forge must not be served another one in
  silence. `git` stays covey's own (`integrate/git.ts`: `revList` and the push), as no forge
  owns a commit range. Change `forge/github.mjs`, `verbs.ts` and the skill's *The covey chat*
  section together.
  **The second built-in preset is `local`** (`packages/daemon/extensions/local/`), a forge made
  of `git` alone, for a project whose repository has no host: `forgeKind` answers `local` when
  `Project.remoteUrl` is a path on a disk (`isPathRemote`) and `github` for everything else.
  A project's own approved extension still wins, and `Preset.kind` — what the manifest's
  `forge.kind` says, `github` or `local` — is what the loop's *text* reads
  (`Engine.forgeKindOf`), so an extension that names no kind reads as GitHub. Six rules.
  **A pull request is a record in the repository's git directory** (`covey-local/state.json`,
  under a lock), shared by the author thread and the reviewer thread because they share the
  common git directory; its link is `local://pull/N`, which is no web page, so a client opens
  nothing for it (`webUrl` in the TUI). Its head is the branch as it was pushed (`origin/<branch>`) and never the
  author's local branch, because a commit nobody pushed is one the reviewer never read and the
  merge must not take it. The record's lock names the process that holds it, and a lock whose
  process is gone is removed, because the runner kills a command at its time limit and a killed
  command never gives its lock back. **Git runs no test, so the preset reports no check**:
  an invented one would say "the checks passed" about a change nothing tested. The merge
  therefore waits on the project setting `Project.noChecksReady` ("No checks counts as ready",
  `project.update`, off by default, the palette row in the TUI and `merged with no checks` in
  the summary pane; the page and the phone have no project settings screen, so they paint
  nothing). It lets `absent` pass in `mergeReadiness` and nothing else: a failing, pending or
  stale check, a conflict and the review still refuse, and a head must have waited
  `NO_CHECKS_GRACE_MS` first (`noChecksSettled`) — except on `local`, where no check can
  appear late and the grace is 0. **`createPullRequest` refuses a branch with no commit that
  the base lacks**, as a forge does. `merge` is a real `git merge` in a temporary worktree,
  pushed to the base of `origin`, and it signs as `covey` when the machine has no git identity.
  `runIssue` and `upload` are not given, so a run's issues and `--attach` are refused by name.
  **No agent is told to run `gh` there**: `reviewBrief` (`forge`), `preambleFor` and the
  skill's *A project with no forge* section carry it — change them together, as with the loop.
  `covey forge test` and `docs/DESIGN.md` hold the verbs; the experiment that found these
  seams is the report on #251. The loop's events, rules and the `run` action are step 3 and later.
- **Events and the rule table** (#251, step 3; the design is the comment on #248). A decision
  becomes an event, the event is written to the `events` table, and a rule table says what
  follows. `@covey/protocol` holds one `data` type for each kind (`events.ts`);
  `daemon/src/events.ts` is the bus, `rules.ts` the pure table (`DEFAULT_RULES`, today's
  behaviour in code), `eventActions.ts` the five built-in actions and `eventsOf.ts` the
  mapping from `news`. Six rules, each a way the step could change what a reader sees.
  **The journal comes first**: every event of a batch is written before any action runs, each
  action is `started` before and recorded after, and a restart marks what it cut short
  `interrupted` and never runs it again. **Each kind has one decider and one daemon**; the
  decider calls `emit` and the rules do the act, so never write `this.note`, `archiveWhenIdle`
  or a turn *beside* an `emit` for the same event. **A decision that needs the whole batch is
  `settle`** (`settlePoll`: the end of the watch, the round budget): it runs after `merge`
  — the one action that decides — and before the acts, and may add events. **One batch is one
  turn** — a rule's action runs once per `emit`, over every event it matched. `exclusive`
  drops the non-exclusive actions not yet run: a merge that archives writes one note carrying
  the rest of the batch, so no turn follows, and a reviewer out of rounds makes none either.
  **`cause` is automatic**: an event made while an action runs has that action's event as its
  cause (`AsyncLocalStorage`, ended when the action ends, so a callback from a session an
  action started is nobody's effect), and a chain stops at a depth of three with a note that
  names the rule. **`emit` stays synchronous when its actions are** — `armUsageLimit` writes
  its note on the row's own frame, and an `await` of a ready value would not — so never make
  `EventBus.emit` an `async` function. `pr.ready` is news when it becomes true, and again for
  an `auto` watch with a merge still to try, never on every poll. `threadNews` runs in
  `emitUpserted`, over the thread as the clients last saw it (`seenThreads`), so the first row
  after a start says nothing. The journal is redacted per string, keeps 72 hours and 20 000
  rows, and `covey events` reads it (`events.list`, gated by the socket alone, as
  `forge.test` is). Change `packages/cli/src/events.ts` and the skill together. Rules in
  config and the `run` action are step 4 (below); sources, `newThread` and panels are later steps.
- **Rules in config** (#251, step 4). The rules of a scope are the `rules` key of an extension's
  manifest, or its `rules.json`, read only from an extension a person approved at that hash
  (`Extensions.rulesFor`); the table of a thread is the default table, then covey, fleet and
  project scope, and the narrowest wins for each id (`mergeRules`, pure, `ruleConfig.ts`).
  `{"id": …, "off": true}` switches off one rule and no other. The bus asks for the table of the
  batch's thread (`BusOptions.rules(thread)`), so a rule of one project never fires in another.
  **A rule the review gate needs is never switched off or replaced**: a default rule with
  `locked` is refused by name where the files are read (`save`, `put`, and so `approve`),
  `reviewer.pushed.turn` first — it was part of `news.turn` and is its own rule now, and
  `planBatch` joins two rules that both want a turn into one, so one batch is still one turn.
  **The `run` action** (`Engine.runAction`) starts one command for each event the rule matched,
  from an argument list and never a shell: the event JSON on stdin, a time limit
  (`"timeout": "30s"`, default 30 s, at most 10 m), its own process group so the limit ends what
  the script started, and the secrets its manifest names (`commandEnv`) and no others. It runs
  from a copy of the bytes that were hashed (`prepareRun`, `.runs/<name>-<hash>`; a file that
  starts `#!` is made executable, because the hash carries no mode) and in `.data/<name>`, which
  is where `events.log` of the test lands; it refuses when the hash is no longer the one the rule
  was read at. The command's output and its failure go through the thread's redactor and the
  command's own secrets before they are written. A failure throws; the bus leaves covey's decision
  standing and writes the note naming the rule and the command. A restart marks a `started` run
  `interrupted`, writes a note to the thread (`interruptEventActions`), and never runs it again.
  **A `run` action is never waited for** (#300, `BusOptions.background`): `emit` writes it
  `started` and goes on, and the result replaces that row when the command ends. A command may
  run for ten minutes, and `covey pr open`, `covey review approve` and an archive must not wait
  that long. The runs of one batch go one after another, in the plan's order, after the batch's
  other actions; `EventBus.idle()` waits for them, and a test that reads their result calls it.
  `covey rule test <event.json>` (`rule.test`, `packages/cli/src/rule.ts`) plans and runs nothing.
  A held merge writes one `pr.ready` row when the hold starts and none while the turn runs
  (`WatchCursor.mergeHeld`); the merge's row is the one after it ends. Change `rule.ts`,
  `adminExtension.ts` and the skill's *The covey chat* section together.
- **A rule can handle its event** (#313, slice 2). A `run` action with `handles: true` is not a
  background action: the bus waits for it, `rankOf` puts it before `merge` and before every
  other action, and its last line (`readVerdict`, `handlesRun.ts`) says whether it handled
  the event. **A decision subtracts and never adds**: a handled event takes no more actions
  (`skipHandled` writes `skipped (handled by <rule>)` once per action), and a poll's handled
  finding leaves `r.events` through `EmitOptions.onHandled`, so the merge, the budget and the
  turn read the batch without it. Nothing is handled in silence: `tellVerdict` writes the
  command's note or covey's own, once per rule and thread while the text stays the same,
  because a held `pr.ready` comes back every poll. A failure is "not handled" and a warning.
  `worktree: true` needs `handles` and runs in the thread's worktree: covey starts it only on
  an idle thread and **holds the thread** (`Engine.holds`), so `turn.send` queues behind it as
  behind a turn and `startQueued` sends the queue when it ends. An archive, a move (`exportThread`) and a `/clear` read the hold too (`heldOrRunning`), and `archiveWhenIdle` waits for it, because each one removes or copies the directory the command works in. A `push` that covey could not do — no worktree, no head — makes the event not handled. **Covey does the push**
  (`pushBranch`): `HEAD:refs/heads/<branch>`, never the base, never `--force`, and a failed
  push undoes the command's commits with `reset --keep`. A `handles` run has 5 minutes at
  most (`HANDLES_MAX_TIMEOUT_MS`), because the poll and the held thread wait for it. The
  command gets `COVEY_PORT` (`EngineOptions.port`) so that `covey decide` finds this daemon.
  Change `handlesRun.ts`, `ruleConfig.ts` and the skill's rule bullets together.
- A project's URL names the *repository*; how to reach it is each machine's own business
  (#157). The client sends one URL to the whole pool, and every daemon works out its own
  clone URL with `cloneUrlsFor` — two machines may be set up for different styles of
  authentication on purpose, one on an ssh key and one on the `gh` token over https, and
  the machine that happened to answer the repository pick must not decide for the rest.
  `gh` speaks for github.com and for no other host, so a repository elsewhere keeps the URL
  as it came, and `remoteForms` rewrites nothing it cannot name — a path, a host from the
  user's ssh config, a port, a credential in the URL. The other protocol follows as a
  second chance inside the same clone budget, so a machine whose `gh` says `ssh` but which
  holds no key still gets its project; `origin` and `Project.remoteUrl` then keep the URL
  that answered, so every later fetch and push takes that route. A git call that reaches a
  remote runs with no terminal prompt and with `ssh -o BatchMode=yes`, because a daemon has
  no terminal and a prompt is a command that hangs until its timeout.
- A covey session knows which thread it is: the daemon puts `COVEY_THREAD_ID` and
  `COVEY_PROJECT_ID` in the environment of every Claude session it starts. Pass the thread
  id back as `threadId` at `hello` and every thread and every run that connection creates
  is filed under it in the sidebar. Leave it out and the work lands beside the thread that
  asked for it, which is what made some agent threads nest and some stand alone.
- Timeline streaming re-sends whole items (same id, accumulated text); there is no delta
  channel. Keep it that way; it makes replay and reconnect trivial.
- A *chain* is the run of tool calls and thoughts the agent made between two things it
  said, and the transcript folds one into a row that says what it was for (#149). The
  daemon marks it: `ChainTracker` in `daemon/src/activity.ts` decides, `persistItem`
  writes `ItemBase.groupId` — the id of the chain's first item — and prose, a user
  message, a question and an approval close the chain and join none, because a reader
  must not lose one of those to a fold. A chain never spans two turns, and an item
  already on disk keeps the chain it was filed under or a streaming item would move
  between chains as it is re-sent. The sentence is `summariseActivity`, which is
  `title.ts` in another hat — one throwaway weak-model query, no tools, no settings
  files, `COVEY_ACTIVITY_MODEL=off` to turn it off — and it lands on the head item's
  `groupSummary` as an ordinary `item.upserted`. **Only the tool calls go to the model.**
  A thought folds away but its text is never read and never sent; keep it that way.
  Until the sentence lands, and for good when the model is off, the client paints
  `chainLabel`, which counts the calls rather than reading them.
  The fold itself is `timelineRows` in `@covey/client`: pure, node-tested, and read by
  the TUI and the web client both, so a chain starts and ends in the same place on a
  phone. Four levels (`Lod`: `minimal`, `compact`, `steps`, `full`), and `compact` is
  the default. The level is the *device's* preference and travels in no command —
  `prefs.lod` and ctrl+o in the TUI, `localStorage` and the Detail rows at the head of
  the settings page in the web client. The rows a reader changed are a `toggled` set,
  never a list of open rows, because at `full` a tap shuts a row. No two rows share a
  key: a chain's is `chain:<id>`, never its head item's own id, or one tap opens both.
- `/clear` empties the conversation and keeps the thread (#16). It is the first command
  covey answers itself, and `COVEY_COMMANDS` in `@covey/client` is the whole list — one
  list, because a command the TUI offers and the phone does not is a command the reader
  cannot find. `coveyCommand` takes the line out of each client's send path, and a covey
  command hides the SDK command of the same name: Claude Code's own `/clear` empties the
  model's context and leaves covey's transcript on the screen. The name has to stand
  alone, because none of these takes an argument. The daemon's half is `thread.clear`:
  the items, the live session and the transcript go, the `sessionId` is new so the next
  turn starts rather than resumes, and the thread keeps its worktree, its branch, its
  secrets and its pull request. The checkpoints stay — they name real git trees and the
  clear touches no file. **`lastMessageAt` is never reset**, or the thread falls to the
  bottom of its project; `startTurn` names a thread again from the title alone, because
  `titleIsAuto(t) && (firstMessage || t.title === "New thread")` is already satisfied by
  putting the title back — and only an *automatic* title goes back, because a name the
  reader typed is in no row and no undo gives it back. One `thread.cleared` event says it
  all, never an `item.removed` per item.
- Transcripts are keyed by thread id in the SDK session store on purpose (cwd-independent
  so threads can move between machines).
- A thread's session is a subprocess of about 250 MB. That figure is `Pss` and never `Rss`:
  about 100 MB of every process is the binary's own code pages, which every session on the
  machine shares, so `Rss` counts them once per process and reads eight sessions as most of a
  gigabyte more than they cost. The 300 MB covey assumed before was the `Rss` of a session
  with no sibling. The default ceiling is a quarter of the machine's memory at that figure,
  with a floor of two and nothing above — 31 sessions on a 31 GiB workstation, where the old
  cap of eight made the memory this rule reads decide nothing. The engine releases one after
  `sessionIdleMinutes` (default 120) and holds at most `maxLiveSessions`; the next message
  resumes it from the transcript. `maxLiveSessions` is what bounds the memory, so the idle
  timer only gives memory back under that ceiling — and it charges for it, because the
  resumed session that replaces a fresh one cannot refresh its own token (below). Measured
  over three days: 25 of the 31 released threads came back within two hours, which is the
  number. Never release a session that runs a turn, waits on an
  approval, or still owns a background task — `Engine.sessionBusy` decides, and a background
  task dies with its session. `/health` reports `sessions.live`. Both limits are rows on the
  machine control panel and on the web client's machine sheet. A `null` means "the daemon's
  default" and no client can name it — the ceiling is read from that machine's memory — so
  `MachineInfo.sessionBudget` carries the two resolved figures and what one session costs,
  and the panel prints the number behind the word. The choices are
  `client/src/sessionBudget.ts`, pure and read by both clients; keep a panel hint short, or
  `Overlay` truncates the label away to make room for it.
- Every session on a machine reads one credential store and then holds its access token in
  memory, so a refresh anywhere revokes what the others hold: `401 OAuth access token has
  been revoked`, and that process never recovers — an SDK session has no `/login`. A *resumed*
  session cannot refresh at all: the SDK copies the store into a temporary config directory
  without the refresh token, so at the token's expiry it dies with `401 OAuth access token
  has expired`, and a daemon that holds only resumed sessions has nothing that refreshes the
  store. The daemon never touches the token and never talks to the OAuth server; it makes
  Claude Code refresh, by running one fresh one-turn process against the real store
  (`auth.ts`, `refreshCredentials`), and only when the token is expired or about to be, or a
  session that read it failed — a refresh is the rotation that breaks the siblings, so never
  add one at another time. `credentialExpiry` reads when the token runs out, `auth.ts` tells
  this failure from a failure of the work, and the engine drops the session, cycles the idle
  ones, refreshes, and restarts the turn once (`authRecovery.test.ts`).
  `EXPIRY_MARGIN_MS` is five minutes because Claude Code refreshes inside
  `Date.now() + 300000 >= expiresAt` and nowhere else: ask earlier and it rotates nothing, so
  never widen that window to win more life. covey reads those last five minutes as gone — it
  releases a resumed session there rather than hand a reader the end of a token. Covey
  recovers from an expired token after a failure and does **not** manage the token's life:
  nothing refreshes on a timer, because a rotation revokes every live token, and a refresh
  nobody asked for is one more way to end a turn (#245). Every refresh covey makes is a rotation, so
  `refreshStore` records the stamp it leaves, inside the promise the callers share, and
  `watchRotation` stands aside while one runs. Read that stamp anywhere else and the watch
  cycles the sessions holding the *new* token (#151). And a process that writes is a process
  covey never stops: `ClaudeSession.answering` is the second half of `busy`, because the CLI
  ends turns covey never started — a resumed session answers the background-task
  notifications it inherits, and covey reads that result as the end of its own turn.
- The CLI also *starts* work covey never asked for, and that work gets a turn of its own
  (#156). A background task reports, the agent reads files and writes prose, and
  `currentTurnId` is already `null` from the earlier result — so the first line the CLI
  writes opens a turn (`openUnpromptedTurn`, `SessionSink.onUnpromptedTurn`) and the next
  result ends it like any other. Without it 52 items landed under no turn, the `turns`
  table held no row for 34 minutes of real work, and the thread read idle while the agent
  wrote. The turn is marked, because a reader has to be told why a thread nobody wrote to
  is busy: `LatestTurn.unprompted` is the TUI's "a background task woke this" and the
  page's "background work". It takes no checkpoint and so reports no diff — a `before`
  tree read after the agent started would be a diff that is not one. And the tail of an
  interrupted turn opens nothing (`ClaudeSession.interrupted`), or esc would leave the
  thread running.
- **Covey runs the `claude` the user installed**, and ships none of its own (#245). The
  Agent SDK is the protocol covey speaks; `sdk.ts` sets `pathToClaudeCodeExecutable` on
  every query, so no call site can forget it, and the SDK's eight platform binaries are
  not installed at all (`ignoredOptionalDependencies` in pnpm-workspace.yaml) — so
  `pnpm install` downloads no Claude Code and there is nothing to fall back to. Two
  things follow and both are the point: `claude update` reaches covey at the next
  session, so a model the user's own Claude Code knows is a model every thread knows;
  and the work is done by the Claude Code the user installed and signed in to.
  `claudeBinary.ts` finds it **again for every query**, by walking the PATH and then the
  installers' places (`~/.local/bin` first, because a service manager's PATH does not
  hold it) with `stat` and no process, so a pick, an update and a `claude` installed
  after the daemon started all reach the next session with no restart. A machine with no
  `claude` runs nothing and says `NO_CLAUDE`, which names the installer and
  `!claude /login`; the query it gets fails when it is *read* and never at the call,
  because a session reports a failure from its stream and a throw at the call would
  leave the turn running. The control panel row is two things, `client/src/claudeVersions.ts`
  pure and node-tested: which `claude` covey runs, when a machine has more than one
  (`MachineSettings.claudePath`, an absolute path, `null` for the first one found — and
  `machine.setClaude` accepts only a path covey found, so a client cannot point every
  session at a file of its choosing), and a row that runs `claude update`
  (`claudeUpdate.ts`, `AppBuilder`'s record, broadcast as `machine.claudeInstall`). The
  SDK records the Claude Code it was tested with (`claudeCodeVersion` in its
  `package.json`), and a version outside that minor line, or older than it, is a
  warning on the row and in the log — read at start and again from every session's
  `onSessionInit`, because `claude update` moves it under a running daemon.
- A thread can run **another agent over ACP** (#250): `acpBackend.ts` is the second
  `AgentSession`, and `Thread.provider: "acp"` with `Thread.agent` picks it (`backendFor` in
  the engine). Covey starts the agent the user installed and holds none of its credentials.
  Three rules hold it. The project's and the machine's models are Claude's, so an ACP thread
  runs its own model or the agent's default (`sessionModel`). The machine-wide Claude work —
  the models query, the credential watch and refresh — stays on the Claude backend, and a
  rotation cycles only sessions whose backend has `credentials`. And the preamble names the
  skill's *file* (`preambleWithoutPlugin`), because an agent with no plugin cannot load a
  skill by name. Two more follow from the first: `model.apply` leaves an ACP thread's own
  model in place, because nothing would replace it; and an archive finds an ACP agent's tool
  calls by covey's own `COVEY_AGENT` mark, because the agent sets no `CLAUDECODE`, and leaves
  the agent's own pid (`AgentSession.pid`) to the session's stop.
  `docs/DESIGN.md` → *Driving another agent over ACP* holds the rest.
- The model picker is read from the Claude Code covey runs, not from a list covey ships:
  the daemon asks it (`packages/daemon/src/models.ts`, a query whose prompt never yields —
  no turn, no tokens, about 300 ms) and the answer rides on `MachineInfo.models`. The
  Claude Code covey runs is the user's own, so a new model reaches covey through
  `claude update`. `@anthropic-ai/claude-agent-sdk` is still the one package excused from
  the seven-day age rule, in pnpm-workspace.yaml and in `scripts/pkg-age.mjs` both,
  because an SDK a week behind the CLI it drives is the likeliest to meet a message it
  does not know. Never add a
  model to `KNOWN_MODELS`; that list is only the fallback for a daemon too old to send one.
  Store the id Claude Code gives, usually an alias (`sonnet`, `opus[1m]`), so a pinned
  thread follows the SDK; match a stored id on `resolved` too, because covey stored wire
  ids before this. A session that reports a new version makes the daemon read again.
- **A model is chosen first and placed second**: the reader picks a model, then where
  it applies — this thread, this project, this fleet, or all of covey — and the row
  under the sidebar cursor decides which of those the second screen offers
  (`modelScopes` in `@covey/client`, pure and node-tested; the fleet is left out when
  there is one, because it would reach what all of covey reaches). The narrowest
  choice wins when a session starts (`threadModel` in `@covey/protocol`), and a wider
  choice takes back every narrower one inside it (`model.apply`), so the choice made
  last is the one in force. The last row of the first screen makes *no* choice
  (`model: null`), so the next wider choice decides — the only way back to a project's
  model, or to Claude Code's own. A fleet and all of covey are the same `model.apply` with
  scope `machine`, sent to different machines: the daemon holds one default and the
  client draws the line, as with every other fleet rule. **The daemon never copies a
  model onto a thread** — not at `thread.create`, not for a reviewer, and not from the
  model a session reports — because a copy is a pin, and a project default set the
  next day would never reach it. A change reaches a live session at once
  (`followModels`). A machine that did not take a write is named in the notice.
- The daemon listens on port 3790 by default. `COVEY_PORT` moves it.
- A machine's control panel (enter on a sidebar machine row) makes the daemon pull, rebuild
  and restart itself (`packages/daemon/src/update.ts`). Restarting ends every turn that
  daemon is running — which may include the session you are in, if you are a covey thread.
  Try update/restart changes against a throwaway clone + daemon on another port, not 3790:
  `COVEY_PORT=3799 COVEY_HOME=/tmp/h COVEY_CONFIG=/tmp/c node packages/cli/dist/index.js`
  runs a complete second instance (client + daemon) that cannot touch the real one.
- Stop a throwaway daemon by port, never by pattern:
  `COVEY_HOME=/tmp/h node packages/cli/dist/index.js stop --port 3799`.
  Every daemon runs the same program, so `pkill -f "index.js daemon"` and
  `pkill -f "covey.*daemon"` also kill the daemon on 3790 — which may be the one that hosts
  you. `covey stop` signals one pid, taken from `/health` on that port or from
  `<COVEY_HOME>/daemon-<port>.pid`. To check first: `cat /tmp/h/daemon-3799.pid`.
- The client updates itself by quitting with a request the CLI performs (pull, build, restart
  the daemon) before `process.execve`ing back into the new build — see `packages/cli/src/main.ts`.
- A run's capability data is read *in the daemon* (`packages/daemon/src/resources.ts`), never
  over ssh: the daemon starts from a login shell, an ssh session does not, and an agent
  inherits the daemon's `PATH`. Keep it that way.
- A test that starts a daemon must start it with `packages/daemon/test/daemons.ts`,
  and the file must `after(stopAll)`. It unrefs the child so a daemon nobody stopped
  can never hold the runner open — that, not a slow test, is what hung a gate run
  for eleven minutes (#53). `--test-timeout` does not cover it: node bounds a test,
  not a process that lingers once the tests are over.
- Dependencies: `pnpm add <pkg>`; pnpm refuses versions younger than 7 days
  (`minimumReleaseAge` in pnpm-workspace.yaml). Keep `pnpm run check:age` green. Install
  scripts are blocked (`onlyBuiltDependencies: []`); never use npm in this repo.
- `packages/daemon/src/integrate/` reaches a forge and `git` through one `Forge`
  (`integrate/forge.ts`, #251); everything else there is pure. GitHub through `gh`
  (`integrate/gh.ts`, `githubForge`) is the one forge today, and `forgeKind` is the one
  place that picks a project's forge, so a second forge adds its answer there and in
  `Engine.forgeFor`. A run's issues and a member's pull request go through it as well —
  never a `gh` call from the engine. Tests use `fakeHost`, so nothing
  merges and nothing opens a pull request during `pnpm test`. The read path calls
  `assertReadOnly` first, which throws on a `gh` command that can change a repository. The
  writes, such as `mergePullRequest`, `createPullRequest`, `commentPullRequest` and
  `uploadAttachment`, exist on a forge only when it was built with `allowMerge`,
  `allowCreate`, `allowComment` or `allowAttach`.
- **The machine token never goes to an agent** (#319). It opens the daemon to anyone who
  holds it, and what a tool prints reaches the model before any redactor can act. Three
  rules. **`covey info` prints the token only to a person at a terminal of their own**
  (`tokenHidden` in `packages/cli/src/token.ts`): `COVEY_THREAD_ID`, `CLAUDECODE`, a pipe, and
  `COVEY_SHELL` — which `shellEnv` sets for ctrl+` and for a `!` command, because a `!`
  command's output goes to the agent as a turn — all print `hidden`. **`daemon.json` holds
  no credential**: the token is `<dataDir>/token` and the peer list, which carries each other
  machine's token, is `peers.json`, both `0600`, and `loadDaemonConfig` moves both out of an
  older `daemon.json`. An agent reads `daemon.json` to find a setting and must not meet a
  token there; it can still read the files, which is the gate-not-sandbox rule. And **every
  token is a secret of every thread**: `EngineOptions.machineTokens` (`knownTokens`) goes into
  each thread's redactor, so an item, a transcript line and a shell's output store
  `[secret]`; `forgetRedactors` builds them again after a rotation or a new peer list.
  **`covey token rotate`** is the reader's, `covey admin token rotate` the chat's, which asks.
  `machine.rotateToken` answers loopback only, so a holder of a leaked token cannot lock the
  owner out, and closes every socket the old token let in (`DaemonToken`, one object for every
  listener). No daemon dials a daemon, so the CLI puts the new token into each peer's list,
  and a TUI that still connects over the tailnet saves the new token itself
  (`Store.learnToken`), or its next peer list would hand every machine the old one again.
- A **decision model** (#206) is a small model that a rule's command asks, through `covey decide`, before covey wakes a thread for a mechanical job. **Covey builds no use of it** (#313): the merge of a base that moved and the review pass of an unchanged diff were built in once, and are now the sample extensions `examples/extensions/merge-base` and `review-pass`, off until a reader copies and approves them. Never build a use back into the daemon; give the rules what the use needs (`handles`, `worktree`, `push`). It is set like the main model: `MachineSettings.decisions` holds a provider (`typesafe` — TypeSafe's own API, `POST /v1/systemone` with a bearer key; `aimlapi`, `openrouter`, `cloudflare` — the same decision shape on other hosts: a state and typed questions in, typed answers out — or `openai`, `anthropic`, which are chat models asked the same questions), a base URL, a model name and the *name* of a machine secret; the key is that secret and is never in `daemon.json` or on the wire (`MachineInfo.decisionKeySet` says only whether it is set). There is no switch: a machine with a model set answers `covey decide`, and a machine with none refuses it by name. Every failure — no key, a timeout, an answer nobody can read — is a refusal that names its cause (`askOrWhy` keeps the reason, a status and never a body), and a command that gets one lets the turn go. **Sure is the probability of the chosen answer** (`readAnswer`): `probabilities[choice]` when the host sends it, else `confidence`, against `DecisionSettings.threshold` (0.5 to 1, default 0.7, `--threshold` and a row on every settings page). Never TypeSafe's `confidence` first: it is the margin between the two answers, so `do` at 0.60 comes with 0.20, and that read every answer of PR #304 as not sure. **`covey decide` is the primitive** (#313): `decision.ask` takes a state and typed questions (`noul`, `choice`, and `score`, a place on an ordered list), the daemon finds the key and calls the host, and the caller gets each answer with `p` and `sure` and never the key. The key is found on the machine first, then on the thread's project (`Engine.decisionKey`), and its name defaults to `JEV_API_KEY`; no field has a built-in value, and a host's base URL and model are only *suggested* by the settings page (`DECISION_HOSTS`). The socket is its gate, as for `events.list`, and every refusal names its cause. An extension command calls it, and so may an agent; change `packages/cli/src/decide.ts` and the skill's *Ask the decision model* section together. The `[coveyd]` log lines go to stderr, which is the journal of `covey-daemon.service` on a machine that runs one, and `logs/daemon.log` only for a daemon the CLI started itself. The covey chat sets it with `covey admin decisions` (`machine.settings` is in `ADMIN_COMMANDS`, but `adminCommandError` lets the chat send the `decisions` field and no other, so a bind address stays the reader's); change `admin.ts`, `COVEY_CHAT_PREAMBLE` and the skill together. The phone paints the same rows from `sheetRows`, with a page of its own for a text field (`decisionFieldPage`) and a hidden entry for the key. The page is `decisionRows` in `@covey/client`, read by the TUI (`app/decisions.ts`) and the web sheet (`dec:` rows). Change those together. The samples are held by `sampleExtension.test.ts` (each script run against a real repository with a fake `covey`) and by `reviewLoop.test.ts` (the review-pass sample through the engine).
- A thread can set a **timer** on itself: `covey timer 10m --note "…"`, and covey
  sends a turn when the time is up. It is the watch's own rule with a clock in place of a
  pull request, and it exists because every other way an agent had of being woken after
  work it could not watch was a guess — a watcher on the wrong process, a poll that spends
  the turn, a background task whose end is not the work's. `Thread.timer` is the whole of
  it, so the daemon fires it from the row and a restart, or an hour switched off, loses
  nothing; `fireTimers` rides on the watch tick, because a timer is a minute at its
  shortest and a second interval would wake a sleeping daemon for nothing. Five rules.
  **A timer fires once** and `firedAt` is what says it has, which is why the record stays
  on the row: the next timer reads the chain off it (`round`, so an agent waiting for the
  eleventh time can see that it is), and `covey timer` can answer "the last one fired four
  minutes ago" to the very agent that turn woke. **A due timer waits for an idle thread**,
  because a thread that is working does not need waking and a turn asking "is that build
  done?" must not land behind one the reader is reading. **A thread on a timer is not
  finished** — `threadIsFinished` reads it, as it reads the review, so no bell rings and no
  phone lights up for a thread that stopped its turn on purpose; the TUI dims the row and
  marks it `◷`, the page and the app take the green dot off it, and all three say
  `timerLine` from `@covey/client`. **The bounds are the daemon's and not the CLI's**, one
  minute to six hours, refused by name rather than clamped, because a timer quietly moved
  is a timer the agent waits the wrong length for. And **archiving and `/clear` take it**,
  where the pull request and the branch survive both: a turn would wake a row the reader
  put away, and a clear empties the conversation the timer's own note describes. Change
  `packages/cli/src/timer.ts`, the `/covey` skill and **both preambles** together, as with
  the loop and `covey env` — the moment a session needs this is the moment it is about to
  end a turn with a build still running, and a model that has not loaded the skill writes
  `sleep 600` instead.
- **An archive stops what the thread left running** — a background task, a `nohup … &`,
  a dev server on a port — because nobody is left to read it and a server holds its port
  for ever. `packages/daemon/src/threadProcesses.ts` reads the list from `/proc` (Linux
  only; elsewhere it is empty) and a process is on it when its environment carries
  **both** `COVEY_THREAD_ID=<id>` and `CLAUDECODE=1`: the first is inherited by everything
  the session starts, also a process that left the tree, and the second is what Claude
  Code sets for a tool call and not for itself. So the session process is never on it, and
  the reader's shell never is either, because `shellEnv` deletes the thread id. The daemon
  and every process above it are left out, because a daemon an agent started carries the
  marks of that agent's thread. The list is read **before** `dropSession`: Claude Code ends
  its own background tasks as it exits, and a server that went that way must still be
  named. Then `SIGTERM`, and `SIGKILL` after `STOP_GRACE_MS`. It is said twice, because the
  model never reads a note: a note in the transcript for the reader, and
  `Thread.stoppedProcesses` on the row, which `startTurn` puts at the head of the next turn
  (`stoppedPreface`) and clears only when a turn *answers* — a turn that dies on the
  credentials or the usage limit is sent again by `restartWork`, and that one must carry it
  too. The reader's own message item stays what they wrote. The labels go through `redact`
  before the row, because a command line holds what the shell expanded. A move stops the
  same list with a note and no preface, because the session on the other machine is a new
  one; a delete stops it and writes nothing.
- A turn that dies on the **plan's usage limit** is held and sent again when the limit
  resets (#232), rather than leaving a red row for a reader to come back to. One account
  is one limit, so the afternoon it runs out every thread on the machine stops inside a
  minute — and what the reader had to do then was type each message a second time, hours
  later. `isUsageLimit` reads the refusal (`packages/daemon/src/usageLimit.ts`, a copy of
  the SDK's own `USAGE_LIMIT_ERROR_PREFIXES`, never an import, for `KNOWN_MODELS`' reason:
  `sdk.ts` is the one place that loads the SDK) and `Thread.usageLimit` is the whole of
  it, so the daemon fires it from the row and an hour switched off loses nothing.
  `fireLimits` rides on the watch tick beside `fireTimers` and ends at the same
  `restartWork` the credentials use. It is the timer's rule with the clock read off the
  refusal, and eight things fall out of that.
  **The reset is read out of the message**, because that is the only place it is written:
  Claude Code says `· resets 12:10am (UTC)` in its *own local zone* and names the zone
  after it, so `limitResetAt` checks that name against the daemon's own and refuses
  otherwise — the session is a subprocess of the daemon, so the two agree, and an hour
  read in the wrong zone is a thread that wakes early and spends a whole round on a limit
  that is still refusing it. That zone is the *daemon's*, and the reader is very often on
  a phone in another country, so **what covey shows is an instant and every clock is the
  device's own**: `resetsAt` goes on the row and `limitResetLabel` in `@covey/client`
  paints it, naming no zone because it is already the reader's. Nothing covey *writes
  down* names a clock at all: every note the daemon writes about a limit goes through
  `withoutReset`, which cuts the `· resets …` clause out of Claude Code's own sentence
  rather than repeat it — because a note is written once, on one machine, and read hours
  later on another. All three, and `strandedLimit`'s most of all, which is written after
  the reset has passed. It strips wherever the clause stands and is not anchored to the
  end, because `limitResetAt` reads it from anywhere and a refusal the CLI wrapped is
  exactly where a tail follows the zone. **A reset covey could not read is a
  backoff and never a guess covey states**, `USAGE_LIMIT_BACKOFF_MS` growing to an hour, and the row says how
  long it will be rather than when. **One account is one limit**, so a reset one thread
  read stands in for a thread whose refusal named none (`Engine.limitResetsAt`, memory
  only, used only while it is still ahead). **The record goes on the frame that carries
  the failed turn**, never on a later one: a client reads a turn going to `error` as the
  bell (`threadNews`), and a bell every five hours for a thread covey is coming back to is
  the thing this exists to stop — which is why `armUsageLimit` mutates the thread and
  leaves both callers to emit it, and why `threadOnLimit` is a term of `threadNeedsPerson`
  and of `threadIsFinished`. **The refusal is not work the turn did**: Claude Code reports
  it twice, as an assistant message *and* as the error result, so `restartText` excludes
  that one text — without it every refused turn looks like one that had started, and "go
  on from where you stopped" to a model that never began is a turn spent working that out.
  **A turn that answers clears the record**, which is what breaks the chain; archiving and
  `/clear` take it as they take the timer, and for the same two reasons. **A wait covey
  cannot send again gives the row back** (`strandedLimit`): `restartWork` answers `sent`,
  `nothing` or `stood down` so that the one case in the middle can be told, and the
  commonest shape of it is the turn a background task opened (#156) — no message asked for
  the work, so there is nothing to send again, and the refusal is all the turn wrote, so
  there is nothing to carry on from. The note is not enough on its own. `armUsageLimit`
  put the `error` aside while covey was still coming back, so the row has to be given it
  again, and `threadNews` needs a rule of its own there: no turn changes state at that
  moment — the turn failed hours earlier — so the thread would go quiet for good under a
  note that told the reader nothing was needed from them. **The chain is
  bounded** where a timer's is not (`USAGE_LIMIT_MAX_ROUNDS`): an account out of credits
  refuses every wait there is, so covey stops, writes a warning, and lets the row go back
  to the reader. And **nothing waits past `USAGE_LIMIT_MAX_WAIT_MS`** — a week is the
  longest window a plan has, so a reset further off has been misread, and a thread asleep
  until March is one nobody comes back to.
- A thread can take an issue (`thread.takeIssue`), open a pull request
  (`thread.openPullRequest`) and be watched (`Thread.watch`): the daemon that holds the
  branch polls the pull request and sends every checks verdict, review, comment and merge to
  the thread as a turn (`integrate/news.ts` decides what is news; `Engine.pollWatches` polls).
  Read the checks from the check runs, never from `mergeStateStatus`, and give every watch an
  end — `watch.test.ts` and `news.test.ts` hold the rules. The merge is the one end that
  sends no turn: the loop is over, so the only answer a turn could bring back is "it
  merged", and covey writes the news as a note (`describeArchive`, which carries the rest
  of the batch so a sign-off delivered by the same poll is not lost) and archives the
  thread. `MachineSettings.archiveOnMerge` turns it off and is on unless the machine says
  otherwise, so `null` reads as on. Archiving drops the session, so it waits for anything
  that session still owes — a turn, an approval, or a background task, which leaves no
  running turn behind and dies with the process (`ClaudeSession.owes`, the half of `busy`
  that outlives a turn, because the CLI clears its own bookkeeping after the result
  handler). A message nobody has answered stops it outright. Change `plugin/skills/covey/SKILL.md` with it: the
  agent's last turn is then the one before the merge. An engine test passes
  `EngineOptions.forge` so no test reaches GitHub. A watch's merge policy is `manual` unless
  the caller says `auto`; under `auto` the daemon merges only what `mergeReadiness` calls
  ready, and never under a running turn. A green check is not a merge, and the other half
  of the verdict is `mergeBlock`: a draft, a conflict, a base that has moved, a review the
  repository asks for, or GitHub's own `BLOCKED` all leave the merge button grey with
  every check passing, and a watch that said only "the checks passed" taught the agent to
  answer "ready to merge" about a pull request GitHub refuses. That block *is* part of the
  checks cursor's key, never a note beside it, because the base branch moves under a pass
  the thread has already heard.
  `maxRounds` bounds the *work* covey asks a thread for, and it never bounds the watch
  (#199). Two rules come out of that. A base that moved costs no round — `behind`, and the
  stale pass it is a sibling of, are the base's news and not the change's, and on a
  repository several covey threads land on they fire every few minutes, so every open pull
  request of 2026-10-02 spent two of its three rounds merging main and met the first real
  failure with nothing left. And a budget that *is* spent mutes the work rather than ending
  the watch: `splitForBudget` holds back what asks for work, which goes in the transcript as
  a note a person reads, and everything else — a review that signs off, a checks verdict
  with nothing to fix, the merge — still arrives as a turn, so an `auto` watch still merges.
  `PullRequestWatch.spentAt` records when covey stopped waking the thread. A `reviewer` watch
  is the one exception and still ends `blocked`: a review that may not read another push can
  never sign off, and the author would wait for a verdict that is not coming. `mergeStateStatus` is still never a checks verdict: GitHub
  answers `BLOCKED` while the checks run, so every reader of it here waits for them first.
  The base head is read on every poll under either policy — `isStale` refuses on doubt, so
  an unknown base made `PullRequestWatch.readiness` (#172) call every `manual` watch not
  ready, with a reason naming the base it could not read. An agent asks with `covey issue …` and `covey pr …`
  (`packages/cli/src/loop.ts`), and the `/covey` skill in `plugin/skills/covey/SKILL.md`
  tells it the loop. There are two (#191) and they differ in one step, whether the thread
  takes an issue: a number the user named takes the issue loop, and everything the user
  only described takes the no-issue loop, which files *nothing* — an issue opened and
  closed inside the minute by the same agent is a row no reader saw. The skill's
  frontmatter `description` is the whole of what a plugin puts in a session's context, so
  it names both loops or the model never loads the skill for work that has no number
  (`plugin.test.ts`). The daemon carries none of this: `Closes #N` goes on only
  `if (t.issue && …)`. `--attach F` on `covey pr open` and `covey pr comment` puts a video or
  an image on the pull request as a GitHub *user attachment*, the only kind that renders
  inline (`integrate/attach.ts` holds the rules; the route is undocumented and
  `uploadAttachment` fails closed on anything but 201, before the push). A video over 10 MB
  is refused unless the owner's plan reads as paid, and a `gh` token without the `user`
  scope cannot read the plan, so keep a demo video under 10 MB. The daemon hands `plugin/` to every session as a local plugin
  (`plugin.ts`); a personal skill in `~/.claude/skills` does not reach a resumed session,
  because the SDK resumes into a temporary `CLAUDE_CONFIG_DIR` that carries no skills.
  A body on its way to GitHub is unwrapped first (`integrate/reflow.ts`, #189): GitHub
  reads one newline inside a paragraph as a line break, and a model writes its prose
  wrapped at about eighty columns. The unwrap runs before `attachMedia`, never after,
  or the attachment URLs that go in one per line would be joined into the prose. It
  joins a run of lines only on the signature of a wrap — the widest line between 60 and
  120 columns, and every line but the last too long to hold the next line's first word —
  so a column of short lines, a column of paths and every fence, table, list and
  indented block stand. `gh issue create` is the agent's own call and gets none of it,
  which is why the skill asks for one line per paragraph as well.
  Change the CLI and the skill together. The plugin only *offers* the skill, and the
  model chose per turn whether to read it, so a thread that opened with "fix this bug"
  pushed with `git` and opened with `gh` and no watch ever started. `COVEY_PREAMBLE` in
  `plugin.ts` is what makes the loop the default: the engine sends it as
  `systemPrompt.append` beside the plugin, together or neither, because a note naming a
  skill the session cannot load is worse than no note. Keep it a pointer and not a copy
  of the skill — it rides on every turn of every thread, and the skill costs nothing
  until the model loads it — and keep the two rules a reader cannot undo in it, because
  the session reads the note before it decides to read the skill. The SDK records the
  rendered prompt at a conversation's first request, so an edit reaches a running thread
  only at its next compaction; a new thread takes it at once.
- Opening a pull request starts a **reviewer**: a second covey thread that reads the
  change, comments on the pull request, and signs off or asks for changes. Covey does
  not call the pull request ready and an `auto` watch does not merge until it signs off.
  A reviewer is a *thread*, not a mode — `origin.parentThreadId` nests it under its
  author, `Thread.reviewOf` is the link back, and the author's record is
  `PullRequestWatch.review` — so the sidebar, the watch, the archive and the transcript
  all come free. Its worktree is the branch *under review*: `newWorktree` takes a ref,
  and `trackBranch` sets the upstream to that branch, which makes `git pull` work and
  makes git itself refuse a push. The words go on the pull request and the verdict goes
  in the database, because a review thread writes from the author's own `gh` login and
  GitHub refuses an approval on your own pull request — so the sign-off can never be a
  GitHub review. `integrate/review.ts` is pure and owns the tagline (`from an automated
  covey review`), which covey writes and the reviewer never does, anchored to the start
  of a line so a comment that *quotes* a review is not read as one. `PullRequestWatch.role`
  splits what the two sides hear: the author owns the build and hears every checks verdict,
  the reviewer owns the code and hears the *push* and no checks at all. No thread hears a comment it wrote itself, and the proof is
  on the comment: covey signs every comment it posts with the id of the thread that wrote it
  (`integrate/sign.ts`), and the watch drops a comment carrying its own signature. Every
  thread of one pull request writes from one account, so no author login can tell them apart,
  and without this a reviewer was woken by its own review for ever. The marker is an HTML
  comment — nothing on GitHub — and covey's own markdown escapes it, so `itemBase` strips it
  from what a client shows and `quote` from what an agent is told. `WatchCursor.posted` is
  the second half and was the first attempt: a URL is a key only when GitHub lists one, and a
  cursor is a bounded list on the row, so it covered neither a comment GitHub listed with no
  URL nor a watch stopped and started again. It stays for a comment covey posted before it
  signed them, and is never the only guard.
  **The seat and the comment are one answer in two places, and the comment is the copy
  that keeps.** `reviewDecide` posts the comment and *then* writes the seat, so a seat
  that disagrees with a later signed comment from the same thread has lost a write.
  That is #237: a poll held the author's row across its `gh` read, a reviewer signed
  off inside that window, and the poll put the old verdict back — on a pull request
  GitHub was happy to merge, with a sign-off nothing would ever read again, because
  the comment was already behind the watch's cursor. So `reconcileReview` reads the
  seats back off the pull request on every poll of an author's watch, which costs no
  call because the comments are in hand. Three rules hold it, and each is a way it
  could do harm instead: it moves a seat **only from a comment newer than
  `decidedAt`**, because the seat may be what the daemon wrote a second ago and the
  comments are what `gh` answered a second before that; a `dropped` seat stands,
  because that thread can no longer stand behind what it said; and a comment carrying
  no verdict decides nothing. The cause is fixed as well, twice over: every `gh` read
  of a poll now happens **before** the row is read, because a read with the row in
  hand is a window for every other writer of it, and `saveWatch` writes the poll's
  *watch* onto the row as it is rather than the whole row as it was.
  The review needs no watch event of its own: it is a `mergeBlock` under the code
  `unreviewed`, so the checks verdict is keyed on it and the pass is re-delivered the moment
  the review signs off. It is the one block that is covey's refusal and not GitHub's, which
  is what `blockLead` is for, and it costs no round because no push makes a reviewer finish
  sooner. `mergeReadiness` and `mergeBlock` both read the review last, after every fact
  GitHub reported. A reviewer that ends with no verdict is reported to the author by the
  daemon and not by a poll, because there is no artefact to read it from. A reviewer is **not
  painted**: `Thread.hidden`, read only through `threadIsHidden`, whose third term is the
  whole safety of it — a hidden thread that needs a person is never hidden, or a reviewer
  blocked on an approval would hang the pull request for ever off the screen. The switch is
  the device's (`prefs.showHidden`, `localStorage`, `AsyncStorage` on the phone), and the
  hiding goes where the lists are built (`liveThreads`, `projectRows`) so the counts hide what
  the rows hide. All three clients offer the switch and `hiddenPanel` in
  `client/src/hidden.ts` owns its two sentences — in `client`, because the TUI cannot import
  `web`, and over plain threads, because each client keeps its machines in a shape of its own.
  Three copies is what it was, and they had drifted: "2 automated reviews hidden" on one
  screen and "2 hidden now" on another, about the same two threads. Because the
  reviewers are invisible the thread under review must say so, or it reads as stalled:
  `threadReviewing` counts them and the TUI paints `⊙` (a glyph, like `AGENT_MARK`), while the
  web says it in `threadStatusLabel`, which answered `idle` for the whole review before; one that signed off is archived by covey itself and
  is never a drop.
  **A reviewer is archived through `archiveWhenIdle` and never through a plain
  `thread.archive`.** `covey review approve` runs from inside the reviewer's own turn, so the
  thread is busy at the one moment it decides and a direct archive is refused as `busy` —
  which is how ten reviewers of one afternoon stayed on the sidebar, each with a warning note
  nobody reads and nothing left to wake it. For the same reason `windUpReviewers` archives
  *every* live reviewer of a thread being put away, whatever its verdict: the seat says what
  the review decided and never whether the thread went, so `reviewing` is not the test for
  "still on the screen". And because `archivePending` is memory only,
  `Engine.sweepFinishedReviewers` repairs the rest at start, beside "anything that was running
  when we last exited is now idle". **A `dropped` seat is the one it leaves.** Most of what
  writes `dropped` — `windUpReviewers`, `dropReviewer` — belongs to a thread archived or
  deleted in the same breath, so the sweep never meets one. What it does meet is the three ends
  of a reviewer's own watch, and two of those keep the thread on purpose: a reviewer out
  of rounds, whose watch ends `blocked` and whose worktree stays on the branch so the person
  covey asked for has the half-finished review and the code together; and a merge on a machine
  with `archiveOnMerge` off, which asked for its threads to be kept. The third is a closed pull
  request, and **the close archives its own reviewer** where it happens, after the news, the
  way the merge branch above it does — a reviewer left there sits hidden on a branch nothing
  will look at again, and unlike a spent budget there is nobody coming to read it. The sweep
  names the close as well, from the reviewer's *own* watch rather than the seat, because that
  archive waits for a turn and a restart inside it loses the archive exactly as a restart
  inside a sign-off does; `blocked`, `merged` and `closed` are what tell those three apart, and
  the seat cannot.
  Change `packages/cli/src/loop.ts` and the `/covey` skill together, as
  with the loop and `covey env`.
- A project holds an environment and a thread may hold its own on top (#126): the daemon
  merges the two into `options.env` of the Claude session, so a tool call reads `$STRIPE_KEY`
  like `$PATH`. `e` on a sidebar row is the editor, and a project's panel writes to every
  machine of the pool. A value lives in the `secrets` table of the daemon's database and goes
  nowhere else: a command carries one in, an event carries only the names
  (`Project.secretKeys`, `Thread.secretKeys`), and `secrets.env` — the one call that answers
  with a value — is refused off loopback, which is why `server.ts` passes `handleConnection`
  a flag it worked out rather than one a client declared. Every timeline item and every
  transcript line goes through `redact.ts` first, so a `printenv` writes `[secret]`. **The
  marker names no secret, and never does again.** It read `[secret NAME]` for a year, and
  that made it an oracle: a marker says a value stood in this exact place, so a reader who
  can work out what stood there has the value — and the name told them which secret it was.
  The reader very often can, because covey's own watch news carries
  `https://github.com/[secret OWNER]/app/pull/37` and anybody can look that repository up.
  Note which way it runs: a credential is never recoverable from the words around it and a
  value that is also ordinary text always is, so the naming gave away exactly the values
  the length rule protects least. Two rules come out of that, both in `redactor`. A value
  is looked for **whatever its length** — the eight-character floor was a promise the
  secrets panel made and covey did not keep, so a four-digit `PIN` went into the transcript
  with nothing said — and below `WHOLE_TOKEN_BELOW` it is replaced only where it stands as
  a whole token, because `1234` inside `some/path/1234/world` is a piece of a path and
  replacing it costs the reader a line and tells nobody anything. And `keep` holds covey's
  own bookkeeping out of the way: `repositoryNames` gives the repository's host and path, in
  both spellings and in the remote's own case, and the `projects` table carries them in the
  clear — so a value standing *inside* one of them is left there, which is what makes that
  URL a link the reader can open. **Never the remote URL itself**: `remoteForms` answers
  `null` for `https://token@github.com/org/repo.git`, because a token in an https URL is the
  user's own credential, so `Project.remoteUrl` records that URL whole and vouching for it
  would write the token into every `git remote -v` a thread's shell ran. It is `keepFilePaths`' rule for
  a text covey wrote rather than for a field, and the two overlap without being one
  decision: this one says the repository's name is public, that one says a file covey put
  in the store is covey's own. `unredactor` still reads the *named* form, and only that
  form, because the items on disk from before this carry it. The one thing redaction leaves
  alone is the path of a file **in the
  thread's own store** (`keepFilePaths`): that path is covey's own, not a session's words —
  the daemon wrote the bytes there and recorded where — and a project directory named after
  an account whose name is also a secret turned every picture of that project into `file:
  the path must be one of that thread's own files`. The store is the whole of the exception,
  and `persistItem` asks `threadFileTarget` for it, the same question the route asks: an
  attachment sent with no inline bytes keeps the path it came with and that path is anywhere
  on the machine, so it stays redacted — the route would refuse it however it is spelled, so
  keeping it would write a value down for no picture. What is kept is part of the store's
  root, which the `projects` and `threads` tables already hold whole. `/file` puts the values
  back into a path a client sends (`unredactor`, `Engine.threadFilePath`), so a note written
  before this still opens; the store is still what decides, because the answer is resolved
  against it after the substitution. Never let a secret take a name covey sets (`secretKeyError`): a thread that could
  rewrite `COVEY_THREAD_ID` would file its work under another thread. The agent reads
  `covey env`, which prints names; `packages/cli/src/env.ts` and the `/covey` skill are one
  change, like the loop.
- An issue or a pull request is a screen in the web client (#108): a `#N` in the transcript,
  or a chip in the header of the open thread, opens it, and the bar under it reviews,
  comments, merges, closes or reopens. In the thread list the chips are text and the row is
  one target (#115): a thumb aimed at the row used to hit the chip. Hold a row there and the
  conversation's sheet comes up, and its first rows name each item in full (`threadSheetRows`,
  `viewRowNumber`). `attachSwipe` in `render.ts` owns the hold and the drag, and each cancels
  the other. `github.item` reads it and `github.act` acts, each act on a `Forge`
  built for that one write (`allowReview`, `allowClose`, `allowComment`, `allowMerge`), so
  `pnpm test` still changes nothing on GitHub (`githubItem.test.ts`). The TUI has no such
  screen: `links.ts` makes a `#N` an OSC 8 hyperlink to the address the forge gives, and
  the palette opens the issue or the pull request in the browser. The gesture is
  `cmd+click`, and covey never sees it: a mouse report has a bit for alt and one for
  ctrl and none for cmd, so the terminal itself opens the hyperlink. covey only names
  the gesture (`openGesture`, in the help overlay and in the notice a plain click on a
  link raises) and keeps `alt+click` as its own route for a terminal without OSC 8.
  Never make a plain click open a link; a plain click selects text.
- A setting in the web client is a sheet at the foot of the page (#117). The `⋮`
  in the conversation nav bar opens that thread's model, permission mode,
  streaming, rename and archive, and a hold on its row in the list opens the same
  sheet (#115); the `⋮` on a machine card on the settings page
  opens that machine's defaults. `state.ts` holds what a sheet says
  (`sheetRows`, `sheetChoices`, `sheetNote`) and node tests it; `render.ts`
  paints it and `main.ts` maps one choice to one command (`sheetCommand`).
  The sheet is rebuilt only when `sheetKey` changes, because a paint runs on
  every frame of a turn and a panel rebuilt under a finger loses the tap. The
  machine that serves the page is not offered the web server row: to turn it
  off there is to close the page.
- Media in the web client is inline (#110): `markdown.ts` writes an `<img>` or a `<video>`
  and the style sheet caps it at 40% of the screen; a tap on an image opens it full size.
  That picture is a *layer on the route*, `#/t/<machine>/<thread>/media` (#167), because
  the phone's back control and the swipe from the edge are the same gesture as the one
  that leaves a screen — and a picture outside the route meant one gesture shut nothing
  and skipped a level. The hash says *that* a picture is open and never *which*: the
  source carries that machine's token, and `readToken` takes the token out of the address
  bar on the first load, so naming the picture would write it into the browser's history.
  `routeOf` reads the whole hash first and only then strips the suffix, or a conversation
  whose id is `media` would come out as a layer over nothing. A route that names a picture
  covey does not hold — a reload, a pasted URL — is replaced by the screen it was over.
  Every close runs through that one route change: the tap, `esc`, the in-page control, and
  the browser's own. Never shut a layer by clearing the state alone; the entry would
  outlive it and the next back would be a press that did nothing. The settings sheet is
  *not* a layer yet and has the same bug — it has pages of its own, so back inside it
  means more than one thing.
  A GitHub user attachment loads through `GET /media?url=…` on the daemon (`media.ts`):
  GitHub answers 404 without the account's token and a five-minute signed redirect with
  it, and the daemon forwards that redirect with the `gh` token. The route is gated like
  the socket, refuses every host but GitHub's two, and is on only with the web client.
