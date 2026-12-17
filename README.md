# Pi Web UI

A browser interface for the **same session as your Pi terminal**, packaged as an independent Pi extension. It uses Pi's public extension APIs and ordinary session storage. There is no durable engine, separate agent process, build step, or dependency on a Pi source checkout.

Tested against `@earendil-works/pi-coding-agent` 1.1.0. Requires Node.js 22.19+ and Pi installed on your PATH. This package has no additional runtime dependencies.

## Quick start

From the workspace where you want Pi to work, run:

```sh
sh ./pi-web-ui/start.sh
```

This starts the Pi terminal with the extension and opens your default browser. It preserves your working directory. If the extension is elsewhere, use the corresponding path to `start.sh`.

Equivalent command:

```sh
pi --extension ./pi-web-ui/src/index.ts --web-ui
```

The server chooses a free loopback port. Optional arguments are forwarded to Pi:

```sh
sh ./pi-web-ui/start.sh --continue
sh ./pi-web-ui/start.sh --web-ui-port 4317
sh ./pi-web-ui/start.sh --web-ui-no-open
```

If Pi is not installed, install `@earendil-works/pi-coding-agent` using your preferred package manager. Alternatively, `PI_BIN` selects an existing Pi executable. In the original development workspace, the adjacent Pi checkout can be used explicitly:

```sh
PI_BIN=./pi/pi-test.sh sh ./pi-web-ui/start.sh
```

That checkout needs its own dependencies and model metadata prepared. The extension does not automatically find or modify sibling repositories.

## Install as a Pi package

For persistent installation, from the parent directory:

```sh
pi install ./pi-web-ui
```

Then start Pi normally and enter `/web`. To open the browser automatically at startup:

```sh
pi --web-ui
```

The `pi.extensions` field in [package.json](package.json) points to the extension entry file. Once this repository is hosted, Pi can install it with `pi install git:github.com/OWNER/REPOSITORY`. No upstream Pi PR or fork is required. For npm distribution, the package includes `src/`, `public/`, both launchers, this README, and the license; tests and output are excluded.

## Commands and controls

Terminal commands:

| Command | Behavior |
| --- | --- |
| `/web` or `/web open` | Start the server if necessary and open the browser. |
| `/web url` | Start if necessary and display the launch URL without opening it. |
| `/web stop` | Close browser connections and stop the server; Pi keeps running. |

Browser controls:

| Control | Behavior |
| --- | --- |
| Enter / Send | Send a prompt, or steer active work. |
| Shift+Enter | Insert a newline. |
| Arrow Up / Arrow Down | Move within multiline input first. Up on the first line browses older prompts; Down on the last line browses newer prompts, then restores your unsent draft (or empty input), including its cursor position. |
| Alt+Enter / Follow-up | Queue a prompt after the current run. |
| Escape / Stop / `/abort` | Request cancellation through Pi. |
| Alt+M / Model / `/model` | Select an authenticated model while idle. |
| Alt+T / Thinking | Cycle thinking levels; Pi clamps to the model's capabilities. |
| `/thinking [level]` | Choose a thinking level from a list, or set it directly. |
| Compact / `/compact [instructions]` | Compact context when idle. |
| Alt+O | Expand or collapse tool and reasoning details. |
| `/help` / Commands | Browse and filter all commands. `/hotkeys` shows browser shortcuts. |
| Sessions | Open a searchable list of saved sessions for the current working directory. |
| New session (inside Sessions) | Start a fresh Pi session and switch both the terminal and browser to it. |

The browser displays the active session branch, streaming responses and reasoning, tool arguments/results, compaction summaries, model selection, token/cost estimates, and available tools. Queued work is indicated; the public extension API does not expose the full queue text. Pending messages appear in the transcript when Pi consumes them.

The sidebar shows the full working directory (with the home prefix shortened to `~`), session name or first prompt, creation time, current-branch message count, provider/model, and session-file path. The model name, session name, and working directory are clickable to copy; the directory copies its full path. Session details sit below the always-visible model name and start collapsed. Click the arrow or **Session details** label to expand or collapse them. The model is not repeated inside the details. Only the session ID shows a full-value preview on hover or focus. Click any detail value to copy it. Copy feedback appears as yellow, orange-bordered toasts at the top left for three seconds; multiple notices stack and fade away in order. Model usage includes input/output tokens, cache reads/writes, context usage and capacity, and estimated cost. The sidebar scrolls independently in short windows. Ready, disconnected, and animated thinking status share the same text size above the prompt.

Click **WORKING DIRECTORY** to show or hide the file explorer. It starts in the session working directory; click folders to browse, **↑ Up** to visit a parent (including outside the working directory), and **Working directory** to return in one click. Each component of the current path is a clickable breadcrumb, including the filesystem root. Hover a file, folder, or breadcrumb for about 650 ms to see its full path in a compact tooltip below the pointer. Hover the tooltip to see the copy cursor, then click anywhere on it to copy the path. Keyboard users can focus an item, wait for its tooltip, and press Tab then Enter or Space to copy; Escape dismisses the tooltip. Hiding and reopening the explorer preserves its current folder and scroll position during the page session. **↻** refreshes the listing. Files open in the existing preview in a new tab. Hidden files and symbolic links are included; unavailable links and special files cannot be opened. Browsing does not change Pi’s working directory.

Prompt history comes from the active session and includes prompts accepted from this tab that are still queued. Switching history items preserves the cursor's character column, clamped to the destination line's length. Up enters the last line; Down enters the first line. While browsing, edits to recalled prompts are kept for that navigation pass; returning to your draft restores the original unsent text and saved cursor position. History is held steady during navigation so streaming updates do not move your position. Modified arrow keys retain their normal text-editing behavior.

Light and dark appearance follow the OS/browser preference, including live changes. The page fits normal window sizes; the transcript scrolls within its panel. At widths of 440px or less, or heights of 560px or less, vertical page scrolling is enabled.

**BRANCH NAME** appears directly below the working directory when Git information
is available. It reflects Pi's working directory, independently of the folder
currently open in the explorer, and refreshes every five seconds. Detached HEAD
shows the short commit ID. The row is hidden outside Git repositories or when Git
is unavailable. Pi exposes `getGitBranch()` and `onBranchChange()` to custom
terminal footers through `ctx.ui.setFooter()`. The browser extension instead uses
the public `pi.exec()` API for read-only Git commands, preserving the existing
terminal footer. Polling stops when the web UI closes or its session shuts down.

On desktop, hover over the divider between the sidebar and conversation to see
the horizontal resize cursor and double-headed arrow. Drag to change their widths.
The sidebar width is remembered in this browser and constrained to keep the
conversation usable. Focus the divider and use Left/Right to resize, Home/End for
the limits, or Enter to reset. Double-click also restores the default width; Escape
cancels an active drag. The sidebar and divider are hidden on narrow screens.

The footer shows an animated gradient through “Thinking…” while Pi is working, and “Compacting…” during compaction. It returns to “Ready” when idle. Reduced-motion settings disable the animation while retaining the activity label.

## Authentication and terminal interactions

Browser `/login` opens a provider picker and prepares the selected command in Pi's terminal. Press Enter there to complete authentication, then reopen the browser model picker to refresh available models. Provider credentials remain managed by Pi and are not sent to browser JavaScript. Preparing a command never overwrites an unfinished terminal draft.

Use the **Sessions** picker in the top bar to search saved sessions, switch sessions, or create a **New session**. The list refreshes each time the picker opens. These actions are available while Pi is idle with no queued messages or compaction. The picker shows session names (or the first prompt), message counts, and modification times. It respects the current session directory, and only lists sessions for the current working directory. Pi's session-change hooks can cancel an operation. A blank session may not appear in the saved list until Pi persists it after a conversation.

Type `/` in the composer to see command suggestions. Up/Down selects a suggestion and stops at the first or last item; lists never wrap around. Tab completes a suggestion, and Escape dismisses the suggestions without aborting Pi. Enter executes an exact command or completes a partial name. The searchable `/help` list, session/model pickers, and command dialogs share the same list component and styling. **Back** returns to the previous list with active choices, preserving its filter and scroll position, even while a child view is loading. Only one dialog is shown at a time; views at the same navigation depth replace one another. Focus outlines have padding inside scrollable lists so they stay visible on narrow screens.

| Commands | Browser behavior |
| --- | --- |
| `/model [provider/model]` | Open the existing model picker, optionally filtered. |
| `/new`, `/resume` | Confirm a new session or open the existing saved-session picker. |
| `/tree`, `/fork`, `/clone` | Navigate an entry, fork before a user message, or clone through the current entry. The original history is preserved. Tree navigation can optionally summarize the branch being left, which uses the model. |
| `/name [name]`, `/session` | Rename the session or view metadata and usage. |
| `/compact [instructions]`, `/abort` | Open the existing compaction dialog or compact with supplied instructions; stop active work. |
| `/copy` | Copy the last assistant response as Markdown. |
| `/export [filename.html\|filename.jsonl]` | Download the visible branch as standalone HTML or the complete session tree as Pi JSONL. The browser chooses the save location; paths do not write files on the server. |
| `/tools` | Select the tools declared to the model. Deferred tools may remain callable through tool search. |
| `/settings`, `/scoped-models` | Inspect effective settings or the model cycle. Configure them through a terminal handoff; scoped models can also be selected here. |
| `/changelog`, `/hotkeys`, `/help` | Read the installed Pi changelog, view browser shortcuts, or browse commands. |
| `/quit` | Confirm shutdown of Pi and the web server. |
| Prompt templates and `/skill:name` | Discover from Pi at runtime and submit with Pi's argument/template expansion and the selected steer/follow-up mode. |

`/login`, `/logout`, `/import`, `/share`, `/bug`, `/trust`, `/reload`, and registered extension commands appear with a **Pi terminal** label. These workflows depend on terminal-owned APIs or custom terminal widgets; their dialog lets you copy the command or prepare it in the terminal, where you press Enter to execute it. Reload may require opening a fresh launch URL. No external sharing or bug reporting occurs merely by opening a command. Unknown commands and built-in commands are never forwarded as model prompts, including through Follow-up.

The extension does not replicate arbitrary terminal widgets, browser file uploads, or durable task/subagent navigation. It shows the active Pi session. This is a browser frontend for an ordinary Pi session, with the terminal available for the remaining workflows.

## Session lifecycle

Closing a tab leaves Pi running. Multiple tabs share the same session; each keeps its own draft. Reconnecting retrieves a fresh snapshot and does not resend prompts.

Pi controls history persistence. A normal saved session can be resumed with `pi --continue`; in-memory sessions follow Pi's own semantics. Interrupted model calls and tools do not gain durable recovery from this extension.

Browser-initiated session changes hand the existing HTTP server to the replacement extension runtime. The URL, access token, and browser connections stay valid; all connected tabs follow the new active session. Each tab keeps a separate unsent draft for each visited session in memory.

Terminal-initiated session replacement, reload, and shutdown close the old server and connections. With `--web-ui`, a subsequent interactive session start opens a new server automatically. Otherwise run `/web` again. Old tabs then need the new launch URL, which has a fresh token. `/web stop` leaves the terminal session active.

## Local transport

The server binds only to `127.0.0.1`. The launch URL contains a random access token in its fragment. Browser JavaScript moves it to tab-scoped session storage and removes the fragment from the address bar. API requests use an authorization header; host/origin validation and a restrictive content security policy protect the local endpoint. Anyone with the launch URL can control this session; treat it as private.

Commands have identifiers for bounded replay protection within the server process. Streaming uses server-sent events (SSE): HTTP responses that carry successive session snapshots. Full snapshots simplify reconnects; this is not optimized for extremely large histories. Slow connections with excessive queued output are disconnected and reconnect automatically. Live tool previews retain the last 64,000 characters; completed results come from Pi's session history.

## Implementation

| File | Responsibility |
| --- | --- |
| [src/index.ts](src/index.ts) | Package entry point; supplies Pi's public session discovery API to the extension. |
| [src/extension.js](src/extension.js) | Registers `/web`, CLI flags, Pi event listeners, browser launch, and cleanup. No server starts during extension registration. |
| [src/transport.mjs](src/transport.mjs) | Keeps the server alive during browser session changes and transfers ownership to the new extension runtime through a temporary handoff. |
| [src/bridge.mjs](src/bridge.mjs) | Maps public Pi session APIs/events into browser snapshots and validates browser actions. Handles the gap between `message_end` and session persistence. |
| [src/commands.mjs](src/commands.mjs) | Validates slash-command actions and exposes session/tree/tool/settings views through public Pi APIs. |
| [src/server.mjs](src/server.mjs) | Serves fixed static assets, authenticated commands, current state, and SSE updates. |
| [public/app.js](public/app.js) | Browser rendering, dialogs, keyboard controls, safe text/Markdown rendering, and reconnects. |
| [public/commands.js](public/commands.js), [public/command-catalog.js](public/command-catalog.js), [public/picker.js](public/picker.js) | Command discovery, autocomplete, dialogs, downloads, and shared session/model/command list rows. |
| [public/view.js](public/view.js) | Pure transcript and usage projections from ordinary Pi session entries. |
| [public/index.html](public/index.html), [public/style.css](public/style.css) | Accessible interface structure, responsive layout, and OS theme selection. |
| [start.mjs](start.mjs), [start.sh](start.sh) | Launch the installed Pi executable with this extension enabled. |
| [test](test) | Fake-host unit/HTTP tests and a real Chromium browser check. |

The browser assets and transport were adapted from the existing MIT-licensed Pi durable web UI. The backend now uses ordinary extension/session APIs; there are no imports from Pi's experimental adapter or fork internals.

## Verification

From this package's repository checkout:

```sh
npm run check
node --test test/*.test.mjs
node test/browser.mjs
```

The browser check uses Chrome's DevTools protocol directly, without an additional testing dependency. It defaults to the macOS Google Chrome path; set `CHROME_PATH` elsewhere. It saves screenshots/results under [output](output) and retains its disposable browser profile under `temp/`.

Each assistant response has an overlapping-rectangles copy icon (hover for **Copy response**) that copies its original text, preserving Markdown syntax for pasting into a `.md` file. During streaming it copies the text received so far. Copying shows a toast. **Expand tool details** sits to the right of the activity indicator above the prompt; Alt+O still works without an inline shortcut hint.

Response links open in a new tab. Explicit Markdown links, bare HTTP(S) URLs,
file paths, and filenames in inline code are clickable. Relative files resolve
against the session working directory. Use `[label](<path with spaces.md>)` for
paths containing spaces.

Markdown headings have section anchors, including unique IDs for repeated headings.
Table-of-contents links such as `[Tools](#tools)` scroll within the current preview;
`[Tools](other.md#tools)` opens the other file at that heading in a new tab.
Preview links carry authentication and the section separately as
`#token=…&anchor=tools`. Once loaded, the token moves to tab storage and the URL
keeps only `#tools`, so section navigation and reloads continue to work.
Legacy `#tools#token=…` links are also accepted. Links to another preview on the
same server receive the current token automatically; external website links do not.

Local `.md` and `.markdown` files open in the built-in Markdown preview with a
source toggle; no browser extension is required. The lightweight renderer supports
headings, paragraphs, lists, bold, inline code, fenced code, and links. Raw HTML
is displayed as text. Other text files open as source. Preview reads require the
launch token and are limited to 2 MiB. Any file readable by the Pi process can
be previewed, including files outside the working directory and symlink targets.
Local references (including backtick-only names) are checked while rendering;
only existing files become links. Relative paths use the session working directory;
absolute paths, `../`, `~/`, and `file://` links are supported. Images and videos open in the browser’s native viewer, with no app toolbar or
coloring options. Videos use native playback controls and support byte-range
seeking. The 2 MiB text limit does not apply to media. Other binary formats are
not previewed.
External Markdown and text-file URLs are fetched on click and shown in the
built-in preview. Ordinary web pages open directly. Remote reads time out after
15 seconds and do not forward the launch token or browser cookies. File links refer to the machine running Pi.

Math in Markdown previews and responses is rendered locally with bundled KaTeX
as accessible MathML. Inline `$...$` and `\(...\)`, display `$$...$$`, and
multiline `\[...\]` support fractions, subscripts, superscripts, vectors, and
aligned equations. Code spans and fenced code stay literal; invalid equations
fall back to their source. The source toggle always shows the original file.
No browser extension or CDN connection is required.

Source previews default to **Nesting levels** coloring. The **Coloring** selector
switches to **Standard syntax** (bundled Highlight.js 11.12.0, common languages)
and remembers the choice in this browser. No extension or CDN is needed.

Hover a code block in chat or a file preview to reveal its copy icon in the top
right. Clicking it copies the entire snippet, preserving indentation and line
breaks without Markdown fences or interface text. Source previews copy the full
file in either coloring mode. The controls also appear on keyboard focus and
remain visible on touch devices; copy success or failure is shown in a toast.

Reasoning blocks and context summaries have the same copy icon in their heading,
including while collapsed. Copying preserves their full original Markdown and
does not expand or collapse the block. User messages and other visible message
text also have copy controls. Icons appear on hover or keyboard focus and stay
visible on touch devices; streamed reasoning copies the text received so far.

Markdown previews render fenced `mermaid` diagrams locally with the bundled
Mermaid 12.3.0 renderer, including sequence diagrams and flowcharts:

````markdown
```mermaid
sequenceDiagram
    Browser->>Pi: Send prompt
    Pi-->>Browser: Stream response
```
````

Backtick and tilde fences are supported. Each diagram includes an expandable
**Diagram source** with a copy control, and **View source** still shows the exact
Markdown file. Invalid diagrams retain their source and show an error in place
of the diagram. Diagrams follow light/dark appearance and render in sandboxed
frames without session credentials or network access. No CDN is used. The
renderer limits diagrams to 50,000 characters and 500 edges; oversized diagrams
remain available as source. Other fenced languages continue to display as code.

- Python: indentation levels plus nested parentheses, lists, and dictionaries.
- JSON: root keys use level 0, values level 1, nested keys level 2, their values
  level 3, and so on. Array items add a level too.
- YAML: indentation and bracket nesting.
- Other recognized languages: structural bracket nesting, including JavaScript,
  TypeScript, C/C++, Java, Go, Rust, and CSS. This is a lightweight lexical view,
  not a full language parser; template interpolation and language-specific block
  keywords are not independently colored. Standard syntax mode is available for
  the language's conventional token coloring. Unrecognized extensions stay plain.

The named palette repeats **blue → orange → green → pink → purple**, with
separate light/dark shades that follow the browser's appearance setting. All
nesting shades meet 4.5:1 contrast against the UI and code backgrounds. Hovering
a colored section shows its actual level and color, including levels beyond the
five-color cycle. Both modes preserve the exact source text and indentation.

Markdown previews also support pipe tables (including left/center/right column
alignment and formatted cells) and italics written as `*text*` or `_text_`.

HTML files open in a browser-rendered, isolated frame. **View source** switches
to the exact HTML with standard or nesting-level highlighting; **View HTML**
switches back. HTML/XML nesting colors follow tags. Local relative assets are
served from the HTML file's directory and its subdirectories; references outside
that directory are not served. Remote HTML uses its original URL as the base for
relative resources. Preview scripts cannot access the parent app or its storage.

The app has a π favicon. The main browser tab follows the session name (including
renames and session switches), with `pi-web-ui` for an unnamed empty session.

## Pull request validation

`.github/workflows/validate-pr.yml` runs on every PR opening, new commit, reopening,
edit, and transition to ready for review. Draft PRs are tested too. It can also be
run manually from Actions. New runs cancel older runs for the same PR.

- Syntax and unit/server tests run on Node 22.19.0 (the supported minimum) and 24.
- Browser checks run on Ubuntu 24.04 with the runner's Google Chrome and Node 24.
- Browser logs, results, and screenshots are retained as artifacts for seven days,
  including on test failure. Tests use fixtures and bundled libraries; no install,
  Pi account, or secrets are needed.

Local equivalents are `npm run check`, `npm test`, and `npm run test:browser`.
Set `CHROME_PATH` when Chrome is not at the default macOS location.

To enforce validation before merging, require these checks in the GitHub branch
ruleset: `Syntax and tests (Node 22.19.0)`, `Syntax and tests (Node 24)`, and
`Chromium browser checks`. Adding the workflow alone reports results but does not
change branch protection settings.

The status bar shows **Elapsed** while an agent run is active, and **Duration**
when it finishes or stops. Thinking and tool execution are included. During the
next run, **Last duration** retains the previous result. Timing comes from the
server's monotonic clock and survives browser reloads/reconnections; switching
sessions or restarting the extension clears it. Compaction is not timed.

Directly below each prompt box, history shows **Started**, and its final reply shows
**Finished** (or **Stopped**) with the task duration. These times come only from
Pi's session data exposed through the extension API: the prompt entry's UTC
timestamp, and the final response's request timestamp plus `durationMs` when
available. Older responses use their persisted entry timestamp for completion.
This spans the intervening thinking and tool calls and excludes time queued
before Pi consumes a prompt. Dates throughout the UI use `DD.MM.YYYY, HH:mm:ss`
in local time; hovering over a task time shows its UTC value with the same dot
separators. History timing survives reloads and session
switches without additional files, custom entries, or browser storage. Missing
timestamps and unfinished tasks are not assigned invented completion times.

The prompt stays editable while Pi works or the connection recovers; sending
requires a connection. Expanding tool details scrolls to the end of the current
conversation. Stopped replies are marked in their own history, and temporary
message copies are cleared when a run ends or new work starts.
