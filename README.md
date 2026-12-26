# ultimate-file-sharing
share any file from you machine in two clicks 

## Comagents cockpit

Open `agent-cockpit.html` with the Comagents backend running on `localhost:8088`.

### Connect browser

**Connect browser** shows the command that runs agent-browser-bridge on your computer, for macOS, Linux or Windows,
with the cockpit's orchestrator, account, organization's Pushca API key and a secret of this browser filled in: it
downloads the bridge from the orchestrator, checks it and runs it in the terminal (**Unique device id**: a new device
id on every start). The bridge tells the cockpit its device
id and state over Pushca, signed with that secret, so the cockpit takes it from your bridge only: the light on
**Connect browser** turns amber while the bridge runs without its browser; once it is ready, the dialog closes by
itself and **Close browser bridge** takes its place, which stops the bridge (a signed command). Silent for 25 seconds
(its heartbeat comes every 10), the bridge counts as gone: Connect browser is back and its device id forgotten. An
agent that uses your browser asks for `browser_bridge_device_id`: the cockpit fills it in itself with the ready bridge's
device id (masked and read-only; the eye shows it), and the agent can't start while the bridge isn't ready.

### Sub-sessions

The list shows the sessions a person started, refreshed every 10 seconds. Tick **Show sub-sessions** beside its title
to see the ones agents and scenarios started too, below their parent session; the list is refreshed at once. The tools
a scenario calls itself, e.g. a delay, are left out. A sub-session opens its parent's logs, and only its parent can be
aborted, with all of its sub-sessions.

### Explore an agent

Choose **Start agent session**, select an agent, then click the info button beside
the selector to read its description. For sequential Comagents scenarios, start
at stage 0 and follow the arrows. The first matching route wins. If no route
matches, the run ends. Parallel scenarios start all stages that match the
initial request together and combine their responses.

Expand a green decision to see its condition and context mapping. Purple arrows
show returns. Select a numbered link to jump to a stage when a connecting line
would cross another route. Each stage has its own info button, including stages
that run another scenario. Close the dialog or press **Esc** to return to the
previous graph with its scroll position and expanded decisions intact.

### Track execution

On a Comagents session, click the animated flow icon beside the abort switch.
The fullscreen tracker reads the parent session's log history and live updates
even when the chat is collapsed. Each agent session gets a timeline entry with
its latest activity. Select an entry to locate its stage. Scrolling pauses
automatic following. Click **Follow** to resume or press **Esc** to close.

Click a stage card to read that sub-session's full log messages as they arrive.
For a repeated stage, the newest visit opens first. Use the visit selector to
inspect an earlier run. The info icon still opens the agent description.

The tracker matches agent accounts to stages and uses sender device IDs to
distinguish repeat visits. Times reflect observed messages. A stage can be
running before its first log appears. A stage that runs an MCP tool shows its
result once the tool has ended. Yes/No markers and the lit path come from the
orchestrator's log line after each stage, which names the route that held. In
older logs without these lines they are inferred when only one route leads to
the next observed stage. For a repeated stage each marker counts the answers of
all visits, e.g. `Yes 1 · No 2`, and every path taken stays lit.

### Session logs

Expand a session to see its logs. In supported browsers, use the button beside Home
to enter fullscreen. Press **Esc** or use the same button to return.

When an agent asks for your input, reply in the **Q&A** dialog. If you dismiss it
without answering, it reopens on the next 10-second check while the agent is waiting.
You can keep typing in an open dialog during these checks.

## Chunked camera recorder

Open `video-recorder.html` through HTTPS or localhost. Set the chunk duration with `?chunkSeconds=3` (seconds; defaults to 5, accepts 0.1–3600). Allow camera and microphone access, then start recording. The page records separate video-only and audio-only segments of about the selected duration. When recording stops, click **Replay video + audio** to play matching segments in order. One visible player shows the camera and replay video; a hidden audio element plays each matching audio segment. Use the replay controls below the player to pause, mute, or adjust the audio volume. Replay keeps the segments separate rather than joining them into one binary.

After recording stops and the final chunks finish, click **Save video file** and choose a destination. Click **Save audio file** afterward and choose a destination for the second file. The saved files are ordinary media files, with extensions chosen from the browser's recording format: `.webm`, `.mp4`, or `.ogg` for audio. They open directly in media players such as IINA. Browsers without the File System Access save picker use their normal download behavior.

The page keeps one in-memory array of complete audio/video chunk pairs. Each entry has `audioBinary` and `videoBinary` blobs, `index`, `startMs`, `endMs`, and `durationMs`. The time range `[startMs, endMs)` follows the audio segment and uses milliseconds from the start of the local recording; `endMs` is captured when that segment is stopped, and `durationMs` is `endMs - startMs`. These are approximate capture times, not timestamps embedded in the saved media files. For future echo cancellation, match mic ranges against the actual local playback ranges of received audio, which may cross chunk boundaries. A continuous recorder runs alongside the standalone segment recorders so the saved files have valid, uninterrupted media containers. Segment boundaries can have small gaps because each standalone segment starts a fresh encoder; the saved continuous files avoid those gaps. The recording remains in memory until the tab closes.

While recording, **Save audio from 12–5s ago** becomes available when completed microphone chunks cover that seven-second interval. It selects those stored chunks by `startMs` and `endMs`, trims them to the requested range, and saves a mono PCM WAV file. Small gaps between standalone chunks become silence in the WAV. The clip contains microphone audio for a future echo-cancellation step; no echo cancellation is applied here.

To convert the two saved files into one MP4 with FFmpeg, run a command such as:

```sh
ffmpeg -i recording-video.webm -i recording-audio.webm -c:v libx264 -c:a aac recording.mp4
```

Replace the input extensions if your browser saved MP4 or Ogg instead. You can extract any five-second range from the video with `ffmpeg -ss 5 -t 5 -i recording-video.webm -c copy video-chunk.webm`.

### Earlier `.ufsrec` files

Files saved by the first version of this page are indexed archives, so a media player cannot open them directly. Extract their standalone segments with Node.js:

```sh
node tools/extract-ufsrec.mjs old-video.ufsrec video-chunks
node tools/extract-ufsrec.mjs old-audio.ufsrec audio-chunks
```

The extractor creates numbered playable chunks and FFmpeg concat lists. To turn those earlier chunks into a single MP4:

```sh
ffmpeg -f concat -safe 0 -i video-chunks/video.ffconcat -f concat -safe 0 -i audio-chunks/audio.ffconcat -c:v libx264 -c:a aac recording.mp4
```
