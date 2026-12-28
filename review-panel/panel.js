// The Files | Changes | Comments side panel.
//
// Inspects the git repository of the focused pane, or its folder outside git:
//   Files     every file: markdown rendered with pictures and diagrams, other
//             files in Herdr's Editor with auto-save
//             (Comment / Edit / All comments; Read on remote spaces)
//   Changes   uncommitted files as syntax-colored, commentable diffs, plus Commit
//   Comments  every comment on this tab, open ones first
//
// When `review-panel` with `props.role === "tabs"` is in the layout's `tabs`
// block, its top-right Files | Changes | Comments buttons choose the mode via
// `shared("review-panel.mode")`. Otherwise the panel draws its own mode switcher.

import { div, svg, image } from "gpui-kit";
import {
  v_flex,
  h_flex,
  Scrollbar,
  ScrollHandle,
  Input,
  InputState,
  Textarea,
  TextareaState,
  TextView,
  Editor,
  EditorState,
} from "gpui-base";
import {
  props,
  spaces,
  machines,
  panes,
  focused,
  agents,
  layout,
  exec,
  hc,
  readTextFile,
  writeTextFile,
  watchFolder,
  home,
  theme,
  settings,
  window,
  shared,
  setShared,
  checking,
  openOverlay,
  closeOverlay,
} from "herdr";
import {
  untab,
  isLine,
  fileRows,
  diffRows,
  selection,
  lines,
  where,
  commentMatchesOpen,
  editorLines,
  lineRangeOffsets,
  locate,
  outdated,
  sortComments,
  partitionComments,
  formatReview,
  stateOf,
  unsent,
  replyFolder,
  applyReply,
  markSent,
  DAY,
  newSet,
  findSet,
  migrate,
  sweep,
  adoptable,
  attach,
  isMarkdown,
  resolveFileMode,
  markdownBlocks,
  markdownPreviewSegments,
  segmentOffsetToLines,
  segmentLinesToOffset,
  parseDiffChangedLines,
  parseUntrackedCounts,
  parseCommitLog,
  parseCommitFiles,
  buildSplitDiffPairs,
  intralineDiffBounds,
  highlightSpanRange,
  isFileViewed,
  toggleFileViewed,
  countViewedFiles,
  pruneWorkingViewed,
  wrapParagraphBlock,
  bareFences,
  blockFor,
  nextHoveredBlock,
  shouldCopyQuote,
  textKey,
  pictureFile,
  resolveLink,
  editorLanguage,
  tokenizeLine,
  wrapSpans,
  formatMarkdown,
  machineOf,
} from "./model.js";
import { Diagrams } from "./diagrams.js";
import { frontmatterCard } from "./doc.js";
import { DiagramViews } from "./diagram-view.js";
import { Pictures, CACHE as PICTURES } from "./pictures.js";

const MODES = ["files", "changes", "comments"];
const PAGE = 300; // rows per page in Comment and diff views
const SPAN_BUDGET = 1100; // max colored token divs once cached
const FIRST_BUDGET = 700; // max colored token divs while tokenizing
const TOK_SLICE = 40; // uncached lines tokenized per frame
const CODE_CHAR_WIDTH = 7.4; // logical px per monospace char at 12px text_size
const CODE_GUTTER_WIDTH = 74; // line number + divider + diff sign + right padding (px)
const AUTOSAVE_MS = 800; // debounce after typing in Edit mode
const CHANGED = 1000;
const UNTRACKED_COUNT_CAP = 200;
const COMMIT_PAGE = 25;
const PER_FOLDER = 500;

const COUNT_UNTRACKED = [
  'for f in "$@"; do',
  '  p="./$f"',
  '  [ -f "$p" ] || continue',
  '  sz=$(wc -c < "$p" 2>/dev/null || echo 0)',
  '  if [ "$sz" -gt 2097152 ]; then printf "%s\\t%s\\0" "-" "$f"; continue; fi',
  '  if [ "$(head -c 8192 "$p" | tr -cd "\\000" | wc -c)" -gt 0 ]; then',
  '    printf "%s\\t%s\\0" "-" "$f"',
  '  else',
  '    n=$(awk "END{print NR+0}" "$p" 2>/dev/null || echo 0)',
  '    printf "%s\\t%s\\0" "$n" "$f"',
  '  fi',
  'done',
].join("\n");
const TOTAL = 5000;
const STALE = 10000; // ms before re-reading displayed state
const SEND_TIMEOUT = 120000; // `hc send` waits up to a minute for partial input
const MD_GUTTER_INSET = 32; // left padding (6) + '+' gutter (20) + gap (6)
const MD_HORIZONTAL_CHROME = MD_GUTTER_INSET + 18; // left inset + right padding + scrollbar

const READ = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.autoRefreshIndex=false",
];

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function focusedFolder() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : (space?.machine ?? null);
  return {
    cwd: pane?.cwd || f?.cwd || space?.folder,
    on,
    space: space?.id,
    tab: f?.tab ?? "",
  };
}

function shown(node = layout(), visible = true) {
  if (!node || typeof node !== "object") return null;
  if (
    node.content?.mod === "review-panel" &&
    !node.content?.props?.file &&
    node.content?.props?.role !== "viewer"
  ) {
    return visible;
  }
  const children = node.children ?? [];
  const here = visible && !node.hidden;
  for (const child of children) {
    const active =
      node.type !== "stack" || (node.active ?? children[0]?.id) === child.id;
    const found = shown(child, here && active);
    if (found !== null) return found;
  }
  return null;
}

function reviewer() {
  const f = focused();
  const all = agents();
  const inPane = f?.pane ? all.find((a) => a.pane === f.pane) : null;
  if (inPane) return { agent: inPane };
  const inTab = all.filter((a) => a.tab === f?.tab);
  if (inTab.length === 1) return { agent: inTab[0] };
  return {
    agent: null,
    hint: inTab.length
      ? "Click the agent's pane to choose it"
      : "No agent in this tab",
  };
}

const agentName = (a) =>
  `${a.program?.name ?? "agent"} in ${a.tab_name || a.tab_index} (${a.address})`;

const tabNames = (tabs) =>
  [...tabs].map(([id, tab]) => `${id}=${tab.name}`).join("\n");

const newKey = () =>
  Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, "0");

const PREPARE = `
  mkdir -p "$1" || exit 1
  if [ "$2" = git ] && [ ! -e "$3/.gitignore" ]; then
    printf "*\\n" > "$3/.gitignore"
  fi
  cd "$1" && shift 3 && rm -f -- "$@"
`;

const REPLIES = `
  cd "$1" 2>/dev/null || exit 0
  shift
  for id in "$@"; do
    [ -f "$id.md" ] || continue
    printf "%s\\0" "$id"
    head -c 20000 "$id.md"
    printf "\\0"
  done
`;

const DIR_SH = `
  n=0
  for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    name=\${p##*/}
    [ "$name" = .git ] && continue
    if [ -d "$p" ]; then
      kind=d
    else
      kind=f
    fi
    printf "%s\\0%s\\0" "$kind" "$name"
    n=$((n + 1))
    [ "$n" -gt 500 ] && break
  done
  test -d "$1"
`;

async function windowsDirectory(path, on) {
  const escaped = path.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&");
  const script = `
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    & {
      param($p)
      @(
        Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop |
          Where-Object Name -ne '.git' |
          Select-Object -First 501 |
          ForEach-Object {
            $isDir = $_.PSIsContainer -and (
              -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
              -not $_.LinkType -or
              (
                $_.Target -and [IO.Directory]::Exists(
                  [IO.Path]::Combine(
                    [IO.Path]::GetDirectoryName($_.FullName),
                    $_.Target[0]
                  )
                )
              )
            )
            @{ name = $_.Name; dir = $isDir }
          }
      ) | ConvertTo-Json -Compress
    } '${escaped}'
  `;
  const r = await exec("powershell", ["-NoProfile", "-Command", script], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const result = JSON.parse(r.stdout || "[]");
  return Array.isArray(result) ? result : [result];
}

async function directory(path, on) {
  if (!on && window()?.platform === "windows") return windowsDirectory(path, on);
  let r;
  try {
    r = await exec("sh", ["-c", DIR_SH, "review", path], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) {
      return windowsDirectory(path, on);
    }
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  }
  return out;
}

function fullFilePath(root, path) {
  return path?.startsWith("/") ? path : `${root}/${path}`;
}

function isTouchUi() {
  try {
    const w = globalThis.window;
    if (!w) return false;
    if (w.document?.querySelector?.(".herdr-mobile")) return true;
    if (w.matchMedia?.("(pointer: coarse)")?.matches) return true;
    return (w.navigator?.maxTouchPoints ?? 0) > 0 && (w.innerWidth ?? 9999) <= 900;
  } catch {
    return false;
  }
}

export class Panel {
  init(_props, cx) {
    const sharedMode = shared("review-panel.mode");
    const savedMode = localStorage.getItem("mode");
    this.seenMode = sharedMode;
    this.mode = MODES.includes(sharedMode)
      ? sharedMode
      : MODES.includes(savedMode)
        ? savedMode
        : "changes";
    this.sets = this.loadSets();
    this.ctx = null;
    this.root = null;
    this.on = null;
    this.repo = false;
    this.tab = "";
    this.files = [];
    this.commits = [];
    this.commitLimit = COMMIT_PAGE;
    this.hasMoreCommits = false;
    this.workingOpen = true;
    this.selectedCommit = null;
    this.commitSeq = 0;
    this.copiedHash = false;
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.treeLimited = false;
    this.open = null;
    // The file that each tab last showed, by tab id. The tab shows it again
    // when the panel returns to that tab, and in Files and Changes alike.
    this.kept = new Map();
    // The folders that each tab had expanded in the file list, by tab id.
    this.trees = new Map();
    // Per-repo map of reviewed/viewed diff signatures (`repoKey -> { [key]: sig }`).
    this.viewedByRoot = new Map();
    // Diff layout preference: "unified" (merged) or "split" (side-by-side).
    this.diffLayout = "unified";
    this.viewsSnapshot = null;
    const initCfg = props() ?? {};
    this.expanded = Boolean(initCfg.expanded);
    this.pendingInitialOpen = initCfg.initialOpen ? { ...initCfg.initialOpen } : null;
    this.loadViews();
    if (this.expanded) {
      if (MODES.includes(initCfg.initialMode)) this.mode = initCfg.initialMode;
      if (typeof initCfg.initialRaw === "boolean") this.raw = initCfg.initialRaw;
      if (typeof initCfg.initialFileMode === "string") {
        this.fileMode = initCfg.initialFileMode;
      }
      if (
        initCfg.initialDiffLayout === "split" ||
        initCfg.initialDiffLayout === "unified"
      ) {
        this.diffLayout = initCfg.initialDiffLayout;
      }
      if (initCfg.initialCommit) {
        this.selectedCommit = { ...initCfg.initialCommit };
      }
    }
    // The panel moved to another tab or folder, and the refresh has not yet
    // read the changed files that decide whether Changes can show the file.
    this.returning = false;
    this.rows = [];
    this.start = 0;
    this.ready = false;
    // A file load that started before `loadSeq` changed discards its result.
    this.loadSeq = 0;
    // A read of the reply files that started before `replySeq` changed
    // discards its result.
    this.replySeq = 0;
    // A refresh or a reply check was asked for while one ran. One more runs
    // after it.
    this.refreshQueued = false;
    this.replyQueued = false;
    this.anchor = null;
    this.head = null;
    this.dragging = false;
    this.pick = null;
    this.editing = null;
    this.replying = null;
    this.hasText = false;
    this.unfolded = new Set();
    this.raw = localStorage.getItem("raw") === "1";
    this.fileMode = "comment"; // "comment" | "edit" | "comments" in Files
    this.confirmDeleteAll = null;
    this.blocks = null;
    this.mdSource = null;
    this.mdSelection = null; // { text, from, to, start, end, segId }
    this.diffChanged = null; // { added: Set<number>, modified: Set<number> }
    this.previewCacheKey = null;
    this.previewSegments = null;
    this.shownTexts = new WeakMap(); // block -> { text, key }, see shownText
    this.frontmatterOpen = true;
    this.anchorBlock = null;
    this.headBlock = null;
    this.hoveredBlock = null;
    this.editor = null;
    this.editorRoot = null;
    this.editorPath = null;
    // Tracks whether the editor was focused in this session so clicking the
    // Comment pill (which blurs the editor first) carries the cursor line only
    // after the user actually placed the cursor in the editor.
    this.editorFocused = false;
    this.canEdit = false;
    this.diskText = null;
    this.dirty = false;
    this.saving = false;
    // Changes whenever the editor text and the file on disk are compared or
    // replaced. A load or a save that started before the change must not
    // overwrite the newer editor text.
    this.saveSeq = 0;
    this.saveTask = null; // the write in flight: { root, path, text }
    this.saveQueued = false;
    this.saveQueuedForce = false;
    this.savedFlash = false;
    this.conflictDisk = null;
    this.saveError = null;
    this.saveTimer = null;
    this.savedTimer = null;
    this.copied = false;
    this.copiedTimer = null;
    this.history = [];
    this.revealRow = null;
    this.revealBlock = null;
    this.revealDraft = false;
    this.inlineDraftRendered = false;
    this.watched = null; // token of the watch loop that is current
    this.folderWatch = null; // the `watchFolder` call in flight, to cancel it
    this.diagrams = new Diagrams();
    this.diagramViews = new DiagramViews();
    this.diagramSig = null;
    this.pictures = new Pictures();
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    this.draft = TextareaState.new({ placeholder: "Leave a comment", rows: 4 });
    this.draft.on("change", (_e, cx) => {
      const has = Boolean(this.draft.value().trim());
      if (has !== this.hasText) {
        this.hasText = has;
        cx.notify();
      }
    });
    this.draft.on("submit", (e, cx) => {
      if (e?.secondary) this.save(cx);
    });

    this.note = InputState.new({ placeholder: "Overall note (optional)" });
    this.note.on("blur", () => this.keepNote());

    this.commitMsg = InputState.new({ placeholder: "Commit message" });
    this.hasCommitMsg = false;
    this.committing = false;
    this.typingCommit = false;
    this.commitError = null;
    this.commitMsg.on("change", (_e, cx) => {
      const has = Boolean(this.commitMsg.value().trim());
      if (has !== this.hasCommitMsg) {
        this.hasCommitMsg = has;
        cx.notify();
      }
    });
    this.commitMsg.on("submit", (_e, cx) => this.commit(cx));
    this.commitMsg.on("focus", (_e, cx) => {
      this.typingCommit = true;
      cx.notify();
    });
    this.commitMsg.on("blur", (_e, cx) => {
      this.typingCommit = false;
      cx.notify();
    });

    this.refresh(cx);
    cx.timer.every(STALE, (cx) => {
      if (shown() !== false) this.refresh(cx);
    });
  }

  async close() {
    this.stopWatch();
    this.saveTimer?.cancel();
    this.savedTimer?.cancel();
    this.copiedTimer?.cancel();
    const pendingWrite = this.flushPendingWrite();
    this.editor?.release();
    this.editor = null;
    if (pendingWrite) await pendingWrite;
  }

  // ---------------------------------------------------------------- stored comments

  loadSets() {
    const read = (key) => {
      try {
        return JSON.parse(localStorage.getItem(key) ?? "null");
      } catch {
        return null;
      }
    };
    this.setsSnapshot = localStorage.getItem("review.sets");
    const stored = read("review.sets");
    if (Array.isArray(stored?.sets)) return stored.sets;
    const old = read("review.drafts");
    const sets =
      old && typeof old === "object" && !Array.isArray(old)
        ? migrate(old, Date.now(), newKey)
        : [];
    if (old) {
      const encoded = JSON.stringify({ sets });
      localStorage.setItem("review.sets", encoded);
      this.setsSnapshot = encoded;
      localStorage.removeItem("review.drafts");
    }
    return sets;
  }

  syncExternalSets() {
    const raw = localStorage.getItem("review.sets");
    if (raw === this.setsSnapshot) return;
    this.setsSnapshot = raw;
    try {
      const parsed = JSON.parse(raw ?? "null");
      if (Array.isArray(parsed?.sets)) {
        this.sets = parsed.sets;
      }
    } catch {
      // Ignore malformed external snapshot.
    }
  }

  persist() {
    const encoded = JSON.stringify({ sets: this.sets });
    this.setsSnapshot = encoded;
    localStorage.setItem("review.sets", encoded);
  }

  // Reads the open file and the expanded folders that each tab saved.
  loadViews() {
    try {
      const raw = localStorage.getItem("review.views");
      this.viewsSnapshot = raw;
      const stored = JSON.parse(raw ?? "null");
      if (Array.isArray(stored?.kept)) this.kept = new Map(stored.kept);
      if (Array.isArray(stored?.trees)) this.trees = new Map(stored.trees);
      if (Array.isArray(stored?.viewed)) {
        this.viewedByRoot = new Map(stored.viewed);
      }
      if (stored?.diffLayout === "split" || stored?.diffLayout === "unified") {
        this.diffLayout = stored.diffLayout;
      }
    } catch {
      // Ignore malformed saved state and start with nothing remembered.
    }
  }

  syncExternalViews() {
    const raw = localStorage.getItem("review.views");
    if (raw === this.viewsSnapshot) return;
    this.viewsSnapshot = raw;
    try {
      const stored = JSON.parse(raw ?? "null");
      if (Array.isArray(stored?.viewed)) {
        this.viewedByRoot = new Map(stored.viewed);
      }
      if (stored?.diffLayout === "split" || stored?.diffLayout === "unified") {
        this.diffLayout = stored.diffLayout;
      }
    } catch {
      // Ignore malformed external snapshot.
    }
  }

  // Records what the current tab shows, then saves every tab's open file and
  // expanded folders so that they survive a restart.
  saveViews() {
    if (!this.expanded) {
      this.keepFile();
      this.keepTree();
    }
    if (checking()) return;
    try {
      const encoded = JSON.stringify({
        kept: [...this.kept],
        trees: [...this.trees],
        viewed: [...this.viewedByRoot],
        diffLayout: this.diffLayout,
      });
      this.viewsSnapshot = encoded;
      localStorage.setItem("review.views", encoded);
    } catch {
      // Ignore storage write errors. The tabs still remember until a restart.
    }
  }

  viewedRepoKey() {
    return this.root ? `${this.on ?? ""}\0${this.root}` : null;
  }

  viewedMap() {
    const key = this.viewedRepoKey();
    return key ? (this.viewedByRoot.get(key) ?? {}) : {};
  }

  setDiffLayout(layout, cx) {
    const next = layout === "split" ? "split" : "unified";
    if (this.diffLayout === next) return;
    this.diffLayout = next;
    this.saveViews();
    cx.notify();
  }

  toggleChangeViewed(file, commitHash, cx) {
    const key = this.viewedRepoKey();
    if (!key || !file?.path) return;
    const next = toggleFileViewed(this.viewedMap(), file, commitHash ?? null);
    if (Object.keys(next).length) this.viewedByRoot.set(key, next);
    else this.viewedByRoot.delete(key);
    this.saveViews();
    cx.notify();
  }

  pruneCurrentViewed() {
    const key = this.viewedRepoKey();
    if (!key || !this.viewedByRoot.has(key)) return;
    const prev = this.viewedByRoot.get(key);
    const next = pruneWorkingViewed(prev, this.files);
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      if (Object.keys(next).length) this.viewedByRoot.set(key, next);
      else this.viewedByRoot.delete(key);
      this.saveViews();
    }
  }

  mine() {
    return this.root ? findSet(this.sets, this.tab, this.on, this.root) : undefined;
  }

  comments() {
    return this.mine()?.comments ?? [];
  }

  entry() {
    let set = this.mine();
    if (!set) {
      set = newSet(this.tab, this.on, this.root, newKey());
      Object.assign(set, this.tabs().get(this.tab) ?? {});
      this.sets.push(set);
    }
    return set;
  }

  keepNote() {
    if (!this.root) return;
    const text = this.note.value();
    if ((this.mine()?.note ?? "") === text) return;
    this.entry().note = text;
    this.persist();
  }

  tabs() {
    const out = new Map();
    for (const space of spaces()) {
      for (const tab of space.tabs) {
        out.set(tab.id, { name: tab.name, named: tab.named });
      }
    }
    return out;
  }

  reachable(on) {
    return machines().some(
      (m) => (m.name ?? null) === (on ?? null) && m.layout === "ready",
    );
  }

  cleanReplyFolder(set) {
    if (!/^[0-9a-f]{8}$/.test(set?.key ?? "")) return;
    exec("sh", ["-c", 'rm -rf -- "$1"', "review", replyFolder(set.root, set.key)], {
      on: set.on,
    }).catch(() => {});
  }

  tend() {
    const live = this.tabs();
    const tab = live.get(this.tab);
    this.names = tabNames(live);
    // A machine that is not connected lists no tabs, so its tabs stay.
    const gone = (id) => !live.has(id) && this.reachable(machineOf(id));
    for (const id of this.kept.keys()) {
      if (gone(id)) this.kept.delete(id);
    }
    for (const id of this.trees.keys()) {
      if (gone(id)) this.trees.delete(id);
    }
    let changed = sweep(
      this.sets,
      (id) => live.get(id),
      (on) => this.reachable(on),
      Date.now(),
    );
    const from =
      this.root && tab
        ? adoptable(this.sets, this.tab, tab.name, tab.named, this.on, this.root)
        : null;
    if (from) {
      const set = attach(this.sets, from, this.tab, this.on, this.root);
      Object.assign(set, tab);
      this.note.set_value(set.note ?? "");
      this.status = {
        text: `This tab took over the comments of the closed tab "${tab.name}".`,
      };
      changed = true;
    }
    if (changed) this.persist();
  }

  adopt(from, cx) {
    if (!this.root || !this.sets.includes(from)) return;
    this.keepNote();
    const set = attach(this.sets, from, this.tab, this.on, this.root);
    Object.assign(set, this.tabs().get(this.tab) ?? {});
    if (!set.note) set.note = from.note ?? "";
    this.note.set_value(set.note);
    this.persist();
    cx.notify();
  }

  dropSet(set, cx) {
    const at = this.sets.indexOf(set);
    if (at < 0) return;
    this.sets.splice(at, 1);
    this.persist();
    this.cleanReplyFolder(set);
    cx.notify();
  }

  forget(set, ids) {
    if (!set || !ids.length) return;
    exec(
      "sh",
      [
        "-c",
        'cd "$1" 2>/dev/null && shift && rm -f -- "$@"',
        "review",
        replyFolder(set.root, set.key),
        ...ids.map((id) => `${id}.md`),
      ],
      { on: set.on },
    ).catch(() => {});
  }

  // ---------------------------------------------------------------- reading the folder

  location() {
    return focusedFolder();
  }

  key() {
    return JSON.stringify(this.location());
  }

  current(context) {
    return this.context === context && this.key() === context.key;
  }

  stopWatch() {
    this.watched = null;
    if (this.folderWatch) {
      this.folderWatch.cancel();
      this.folderWatch = null;
    }
  }

  watch(root, cx) {
    if (this.on || !root || this.watched?.root === root) return;
    this.stopWatch();
    const token = { root };
    this.watched = token;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === token && !this.on) {
          const task = watchFolder(root);
          this.folderWatch = task;
          const paths = await task;
          if (this.folderWatch === task) this.folderWatch = null;
          if (!paths.length || this.watched !== token || this.on) break;
          if (shown() !== false) {
            this.refresh(cx);
            this.checkReplies(cx);
          }
        }
      } catch {
        // Watch failed or exceeded OS directory limit. The 10s timer continues.
      } finally {
        if (this.watched === token) {
          this.watched = null;
          this.folderWatch = null;
        }
      }
    });
  }

  refresh(cx) {
    const { cwd, on, tab } = this.location();
    const next = this.key();
    if (next !== this.context?.key) {
      this.context = { key: next, cwd, on };
      this.loading = false;
      this.refreshQueued = false;
    }
    if (checking()) return;
    if (this.loading) {
      this.refreshQueued = true;
      return;
    }
    const context = this.context;
    this.at = Date.now();
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = cwd
          ? await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(
              () => null,
            )
          : null;
        if (!this.current(context)) return;
        const repo = top?.code === 0;
        const root = repo ? top.stdout.trim() : (cwd ?? null);
        this.place(root, on, repo, tab);
        this.tend();
        if (!root) return;
        if (repo) await this.loadChanges(context);
        if (!this.current(context)) return;
        if (this.pendingInitialOpen) {
          const target = this.pendingInitialOpen;
          this.pendingInitialOpen = null;
          this.returning = false;
          this.open = { ...target };
          this.start = 0;
          this.ready = false;
          this.loadSeq += 1;
          await this.load(context);
        } else if (this.returning) {
          this.returning = false;
          this.recall();
        }
        if (this.mode === "files") {
          for (const path of ["", ...this.folders]) {
            if (!this.current(context)) return;
            try {
              await this.loadFolder(path, context);
            } catch (e) {
              if (!path) throw e;
              this.folders.delete(path);
              this.entries.delete(path);
            }
          }
        }
        if (!this.current(context)) return;
        this.error = null;
        this.watch(root, cx);
        const pendingReq = shared("files.open_request");
        if (pendingReq && typeof pendingReq === "object" && pendingReq.nonce !== this.seenOpenReqNonce) {
          this.consumeOpenRequest(pendingReq, cx);
        } else if (this.open) {
          await this.load(context).catch(() => {});
        }
        const blocks = this.blocks;
        if (blocks) {
          cx.spawn(async (cx) => {
            await this.illustrate(blocks, cx);
          });
        }
        await this.readReplies();
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) {
          this.loading = false;
          if (this.refreshQueued) {
            this.refreshQueued = false;
            this.refresh(cx);
          }
        }
        cx.notify();
      }
    });
  }

  place(root, on, repo, tab) {
    const ctx = root ? `${on ?? ""}|${root}` : null;
    const moved = ctx !== this.ctx;
    this.repo = repo;
    if (!moved && tab === this.tab) return;
    this.keepNote();
    this.keepFile();
    this.keepTree();
    // The next tab last showed the file that is open now, so the file stays.
    const next = this.kept.get(tab);
    const stays =
      !moved &&
      Boolean(this.open) &&
      next?.ctx === ctx &&
      next.path === this.open.path;
    if (!moved && !stays) this.shut();
    if (!stays) this.history = [];
    if (moved) {
      this.stopWatch();
      this.files = [];
      this.commits = [];
      this.commitLimit = COMMIT_PAGE;
      this.hasMoreCommits = false;
      this.workingOpen = true;
      this.selectedCommit = null;
      this.commitSeq += 1;
      this.copiedHash = false;
      this.limited = false;
      this.hasHead = false;
      this.entries = new Map();
      this.folders = new Set();
      this.pending = new Set();
      this.treeLimited = false;
      this.shut();
      this.cancel();
      this.commitMsg.set_value("");
      this.hasCommitMsg = false;
      this.commitError = null;
      this.error = null;
    }
    this.ctx = ctx;
    this.root = root;
    this.on = on;
    this.tab = tab;
    if (this.editing || this.replying) this.cancel();
    this.status = null;
    this.confirmDeleteAll = null;
    this.unfolded = new Set();
    this.note.set_value(this.mine()?.note ?? "");
    this.returning = !stays;
    if (!stays) this.recall();
    // The file list shows the folders that this tab had expanded here. A
    // refresh lists the expanded folders that have no listing yet.
    const tree = this.trees.get(tab);
    this.folders = new Set(tree?.ctx === ctx ? tree.folders : []);
    for (const path of [...this.entries.keys()]) {
      if (path && !this.folders.has(path)) this.entries.delete(path);
    }
    this.saveViews();
  }

  // ---------------------------------------------------------------- the agent's replies

  async readReplies() {
    if (this.sending) return;
    const set = this.mine();
    const ids = (set?.comments ?? []).map((c) => c.id);
    if (!ids.length) return;
    const seq = this.replySeq;
    const r = await exec(
      "sh",
      ["-c", REPLIES, "review", replyFolder(set.root, set.key), ...ids],
      { on: set.on },
    ).catch(() => null);
    if (!r || r.code !== 0 || this.sending || this.replySeq !== seq) return;
    const fields = r.stdout.split("\0");
    let changed = false;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const c = set.comments.find((c) => c.id === fields[i]);
      if (!c) continue;
      if (stateOf(c) === "draft" && fields[i + 1].trim()) {
        // Recover comments whose reply file already exists on disk (`PREPARE` deletes
        // draft `<id>.md` files before `hc send`, so a non-empty reply file proves
        // the review was delivered even if the client reloaded or was open on another screen).
        c.state = "open";
        changed = true;
      }
      if (applyReply(c, fields[i + 1], Date.now())) changed = true;
    }
    if (changed) this.persist();
  }

  checkReplies(cx) {
    if (!this.mine() || checking()) return;
    if (this.reading) {
      this.replyQueued = true;
      return;
    }
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        await this.readReplies();
      } finally {
        this.reading = false;
        cx.notify();
        if (this.replyQueued) {
          this.replyQueued = false;
          this.checkReplies(cx);
        }
      }
    });
  }

  async loadChanges(context) {
    const root = this.root;
    const on = context.on;
    const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
    const status = await git([
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ]);
    if (status.code !== 0) throw new Error(status.stderr);
    const head = await git(["rev-parse", "--verify", "HEAD"]);
    const stats = {};
    const results =
      head.code === 0
        ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])]
        : [
            await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]),
            await git(["diff", "--numstat", "-z", "--no-renames"]),
          ];
    for (const result of results) {
      if (result.code !== 0) throw new Error(result.stderr);
      for (const item of result.stdout.split("\0")) {
        const [a, d, ...parts] = item.split("\t");
        if (!parts.length) continue;
        const path = parts.join("\t");
        const old = stats[path] ?? { add: 0, del: 0 };
        stats[path] = {
          add: old.add + (Number(a) || 0),
          del: old.del + (Number(d) || 0),
          binary: a === "-",
        };
      }
    }
    const files = [];
    const untracked = [];
    const found = status.stdout.split("\0").filter(Boolean);
    for (const item of found.slice(0, CHANGED)) {
      const xy = item.slice(0, 2);
      const path = item.slice(3);
      const fresh = xy === "??";
      const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
      const s = conflict
        ? "U"
        : xy.includes("D")
          ? "D"
          : fresh || xy.includes("A")
            ? "A"
            : "M";
      if (fresh && untracked.length < UNTRACKED_COUNT_CAP) untracked.push(path);
      files.push({ path, status: s, fresh, ...(stats[path] ?? { add: 0, del: 0 }) });
    }

    const untrackedTask = untracked.length
      ? exec("sh", ["-c", COUNT_UNTRACKED, "count", ...untracked], {
          cwd: root,
          on,
        }).catch(() => null)
      : Promise.resolve(null);
    const logTask =
      head.code === 0
        ? git([
            "log",
            "-n",
            String(this.commitLimit + 1),
            "-z",
            "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cr%x1f%D",
          ]).catch(() => null)
        : Promise.resolve(null);

    const [untrackedRes, logRes] = await Promise.all([untrackedTask, logTask]);
    if (untrackedRes && untrackedRes.code === 0) {
      const counts = parseUntrackedCounts(untrackedRes.stdout);
      for (const f of files) {
        if (!f.fresh) continue;
        const c = counts.get(f.path);
        if (c) {
          f.add = c.add;
          f.del = 0;
          f.binary = c.binary;
        }
      }
    }

    let commits = [];
    let hasMoreCommits = false;
    if (logRes && logRes.code === 0) {
      const parsed = parseCommitLog(logRes.stdout);
      hasMoreCommits = parsed.length > this.commitLimit;
      commits = hasMoreCommits ? parsed.slice(0, this.commitLimit) : parsed;
    }

    if (!this.current(context) || root !== this.root) return;
    this.hasHead = head.code === 0;
    this.files = files;
    this.pruneCurrentViewed();
    this.commits = commits;
    this.hasMoreCommits = hasMoreCommits;
    this.limited = found.length > CHANGED;
  }

  openCommit(commit, cx, { keepOpen = false } = {}) {
    if (!commit || !this.root) return;
    if (!keepOpen && this.open) this.shut();
    const seq = ++this.commitSeq;
    const root = this.root;
    const on = this.on;
    const context = this.context;
    this.copiedHash = false;
    this.selectedCommit = {
      ...commit,
      body: "",
      files: [],
      loading: true,
      error: null,
    };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const [nsRes, numRes, bodyRes] = await Promise.all([
          git([
            "diff-tree",
            "--no-commit-id",
            "--root",
            "-m",
            "--first-parent",
            "-r",
            "--no-renames",
            "--name-status",
            "-z",
            commit.hash,
          ]),
          git([
            "diff-tree",
            "--no-commit-id",
            "--root",
            "-m",
            "--first-parent",
            "-r",
            "--no-renames",
            "--numstat",
            "-z",
            commit.hash,
          ]),
          git(["show", "-s", "--format=%b", commit.hash]),
        ]);
        if (
          !this.current(context) ||
          this.commitSeq !== seq ||
          this.selectedCommit?.hash !== commit.hash
        ) {
          return;
        }
        if (nsRes.code !== 0) throw new Error(nsRes.stderr || "git diff-tree failed");
        if (numRes.code !== 0) throw new Error(numRes.stderr || "git numstat failed");
        this.selectedCommit = {
          ...this.selectedCommit,
          body: (bodyRes.code === 0 ? bodyRes.stdout : "").trim(),
          files: parseCommitFiles(nsRes.stdout, numRes.stdout),
          loading: false,
          error: null,
        };
      } catch (e) {
        if (
          this.current(context) &&
          this.commitSeq === seq &&
          this.selectedCommit?.hash === commit.hash
        ) {
          this.selectedCommit = {
            ...this.selectedCommit,
            loading: false,
            error: `Cannot load commit: ${String(e?.message ?? e)}`,
          };
        }
      }
      cx.notify();
    });
  }

  closeCommit(cx) {
    if (this.open) this.shut();
    this.selectedCommit = null;
    this.commitSeq += 1;
    this.copiedHash = false;
    cx.notify();
  }

  loadMoreCommits(cx) {
    this.commitLimit += COMMIT_PAGE;
    this.refresh(cx);
    cx.notify();
  }

  copyCommitHash(hash, cx) {
    if (!hash) return;
    try {
      cx.write_to_clipboard(hash);
      this.copiedHash = true;
      cx.notify();
    } catch {
      // Clipboard unavailable.
    }
  }

  openCommitFile(file, cx, { comment = null } = {}) {
    if (!file || !this.selectedCommit) return;
    this.shut();
    this.history = [];
    this.open = {
      path: file.path,
      view: "changes",
      commit: this.selectedCommit.hash,
      commitShort: this.selectedCommit.short,
      status: file.status,
      binary: Boolean(file.binary),
    };
    this.start = 0;
    this.jump = comment ?? "top";
    this.fetch(cx);
    cx.notify();
  }

  openFromComment(c, cx) {
    if (!c) return;
    if (stateOf(c) === "resolved") this.unfolded.add(c.id);
    if (!c.commit) {
      this.show(c.path, c.view ?? "files", cx, { comment: c.id });
      return;
    }
    this.confirmDeleteAll = null;
    if (this.mode !== "changes") {
      this.mode = "changes";
      this.seenMode = "changes";
      localStorage.setItem("mode", "changes");
      setShared("review-panel.mode", "changes");
    }
    const short = c.commitShort || String(c.commit).slice(0, 7);
    const known =
      this.selectedCommit?.hash === c.commit
        ? this.selectedCommit
        : this.commits.find((cm) => cm.hash === c.commit) ?? {
            hash: c.commit,
            short,
            subject: "",
            author: "",
            when: "",
            shortWhen: "",
            isHead: false,
            label: "",
          };
    if (this.selectedCommit?.hash !== c.commit) {
      this.openCommit(known, cx, { keepOpen: true });
    }
    const fileRec = this.selectedCommit?.files?.find((f) => f.path === c.path) ?? {
      path: c.path,
      status: "M",
      binary: false,
    };
    this.openCommitFile(fileRec, cx, { comment: c.id });
  }

  async loadFolder(path, context) {
    const root = this.root;
    const found = await directory(path ? `${root}/${path}` : root, context.on);
    if (
      !this.current(context) ||
      root !== this.root ||
      (path && !this.folders.has(path))
    ) {
      return;
    }
    const used = [...this.entries.entries()]
      .filter(([p]) => p !== path)
      .reduce((n, [, e]) => n + e.length, 0);
    const cap = Math.max(0, Math.min(PER_FOLDER, TOTAL - used));
    this.entries.set(
      path,
      found
        .slice(0, cap)
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)),
    );
    if (found.length > PER_FOLDER || used + found.length > TOTAL) {
      this.treeLimited = true;
    }
  }

  toggleFolder(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) {
        if (folder === path || folder.startsWith(path + "/")) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
      }
    } else {
      this.folders.add(path);
      this.fetchFolder(path, cx);
    }
    this.saveViews();
    cx.notify();
  }

  fetchFolder(path, cx) {
    if (!this.root || this.entries.has(path) || this.pending.has(path)) return;
    const context = this.context;
    this.pending.add(path);
    cx.spawn(async (cx) => {
      try {
        await this.loadFolder(path, context);
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        this.pending.delete(path);
        cx.notify();
      }
    });
  }

  setMode(mode, cx) {
    if (this.open) this.shut();
    if (mode !== "changes") this.selectedCommit = null;
    this.history = [];
    this.confirmDeleteAll = null;
    this.mode = mode;
    this.seenMode = mode;
    localStorage.setItem("mode", mode);
    setShared("review-panel.mode", mode);
    if (mode === "files") this.fetchFolder("", cx);
    if (this.recall()) this.fetch(cx);
    cx.notify();
  }

  // ---------------------------------------------------------------- auto-save editor

  flushPendingWrite() {
    if (
      !this.canEdit ||
      !this.editor ||
      !this.editorRoot ||
      !this.editorPath ||
      this.conflictDisk !== null ||
      checking()
    ) {
      return null;
    }
    const fullPath = fullFilePath(this.editorRoot, this.editorPath);
    const text = this.editor.value();
    const inflight =
      this.saveTask &&
      this.saveTask.root === this.editorRoot &&
      this.saveTask.path === this.editorPath
        ? this.saveTask
        : null;
    if (inflight) {
      if (text === inflight.text) return inflight.promise;
      return inflight.promise.then(() => {
        if (!inflight.ok()) return;
        return writeTextFile(fullPath, text, inflight.text).catch(() => {});
      });
    }
    if (!this.dirty || text === this.diskText) return null;
    return writeTextFile(fullPath, text, this.diskText).catch(() => {});
  }

  onEditorChange(cx) {
    if (!this.editor || !this.canEdit) return;
    const now = this.editor.value();
    this.dirty = now !== this.diskText;
    this.saveError = null;
    this.saveTimer?.cancel();
    this.saveTimer = null;
    if (!this.dirty || this.conflictDisk !== null) {
      cx.notify();
      return;
    }
    this.saveTimer = cx.timer.after(AUTOSAVE_MS, (cx) => this.flushSave(cx));
    cx.notify();
  }

  flushSave(cx, force = false) {
    this.saveTimer?.cancel();
    this.saveTimer = null;
    if (
      !this.editor ||
      !this.canEdit ||
      !this.editorRoot ||
      !this.editorPath ||
      checking()
    ) {
      return;
    }
    if (this.conflictDisk !== null && !force) return;
    if (!force && this.editor.value() === this.diskText) {
      this.dirty = false;
      return;
    }
    cx.spawn(async (cx) => {
      await this.writeSave(force, cx);
    });
  }

  async writeSave(force, cx) {
    if (
      !this.editor ||
      !this.canEdit ||
      !this.editorRoot ||
      !this.editorPath ||
      checking()
    ) {
      return;
    }
    if (this.saving) {
      this.saveQueued = true;
      this.saveQueuedForce = Boolean(this.saveQueuedForce || force);
      return;
    }
    const text = this.editor.value();
    const root = this.editorRoot;
    const path = this.editorPath;
    const fullPath = fullFilePath(root, path);
    if (!force && text === this.diskText) {
      this.dirty = false;
      return;
    }
    this.saveSeq += 1;
    this.saving = true;
    this.saveError = null;
    cx.notify();

    let wroteOk = false;
    const runWrite = (async () => {
      const expected = force ? await readTextFile(fullPath) : this.diskText;
      await writeTextFile(fullPath, text, expected);
      wroteOk = true;
    })();
    const task = {
      root,
      path,
      text,
      promise: runWrite.catch(() => {}),
      ok: () => wroteOk,
    };
    this.saveTask = task;

    try {
      await runWrite;
      this.saveSeq += 1;
      if (this.editorRoot === root && this.editorPath === path) {
        this.diskText = text;
        this.conflictDisk = null;
        this.dirty = this.editor ? this.editor.value() !== text : false;
        this.savedFlash = true;
        this.savedTimer?.cancel();
        this.savedTimer = cx.timer.after(1500, (cx) => {
          this.savedFlash = false;
          cx.notify();
        });
        if (this.open?.path === path && !this.dirty) {
          this.applyLocalText(root, path, text, cx);
        }
      }
    } catch (e) {
      this.saveSeq += 1;
      if (this.editorRoot === root && this.editorPath === path) {
        const latest = await readTextFile(fullPath).catch(() => null);
        if (latest !== null && latest !== this.diskText) {
          this.conflictDisk = latest;
        } else {
          this.saveError = `Save failed: ${String(e?.message ?? e)}`;
        }
      }
    } finally {
      if (this.saveTask === task) this.saveTask = null;
      if (this.editorRoot === root && this.editorPath === path) {
        this.saving = false;
        const queued = this.saveQueued;
        const queuedForce = this.saveQueuedForce;
        this.saveQueued = false;
        this.saveQueuedForce = false;
        cx.notify();
        if (queued && (queuedForce || (this.dirty && this.conflictDisk === null))) {
          await this.writeSave(queuedForce, cx);
        }
      } else {
        cx.notify();
      }
    }
  }

  reloadFromDisk(cx) {
    if (!this.editor || this.conflictDisk === null) return;
    const text = this.conflictDisk;
    this.saveTimer?.cancel();
    this.saveTimer = null;
    this.saveSeq += 1;
    this.diskText = text;
    this.conflictDisk = null;
    this.dirty = false;
    this.saveError = null;
    this.editor.set_value(text);
    if (this.open?.path === this.editorPath && this.editorRoot) {
      this.applyLocalText(this.editorRoot, this.editorPath, text, cx);
    }
    cx.notify();
  }

  formatMarkdownEditor(cx) {
    if (!this.editor || !this.canEdit || !this.open || !isMarkdown(this.open.path)) {
      return;
    }
    const current = this.editor.value();
    const formatted = formatMarkdown(current, 88);
    if (formatted === current) return;
    this.editor.set_value(formatted);
    this.onEditorChange(cx);
  }

  applyLocalText(root, path, text, cx) {
    this.rows = fileRows(text);
    if (isMarkdown(path) && this.fileMode === "comment") {
      this.mdSource = text;
      this.previewCacheKey = null;
      const dir = fullFilePath(root, path).replace(/\/[^/]*$/, "");
      this.blocks = markdownPreviewSegments(text, (src) => pictureFile(src, dir));
      const blocks = this.blocks;
      cx.spawn(async (cx) => {
        await this.illustrate(blocks, cx);
      });
    } else if (!isMarkdown(path)) {
      this.blocks = null;
      this.mdSource = null;
      this.previewCacheKey = null;
    }
  }

  syncEditor(root, path, text, editable) {
    if (this.editor && this.editorRoot === root && this.editorPath === path) {
      if (text === this.diskText) return;
      if (
        this.saveTask &&
        this.saveTask.root === root &&
        this.saveTask.path === path &&
        text === this.saveTask.text
      ) {
        return;
      }
      if (!this.dirty && !this.saving) {
        this.diskText = text;
        this.conflictDisk = null;
        this.editor.set_value(text);
      } else if (text === this.editor.value()) {
        this.diskText = text;
        this.dirty = false;
        this.conflictDisk = null;
        this.saveTimer?.cancel();
        this.saveTimer = null;
      } else {
        this.saveTimer?.cancel();
        this.saveTimer = null;
        this.conflictDisk = text;
      }
      return;
    }
    this.editor?.release();
    const t = theme();
    this.saveSeq += 1;
    this.editorFocused = false;
    this.canEdit = Boolean(editable) && !checking();
    this.diskText = text;
    this.dirty = false;
    this.saving = false;
    this.saveTask = null;
    this.saveQueued = false;
    this.saveQueuedForce = false;
    this.savedFlash = false;
    this.conflictDisk = null;
    this.saveError = null;
    const usesTabs = /(?:^|\n)\t/.test(text);
    this.editor = EditorState.new({
      language: editorLanguage(path),
      readonly: !this.canEdit,
      soft_wrap: isMarkdown(path),
      tab_size: usesTabs ? 4 : 2,
      hard_tabs: usesTabs,
      value: text,
      font_family: settings().font_family,
      font_size: 12,
      syntax: {
        keyword: t.ansi5,
        string: t.ansi2,
        comment: t.dim,
        function: t.ansi4,
        type: t.ansi3,
        number: t.ansi1,
        constant: t.ansi6,
        variable: t.foreground,
        operator: t.muted,
        punctuation: t.muted,
        boolean: t.ansi6,
        "string.escape": t.ansi6,
      },
    });
    this.editor.on("focus", () => {
      this.editorFocused = true;
    });
    if (this.canEdit) {
      this.editor.on("change", (_e, cx) => this.onEditorChange(cx));
      this.editor.on("blur", (_e, cx) => {
        if (this.dirty && this.conflictDisk === null) this.flushSave(cx);
      });
    }
    this.editorRoot = root;
    this.editorPath = path;
  }

  // ---------------------------------------------------------------- the open file

  // Remembers the open file for the current tab.
  keepFile() {
    if (!this.open) return;
    this.kept.set(this.tab, {
      ctx: this.ctx,
      path: this.open.path,
      view: this.open.view,
      fileMode: this.fileMode,
      start: this.start,
    });
  }

  // Remembers the expanded folders for the current tab.
  keepTree() {
    if (!this.ctx) return;
    this.trees.set(this.tab, { ctx: this.ctx, folders: [...this.folders] });
  }

  // Opens the file that the current tab last showed in this folder. Files
  // shows the file itself. Changes shows its diff, so the file must have
  // changes. Comments has no file view, and the tab keeps the file for the
  // other modes. The caller loads the file. Returns whether a file opened.
  recall() {
    const kept = this.kept.get(this.tab);
    if (this.open || !kept || kept.ctx !== this.ctx) return false;
    if (this.mode === "comments") return false;
    const changed = this.files.some((f) => f.path === kept.path);
    if (this.mode === "changes" && !changed) return false;
    const hasComments = this.comments().some((c) => c.path === kept.path);
    this.open = { path: kept.path, view: this.mode };
    if (kept.view === this.mode) {
      this.fileMode = resolveFileMode(kept, kept.path, hasComments);
      this.start = kept.start;
    } else {
      // The page and the view state belong to the mode that set them.
      this.fileMode = resolveFileMode(null, kept.path, hasComments);
    }
    this.jump = "top";
    return true;
  }

  // Closes the open file without forgetting it: `keepFile` records it first,
  // so the tab can show it again. `closeFile` also forgets it.
  shut() {
    this.keepFile();
    this.loadSeq += 1;
    this.saveTimer?.cancel();
    this.saveTimer = null;
    this.savedTimer?.cancel();
    this.savedTimer = null;
    this.flushPendingWrite();
    this.editor?.release();
    this.editor = null;
    this.editorRoot = null;
    this.editorPath = null;
    this.editorFocused = false;
    this.canEdit = false;
    this.diskText = null;
    this.dirty = false;
    this.saving = false;
    this.saveTask = null;
    this.saveQueued = false;
    this.saveQueuedForce = false;
    this.savedFlash = false;
    this.conflictDisk = null;
    this.saveError = null;
    this.open = null;
    this.rows = [];
    this.start = 0;
    this.ready = false;
    this.notice = null;
    this.anchor = null;
    this.head = null;
    this.dragging = false;
    this.jump = null;
    this.reveal = null;
    this.revealRow = null;
    this.revealBlock = null;
    this.blocks = null;
    this.mdSource = null;
    this.mdSelection = null;
    this.diffChanged = null;
    this.previewCacheKey = null;
    this.previewSegments = null;
    this.frontmatterOpen = true;
    this.anchorBlock = null;
    this.headBlock = null;
    this.hoveredBlock = null;
    if (this.pick && !this.hasText) this.cancel();
    this.fileMode = "comment";
    this.confirmDeleteAll = null;
  }

  // Closes the open file because the user closed it. The tab does not show it
  // again.
  closeFile() {
    this.shut();
    this.history = [];
    this.kept.delete(this.tab);
    this.saveViews();
  }

  show(
    path,
    view,
    cx,
    {
      comment = null,
      lines = null,
      keepHistory = false,
      fileMode = null,
      start = 0,
    } = {},
  ) {
    this.shut();
    if (!keepHistory) this.history = [];
    const target = view === "changes" ? "changes" : "files";
    if (this.mode !== target) {
      this.mode = target;
      this.seenMode = target;
      localStorage.setItem("mode", target);
      setShared("review-panel.mode", target);
    }
    const hasComments =
      Boolean(comment) || this.comments().some((c) => c.path === path);
    this.open = { path, view: target };
    this.fileMode = fileMode ?? resolveFileMode(null, path, hasComments);
    this.start = start;
    this.jump = lines ?? comment ?? "top";
    this.saveViews();
    this.fetch(cx);
    cx.notify();
  }

  selectEditorLines(lines) {
    if (
      !lines ||
      !this.editor ||
      this.editorRoot !== this.root ||
      this.editorPath !== this.open?.path
    ) {
      return;
    }
    const range = lineRangeOffsets(this.editor.value(), lines.from, lines.to);
    this.editor.set_selected_range(range);
  }

  goBack(cx) {
    if (!this.open && this.selectedCommit) {
      this.closeCommit(cx);
      return;
    }
    const prev = this.history.pop();
    if (!prev) {
      if (this.open?.commit) {
        this.shut();
        this.history = [];
      } else {
        this.closeFile();
      }
      cx.notify();
      return;
    }
    this.show(prev.path, prev.view, cx, {
      keepHistory: true,
      fileMode: prev.fileMode,
      start: prev.start,
    });
  }

  async illustrate(blocks, cx) {
    this.diagramSig = this.diagrams.signature();
    const paths = blocks.flatMap((b) =>
      (b.pictures ?? (b.kind === "pictures" ? b.items : null) ?? []).map(
        (p) => p.path,
      ),
    );
    const codes = blocks
      .filter((b) => b.kind === "mermaid" && b.code.trim())
      .map((b) => b.code);
    if (paths.length) await this.pictures.draw(paths, cx);
    if (codes.length) await this.diagrams.draw(codes, cx);
  }

  fetch(cx) {
    const open = this.open;
    const context = this.context;
    const seq = this.loadSeq;
    cx.spawn(async (cx) => {
      try {
        await this.load(context);
      } catch (e) {
        if (this.open === open && this.loadSeq === seq) {
          this.rows = [];
          this.blocks = null;
          this.ready = true;
          this.notice = `Cannot show this file: ${e}`;
        }
      }
      cx.notify();
      if (this.open === open && this.loadSeq === seq && this.blocks) {
        await this.illustrate(this.blocks, cx);
      }
    });
  }

  setRaw(raw, cx) {
    if (raw === this.raw) return;
    this.raw = raw;
    localStorage.setItem("raw", raw ? "1" : "0");
    if (this.open) {
      this.loadSeq += 1;
      this.anchor = null;
      this.head = null;
      this.anchorBlock = null;
      this.headBlock = null;
      this.hoveredBlock = null;
      this.start = 0;
      this.ready = false;
      this.jump = "top";
      this.fetch(cx);
    }
    cx.notify();
  }

  carryEditorSelection(text) {
    let range = null;
    try {
      range = this.editor?.selected_range() ?? null;
    } catch {
      range = null;
    }
    if (
      !range ||
      !this.rows.length ||
      (range.start === range.end && !this.editorFocused)
    ) {
      return;
    }
    const { anchor, head } = editorLines(
      text,
      range.start,
      range.end,
      this.rows.length,
    );
    this.anchor = anchor;
    this.head = head;
    this.start = Math.floor(anchor / PAGE) * PAGE;
    this.select();
    if (this.blocks) {
      this.revealLine = anchor + 1;
    } else {
      this.revealRow = anchor;
    }
    this.focus(this.draft);
  }

  setFileMode(mode, cx) {
    if (mode === this.fileMode || !this.open) return;
    this.confirmDeleteAll = null;
    if (!this.ready) {
      this.fileMode = mode;
      if (mode !== "comment") this.cancel();
      this.saveViews();
      cx.notify();
      return;
    }
    this.loadSeq += 1;
    const prev = this.fileMode;
    const liveText = this.editor?.value() ?? this.diskText ?? "";
    if (prev === "edit" && this.dirty && this.conflictDisk === null) {
      this.flushSave(cx);
    }
    this.fileMode = mode;
    this.hoveredBlock = null;
    this.mdSelection = null;
    if (mode === "edit" || mode === "comments") {
      const scrollY = Math.abs(this.scroll.offset?.()?.y ?? 0);
      const viewH = Math.max(0, this.scroll.viewport_size?.()?.height ?? 0);
      this.blocks = null;
      this.mdSource = null;
      this.previewCacheKey = null;
      this.cancel();
      if (mode === "edit" && prev === "comment") {
        this.savedCommentScroll = {
          path: this.open.path,
          start: this.start,
          y: scrollY,
          viewH,
        };
        if (this.editor) {
          if (scrollY > 0) {
            // EditorState.set_selected_range places the line ~28% down the viewport.
            const targetLine =
              this.start +
              Math.max(0, Math.round((scrollY + viewH * 0.28) / 18.6));
            const textLines = liveText.split("\n");
            const clamped = Math.min(textLines.length - 1, targetLine);
            let charOff = 0;
            for (let k = 0; k < clamped; k++) charOff += textLines[k].length + 1;
            this.editor.set_selected_range({ start: charOff, end: charOff });
          } else {
            this.editor.set_selected_range({ start: 0, end: 0 });
          }
        }
      }
    } else {
      this.rows = fileRows(liveText);
      if (isMarkdown(this.open.path)) {
        this.mdSource = liveText;
        this.previewCacheKey = null;
        const dir = fullFilePath(this.root, this.open.path).replace(/\/[^/]*$/, "");
        this.blocks = markdownPreviewSegments(
          liveText,
          this.on ? null : (src) => pictureFile(src, dir),
        );
        const blocks = this.blocks;
        cx.spawn(async (cx) => {
          await this.illustrate(blocks, cx);
        });
      } else {
        this.blocks = null;
        this.mdSource = null;
        this.previewCacheKey = null;
      }
      if (prev === "edit") {
        this.carryEditorSelection(liveText);
        const saved = this.savedCommentScroll;
        this.savedCommentScroll = null;
        if (
          !this.pick &&
          !this.blocks &&
          this.rows.length &&
          saved?.path === this.open.path
        ) {
          const maxStart = Math.floor((this.rows.length - 1) / PAGE) * PAGE;
          this.start = Math.max(0, Math.min(saved.start, maxStart));
          if (saved.y > 0) {
            const midRow =
              this.start +
              Math.max(0, Math.round((saved.y + saved.viewH * 0.5) / 18.6));
            this.revealRow = Math.min(this.rows.length - 1, midRow);
            this.revealRowStrategy = "center";
          } else {
            this.revealRow = null;
            this.revealRowStrategy = null;
            this.jump = "top";
          }
        }
      } else {
        this.cancel();
      }
    }
    this.saveViews();
    cx.notify();
  }

  jumpToFileComment(c, cx) {
    if (!this.open) return;
    this.confirmDeleteAll = null;
    if (stateOf(c) === "resolved") this.unfolded.add(c.id);
    if (this.fileMode !== "comment") {
      this.setFileMode("comment", cx);
    }
    this.jump = c.id;
    cx.notify();
  }

  toggleFile(path, view, cx) {
    if (this.open?.path === path && this.open.view === view) {
      this.closeFile();
      cx.notify();
    } else {
      this.show(path, view, cx);
    }
  }

  async load(context) {
    const open = this.open;
    const root = this.root;
    const on = context.on;
    const seq = this.loadSeq;
    if (!open || !root) return;
    const change =
      open.view === "changes" && !open.commit
        ? this.files.find((f) => f.path === open.path)
        : null;
    const drawn =
      isMarkdown(open.path) &&
      (open.view === "changes"
        ? !this.raw && open.status !== "D"
        : this.fileMode === "comment");
    let rows = [];
    let notice = null;
    let blocks = null;
    if (open.commit && !drawn) {
      const args = [
        ...READ,
        "show",
        "-m",
        "--first-parent",
        "--format=",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        open.commit,
        "--",
        open.path,
      ];
      const r = await exec("git", args, { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n");
      const first = all.findIndex((l) => l.startsWith("@@"));
      if (first < 0) {
        notice = open.binary ? "Binary file changed" : "No text diff available";
      } else {
        rows = diffRows(all.slice(first));
      }
    } else if (open.commit && drawn) {
      const showFile = await exec(
        "git",
        [...READ, "show", `${open.commit}:${open.path}`],
        { cwd: root, on },
      );
      if (showFile.code !== 0) {
        notice = "Cannot show this file at this commit";
      } else if (showFile.stdout.includes("\0")) {
        notice = "Binary file";
      } else {
        const text = showFile.stdout;
        rows = fileRows(text);
        const dir = fullFilePath(root, open.path).replace(/\/[^/]*$/, "");
        blocks = markdownPreviewSegments(
          text,
          on ? null : (src) => pictureFile(src, dir),
        );
        const dr = await exec(
          "git",
          [
            ...READ,
            "show",
            "-m",
            "--first-parent",
            "--format=",
            "--unified=0",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            open.commit,
            "--",
            open.path,
          ],
          { cwd: root, on },
        ).catch(() => null);
        this.diffChanged =
          dr && dr.code === 0 ? parseDiffChangedLines(dr.stdout) : null;
        if (this.current(context) && this.open === open && this.loadSeq === seq) {
          this.mdSource = text;
          this.previewCacheKey = null;
        }
      }
    } else if (!drawn && change && !change.fresh && (this.hasHead || change.status !== "A")) {
      const args = [
        ...READ,
        "diff",
        ...(this.hasHead ? ["HEAD"] : []),
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--",
        open.path,
      ];
      const r = await exec("git", args, { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n");
      const first = all.findIndex((l) => l.startsWith("@@"));
      if (first < 0) {
        notice = change.binary ? "Binary file changed" : "No text diff available";
      } else {
        rows = diffRows(all.slice(first));
      }
    } else {
      const readSaveSeq = this.saveSeq;
      const resolvedPath = fullFilePath(root, open.path);
      const text = await readTextFile(resolvedPath, { on }).catch(
        () => null,
      );
      if (text === null) {
        notice =
          "Cannot show this file (missing, binary, larger than 1 MiB, or unreadable)";
      } else if (text.includes("\0")) {
        notice = "Binary file";
      } else {
        if (
          open.view === "files" &&
          this.current(context) &&
          this.open === open &&
          this.loadSeq === seq &&
          // A save that ended during the read matters only when the editor
          // already shows this file. A file that has no editor yet needs one.
          (this.saveSeq === readSaveSeq ||
            this.editorRoot !== root ||
            this.editorPath !== open.path)
        ) {
          this.syncEditor(root, open.path, text, !on && !open.path.startsWith("/"));
          if (this.jump && typeof this.jump === "object") {
            this.selectEditorLines(this.jump);
          }
        }
        const live =
          open.view === "files" &&
          (this.dirty || this.saving || this.saveSeq !== readSaveSeq) &&
          this.editorRoot === root &&
          this.editorPath === open.path &&
          this.editor
            ? this.editor.value()
            : text;
        rows = fileRows(live);
        const drawnNow =
          isMarkdown(open.path) &&
          (open.view === "changes" ? !this.raw : this.fileMode === "comment");
        if (drawnNow) {
          const dir = resolvedPath.replace(/\/[^/]*$/, "");
          blocks = markdownPreviewSegments(
            live,
            on ? null : (src) => pictureFile(src, dir),
          );
          if (open.view === "changes" && change) {
            if (change.fresh || (!this.hasHead && change.status === "A")) {
              const added = new Set();
              for (let ln = 1; ln <= rows.length; ln++) added.add(ln);
              this.diffChanged = { added, modified: new Set() };
            } else {
              const dArgs = [
                ...READ,
                "diff",
                ...(this.hasHead ? ["HEAD"] : []),
                "--unified=0",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--",
                open.path,
              ];
              const dr = await exec("git", dArgs, { cwd: root, on }).catch(() => null);
              this.diffChanged =
                dr && dr.code === 0 ? parseDiffChangedLines(dr.stdout) : null;
            }
          } else {
            this.diffChanged = null;
          }
          if (this.current(context) && this.open === open && this.loadSeq === seq) {
            this.mdSource = live;
            this.previewCacheKey = null;
          }
        } else if (change) {
          this.diffChanged = null;
          for (const row of rows) row.kind = "+";
        } else {
          this.diffChanged = null;
        }
      }
    }
    if (!this.current(context) || this.open !== open || this.loadSeq !== seq) {
      return;
    }
    this.setRows(rows, notice, blocks);
  }

  setRows(rows, notice, blocks = null) {
    this.notice = notice;
    this.ready = true;
    const old = this.rows;
    const same =
      rows.length === old.length &&
      rows.every(
        (r, i) =>
          r.kind === old[i].kind && r.n === old[i].n && r.text === old[i].text,
      );
    // A refresh reads the file again every few seconds. The preview keeps the
    // wrapped lines and the shown text that it prepared for the current blocks.
    // Blocks built from the same rows are equal, so the current blocks stay.
    this.blocks = same && blocks && this.blocks ? this.blocks : blocks;
    if (same) return;
    this.rows = rows;
    this.anchor = null;
    this.head = null;
    this.anchorBlock = null;
    this.headBlock = null;
    this.hoveredBlock = null;
    this.mdSelection = null;
    this.dragging = false;
    if (this.start >= rows.length) this.start = 0;
  }

  // ---------------------------------------------------------------- selection and comments

  focus(target) {
    target.focus();
  }

  copyQuote(quote, cx) {
    if (!quote?.length) return;
    cx.write_to_clipboard(quote.join("\n"));
    this.copied = true;
    this.copiedTimer?.cancel();
    this.copiedTimer = cx.timer.after(1500, (cx) => {
      this.copied = false;
      cx.notify();
    });
    cx.notify();
  }

  press(i, e, cx) {
    cx.stop_propagation();
    try {
      globalThis.window?.getSelection?.()?.removeAllRanges?.();
    } catch {}
    const hadInline =
      Boolean(this.pick) &&
      !this.editing &&
      !this.replying &&
      this.anchor !== null &&
      this.head !== null;
    this.dragPrevHi = hadInline ? Math.max(this.anchor, this.head) : null;
    if (e.modifiers?.shift && this.anchor !== null) {
      this.head = i;
    } else {
      this.anchor = i;
      this.head = i;
    }
    this.dragging = true;
    this.dragMoved = false;
    this.select();
    cx.notify();
  }

  drag(i, cx) {
    if (!this.dragging || this.head === i) return;
    this.dragMoved = true;
    this.dragPrevHi = null;
    this.head = i;
    this.select();
    cx.notify();
  }

  pressBlock(i, e, cx) {
    cx.stop_propagation();
    if (!(e.modifiers?.shift && this.anchorBlock !== null)) {
      this.anchorBlock = i;
    }
    this.spanBlocks(i);
    this.dragging = true;
    this.select();
    cx.notify();
  }

  dragBlock(i, cx) {
    if (!this.dragging || this.anchorBlock === null || this.headBlock === i) {
      return;
    }
    this.spanBlocks(i);
    this.select();
    cx.notify();
  }

  hoverBlock(i, over, cx) {
    const next = nextHoveredBlock(this.hoveredBlock, i, over);
    if (next === this.hoveredBlock) return;
    this.hoveredBlock = next;
    cx.notify();
  }

  spanBlocks(i) {
    const list = this.viewBlocks ?? this.blocks;
    const a = list?.[this.anchorBlock];
    const b = list?.[i];
    if (!a || !b) return;
    this.headBlock = i;
    this.anchor = Math.min(a.from, b.from) - 1;
    this.head = Math.max(a.to, b.to) - 1;
  }

  release(cx) {
    if (!this.dragging) return;
    this.dragging = false;
    this.dragMoved = false;
    this.dragPrevHi = null;
    if (this.pick) {
      this.revealDraft = true;
      this.focus(this.draft);
    }
    cx.notify();
  }

  select() {
    const pick = this.open
      ? selection(this.rows, this.anchor, this.head, this.open.path)
      : null;
    if (!pick) return;
    if (this.editing || this.replying) {
      this.editing = null;
      this.replying = null;
      this.draft.set_value("");
      this.hasText = false;
    }
    const commitMeta = this.open.commit
      ? {
          commit: this.open.commit,
          commitShort:
            this.open.commitShort || String(this.open.commit).slice(0, 7),
        }
      : {};
    this.pick = { ...pick, view: this.open.view, ...commitMeta };
    this.copied = false;
    this.status = null;
  }

  cancel() {
    this.pick = null;
    this.editing = null;
    this.replying = null;
    this.anchor = null;
    this.head = null;
    this.anchorBlock = null;
    this.headBlock = null;
    this.hoveredBlock = null;
    this.mdSelection = null;
    this.dragging = false;
    this.dragMoved = false;
    this.dragPrevHi = null;
    this.copied = false;
    this.draft.set_value("");
    this.hasText = false;
  }

  save(cx) {
    const text = this.draft.value().trim();
    if (!text || !this.ctx) return;
    if (this.editing) {
      const c = this.comments().find((c) => c.id === this.editing);
      if (c) c.text = text;
    } else if (this.replying) {
      const c = this.comments().find((c) => c.id === this.replying);
      if (c) {
        c.reply = text;
        c.state = "open";
        delete c.resolvedAt;
      }
    } else if (this.pick) {
      const entry = this.entry();
      entry.seq += 1;
      entry.comments.push({ id: `c${entry.seq}`, ...this.pick, text });
    } else {
      return;
    }
    this.persist();
    this.cancel();
    this.focus(this.handle);
    cx.notify();
  }

  edit(c, cx) {
    this.pick = null;
    this.anchor = null;
    this.head = null;
    this.editing = c.id;
    this.replying = null;
    this.unfolded.add(c.id);
    this.status = null;
    this.copied = false;
    this.draft.set_value(c.text);
    this.hasText = true;
    this.reveal = c.id;
    this.focus(this.draft);
    cx.notify();
  }

  reply(c, cx) {
    this.pick = null;
    this.anchor = null;
    this.head = null;
    this.editing = null;
    this.replying = c.id;
    this.unfolded.add(c.id);
    this.status = null;
    this.copied = false;
    this.draft.set_value(c.reply ?? "");
    this.hasText = Boolean(c.reply);
    this.reveal = c.id;
    this.focus(this.draft);
    cx.notify();
  }

  discardReply(c, cx) {
    delete c.reply;
    this.persist();
    if (this.replying === c.id) this.cancel();
    cx.notify();
  }

  resolve(c, cx) {
    c.state = "resolved";
    c.resolvedAt = Date.now();
    delete c.reply;
    delete c.resend;
    this.persist();
    if (this.replying === c.id) this.cancel();
    cx.notify();
  }

  reopen(c, cx) {
    c.state = "open";
    c.resend = true;
    delete c.resolvedAt;
    this.persist();
    this.reply(c, cx);
  }

  remove(c, cx) {
    const set = this.mine();
    if (!set) return;
    set.comments = set.comments.filter((x) => x !== c);
    this.persist();
    this.forget(set, [c.id]);
    this.confirmDeleteAll = null;
    if (this.editing === c.id || this.replying === c.id) this.cancel();
    cx.notify();
  }

  removeResolved(cx, path = null, commit = undefined) {
    const set = this.mine();
    if (!set) return;
    const drop = (c) =>
      stateOf(c) === "resolved" &&
      (!path ||
        (c.path === path &&
          (commit === undefined || (c.commit ?? null) === (commit ?? null))));
    const gone = set.comments.filter(drop).map((c) => c.id);
    if (!gone.length) return;
    set.comments = set.comments.filter((c) => !drop(c));
    this.persist();
    this.forget(set, gone);
    this.confirmDeleteAll = null;
    if (gone.includes(this.editing) || gone.includes(this.replying)) {
      this.cancel();
    }
    cx.notify();
  }

  removeAll(cx, path = null, commit = undefined) {
    const set = this.mine();
    if (!set) return;
    const drop = (c) =>
      !path ||
      (c.path === path &&
        (commit === undefined || (c.commit ?? null) === (commit ?? null)));
    const gone = set.comments.filter(drop).map((c) => c.id);
    if (!gone.length) return;
    set.comments = set.comments.filter((c) => !drop(c));
    this.persist();
    this.forget(set, gone);
    this.confirmDeleteAll = null;
    if (gone.includes(this.editing) || gone.includes(this.replying)) {
      this.cancel();
    }
    cx.notify();
  }

  // ---------------------------------------------------------------- sending and committing

  target() {
    return reviewer();
  }

  send(cx) {
    const { agent } = this.target();
    const root = this.root;
    if (!agent || !root || this.sending) return;
    this.keepNote();
    const entry = this.mine();
    const items = unsent(entry?.comments ?? []);
    if (!items.length) return;
    const name = agentName(agent);
    const dir = replyFolder(root, entry.key);
    const on = this.on;
    const git = this.repo ? "git" : "plain";
    if (agent.status === "blocked") {
      this.status = {
        bad: true,
        text:
          `Not sent: ${name} is waiting for your answer. ` +
          "Answer it, then submit again. Your comments are kept.",
      };
      cx.notify();
      return;
    }
    this.sending = true;
    this.status = null;
    cx.spawn(async (cx) => {
      let sent = false;
      try {
        this.replySeq += 1;
        const filesToClear = items
          .filter((c) => stateOf(c) === "draft")
          .map((c) => `${c.id}.md`);
        const herdrDir = `${root.replace(/\/+$/, "")}/.herdr`;
        const ready = await exec(
          "sh",
          ["-c", PREPARE, "review", dir, git, herdrDir, ...filesToClear],
          { on },
        ).then(
          (r) => r.code === 0,
          () => false,
        );
        const prompt = formatReview({
          root,
          note: entry.note,
          comments: items,
          replies: ready ? dir : null,
        });
        const args = ["send", agent.address, prompt];
        const r = await exec("hc", args, { timeout: SEND_TIMEOUT }).catch((e) => {
          if (/cannot start|not found/i.test(String(e))) return hc(args);
          throw e;
        });
        if (r.code !== 0) {
          throw new Error((r.stderr || r.stdout || "hc send failed").trim());
        }
        this.replySeq += 1;
        markSent(items, Date.now());
        sent = true;
        entry.note = "";
        this.persist();
        if (this.mine() === entry) {
          this.note.set_value("");
          if (this.editing || this.replying) this.cancel();
        }
        const workingNote =
          agent.status === "working" ? " It was working when they arrived." : "";
        const replyNote = ready
          ? ""
          : " Replies were not asked for: the reply folder could not be made.";
        const countLabel = items.length === 1 ? "comment" : "comments";
        this.status = {
          text: `Sent ${items.length} ${countLabel} to ${name}.${workingNote}${replyNote}`,
        };
      } catch (e) {
        this.status = {
          bad: true,
          text:
            `Could not confirm the review was sent: ${String(e).slice(0, 300)}. ` +
            "Look at the agent before submitting again. Your comments are kept.",
        };
      } finally {
        this.sending = false;
        if (sent) this.checkReplies(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  commit(cx) {
    const message = this.commitMsg.value().trim();
    const root = this.root;
    const on = this.on;
    const ctx = this.ctx;
    if (
      !message ||
      !root ||
      !this.repo ||
      !this.files.length ||
      this.committing ||
      this.loading
    ) {
      return;
    }
    this.committing = true;
    this.commitError = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [
          ["add", "-A"],
          ["commit", "-m", message],
        ]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.ctx === ctx) {
          this.commitMsg.set_value("");
          this.hasCommitMsg = false;
          if (this.open?.view === "changes") this.shut();
        }
      } catch (e) {
        if (this.ctx === ctx) {
          this.commitError = `Commit failed: ${String(e?.message ?? e)}`;
        }
      } finally {
        this.committing = false;
        this.refresh(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  // ---------------------------------------------------------------- drawing

  renderFileChangeRow(
    f,
    t,
    badge,
    { idPrefix, active, onClick, viewed = false, onToggleViewed = null },
  ) {
    const parts = f.path.split("/");
    const name = parts.pop();
    const statusColor =
      f.status === "A"
        ? t.ansi2
        : f.status === "D" || f.status === "U"
          ? t.ansi1
          : t.blocked;
    return h_flex()
      .id(`${idPrefix}-${f.path}`)
      .h(28)
      .flex_none()
      .px(8)
      .gap(8)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .when(active, (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx))
      .child(
        div()
          .w(14)
          .flex_none()
          .text_size(11)
          .text_color(statusColor)
          .when(viewed, (e) => e.opacity(0.6))
          .child(f.status),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .when(viewed, (e) => e.opacity(0.6))
          .child(
            div()
              .text_color(t.dim)
              .truncate()
              .child(parts.length ? parts.join("/") + "/" : ""),
          )
          .child(div().max_w(260).min_w(0).truncate().child(name)),
      )
      .when(f.add > 0, (e) =>
        e.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(t.ansi2)
            .when(viewed, (el) => el.opacity(0.6))
            .child(`+${f.add}`),
        ),
      )
      .when(f.del > 0, (e) =>
        e.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(t.ansi1)
            .when(viewed, (el) => el.opacity(0.6))
            .child(`−${f.del}`),
        ),
      )
      .when(Boolean(badge?.has(f.path)), (e) => e.child(badge.draw(f.path)))
      .when(Boolean(onToggleViewed), (e) =>
        e.child(
          div()
            .id(`viewed-${idPrefix}-${f.path}`)
            .w(16)
            .h(16)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(4)
            .border_1()
            .border_color(viewed ? t.ansi2 : t.border)
            .when(viewed, (el) => el.bg(t.ansi2 + "24"))
            .text_size(10.5)
            .text_color(viewed ? t.ansi2 : t.dim)
            .hover((s) =>
              s
                .border_color(viewed ? t.ansi2 : t.muted)
                .text_color(viewed ? t.ansi2 : t.foreground),
            )
            .cursor_pointer()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onToggleViewed(cx);
            })
            .child(viewed ? "✓" : ""),
        ),
      );
  }

  changeRows(t, badge, mono) {
    if (this.selectedCommit) {
      const c = this.selectedCommit;
      const out = [];
      const bodyLines = c.body ? c.body.split("\n") : [];
      out.push(
        v_flex()
          .id(`commit-card-${c.short}`)
          .flex_none()
          .mx(4)
          .mt(4)
          .mb(8)
          .p(10)
          .gap(6)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .child(
            div()
              .w_full()
              .font_semibold()
              .text_size(12.5)
              .text_color(t.foreground)
              .child(c.subject || "(no subject)"),
          )
          .when(bodyLines.length > 0, (e) =>
            e.child(
              v_flex()
                .w_full()
                .gap(2)
                .text_size(11.5)
                .text_color(t.muted)
                .children(
                  bodyLines.slice(0, 12).map((line) => div().w_full().child(line || " ")),
                ),
            ),
          )
          .child(
            h_flex()
              .w_full()
              .gap(8)
              .items_center()
              .text_size(11)
              .text_color(t.dim)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .child(`${c.author}${c.when ? ` · ${c.when}` : ""}`),
              )
              .child(
                div()
                  .id("commit-copy-hash")
                  .px(6)
                  .py(1)
                  .flex_none()
                  .rounded(4)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.raised)
                  .font_family(mono)
                  .text_size(10.5)
                  .cursor_pointer()
                  .text_color(this.copiedHash ? t.ansi2 : t.muted)
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => this.copyCommitHash(c.hash, cx))
                  .child(this.copiedHash ? "Copied" : c.short),
              ),
          ),
      );
      if (c.loading) {
        out.push(
          div()
            .flex_none()
            .px(10)
            .py(8)
            .text_size(12)
            .text_color(t.dim)
            .child("Loading commit…"),
        );
      } else if (c.error) {
        out.push(
          div()
            .flex_none()
            .px(10)
            .py(8)
            .text_size(12)
            .text_color(t.ansi1)
            .child(c.error),
        );
      } else if (!c.files.length) {
        out.push(
          div()
            .flex_none()
            .px(10)
            .py(8)
            .text_size(12)
            .text_color(t.dim)
            .child("No file changes in this commit"),
        );
      } else {
        const viewedMap = this.viewedMap();
        const commitBadge = badge?.forCommit ? badge.forCommit(c.hash) : null;
        for (const f of c.files) {
          out.push(
            this.renderFileChangeRow(f, t, commitBadge, {
              idPrefix: `commit-file-${c.short}`,
              active:
                this.open?.commit === c.hash && this.open?.path === f.path,
              onClick: (cx) => this.openCommitFile(f, cx),
              viewed: isFileViewed(viewedMap, f, c.hash),
              onToggleViewed: (cx) => this.toggleChangeViewed(f, c.hash, cx),
            }),
          );
        }
      }
      return out;
    }

    const out = [];
    if (!this.repo) return out;
    if (this.loading && !this.files.length && !this.commits.length) return out;

    const workAdd = this.files.reduce((n, f) => n + f.add, 0);
    const workDel = this.files.reduce((n, f) => n + f.del, 0);
    const viewedMap = this.viewedMap();
    const workViewed = countViewedFiles(this.files, viewedMap, null);
    const allWorkViewed =
      workViewed.total > 0 && workViewed.viewed === workViewed.total;

    // Section 1: Working tree changes
    out.push(
      h_flex()
        .id("changes-working-toggle")
        .h(26)
        .flex_none()
        .px(8)
        .mt(2)
        .gap(6)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.workingOpen = !this.workingOpen;
          cx.notify();
        })
        .child(
          div()
            .w(12)
            .flex_none()
            .text_size(10.5)
            .text_color(t.dim)
            .child(this.workingOpen ? "▾" : "▸"),
        )
        .child(
          div()
            .flex_none()
            .font_medium()
            .text_size(11)
            .text_color(t.muted)
            .child("Working changes"),
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .text_size(11)
            .text_color(allWorkViewed ? t.ansi2 : t.dim)
            .child(
              !this.files.length
                ? "clean"
                : workViewed.viewed > 0
                  ? `${allWorkViewed ? "✓ " : ""}${workViewed.viewed}/${workViewed.total} viewed`
                  : `${this.files.length}`,
            ),
        )
        .when(workAdd > 0, (e) =>
          e.child(
            div().flex_none().text_size(11).text_color(t.ansi2).child(`+${workAdd}`),
          ),
        )
        .when(workDel > 0, (e) =>
          e.child(
            div().flex_none().text_size(11).text_color(t.ansi1).child(`−${workDel}`),
          ),
        ),
    );

    if (this.workingOpen) {
      if (!this.files.length) {
        out.push(
          div()
            .flex_none()
            .px(26)
            .py(5)
            .text_size(11.5)
            .text_color(t.dim)
            .child("No uncommitted changes"),
        );
      } else {
        for (const f of this.files) {
          out.push(
            this.renderFileChangeRow(f, t, badge, {
              idPrefix: "change",
              active: !this.open?.commit && this.open?.path === f.path,
              onClick: (cx) => this.toggleFile(f.path, "changes", cx),
              viewed: isFileViewed(viewedMap, f, null),
              onToggleViewed: (cx) => this.toggleChangeViewed(f, null, cx),
            }),
          );
        }
      }
    }

    // Section 2: Recent commits
    if (this.commits.length > 0) {
      out.push(
        h_flex()
          .h(26)
          .flex_none()
          .px(8)
          .mt(10)
          .gap(6)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .pt(6)
          .child(
            div()
              .flex_1()
              .font_medium()
              .text_size(11)
              .text_color(t.muted)
              .child("Recent commits"),
          )
          .child(
            div()
              .flex_none()
              .text_size(10.5)
              .text_color(t.dim)
              .child(`${this.commits.length}${this.hasMoreCommits ? "+" : ""}`),
          ),
      );
      for (const c of this.commits) {
        out.push(
          h_flex()
            .id(`commit-${c.hash}`)
            .h(28)
            .flex_none()
            .px(8)
            .gap(8)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.openCommit(c, cx))
            .child(
              div()
                .flex_none()
                .font_family(mono)
                .text_size(11)
                .text_color(c.isHead ? t.accent : t.dim)
                .child(c.short),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12)
                .text_color(t.foreground)
                .child(c.subject || "(no subject)"),
            )
            .when(Boolean(c.label), (e) =>
              e.child(
                div()
                  .flex_none()
                  .max_w(84)
                  .truncate()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.raised)
                  .text_size(10)
                  .text_color(c.isHead ? t.accent : t.muted)
                  .child(c.label),
              ),
            )
            .when(Boolean(badge?.hasCommit?.(c.hash)), (e) =>
              e.child(badge.drawCommit(c.hash)),
            )
            .child(
              div()
                .flex_none()
                .text_size(10.5)
                .text_color(t.dim)
                .child(c.shortWhen),
            ),
        );
      }
      if (this.hasMoreCommits) {
        out.push(
          div()
            .id("commits-load-more")
            .h(28)
            .flex_none()
            .px(8)
            .mt(2)
            .flex()
            .items_center()
            .justify_center()
            .rounded(7)
            .cursor_pointer()
            .text_size(11.5)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.loadMoreCommits(cx))
            .child("Show more commits"),
        );
      }
    }

    return out;
  }

  treeRows(prefix, depth, out, t, badge, marks) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const item of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      const open = this.folders.has(path);
      const mark = marks.get(path);
      const markColor =
        mark === "A"
          ? t.ansi2
          : mark === "D" || mark === "U"
            ? t.ansi1
            : t.blocked;
      out.push(
        h_flex()
          .id(`file-${path}`)
          .h(28)
          .flex_none()
          .pl(8 + depth * 18)
          .pr(8)
          .gap(7)
          .items_center()
          .rounded(7)
          .cursor_pointer()
          .when(!item.dir && this.open?.path === path, (e) => e.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) =>
            item.dir
              ? this.toggleFolder(path, cx)
              : this.toggleFile(path, "files", cx),
          )
          .child(
            item.dir
              ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`)
                  .size(12)
                  .flex_none()
                  .text_color(t.dim)
              : div().w(12).flex_none(),
          )
          .child(
            svg(`mods/files/${item.dir ? "folder" : "file"}.svg`)
              .size(14)
              .flex_none()
              .text_color(t.muted),
          )
          .child(div().flex_1().min_w(0).truncate().child(item.name))
          .when(Boolean(mark), (e) =>
            e.child(
              div().flex_none().text_size(11).text_color(markColor).child(mark),
            ),
          )
          .when(!item.dir && badge.has(path), (e) => e.child(badge.draw(path))),
      );
      if (item.dir && open) this.treeRows(path, depth + 1, out, t, badge, marks);
    }
    return out;
  }

  tag(c, t) {
    const state = stateOf(c);
    const waiting = state === "draft" || Boolean(c.reply) || Boolean(c.resend);
    const label =
      state === "draft"
        ? "not sent"
        : state === "resolved"
          ? "resolved"
          : c.reply
            ? "follow-up not sent"
            : c.resend
              ? "reopened, not sent"
              : "sent";
    const color =
      state === "resolved" ? t.ansi2 : waiting ? t.accent : t.dim;
    return div().flex_none().text_size(10.5).text_color(color).child(label);
  }

  commentListRow(c, t, { idPrefix, location, onClick }) {
    const last = c.thread?.length ? c.thread[c.thread.length - 1] : null;
    const said = c.reply
      ? `You: ${c.reply}`
      : last
        ? `${last.by === "agent" ? "Agent" : "You"}: ${last.text}`
        : c.text;
    return v_flex()
      .id(`${idPrefix}-${c.id}`)
      .h(44)
      .flex_none()
      .px(8)
      .justify_center()
      .rounded(7)
      .cursor_pointer()
      .when(this.editing === c.id || this.replying === c.id, (e) =>
        e.bg(t.selected),
      )
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .text_size(11)
          .text_color(t.dim)
          .child(div().flex_none().child(c.id))
          .child(div().flex_1().min_w(0).truncate().child(location))
          .child(this.tag(c, t)),
      )
      .child(
        div()
          .w_full()
          .truncate()
          .when(stateOf(c) === "resolved", (e) => e.text_color(t.dim))
          .child(said.split("\n")[0]),
      );
  }

  commentActionsRow(t, scope, totalCount, resolvedCount, path = null, commit = undefined) {
    const confirming = this.confirmDeleteAll === scope;
    const prefix = path ? "file" : "tab";
    return h_flex()
      .id(`${prefix}-comment-actions`)
      .h(40)
      .flex_none()
      .px(8)
      .gap(12)
      .items_center()
      .text_size(11.5)
      .when(resolvedCount > 0, (e) =>
        e.child(
          div()
            .id(`${prefix}-delete-resolved`)
            .flex_none()
            .text_color(t.muted)
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.removeResolved(cx, path, commit))
            .child(`Delete ${resolvedCount} resolved`),
        ),
      )
      .when(!confirming, (e) =>
        e.child(
          div()
            .id(`${prefix}-delete-all`)
            .flex_none()
            .text_color(t.muted)
            .cursor_pointer()
            .hover((s) => s.text_color(t.ansi1))
            .on_click((_e, cx) => {
              this.confirmDeleteAll = scope;
              cx.notify();
            })
            .child("Delete all"),
        ),
      )
      .when(confirming, (e) =>
        e
          .child(
            div()
              .id(`${prefix}-delete-all-confirm`)
              .flex_none()
              .text_color(t.ansi1)
              .cursor_pointer()
              .on_click((_e, cx) => this.removeAll(cx, path, commit))
              .child(`Confirm delete all (${totalCount})`),
          )
          .child(
            div()
              .id(`${prefix}-delete-all-cancel`)
              .flex_none()
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                this.confirmDeleteAll = null;
                cx.notify();
              })
              .child("Cancel"),
          ),
      );
  }

  fileCommentRows(t, fileComments) {
    const { ordered, resolved } = partitionComments(fileComments);
    const rows = ordered.map((c) =>
      this.commentListRow(c, t, {
        idPrefix: "fcr",
        location: `Line ${lines(c)}`,
        onClick: (cx) => this.jumpToFileComment(c, cx),
      }),
    );
    if (ordered.length) {
      rows.push(
        this.commentActionsRow(
          t,
          `file:${this.open.commit ?? ""}:${this.open.path}`,
          ordered.length,
          resolved.length,
          this.open.path,
          this.open.commit ?? null,
        ),
      );
    }
    return rows;
  }

  commentRows(t, comments) {
    const { ordered, resolved } = partitionComments(comments);
    const rows = ordered.map((c) =>
      this.commentListRow(c, t, {
        idPrefix: "cr",
        location: where(c),
        onClick: (cx) => this.openFromComment(c, cx),
      }),
    );
    if (ordered.length) {
      rows.push(
        this.commentActionsRow(t, "tab", ordered.length, resolved.length),
      );
    }
    const link = (id, label, action) =>
      div()
        .id(id)
        .flex_none()
        .cursor_pointer()
        .text_color(t.muted)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => action(cx))
        .child(label);
    const days = (ms) => {
      const n = Math.floor((Date.now() - ms) / DAY);
      return n < 1 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
    };
    const closedSets = this.sets.filter(
      (s) =>
        s.closedAt &&
        s.root === this.root &&
        (s.on ?? null) === (this.on ?? null) &&
        s.comments.length,
    );
    for (const set of closedSets) {
      const first = sortComments(set.comments)[0];
      const fromLabel =
        set.named && set.name ? `closed tab "${set.name}"` : "a closed tab";
      const countLabel =
        set.comments.length === 1 ? "comment" : "comments";
      rows.push(
        v_flex()
          .id(`closed-${set.key}`)
          .h(44)
          .flex_none()
          .px(8)
          .justify_center()
          .rounded(7)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .text_size(11)
              .text_color(t.dim)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .child(
                    `From ${fromLabel} · ${set.comments.length} ${countLabel} · ` +
                      `closed ${days(set.closedAt)}`,
                  ),
              )
              .child(
                link(`attach-${set.key}`, "Attach to this tab", (cx) =>
                  this.adopt(set, cx),
                ),
              )
              .child(
                link(`drop-${set.key}`, "Delete", (cx) => this.dropSet(set, cx)),
              ),
          )
          .child(
            div()
              .w_full()
              .truncate()
              .text_color(t.dim)
              .child(`${where(first)}: ${first.text.split("\n")[0]}`),
          ),
      );
    }
    return rows;
  }

  inlineComposerCard(writing, t, { width = null, centered = false, embedded = false } = {}) {
    const stop = (_e, cx) => cx.stop_propagation();
    const isEdit = Boolean(this.editing);
    const isReply = Boolean(this.replying);
    const heading = isEdit
      ? `Edit ${writing.id}`
      : isReply
        ? `Reply to ${writing.id}`
        : `Comment on ${lines(writing)}`;
    const saveLabel = isEdit
      ? "Save"
      : isReply
        ? "Reply"
        : "Add comment";
    const hint = isReply
      ? "⌘↵ saves · sent with next review"
      : "⌘↵ adds comment · Esc cancels";
    const rawExcerpt =
      !isEdit && !isReply && writing?.excerpt
        ? String(writing.excerpt).replace(/\s+/g, " ").trim()
        : "";
    const excerpt =
      rawExcerpt.length > 72 ? `${rawExcerpt.slice(0, 71)}…` : rawExcerpt;

    const btn = (id, label, enabled, primary, action) =>
      div()
        .id(id)
        .h(26)
        .px(10)
        .flex_none()
        .flex()
        .items_center()
        .rounded(6)
        .text_size(11.5)
        .font_medium()
        .when(primary, (e) =>
          e
            .bg(enabled ? t.solid : t.raised)
            .text_color(enabled ? t.solid_foreground : t.dim),
        )
        .when(!primary, (e) =>
          e
            .border_1()
            .border_color(t.border)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground)),
        )
        .when(enabled, (e) => e.cursor_pointer())
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          if (enabled) action(cx);
        })
        .child(label);

    const inner = v_flex()
      .id(embedded ? `inline-composer-${writing.id}` : "inline-composer")
      .w_full()
      .gap(7)
      .on_mouse_down("left", stop)
      .when(!embedded, (e) =>
        e.child(
          h_flex()
            .gap(8)
            .items_center()
            .text_size(11)
            .text_color(t.muted)
            .child(div().flex_none().font_medium().text_color(t.foreground).child(heading))
            .when(Boolean(excerpt), (el) =>
              el.child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_color(t.dim)
                  .child(`“${excerpt}”`),
              ),
            )
            .when(!excerpt, (el) => el.child(div().flex_1())),
        ),
      )
      .child(
        div()
          .id("draft")
          .w_full()
          .p(8)
          .rounded(7)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .cursor_text()
          .on_mouse_down("left", stop)
          .child(
            Textarea.new(this.draft)
              .w_full()
              .h(76)
              .text_size(12)
              .text_color(t.foreground),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(hint))
          .child(
            btn("draft-cancel", "Cancel", true, false, (cx) => {
              this.cancel();
              cx.notify();
            }),
          )
          .child(
            btn("draft-save", saveLabel, this.hasText, true, (cx) =>
              this.save(cx),
            ),
          ),
      );

    if (embedded) {
      return v_flex()
        .w_full()
        .pt(7)
        .mt(2)
        .border_t(1)
        .border_color(t.border)
        .child(inner);
    }

    return v_flex()
      .flex_none()
      .when(centered, (e) => e.w_full())
      .when(!centered && width != null, (e) => e.w(width).ml(58))
      .my(6)
      .p(10)
      .rounded(8)
      .border_1()
      .border_color(t.accent)
      .bg(t.surface ?? t.raised)
      .child(inner);
  }

  commentBox(c, t, width, flag) {
    const state = stateOf(c);
    const resolved = state === "resolved";
    const isEditing = this.editing === c.id;
    const isReplying = this.replying === c.id;
    const folded = resolved && !isEditing && !isReplying && !this.unfolded.has(c.id);
    const note = flag ?? (outdated(c, this.rows) ? "these lines have changed" : null);
    const link = (id, label, action) =>
      div()
        .id(id)
        .flex_none()
        .cursor_pointer()
        .text_color(t.muted)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => action(cx))
        .child(label);
    const body = (text, color) =>
      text
        .split("\n")
        .map((line) => div().w_full().text_color(color).child(line || " "));
    const said = (who, text, color, extra) =>
      v_flex()
        .w_full()
        .gap(2)
        .pt(5)
        .border_t(1)
        .border_color(t.border)
        .child(
          h_flex()
            .gap(8)
            .text_size(10.5)
            .text_color(t.dim)
            .child(div().flex_1().child(who))
            .when(Boolean(extra), (e) => e.child(extra)),
        )
        .children(body(text, color));
    const last = c.thread?.length ? c.thread[c.thread.length - 1] : null;
    const summary = (
      last ? `${last.by === "agent" ? "Agent" : "You"}: ${last.text}` : c.text
    ).split("\n")[0];
    const activeBorder = isEditing || isReplying ? t.accent : t.border;
    if (isEditing || isReplying) this.inlineDraftRendered = true;

    if (folded) {
      return h_flex()
        .id(`c-${c.id}`)
        .flex_none()
        .when(Boolean(this.blocks), (e) => e.w_full())
        .when(!this.blocks, (e) => e.w(width).ml(58))
        .h(28)
        .my(3)
        .px(9)
        .gap(7)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(t.border)
        .bg(t.surface ?? t.raised)
        .text_size(11)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.unfolded.add(c.id);
          cx.notify();
        })
        .child(div().flex_none().text_color(t.ansi2).child("✓"))
        .child(
          div()
            .flex_none()
            .text_color(t.dim)
            .child(`Resolved · ${c.id} · ${lines(c)}`),
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_color(t.muted)
            .child(summary),
        )
        .child(
          div()
            .id(`fold-${c.id}`)
            .flex_none()
            .text_color(t.dim)
            .hover((s) => s.text_color(t.foreground))
            .child("Show"),
        )
        .child(
          div()
            .id(`reopen-${c.id}`)
            .flex_none()
            .cursor_pointer()
            .text_color(t.muted)
            .hover((s) => s.text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.reopen(c, cx);
            })
            .child("Reopen"),
        );
    }

    return v_flex()
      .id(`c-${c.id}`)
      .flex_none()
      .when(Boolean(this.blocks), (e) => e.w_full())
      .when(!this.blocks, (e) => e.w(width).ml(58))
      .my(4)
      .p(8)
      .gap(4)
      .rounded(7)
      .border_1()
      .border_color(activeBorder)
      .bg(t.raised)
      .text_size(12)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .text_size(11)
          .text_color(t.dim)
          .child(div().flex_none().child(`${c.id} · ${lines(c)}`))
          .child(this.tag(c, t))
          .child(
            div().flex_1().min_w(0).truncate().text_color(t.blocked).child(note ?? ""),
          )
          .when(state === "draft", (e) =>
            e.child(link(`edit-${c.id}`, "Edit", (cx) => this.edit(c, cx))),
          )
          .when(state === "open", (e) =>
            e
              .child(link(`reply-${c.id}`, "Reply", (cx) => this.reply(c, cx)))
              .child(
                link(`resolve-${c.id}`, "Resolve", (cx) => this.resolve(c, cx)),
              ),
          )
          .when(resolved, (e) =>
            e
              .child(
                link(`fold-${c.id}`, folded ? "Show" : "Hide", (cx) => {
                  if (folded) this.unfolded.add(c.id);
                  else this.unfolded.delete(c.id);
                  cx.notify();
                }),
              )
              .child(link(`reopen-${c.id}`, "Reopen", (cx) => this.reopen(c, cx))),
          )
          .child(link(`delete-${c.id}`, "Delete", (cx) => this.remove(c, cx))),
      )
      .when(folded, (e) =>
        e.child(div().w_full().truncate().text_color(t.dim).child(summary)),
      )
      .when(!folded, (e) =>
        e
          .when(!isEditing, (el) => el.children(body(c.text, t.foreground)))
          .when(isEditing, (el) =>
            el.child(this.inlineComposerCard(c, t, { embedded: true })),
          )
          .children(
            (c.thread ?? []).map((m) =>
              said(m.by === "agent" ? "Agent" : "You", m.text, t.foreground),
            ),
          )
          .when(Boolean(c.reply) && !isReplying, (el) =>
            el.child(
              said(
                "You · not sent",
                c.reply ?? "",
                t.muted,
                link(`discard-${c.id}`, "Discard", (cx) => this.discardReply(c, cx)),
              ),
            ),
          )
          .when(isReplying, (el) =>
            el.child(this.inlineComposerCard(c, t, { embedded: true })),
          ),
      );
  }

  openLink(url, cx) {
    if (this.pick && !this.hasText) {
      this.cancel();
      cx.notify();
    }
    if (/^(?:https?:\/\/[^/\s]|mailto:\S)/i.test(url)) {
      try {
        cx.open_url(url);
      } catch {
        // GPUI rejects malformed or unsupported schemes (`gpui-kit.d.ts`).
      }
      return;
    }
    if (!this.open || !this.root) return;
    const target = resolveLink(url, fullFilePath(this.root, this.open.path), this.root);
    if (!target) return;

    if (target.path === this.open.path && this.open.view === "files") {
      if (target.lines) {
        this.selectEditorLines(target.lines);
        this.jump = target.lines;
        cx.notify();
      }
      return;
    }

    if (this.history.length >= 50) this.history.shift();
    this.history.push({
      path: this.open.path,
      view: this.open.view,
      fileMode: this.fileMode,
      start: this.start,
    });
    this.show(target.path, "files", cx, {
      lines: target.lines,
      keepHistory: true,
    });
  }

  onMarkdownSelection(seg, sel, cx) {
    if (!sel || !sel.text?.trim()) {
      if (this.mdSelection?.segId === seg.id) {
        this.mdSelection = null;
        cx.notify();
      }
      return;
    }
    const text = sel.text.trim();
    const { from, to } = sel.range
      ? segmentOffsetToLines(seg, sel.range.start, sel.range.end)
      : { from: seg.from, to: seg.to };
    const sourceExcerpt =
      sel.range && sel.range.end > sel.range.start
        ? seg.text.slice(sel.range.start, sel.range.end)
        : text;
    this.mdSelection = {
      segId: seg.id,
      text,
      excerpt: sourceExcerpt,
      from,
      to,
      start: sel.range?.start ?? null,
      end: sel.range?.end ?? null,
      localPosition: sel.local_position ?? null,
    };
    cx.notify();
  }

  commentOnRange(from, to, excerptText, cx) {
    if (!this.open || !this.rows.length) return;
    const clampedFrom = Math.max(1, Math.min(this.rows.length, from));
    const clampedTo = Math.max(clampedFrom, Math.min(this.rows.length, to));
    this.anchor = clampedFrom - 1;
    this.head = clampedTo - 1;
    this.select();
    // Keep `this.pick.quote` as the exact raw source lines so `outdated()`
    // accurately detects file edits; store the highlighted passage separately
    // in `excerpt` for inline `.highlight_range()` precision.
    if (this.pick && excerptText && String(excerptText).trim()) {
      this.pick = { ...this.pick, excerpt: String(excerptText).trim() };
    }
    this.mdSelection = null;
    if (this.pick) {
      this.revealDraft = true;
      this.focus(this.draft);
    }
    cx.notify();
  }

  startSelectionComment(cx) {
    if (!this.mdSelection) return;
    const { from, to, excerpt, text } = this.mdSelection;
    try {
      globalThis.window?.getSelection?.()?.removeAllRanges?.();
    } catch {}
    this.commentOnRange(from, to, excerpt || text, cx);
  }

  openReader() {
    if (!this.open || !this.root) return;
    openOverlay({
      mod: "review-panel",
      kind: "dialog",
      width: 0.88,
      height: 0.9,
      props: {
        role: "viewer",
        file: fullFilePath(this.root, this.open.path),
        on: this.on,
      },
    });
  }

  openExpanded() {
    if (!this.open) return;
    this.saveViews();
    openOverlay({
      mod: "review-panel",
      kind: "dialog",
      key: "review-panel-expanded",
      width: 0.94,
      height: 0.88,
      props: {
        bare: true,
        expanded: true,
        initialOpen: { ...this.open },
        initialMode: this.mode,
        initialRaw: this.raw,
        initialFileMode: this.fileMode,
        initialDiffLayout: this.diffLayout,
        initialCommit: this.selectedCommit ? { ...this.selectedCommit } : null,
      },
    });
  }

  // The markdown text that a block shows, with the key of its text view. Every
  // render draws all blocks on the page, and hovering a block renders again.
  // A block does not change after it is built, so its text is prepared once.
  shownText(block) {
    let shown = this.shownTexts.get(block);
    if (!shown) {
      const text = bareFences(block.shown ?? block.text);
      shown = { text, key: textKey(text) };
      this.shownTexts.set(block, shown);
    }
    return shown;
  }

  drawn(t, comments, _mono, _boxWidth) {
    const out = [];
    const panelWidth = this.size?.width ?? 480;
    const padX = panelWidth < 460 ? 14 : 26;
    const colMax = 780;
    const colRoom = Math.max(160, Math.min(colMax, panelWidth) - padX * 2 - 12);

    const fileComments = comments.filter((c) => commentMatchesOpen(c, this.open));
    const anchorLines = fileComments
      .filter((c) => !c.removed && Number.isFinite(c.to))
      .map((c) => c.to);
    if (this.pick && !this.editing && !this.replying && Number.isFinite(this.pick.to)) {
      anchorLines.push(this.pick.to);
    }

    const diffAdded = this.diffChanged?.added;
    const diffModified = this.diffChanged?.modified;
    const hasDiffMarks = Boolean(
      this.open?.view === "changes" &&
      ((diffAdded && diffAdded.size > 0) || (diffModified && diffModified.size > 0)),
    );
    const diffBreakLines = [];
    if (hasDiffMarks) {
      const changedAll = new Set([...(diffAdded ?? []), ...(diffModified ?? [])]);
      const sortedChanged = [...changedAll].sort((a, b) => a - b);
      for (let k = 0; k < sortedChanged.length; k++) {
        const ln = sortedChanged[k];
        if (k === 0 || ln > sortedChanged[k - 1] + 1) {
          if (ln > 1) diffBreakLines.push(ln - 1);
        }
        if (k === sortedChanged.length - 1 || sortedChanged[k + 1] > ln + 1) {
          diffBreakLines.push(ln);
        }
      }
    }

    const activeNewPick =
      this.pick && !this.editing && !this.replying && !this.dragging
        ? this.pick
        : null;
    const allBreaks = [
      ...new Set([
        ...anchorLines,
        ...diffBreakLines,
        ...(activeNewPick ? [activeNewPick.to] : []),
      ]),
    ].sort((a, b) => a - b);
    const dir = fullFilePath(this.root, this.open.path).replace(/\/[^/]*$/, "");
    const cacheKey = `${this.mdSource ?? ""}\0${this.on ?? ""}\0${allBreaks.join(",")}`;
    if (this.previewCacheKey !== cacheKey) {
      this.previewSegments =
        this.mdSource != null
          ? markdownPreviewSegments(
              this.mdSource,
              this.on ? null : (src) => pictureFile(src, dir),
              allBreaks.length ? allBreaks : null,
            )
          : (this.blocks ?? []);
      this.previewCacheKey = cacheKey;
    }
    const segments = this.previewSegments ?? this.blocks ?? [];

    if (this.revealLine != null) {
      this.revealBlock = blockFor(segments, this.revealLine);
      this.revealLine = null;
    }

    const under = new Map();
    const orphanComments = [];
    for (const c of fileComments) {
      const at = c.removed ? -1 : blockFor(segments, c.to);
      if (at < 0) orphanComments.push(c);
      else under.set(at, [...(under.get(at) ?? []), c]);
    }
    const draftAt = activeNewPick ? blockFor(segments, activeNewPick.to) : -1;

    const wrapCentered = (child, { pt = 0, pb = 12 } = {}) =>
      v_flex()
        .w_full()
        .max_w(colMax)
        .mx_auto()
        .px(padX)
        .pt(pt)
        .pb(pb)
        .flex_none()
        .child(child);

    const pushComment = (c, flag) => {
      out.push(
        wrapCentered(this.commentBox(c, t, colRoom, flag), { pt: 2, pb: 10 }),
      );
      if (this.reveal === c.id) {
        this.scroll.scroll_to_item(out.length - 1);
        this.reveal = null;
      }
    };

    const link = (url, cx) => this.openLink(url, cx);
    const note = (text) =>
      div().w_full().text_size(12).text_color(t.dim).child(text);

    const subtleCommentBtn = (id, from, to, quote) =>
      div()
        .id(id)
        .h(22)
        .px(7)
        .flex_none()
        .flex()
        .items_center()
        .rounded(5)
        .border_1()
        .border_color(t.border)
        .cursor_pointer()
        .text_size(11)
        .text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.commentOnRange(from, to, quote, cx))
        .child("+ Comment");

    if (this.notice) {
      out.push(
        wrapCentered(
          div().text_size(12).text_color(t.dim).child(this.notice),
          { pt: 14, pb: 8 },
        ),
      );
    }

    for (const c of orphanComments) {
      pushComment(c, "not on a line shown here");
    }

    let diagramSlot = 0;
    const fileName = this.open?.path?.split("/").pop();
    const segCount = segments.length;

    segments.forEach((seg, i) => {
      const isFirst = i === 0 && out.length === 0;
      const isLast = i === segCount - 1 && !(under.get(i)?.length);
      const pt = isFirst ? 18 : 0;
      const pb = isLast ? 28 : 12;

      let diffStatus = null;
      if (hasDiffMarks) {
        let hasAdded = false;
        let hasMod = false;
        for (let ln = seg.from; ln <= seg.to; ln++) {
          if (diffModified?.has(ln)) hasMod = true;
          else if (diffAdded?.has(ln)) hasAdded = true;
        }
        if (hasMod) diffStatus = "modified";
        else if (hasAdded) diffStatus = "added";
      }

      const withDiffRail = (el) => {
        if (!diffStatus) return el;
        return v_flex()
          .w_full()
          .border_l(3)
          .border_color(diffStatus === "added" ? t.ansi2 : t.accent)
          .pl(12)
          .child(el);
      };

      if (seg.kind === "frontmatter") {
        const card = v_flex()
          .w_full()
          .gap(4)
          .child(
            frontmatterCard(
              `review-frontmatter-${i}`,
              seg.entries,
              this.frontmatterOpen,
              (cx) => {
                this.frontmatterOpen = !this.frontmatterOpen;
                cx.notify();
              },
              t,
            ),
          );
        out.push(wrapCentered(withDiffRail(card), { pt, pb }));
      } else if (seg.kind === "mermaid") {
        const slot = diagramSlot++;
        const slotKey = `${this.open.path}#${slot}`;
        const picture = this.diagrams.get(seg.code, slotKey);
        const body = [];
        if (picture?.path) {
          body.push(
            this.diagramViews.renderCard({
              id: `panel-diagram-${i}`,
              key: slotKey,
              diagram: picture,
              theme: t,
              width: colRoom,
              expandable: true,
              title: fileName
                ? `${fileName} — Diagram ${slot + 1}`
                : `Diagram ${slot + 1}`,
            }),
          );
        } else if (picture?.pending) {
          body.push(
            note("Drawing diagram…"),
            TextView.markdown(
              `review-md-mermaid-${i}-${textKey(seg.code)}`,
              `\`\`\`\n${seg.code}\n\`\`\``,
            ).selectable(true),
          );
        } else if (picture?.error) {
          body.push(
            TextView.markdown(
              `review-md-mermaid-${i}-${textKey(seg.code)}`,
              `\`\`\`\n${seg.code}\n\`\`\``,
            ).selectable(true),
            note(`Diagram not drawn: ${picture.error}`),
          );
        } else {
          body.push(
            TextView.markdown(
              `review-md-mermaid-${i}-${textKey(seg.code)}`,
              `\`\`\`\n${seg.code}\n\`\`\``,
            ).selectable(true),
          );
        }
        const footer = h_flex()
          .w_full()
          .justify_end()
          .pt(4)
          .child(
            subtleCommentBtn(
              `md-comment-diagram-${i}`,
              seg.from,
              seg.to,
              `Mermaid diagram ${slot + 1}`,
            ),
          );
        out.push(
          wrapCentered(
            withDiffRail(v_flex().w_full().gap(4).children(body).child(footer)),
            { pt, pb },
          ),
        );
      } else if (seg.kind === "pictures") {
        const row = h_flex()
          .w_full()
          .flex_wrap()
          .items_end()
          .gap(10)
          .children(
            seg.items.map((item) => {
              const p = this.pictures.get(item.path);
              if (!p || p.pending) return div();
              if (p.error) {
                return note(`Picture not shown: ${item.src}. ${p.error}`);
              }
              const width = Math.max(
                1,
                Math.round(Math.min(item.width ?? p.width, colRoom)),
              );
              const height = Math.max(
                1,
                Math.round((width * p.height) / p.width),
              );
              return image(`${PICTURES}/${p.file}`)
                .w(width)
                .h(height)
                .flex_none();
            }),
          );
        const footer = h_flex()
          .w_full()
          .justify_end()
          .pt(4)
          .child(
            subtleCommentBtn(
              `md-comment-pic-${i}`,
              seg.from,
              seg.to,
              seg.items.map((p) => p.alt || p.src).join(", "),
            ),
          );
        out.push(
          wrapCentered(
            withDiffRail(v_flex().w_full().gap(4).child(row).child(footer)),
            { pt, pb },
          ),
        );
      } else if (seg.kind === "md" && seg.text.trim()) {
        let tv = TextView.markdown(`review-md-${i}-${seg.id}`, seg.text)
          .selectable(true)
          .on_link_click(link)
          .on_selection_change((sel, cx) => this.onMarkdownSelection(seg, sel, cx));

        // Highlight existing comments overlapping this segment.
        for (const c of fileComments) {
          if (c.removed || c.to < seg.from || c.from > seg.to) continue;
          const quoteHint =
            c.excerpt ?? (Array.isArray(c.quote) ? c.quote.join("\n") : null);
          const range = segmentLinesToOffset(seg, c.from, c.to, quoteHint);
          if (!range) continue;
          const resolved = stateOf(c) === "resolved";
          tv = tv.highlight_range(
            range.start,
            range.end,
            resolved ? t.hover : t.selected,
          );
        }

        // Highlight active comment draft range inside this segment.
        if (
          this.pick &&
          !this.editing &&
          !this.replying &&
          this.pick.to >= seg.from &&
          this.pick.from <= seg.to
        ) {
          const quoteHint =
            this.pick.excerpt ??
            (Array.isArray(this.pick.quote) ? this.pick.quote.join("\n") : null);
          const range = segmentLinesToOffset(
            seg,
            this.pick.from,
            this.pick.to,
            quoteHint,
          );
          if (range) {
            tv = tv.highlight_range(range.start, range.end, t.selected);
          }
        }

        const showPopover =
          !isTouchUi() &&
          this.mdSelection?.segId === seg.id &&
          Boolean(this.mdSelection.localPosition) &&
          !this.pick &&
          !this.editing &&
          !this.replying;
        const stopMouse = (_e, cx) => cx.stop_propagation();
        const popoverEl = showPopover
          ? (() => {
              const loc = this.mdSelection.localPosition;
              const pillW = 148;
              const maxW = Math.max(pillW, loc.width || colRoom);
              const left = Math.max(
                0,
                Math.min(maxW - pillW, Math.round(loc.x - pillW / 2)),
              );
              const spaceAbove = loc.viewportTop ?? loc.top;
              const top = spaceAbove >= 42 ? loc.top - 38 : loc.bottom + 8;
              return h_flex()
                .id("md-sel-popover")
                .absolute()
                .left(left)
                .top(top)
                .h(30)
                .px(4)
                .gap(4)
                .items_center()
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .bg(t.popover ?? t.chrome ?? t.raised)
                .shadow_md()
                .on_mouse_down("left", stopMouse)
                .child(
                  div()
                    .id("md-pop-comment")
                    .h(22)
                    .px(9)
                    .flex_none()
                    .flex()
                    .items_center()
                    .rounded(5)
                    .cursor_pointer()
                    .bg(t.solid)
                    .text_size(11.5)
                    .font_medium()
                    .text_color(t.solid_foreground)
                    .on_mouse_down("left", stopMouse)
                    .on_click((_e, cx) => this.startSelectionComment(cx))
                    .child("Comment"),
                )
                .child(
                  div()
                    .id("md-pop-copy")
                    .h(22)
                    .px(8)
                    .flex_none()
                    .flex()
                    .items_center()
                    .rounded(5)
                    .cursor_pointer()
                    .text_size(11.5)
                    .text_color(this.copied ? t.ansi2 : t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_mouse_down("left", stopMouse)
                    .on_click((_e, cx) =>
                      this.copyQuote([this.mdSelection.text], cx),
                    )
                    .child(this.copied ? "Copied" : "Copy"),
                );
            })()
          : null;

        out.push(
          wrapCentered(
            withDiffRail(
              div()
                .w_full()
                .relative()
                .text_size(14)
                .child(tv)
                .when(Boolean(popoverEl), (el) => el.child(popoverEl)),
            ),
            { pt, pb },
          ),
        );
      }

      if (this.revealBlock === i) {
        this.scroll.scroll_to_item(out.length - 1);
        this.revealBlock = null;
      }
      for (const c of under.get(i) ?? []) {
        pushComment(c);
      }
      if (activeNewPick && draftAt === i) {
        out.push(
          wrapCentered(
            this.inlineComposerCard(activeNewPick, t, { centered: true }),
            { pt: 2, pb: 12 },
          ),
        );
        this.inlineDraftRendered = true;
        if (this.revealDraft) {
          this.scroll.scroll_to_item(out.length - 1);
          this.revealDraft = false;
        }
      }
    });

    this.reveal = null;
    this.revealBlock = null;
    return out;
  }
  code(t, comments, mono, boxWidth, cx) {
    const mine = comments.filter((c) => commentMatchesOpen(c, this.open));
    const under = new Map();
    const out = [];
    const lo = this.anchor === null ? -1 : Math.min(this.anchor, this.head);
    const hi = this.anchor === null ? -1 : Math.max(this.anchor, this.head);
    const end = Math.min(this.rows.length, this.start + PAGE);
    const ext = this.open.path.includes(".")
      ? this.open.path.split(".").pop().toLowerCase()
      : "";
    const palette = {
      comment: t.dim,
      string: t.ansi2,
      keyword: t.ansi5,
      fn: t.ansi4,
      type: t.ansi3,
      number: t.ansi1,
      const: t.ansi6,
    };
    const isDiff = this.rows.some(
      (row) => row.kind === "+" || row.kind === "-" || row.kind === "@",
    );
    const codeWidth = Math.max(80, (this.size?.width ?? 360) - CODE_GUTTER_WIDTH);
    const maxCols = Math.max(12, Math.floor(codeWidth / CODE_CHAR_WIDTH));
    let tokBudget = TOK_SLICE;
    let moreToColor = false;
    for (let i = this.start; i < end; i++) {
      const row = this.rows[i];
      row.show ??= untab(row.text.slice(0, 2000)).slice(0, 2000) || " ";
      if (isLine(row) && !row.spans) {
        if (tokBudget > 0) {
          tokBudget -= 1;
          row.spans = tokenizeLine(row.show, ext);
        } else {
          moreToColor = true;
        }
      }
    }
    let budget = tokBudget < TOK_SLICE ? FIRST_BUDGET : SPAN_BUDGET;
    if (moreToColor && !this.coloring && cx) {
      this.coloring = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this.coloring = false;
        cx.notify();
      });
    }
    const push = (c, flag) => {
      out.push(this.commentBox(c, t, boxWidth, flag));
      if (this.reveal === c.id) {
        this.scroll.scroll_to_item(out.length - 1);
        this.reveal = null;
      }
    };
    const pager = (id, label, start) =>
      div()
        .id(id)
        .w_full()
        .h(26)
        .flex_none()
        .px(12)
        .flex()
        .items_center()
        .cursor_pointer()
        .bg(t.raised)
        .text_color(t.muted)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          this.start = start;
          this.anchor = null;
          this.head = null;
          this.jump = "top";
          cx.notify();
        })
        .child(label);
    const spanEl = ([text, kind, mark]) => {
      const el = kind
        ? div().flex_none().text_color(palette[kind]).child(text)
        : div().flex_none().child(text);
      if (mark === "del") return el.bg(t.ansi1 + "38").rounded(2);
      if (mark === "add") return el.bg(t.ansi2 + "38").rounded(2);
      return el;
    };

    if (this.notice) {
      out.push(div().flex_none().px(12).py(8).text_color(t.dim).child(this.notice));
    }
    for (const c of mine) {
      const at = locate(c, this.rows);
      if (at < 0) push(c, this.rows.length ? "not on a line shown here" : null);
      else under.set(at, [...(under.get(at) ?? []), c]);
    }
    if (this.start > 0) {
      out.push(
        pager(
          "page-up",
          `↑ Rows ${Math.max(1, this.start - PAGE + 1)} to ${this.start}`,
          Math.max(0, this.start - PAGE),
        ),
      );
    }
    if (isDiff && this.diffLayout === "split") {
      const panelW = Math.max(640, this.size?.width ?? 760);
      const splitMinW = (this.size?.width ?? 760) < 640 ? 640 : null;
      const halfCodeW = Math.max(80, panelW / 2 - 66);
      const splitMaxCols = Math.max(16, Math.floor(halfCodeW / CODE_CHAR_WIDTH));
      const pairs = buildSplitDiffPairs(this.rows, this.start, end);

      const renderSideCell = (side, entry, intraBounds, pairIdx) => {
        const isLeft = side === "l";
        if (!entry) {
          return h_flex()
            .flex_1()
            .min_w(0)
            .min_h("18.6px")
            .items_stretch()
            .bg(t.raised)
            .when(isLeft, (e) => e.border_r(1).border_color(t.border))
            .child(
              div()
                .w(40)
                .flex_none()
                .border_r(1)
                .border_color(t.border),
            );
        }
        const { index: i, row } = entry;
        const picked = i >= lo && i <= hi;
        const lineNum = isLeft && row.kind === " " ? (row.oldN ?? row.n) : row.n;
        const spans = row.spans;
        const hasColor = Boolean(spans && (spans.length > 1 || spans[0][1]));
        const colored = Boolean(hasColor && budget >= spans.length);
        if (colored) budget -= spans.length;
        const baseSpans = colored ? spans : [[row.show, null]];
        const mark = isLeft ? "del" : "add";
        const markedSpans = intraBounds
          ? highlightSpanRange(baseSpans, intraBounds[0], intraBounds[1], mark)
          : baseSpans;
        const wrapped = wrapSpans(markedSpans, splitMaxCols);
        const signColor =
          row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim;
        const gutter = div()
          .id(`gutter-${side}-${pairIdx}-${i}`)
          .relative()
          .w(40)
          .pl(4)
          .pr(6)
          .flex_none()
          .border_r(1)
          .border_color(t.border)
          .cursor_pointer()
          .on_mouse_down("left", (e, cx) => this.press(i, e, cx))
          .child(
            div()
              .id(`gutter-num-${side}-${pairIdx}-${i}`)
              .w_full()
              .text_right()
              .text_color(under.has(i) || picked ? t.accent : t.dim)
              .opacity(under.has(i) || picked ? 1 : 0.72)
              .child(String(lineNum)),
          )
          .when(!this.dragging, (e) =>
            e.child(
              div()
                .id(`gutter-add-${side}-${pairIdx}-${i}`)
                .absolute()
                .top(0)
                .left(0)
                .right(0)
                .h("18.6px")
                .flex()
                .items_center()
                .justify_center()
                .child(
                  div()
                    .w(15)
                    .h(15)
                    .rounded(4)
                    .bg(t.accent)
                    .text_color(t.accent_foreground)
                    .text_size(11.5)
                    .line_height("15px")
                    .font_medium()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child("+"),
                ),
            ),
          );

        return h_flex()
          .id(`line-${side}-${pairIdx}-${i}`)
          .flex_1()
          .min_w(0)
          .min_h("18.6px")
          .line_height("18.6px")
          .items_stretch()
          .pr(10)
          .font_family(mono)
          .when(isLeft, (e) => e.border_r(1).border_color(t.border))
          .when(picked, (e) => e.bg(t.selected))
          .when(!picked && row.kind === "+", (e) => e.bg(t.ansi2 + "18"))
          .when(!picked && row.kind === "-", (e) => e.bg(t.ansi1 + "18"))
          .when(!picked, (e) => e.hover((s) => s.bg(t.hover)))
          .on_mouse_move((_e, cx) => this.drag(i, cx))
          .child(gutter)
          .child(
            div()
              .id(`diff-sign-${side}-${pairIdx}-${i}`)
              .w(16)
              .pl(6)
              .flex_none()
              .text_color(signColor)
              .child(row.kind === " " ? "" : row.kind),
          )
          .child(
            v_flex()
              .id(`code-text-${side}-${pairIdx}-${i}`)
              .flex_1()
              .min_w(0)
              .cursor_text()
              .children(
                wrapped.map((lineSpans) =>
                  h_flex()
                    .h("18.6px")
                    .line_height("18.6px")
                    .whitespace_nowrap()
                    .children(
                      lineSpans.length
                        ? lineSpans.map(spanEl)
                        : [div().flex_none().child(" ")],
                    ),
                ),
              ),
          );
      };

      for (let p = 0; p < pairs.length; p++) {
        const item = pairs[p];
        if (item.kind === "hunk") {
          out.push(
            div()
              .w_full()
              .when(Boolean(splitMinW), (e) => e.min_w(splitMinW))
              .min_h("18.6px")
              .line_height("18.6px")
              .flex_none()
              .px(12)
              .whitespace_nowrap()
              .font_family(mono)
              .bg(t.raised)
              .text_color(t.dim)
              .child(item.row.show),
          );
          continue;
        }
        if (item.kind === "meta") {
          out.push(
            div()
              .w_full()
              .when(Boolean(splitMinW), (e) => e.min_w(splitMinW))
              .min_h("18.6px")
              .line_height("18.6px")
              .flex_none()
              .px(12)
              .whitespace_nowrap()
              .font_family(mono)
              .text_color(t.dim)
              .child(item.row.show),
          );
          continue;
        }
        const intra =
          item.left &&
          item.right &&
          item.left.row.kind === "-" &&
          item.right.row.kind === "+"
            ? intralineDiffBounds(item.left.row.show, item.right.row.show)
            : null;
        out.push(
          h_flex()
            .id(`split-pair-${p}`)
            .w_full()
            .when(Boolean(splitMinW), (e) => e.min_w(splitMinW))
            .flex_none()
            .items_stretch()
            .child(renderSideCell("l", item.left, intra?.left ?? null, p))
            .child(renderSideCell("r", item.right, intra?.right ?? null, p)),
        );
        const indices = [];
        if (item.left) indices.push(item.left.index);
        if (item.right && item.right.index !== item.left?.index) {
          indices.push(item.right.index);
        }
        if (this.revealRow !== null && indices.includes(this.revealRow)) {
          this.scroll.scroll_to_item(
            out.length - 1,
            this.revealRowStrategy ?? "top",
          );
          this.revealRow = null;
          this.revealRowStrategy = null;
        }
        for (const idx of indices) {
          for (const c of under.get(idx) ?? []) push(c);
        }
        const showInlineHere =
          this.pick && !this.editing && !this.replying
            ? !this.dragging
              ? indices.includes(hi)
              : !this.dragMoved && indices.includes(this.dragPrevHi)
            : false;
        if (showInlineHere) {
          out.push(this.inlineComposerCard(this.pick, t, { width: boxWidth }));
          this.inlineDraftRendered = true;
          if (this.revealDraft) {
            this.scroll.scroll_to_item(out.length - 1);
            this.revealDraft = false;
          }
        }
      }
      if (end < this.rows.length) {
        const lastRow = Math.min(this.rows.length, end + PAGE);
        out.push(
          pager(
            "page-down",
            `↓ Rows ${end + 1} to ${lastRow} of ${this.rows.length}`,
            end,
          ),
        );
      }
      this.reveal = null;
      this.revealRow = null;
      this.revealBlock = null;
      return out;
    }
    for (let i = this.start; i < end; i++) {
      const row = this.rows[i];
      if (row.kind === "@") {
        out.push(
          div()
            .w_full()
            .min_h("18.6px")
            .line_height("18.6px")
            .flex_none()
            .px(12)
            .whitespace_nowrap()
            .font_family(mono)
            .bg(t.raised)
            .text_color(t.dim)
            .child(row.show),
        );
      } else if (!isLine(row)) {
        out.push(
          div()
            .w_full()
            .min_h("18.6px")
            .line_height("18.6px")
            .flex_none()
            .px(12)
            .whitespace_nowrap()
            .font_family(mono)
            .text_color(t.dim)
            .child(row.show),
        );
      } else {
        const picked = i >= lo && i <= hi;
        const spans = row.spans;
        const hasColor = Boolean(spans && (spans.length > 1 || spans[0][1]));
        const colored = Boolean(hasColor && budget >= spans.length);
        if (colored) budget -= spans.length;
        const signColor =
          row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim;
        const gutter = div()
          .id(`gutter-${i}`)
          .relative()
          .w(44)
          .pl(6)
          .pr(8)
          .flex_none()
          .border_r(1)
          .border_color(t.border)
          .cursor_pointer()
          .on_mouse_down("left", (e, cx) => this.press(i, e, cx))
          .child(
            div()
              .id(`gutter-num-${i}`)
              .w_full()
              .text_right()
              .text_color(under.has(i) || picked ? t.accent : t.dim)
              .opacity(under.has(i) || picked ? 1 : 0.72)
              .child(String(row.n)),
          )
          .when(!this.dragging, (e) =>
            e.child(
              div()
                .id(`gutter-add-${i}`)
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .child(
                  div()
                    .w(16)
                    .h(16)
                    .rounded(4)
                    .bg(t.accent)
                    .text_color(t.accent_foreground)
                    .text_size(12)
                    .line_height("16px")
                    .font_medium()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child("+"),
                ),
            ),
          );
        const r = h_flex()
          .id(`line-${i}`)
          .w_full()
          .h("18.6px")
          .line_height("18.6px")
          .flex_none()
          .items_stretch()
          .pr(14)
          .whitespace_nowrap()
          .font_family(mono)
          .when(picked, (e) => e.bg(t.selected))
          .when(!picked && row.kind === "+", (e) => e.bg(t.ansi2 + "18"))
          .when(!picked && row.kind === "-", (e) => e.bg(t.ansi1 + "18"))
          .when(!picked, (e) => e.hover((s) => s.bg(t.hover)))
          .on_mouse_move((_e, cx) => this.drag(i, cx))
          .child(gutter)
          .when(isDiff, (e) =>
            e.child(
              div()
                .id(`diff-sign-${i}`)
                .w(18)
                .pl(8)
                .flex_none()
                .text_color(signColor)
                .child(row.kind === " " ? "" : row.kind),
            ),
          )
          .when(!isDiff, (e) =>
            e.child(div().id(`diff-sign-${i}`).w(14).flex_none()),
          );
        if (!colored) {
          r.child(
            div()
              .id(`code-text-${i}`)
              .flex_none()
              .whitespace_nowrap()
              .cursor_text()
              .child(row.show),
          );
        } else {
          r.child(
            h_flex()
              .id(`code-text-${i}`)
              .flex_none()
              .whitespace_nowrap()
              .cursor_text()
              .children(spans.map(spanEl)),
          );
        }
        out.push(r);
        if (this.revealRow === i) {
          this.scroll.scroll_to_item(
            out.length - 1,
            this.revealRowStrategy ?? "top",
          );
          this.revealRow = null;
          this.revealRowStrategy = null;
        }
      }
      for (const c of under.get(i) ?? []) push(c);
      const showInlineAt =
        this.pick && !this.editing && !this.replying
          ? !this.dragging
            ? i === hi
            : !this.dragMoved && this.dragPrevHi === i
          : false;
      if (showInlineAt) {
        out.push(this.inlineComposerCard(this.pick, t, { width: boxWidth }));
        this.inlineDraftRendered = true;
        if (this.revealDraft) {
          this.scroll.scroll_to_item(out.length - 1);
          this.revealDraft = false;
        }
      }
    }
    if (end < this.rows.length) {
      const lastRow = Math.min(this.rows.length, end + PAGE);
      out.push(
        pager(
          "page-down",
          `↓ Rows ${end + 1} to ${lastRow} of ${this.rows.length}`,
          end,
        ),
      );
    }
    this.reveal = null;
    this.revealRow = null;
    this.revealBlock = null;
    return out;
  }

  emptyListMessage(hasRows) {
    if (hasRows) return null;
    if (this.mode === "comments") {
      return "No comments. Open a file or diff, select lines, and write one.";
    }
    if (!this.root) return this.loading ? "Loading…" : "No folder";
    if (this.error) return this.error;
    if (this.mode === "changes") {
      if (!this.repo) return "Not a git repository. Use Files.";
      return this.loading ? "Loading changes…" : "No uncommitted changes";
    }
    return this.loading || this.pending.has("") ? "Loading files…" : "No files";
  }

  consumeOpenRequest(req, cx) {
    if (!req || !this.root) return false;
    this.seenOpenReqNonce = req.nonce;
    setShared("files.open_request", null);
    let raw = String(req.path ?? "").trim();
    if (!raw) return false;
    const h = home?.() || "/home/kurtis";
    if (raw === "~") raw = h;
    else if (raw.startsWith("~/")) raw = `${h}/${raw.slice(2)}`;

    const baseDir = req.cwd || this.location().cwd || this.root;
    const absTarget = raw.startsWith("/") ? raw : `${baseDir}/${raw}`;
    const segs = [];
    for (const part of absTarget.split("/")) {
      if (part === "..") segs.pop();
      else if (part && part !== ".") segs.push(part);
    }
    const cleanAbs = "/" + segs.join("/");
    const normRoot = this.root.length > 1 ? this.root.replace(/\/+$/, "") : this.root;
    const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
    const openPath = cleanAbs.startsWith(prefix) ? cleanAbs.slice(prefix.length) : cleanAbs;
    if (!openPath) return false;

    // Expand parent directories in the Files tree when inside `this.root`
    if (!openPath.startsWith("/") && openPath.includes("/")) {
      const parts = openPath.split("/");
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        this.folders.add(acc);
      }
    }

    const lineNum = Number(req.line);
    const endLineNum = Number(req.endLine || req.line);
    const linesObj =
      Number.isFinite(lineNum) && lineNum >= 1
        ? { from: Math.round(lineNum), to: Math.max(Math.round(lineNum), Math.round(endLineNum || lineNum)) }
        : null;

    if (this.open) {
      if (this.history.length >= 50) this.history.shift();
      this.history.push({
        path: this.open.path,
        view: this.open.view,
        fileMode: this.fileMode,
        start: this.start,
      });
    }
    this.show(openPath, "files", cx, {
      lines: linesObj,
      keepHistory: Boolean(this.open),
    });
    return true;
  }

  render(cx) {
    this.syncExternalSets();
    this.syncExternalViews();
    const wanted = shared("review-panel.mode");
    if (!this.expanded && wanted !== this.seenMode) {
      this.seenMode = wanted;
      if (MODES.includes(wanted) && wanted !== this.mode) {
        if (this.open) this.shut();
        this.history = [];
        this.mode = wanted;
        localStorage.setItem("mode", wanted);
        // After a switch to another tab, `place` opens that tab's file.
        const here = this.location().tab === this.tab;
        if (here && this.recall()) this.fetch(cx);
      }
    }

    const pendingReq = shared("files.open_request");
    if (pendingReq && typeof pendingReq === "object" && pendingReq.nonce !== this.seenOpenReqNonce && this.root) {
      this.consumeOpenRequest(pendingReq, cx);
    }

    const uploadEvt = shared("files.uploaded_event");
    if (uploadEvt && typeof uploadEvt === "object" && uploadEvt.nonce !== this.seenUploadNonce && this.root) {
      this.seenUploadNonce = uploadEvt.nonce;
      if (uploadEvt.subdir) {
        const parts = String(uploadEvt.subdir).split("/").filter(Boolean);
        let acc = "";
        for (const p of parts) {
          acc = acc ? `${acc}/${p}` : p;
          this.folders.add(acc);
          this.entries.delete(acc);
        }
      }
      this.entries.delete("");
      this.refresh(cx);
    }

    const tabsNow = this.tabs();
    const names = tabNames(tabsNow);
    const needFiles =
      this.mode === "files" &&
      this.root &&
      ["", ...this.folders].some(
        (path) => !this.entries.has(path) && !this.pending.has(path),
      );
    const stale = !this.loading && Date.now() - (this.at ?? 0) > STALE;
    if (
      shown() !== false &&
      (this.key() !== this.context?.key || names !== this.names || needFiles || stale)
    ) {
      this.refresh(cx);
    }

    if (
      !checking() &&
      shown() !== false &&
      this.open &&
      this.blocks?.length &&
      this.diagrams.signature() !== this.diagramSig
    ) {
      this.diagramSig = this.diagrams.signature();
      if (this.blocks.some((b) => b.kind === "mermaid" && b.code.trim())) {
        cx.spawn((cx) => this.illustrate(this.blocks, cx));
      }
    }

    const t = theme();
    const comments = this.comments();
    const { agent, hint } = this.target();
    const mono = settings().font_family ?? "JetBrains Mono";
    const stop = (_e, cx) => cx.stop_propagation();
    const tabsContent = findNode(layout(), "tabs")?.content;
    const externalBar =
      tabsContent?.mod === "review-panel" && tabsContent?.props?.role === "tabs";

    if (this.jump && this.open && this.ready) {
      if (this.jump === "top") {
        this.scroll.scroll_to_item(0);
      } else if (typeof this.jump === "object") {
        const { from } = this.jump;
        if (this.blocks) {
          const at = blockFor(this.blocks, from);
          if (at >= 0) {
            this.start = Math.floor((this.blocks[at].from - 1) / PAGE) * PAGE;
            this.revealLine = from;
          }
        } else if (this.rows.length) {
          const row = Math.max(0, Math.min(from - 1, this.rows.length - 1));
          this.start = Math.floor(row / PAGE) * PAGE;
          this.revealRow = row;
        }
      } else {
        const c = comments.find((c) => c.id === this.jump);
        const blockAt =
          c && this.blocks && !c.removed ? blockFor(this.blocks, c.to) : -1;
        const at =
          blockAt >= 0
            ? this.blocks[blockAt].from - 1
            : c
              ? locate(c, this.rows)
              : -1;
        if (at >= 0) this.start = Math.floor(at / PAGE) * PAGE;
        this.reveal = c?.id ?? null;
      }
      this.jump = null;
    }

    const pulse = agents()
      .map((a) => `${a.address}:${a.status}`)
      .join(" ");
    if (pulse !== this.pulse) {
      this.pulse = pulse;
      if (shown() !== false) this.checkReplies(cx);
    }
    const here = tabsNow.get(this.tab);
    const tabName = !here ? "" : here.named ? here.name : `tab ${here.name}`;

    const counts = new Map();
    const commitCounts = new Map();
    const commitFileCounts = new Map();
    const live = comments.filter((c) => stateOf(c) !== "resolved");
    const pending = unsent(comments).length;
    for (const c of live) {
      if (c.commit) {
        commitCounts.set(c.commit, (commitCounts.get(c.commit) ?? 0) + 1);
        const cfKey = `${c.commit}\0${c.path}`;
        commitFileCounts.set(cfKey, (commitFileCounts.get(cfKey) ?? 0) + 1);
      } else {
        counts.set(c.path, (counts.get(c.path) ?? 0) + 1);
      }
    }
    const drawBadgePill = (n) =>
      div()
        .flex_none()
        .h(16)
        .min_w(16)
        .px(4)
        .flex()
        .items_center()
        .justify_center()
        .rounded(8)
        .bg(t.accent)
        .text_color(t.accent_foreground)
        .text_size(10)
        .child(String(n));
    const badge = {
      has: (path) => counts.has(path),
      draw: (path) => drawBadgePill(counts.get(path)),
      hasCommit: (hash) => commitCounts.has(hash),
      drawCommit: (hash) => drawBadgePill(commitCounts.get(hash)),
      forCommit: (hash) => ({
        has: (path) => commitFileCounts.has(`${hash}\0${path}`),
        draw: (path) => drawBadgePill(commitFileCounts.get(`${hash}\0${path}`)),
      }),
    };
    const marks = new Map(this.files.map((f) => [f.path, f.status]));
    this.inlineDraftRendered = false;
    const listRows =
      this.mode === "changes"
        ? this.changeRows(t, badge, mono)
        : this.mode === "files"
          ? this.treeRows("", 0, [], t, badge, marks)
          : this.commentRows(t, comments);
    const empty = this.emptyListMessage(listRows.length > 0);
    const limit =
      this.mode === "changes" && this.limited
        ? "Showing the first 1,000 changed files"
        : this.mode === "files" && this.treeLimited
          ? "File list limited to 500 entries per folder and 5,000 total"
          : null;

    const pill = (id, label, active, action) =>
      div()
        .id(id)
        .h(22)
        .px(8)
        .flex_none()
        .flex()
        .items_center()
        .rounded(5)
        .text_size(11.5)
        .cursor_pointer()
        .bg(active ? t.selected : t.background)
        .text_color(active ? t.foreground : t.muted)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => action(cx))
        .child(label);
    const button = (id, label, enabled, action) =>
      div()
        .id(id)
        .h(30)
        .px(12)
        .flex_none()
        .flex()
        .items_center()
        .rounded(8)
        .text_size(12)
        .bg(enabled ? t.solid : t.raised)
        .text_color(enabled ? t.solid_foreground : t.dim)
        .when(enabled, (e) => e.cursor_pointer())
        .on_click((_e, cx) => {
          if (enabled) action(cx);
        })
        .child(label);

    const openMd = Boolean(this.open) && isMarkdown(this.open.path);
    const openFiles =
      Boolean(this.open) && this.open.view === "files" && !this.notice;
    const openChangesMd =
      openMd && this.open.view === "changes" && this.open.status !== "D";
    const inEditor = openFiles && this.fileMode === "edit";
    const inFileComments = openFiles && this.fileMode === "comments";
    const canFormatMd =
      openFiles &&
      openMd &&
      this.fileMode === "edit" &&
      !this.on &&
      this.canEdit &&
      Boolean(this.editor);
    const editLabel = this.on ? "Read" : "Edit";
    const fileComments = this.open
      ? comments.filter((c) => commentMatchesOpen(c, this.open))
      : [];
    const allCommentsLabel = fileComments.length
      ? `All comments ${fileComments.length}`
      : "All comments";
    const saveState =
      !inEditor || !this.canEdit
        ? ""
        : this.saving
          ? "Saving…"
          : this.conflictDisk !== null
            ? "Conflict"
            : this.dirty
              ? "Edited"
              : this.savedFlash
                ? "Saved"
                : "";

    const inCommit = this.mode === "changes" && Boolean(this.selectedCommit);
    const title = inCommit && !this.open
      ? this.selectedCommit.short
      : externalBar
        ? this.mode === "files"
          ? "Files"
          : this.mode === "changes"
            ? "Changes"
            : "Comments"
        : "Review";
    const subtitle = this.open
      ? this.open.commitShort
        ? `${this.open.commitShort} · ${this.open.path}`
        : this.open.path
      : inCommit
        ? this.selectedCommit.subject
        : this.mode === "files"
          ? (this.root?.split(/[\\/]/).pop() ?? "")
          : this.mode === "comments"
            ? tabName
            : "";
    const statFiles = inCommit ? (this.selectedCommit.files ?? []) : this.files;
    const add = statFiles.reduce((n, f) => n + f.add, 0);
    const del = statFiles.reduce((n, f) => n + f.del, 0);

    const writing =
      this.editing || this.replying
        ? comments.find((c) => c.id === (this.editing ?? this.replying))
        : this.pick;
    const canSend = Boolean(agent) && pending > 0 && !this.sending;
    const agentState =
      agent?.status === "working"
        ? " · working"
        : agent?.status === "blocked"
          ? " · waiting for you"
          : "";
    const to = agent ? `To ${agentName(agent)}${agentState}` : hint;
    const showSubmit =
      pending > 0 ||
      Boolean(this.status) ||
      (this.mode === "comments" && !this.open);
    const showCommit =
      this.mode === "changes" &&
      !this.selectedCommit &&
      !this.open?.commit &&
      this.repo &&
      (this.files.length > 0 || Boolean(this.commitError) || this.committing);
    const canCommit = Boolean(
      this.hasCommitMsg &&
        this.root &&
        this.files.length &&
        !this.committing &&
        !this.loading,
    );

    const header = h_flex()
      .h(42)
      .flex_none()
      .px(14)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .when(Boolean(this.open || inCommit), (e) =>
        e.child(
          div()
            .id("review-back")
            .w(20)
            .flex_none()
            .cursor_pointer()
            .text_color(t.muted)
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.goBack(cx))
            .child("←"),
        ),
      )
      .child(div().flex_none().font_semibold().child(title))
      .when(!this.open && externalBar && this.mode === "changes", (e) => {
        const commitHash = this.selectedCommit?.hash ?? null;
        const vc = countViewedFiles(statFiles, this.viewedMap(), commitHash);
        const allDone = vc.total > 0 && vc.viewed === vc.total;
        return e
          .child(
            div()
              .flex_none()
              .px(5)
              .py(1)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .text_size(10)
              .text_color(t.muted)
              .child(`${statFiles.length} ${statFiles.length === 1 ? "file" : "files"}`),
          )
          .when(vc.viewed > 0, (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .border_1()
                .border_color(allDone ? t.ansi2 : t.border)
                .when(allDone, (b) => b.bg(t.ansi2 + "18"))
                .text_size(10)
                .text_color(allDone ? t.ansi2 : t.muted)
                .child(`${allDone ? "✓ " : ""}${vc.viewed}/${vc.total} viewed`),
            ),
          );
      })
      .when(
        !this.open && externalBar && this.mode === "comments" && live.length > 0,
        (e) =>
          e.child(
            div()
              .flex_none()
              .px(5)
              .py(1)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .text_size(10)
              .text_color(t.muted)
              .child(`${live.length} open`),
          ),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(12)
          .text_color(t.dim)
          .when(!this.open && this.mode === "files", (e) => e.text_right())
          .child(subtitle),
      )
      .when(Boolean(saveState), (e) =>
        e.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(this.conflictDisk !== null ? t.blocked : t.dim)
            .child(saveState),
        ),
      )
      .when(
        !this.open && externalBar && this.mode === "changes" && (add > 0 || del > 0),
        (e) =>
          e
            .child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${add}`))
            .child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${del}`)),
      )
      .when(!this.open && !externalBar, (e) =>
        e.child(
          h_flex()
            .flex_none()
            .gap(2)
            .p(2)
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .child(
              pill("mode-files", "Files", this.mode === "files", (cx) =>
                this.setMode("files", cx),
              ),
            )
            .child(
              pill("mode-changes", "Changes", this.mode === "changes", (cx) =>
                this.setMode("changes", cx),
              ),
            )
            .child(
              pill(
                "mode-comments",
                live.length ? `Comments ${live.length}` : "Comments",
                this.mode === "comments",
                (cx) => this.setMode("comments", cx),
              ),
            ),
        ),
      )
      .when(Boolean(writing?.quote?.length), (e) =>
        e.child(
          div()
            .id("draft-copy")
            .h(26)
            .px(8)
            .flex_none()
            .flex()
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .text_size(11.5)
            .cursor_pointer()
            .text_color(this.copied ? t.ansi2 : t.muted)
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.copyQuote(writing.quote, cx))
            .child(this.copied ? "Copied" : "Copy"),
        ),
      )
      .when(Boolean(this.open) && !this.expanded, (e) =>
        e.child(
          div()
            .id("review-expand")
            .h(26)
            .px(8)
            .flex_none()
            .flex()
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .text_size(11.5)
            .cursor_pointer()
            .text_color(t.muted)
            .tooltip("Expand panel")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => this.openExpanded())
            .child((this.size?.width ?? 0) >= 460 ? "⤢ Expand" : "⤢"),
        ),
      )
      .when(openChangesMd, (e) =>
        e.child(
          h_flex()
            .flex_none()
            .gap(2)
            .p(2)
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .child(
              pill("shape-rendered", "Preview", !this.raw, (cx) =>
                this.setRaw(false, cx),
              ),
            )
            .child(
              pill("shape-raw", "Diff", this.raw, (cx) => this.setRaw(true, cx)),
            ),
        ),
      )
      .when(
        Boolean(
          this.open &&
            !inEditor &&
            !inFileComments &&
            !this.blocks &&
            this.rows.some(
              (row) => row.kind === "+" || row.kind === "-" || row.kind === "@",
            ),
        ),
        (e) =>
          e.child(
            h_flex()
              .flex_none()
              .gap(2)
              .p(2)
              .rounded(7)
              .border_1()
              .border_color(t.border)
              .child(
                pill(
                  "diff-layout-unified",
                  "Unified",
                  this.diffLayout !== "split",
                  (cx) => this.setDiffLayout("unified", cx),
                ),
              )
              .child(
                pill(
                  "diff-layout-split",
                  "Split",
                  this.diffLayout === "split",
                  (cx) => this.setDiffLayout("split", cx),
                ),
              ),
          ),
      )
      .when(Boolean(this.open && this.open.view === "changes"), (e) => {
        const commitHash = this.open.commit ?? null;
        const list = commitHash
          ? (this.selectedCommit?.files ?? [])
          : this.files;
        const fileRec = list.find((f) => f.path === this.open.path);
        if (!fileRec) return e;
        const viewed = isFileViewed(this.viewedMap(), fileRec, commitHash);
        return e.child(
          h_flex()
            .id("open-file-viewed")
            .h(26)
            .px(8)
            .gap(5)
            .flex_none()
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(viewed ? t.ansi2 : t.border)
            .when(viewed, (el) => el.bg(t.ansi2 + "1c"))
            .text_size(11.5)
            .cursor_pointer()
            .text_color(viewed ? t.ansi2 : t.muted)
            .hover((s) =>
              s
                .bg(viewed ? t.ansi2 + "28" : t.hover)
                .text_color(viewed ? t.ansi2 : t.foreground),
            )
            .on_click((_e, cx) =>
              this.toggleChangeViewed(fileRec, commitHash, cx),
            )
            .child(viewed ? "✓" : "☐")
            .child("Viewed"),
        );
      })
      .when(canFormatMd, (e) =>
        e.child(
          div()
            .id("md-format")
            .h(26)
            .px(8)
            .flex_none()
            .flex()
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .text_size(11.5)
            .cursor_pointer()
            .text_color(t.muted)
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.formatMarkdownEditor(cx))
            .child("Format"),
        ),
      )
      .when(openFiles, (e) =>
        e.child(
          h_flex()
            .flex_none()
            .gap(2)
            .p(2)
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .child(
              pill(
                "file-comment",
                openMd ? "Preview" : "Comment",
                this.fileMode === "comment",
                (cx) => this.setFileMode("comment", cx),
              ),
            )
            .child(
              pill("file-edit", editLabel, this.fileMode === "edit", (cx) =>
                this.setFileMode("edit", cx),
              ),
            )
            .child(
              pill(
                "file-comments",
                allCommentsLabel,
                this.fileMode === "comments",
                (cx) => this.setFileMode("comments", cx),
              ),
            ),
        ),
      )
      .when(this.expanded, (e) =>
        e.child(
          div()
            .id("review-collapse")
            .h(26)
            .px(9)
            .flex_none()
            .flex()
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .text_size(11.5)
            .cursor_pointer()
            .text_color(t.muted)
            .tooltip("Close expanded panel (Esc)")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => closeOverlay(props().overlay))
            .child("✕ Close"),
        ),
      );

    const bare = Boolean(props()?.bare);
    return v_flex()
      .id("review")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .when(!bare, (el) => el.rounded(10).border_1().border_color(t.border))
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        this.size = size;
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx))
      .on_hover((over, cx) => {
        if (!over && (this.dragging || this.hoveredBlock !== null)) {
          this.dragging = false;
          this.hoveredBlock = null;
          cx.notify();
        }
      })
      .on_key_down((e, cx) => {
        const mod = Boolean(e.modifiers?.platform || e.modifiers?.control);
        const key = (e.key ?? "").toLowerCase();
        if (mod && key === "s" && inEditor && this.canEdit) {
          cx.stop_propagation();
          this.flushSave(cx);
          return;
        }
        const hasDomSelection = Boolean(
          globalThis.window?.getSelection?.()?.toString?.(),
        );
        if (
          !hasDomSelection &&
          shouldCopyQuote({
            mod,
            key,
            inEditor,
            inMarkdownPreview: Boolean(this.blocks),
            hasQuote: Boolean(writing?.quote?.length),
            hasDraftText: this.hasText,
          })
        ) {
          cx.stop_propagation();
          this.copyQuote(writing.quote, cx);
          return;
        }
        if (key === "escape") {
          const hadActive = Boolean(
            writing || this.typingCommit || this.confirmDeleteAll || this.mdSelection,
          );
          if (writing) this.cancel();
          this.typingCommit = false;
          this.confirmDeleteAll = null;
          if (this.mdSelection) {
            this.mdSelection = null;
            try {
              globalThis.window?.getSelection?.()?.removeAllRanges?.();
            } catch {}
          }
          if (!hadActive && this.expanded && props()?.overlay) {
            closeOverlay(props().overlay);
            cx.stop_propagation();
            return;
          }
          this.focus(this.handle);
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(header)
      .when(!this.open, (e) =>
        e.child(
          div()
            .flex_1()
            .min_h(0)
            .relative()
            .child(
              v_flex()
                .id("review-list")
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .p(6)
                .children(listRows)
                .when(Boolean(empty), (e) =>
                  e.child(div().p(8).text_size(12).text_color(t.dim).child(empty)),
                )
                .when(Boolean(limit), (e) =>
                  e.child(div().p(8).text_size(11).text_color(t.dim).child(limit)),
                ),
            )
            .child(Scrollbar.vertical("review-list").absolute().inset_0()),
        ),
      )
      .when(Boolean(this.open) && inEditor && this.conflictDisk !== null, (e) =>
        e.child(
          h_flex()
            .flex_none()
            .px(14)
            .py(6)
            .gap(10)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .bg(t.raised)
            .text_size(11.5)
            .child(
              div()
                .flex_1()
                .text_color(t.blocked)
                .child("File changed on disk while you were editing."),
            )
            .child(
              div()
                .id("conflict-overwrite")
                .flex_none()
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => this.flushSave(cx, true))
                .child("Overwrite"),
            )
            .child(
              div()
                .id("conflict-reload")
                .flex_none()
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => this.reloadFromDisk(cx))
                .child("Reload"),
            ),
        ),
      )
      .when(Boolean(this.open) && inEditor && Boolean(this.saveError), (e) =>
        e.child(
          div()
            .flex_none()
            .px(14)
            .py(6)
            .border_b(1)
            .border_color(t.border)
            .text_size(11.5)
            .text_color(t.ansi1)
            .child(this.saveError),
        ),
      )
      .when(Boolean(this.open) && inEditor, (e) =>
        e.child(
          !this.ready || !this.editor
            ? div()
                .flex_1()
                .min_h(0)
                .px(12)
                .py(8)
                .text_size(12)
                .text_color(t.dim)
                .child("Loading…")
            : Editor.new(this.editor).flex_1().min_h(0),
        ),
      )
      .when(Boolean(this.open) && inFileComments, (e) => {
        const rows = this.fileCommentRows(t, fileComments);
        return e.child(
          div()
            .flex_1()
            .min_h(0)
            .relative()
            .child(
              v_flex()
                .id("file-comment-list")
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .p(6)
                .children(rows)
                .when(!rows.length, (e) =>
                  e.child(
                    div()
                      .p(8)
                      .text_size(12)
                      .text_color(t.dim)
                      .child(
                        openMd
                          ? "No comments on this file. Highlight any text in Preview to add one."
                          : "No comments on this file. Switch to Comment to select lines and add one.",
                      ),
                  ),
                ),
            )
            .child(Scrollbar.vertical("file-comment-list").absolute().inset_0()),
        );
      })
      .when(Boolean(this.open) && !inEditor && !inFileComments, (e) => {
        const drawnBoxW = Math.max(
          180,
          (this.size?.width ?? 360) - MD_HORIZONTAL_CHROME,
        );
        const codeBoxW = Math.max(
          180,
          (this.size?.width ?? 360) - CODE_GUTTER_WIDTH,
        );
        return e.child(
          div()
            .flex_1()
            .min_h(0)
            .relative()
            .text_size(12)
            .child(
              v_flex()
                .id("review-code")
                .absolute()
                .inset_0()
                .when(Boolean(this.blocks), (el) => el.overflow_y_scroll())
                .when(!this.blocks, (el) => el.overflow_scroll().py(10))
                .track_scroll(this.scroll)
                .children(
                  !this.ready
                    ? [div().flex_none().px(12).py(8).text_color(t.dim).child("Loading…")]
                    : this.blocks
                      ? this.drawn(t, comments, mono, drawnBoxW)
                      : this.code(t, comments, mono, codeBoxW, cx),
                ),
            )
            .when(this.ready, (e) =>
              e.child(Scrollbar.vertical("review-code").absolute().inset_0()),
            ),
        );
      })
      .when(
        Boolean(
          this.blocks &&
            !(
              this.mdSelection &&
              (isTouchUi() || !this.mdSelection.localPosition) &&
              !writing
            ) &&
            !showSubmit &&
            (!writing || this.inlineDraftRendered),
        ),
        (e) =>
          e.child(
            h_flex()
              .flex_none()
              .px(12)
              .py(5)
              .gap(8)
              .items_center()
              .border_t(1)
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11)
              .text_color(t.dim)
              .child(
                writing
                  ? "⌘↵ saves comment · Esc cancels"
                  : "Highlight any text to comment",
              ),
          ),
      )
      .when(
        Boolean(
          this.blocks &&
            this.mdSelection &&
            (isTouchUi() || !this.mdSelection.localPosition) &&
            !writing,
        ),
        (e) => {
          const sel = this.mdSelection;
          const touch = isTouchUi();
          const rangeLabel =
            sel.from === sel.to ? `L${sel.from}` : `L${sel.from}–${sel.to}`;
          const snippet = sel.text.replace(/\s+/g, " ").trim();
          const btnH = touch ? 34 : 26;
          return e.child(
            h_flex()
              .id("md-sel-bar")
              .flex_none()
              .px(12)
              .py(touch ? 9 : 8)
              .gap(8)
              .items_center()
              .border_t(1)
              .border_color(t.border)
              .bg(t.surface)
              .on_mouse_down("left", stop)
              .child(
                div()
                  .flex_none()
                  .px(6)
                  .py(2)
                  .rounded(4)
                  .bg(t.raised)
                  .text_size(11)
                  .text_color(t.muted)
                  .child(rangeLabel),
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12)
                  .text_color(t.muted)
                  .child(`“${snippet}”`),
              )
              .child(
                div()
                  .id("md-sel-copy")
                  .h(btnH)
                  .px(touch ? 12 : 9)
                  .flex_none()
                  .flex()
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(t.border)
                  .cursor_pointer()
                  .text_size(touch ? 12.5 : 11.5)
                  .text_color(this.copied ? t.ansi2 : t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.copyQuote([sel.text], cx))
                  .child(this.copied ? "Copied" : "Copy"),
              )
              .child(
                div()
                  .id("md-sel-comment")
                  .h(btnH)
                  .px(touch ? 14 : 10)
                  .flex_none()
                  .flex()
                  .items_center()
                  .rounded(7)
                  .cursor_pointer()
                  .bg(t.solid)
                  .text_size(touch ? 12.5 : 11.5)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.startSelectionComment(cx))
                  .child("Comment"),
              )
              .child(
                div()
                  .id("md-sel-clear")
                  .h(btnH)
                  .w(btnH)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(7)
                  .cursor_pointer()
                  .text_size(touch ? 14 : 12)
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    this.mdSelection = null;
                    try {
                      globalThis.window?.getSelection?.()?.removeAllRanges?.();
                    } catch {}
                    cx.notify();
                  })
                  .child("×"),
              ),
          );
        },
      )
      .when(Boolean(writing) && !this.inlineDraftRendered && !this.dragging, (e) => {
        const draftHeading = this.editing
          ? `Edit ${writing.id} on`
          : this.replying
            ? `Follow-up to ${writing.id} on`
            : "Comment on";
        const draftHint = this.replying
          ? "Goes out with the next review"
          : this.blocks
            ? "Cmd-Enter adds it · Copy copies lines"
            : "Cmd-Enter adds it · Copy or Cmd-C copies lines";
        const saveLabel = this.editing
          ? "Save"
          : this.replying
            ? "Save follow-up"
            : "Add comment";
        return e.child(
          v_flex()
            .flex_none()
            .p(10)
            .gap(6)
            .border_t(1)
            .border_color(t.border)
            .child(
              h_flex()
                .gap(10)
                .items_center()
                .text_size(11)
                .text_color(t.muted)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .child(`${draftHeading} ${where(writing)}`),
                )
                .child(
                  div()
                    .id("draft-cancel")
                    .flex_none()
                    .cursor_pointer()
                    .hover((s) => s.text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.cancel();
                      cx.notify();
                    })
                    .child("Cancel"),
                ),
            )
            .child(
              div()
                .id("draft")
                .w_full()
                .p(8)
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .cursor_text()
                .on_mouse_down("left", stop)
                .child(
                  Textarea.new(this.draft)
                    .w_full()
                    .h(72)
                    .text_size(12)
                    .text_color(t.foreground),
                ),
            )
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(div().flex_1().text_size(11).text_color(t.dim).child(draftHint))
                .child(
                  button("draft-save", saveLabel, this.hasText, (cx) =>
                    this.save(cx),
                  ),
                ),
            ),
        );
      })
      .when(showSubmit, (e) => {
        const submitLabel = this.sending
          ? "Sending…"
          : pending
            ? `Submit review (${pending})`
            : "Submit review";
        return e.child(
          v_flex()
            .flex_none()
            .p(10)
            .gap(8)
            .border_t(1)
            .border_color(t.border)
            .when(Boolean(this.status), (e) =>
              e.child(
                div()
                  .w_full()
                  .text_size(11)
                  .text_color(this.status.bad ? t.ansi1 : t.muted)
                  .child(this.status.text),
              ),
            )
            .when(pending > 0, (e) =>
              e.child(
                div()
                  .id("note")
                  .w_full()
                  .h(30)
                  .px(10)
                  .flex()
                  .items_center()
                  .rounded(8)
                  .border_1()
                  .border_color(t.border)
                  .cursor_text()
                  .on_mouse_down("left", stop)
                  .child(
                    Input.new(this.note)
                      .h_full()
                      .text_size(12)
                      .text_color(t.foreground),
                  ),
              ),
            )
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(11)
                    .text_color(t.muted)
                    .child(to),
                )
                .child(button("submit", submitLabel, canSend, (cx) => this.send(cx))),
            ),
        );
      })
      .when(showCommit, (e) =>
        e.child(
          v_flex()
            .flex_none()
            .p(10)
            .gap(6)
            .border_t(1)
            .border_color(t.border)
            .when(Boolean(this.commitError), (e) =>
              e.child(
                div()
                  .w_full()
                  .text_size(11)
                  .text_color(t.ansi1)
                  .child(this.commitError),
              ),
            )
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(
                  div()
                    .id("commit-message")
                    .flex_1()
                    .min_w(0)
                    .h(30)
                    .px(10)
                    .flex()
                    .items_center()
                    .rounded(8)
                    .border_1()
                    .border_color(this.typingCommit ? t.accent : t.border)
                    .cursor_text()
                    .on_mouse_down("left", stop)
                    .child(
                      Input.new(this.commitMsg)
                        .h_full()
                        .text_size(12)
                        .text_color(t.foreground),
                    ),
                )
                .child(
                  button(
                    "commit",
                    this.committing ? "Committing…" : "Commit",
                    canCommit,
                    (cx) => this.commit(cx),
                  ),
                ),
            ),
        ),
      );
  }
}
