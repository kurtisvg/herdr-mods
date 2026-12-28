// Run with: node --test review-panel/test/model.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  untab,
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
  shortQuote,
  formatReview,
  stateOf,
  unsent,
  replyFolder,
  parseReply,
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
  parseFrontmatter,
  markdownBlocks,
  markdownPreviewSegments,
  segmentOffsetToLines,
  segmentLinesToOffset,
  parseDiffChangedLines,
  parseUntrackedCounts,
  shortWhen,
  parseCommitLog,
  parseCommitFiles,
  fileChangeSignature,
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
  watchDir,
  watchBatchMatches,
  parseLineAnchor,
  resolveLink,
  liftPictures,
  splitMarkdown,
  editorLanguage,
  tokenizeLine,
  wrapSpans,
  wrapMarkdown,
  formatMarkdown,
  machineOf,
  sameSize,
  samePanel,
} from "../model.js";

const DIFF = [
  "@@ -10,5 +10,6 @@ def load(path):",
  " def load(path):",
  "-    return open(path).read()",
  "+    f = open(path)",
  "+    return f.read()",
  " ",
  " def save(path, text):",
  "@@ -40,3 +41,2 @@",
  " import os",
  "-import sys",
  " import re",
  "\\ No newline at end of file",
];

test("untab pads to 4-column stops", () => {
  assert.equal(untab("\tx"), "    x");
  assert.equal(untab("ab\tx"), "ab  x");
  assert.equal(untab("no tabs"), "no tabs");
});

test("fileRows numbers lines and drops the final newline and carriage returns", () => {
  assert.deepEqual(fileRows("a\r\nb\n"), [
    { kind: " ", n: 1, text: "a" },
    { kind: " ", n: 2, text: "b" },
  ]);
  assert.deepEqual(fileRows(""), [{ kind: " ", n: 1, text: "" }]);
});

test("diffRows numbers added and kept lines by the new file, removed lines by the old", () => {
  const rows = diffRows(DIFF);
  assert.deepEqual(
    rows.map((r) => `${r.kind}${r.n ?? ""}`),
    ["@", " 10", "-11", "+11", "+12", " 13", " 14", "@", " 41", "-41", " 42", ""],
  );
  assert.equal(rows[2].text, "    return open(path).read()");
  assert.equal(rows[5].text, "");
});

test("diffRows strips trailing carriage returns so CRLF quotes match fileRows", () => {
  const crlfDiff = ["@@ -1,1 +1,2 @@\r", " alpha\r", "+beta\r"];
  const dRows = diffRows(crlfDiff);
  const picked = selection(dRows, 1, 2, "a.txt");
  assert.deepEqual(picked.quote, ["alpha", "beta"]);
  assert.equal(outdated(picked, fileRows("alpha\r\nbeta\r\n")), false);
});

test("selection of current lines gives their range and plain text, in either order", () => {
  const rows = diffRows(DIFF);
  const want = {
    path: "a.py",
    from: 11,
    to: 12,
    removed: false,
    mixed: false,
    gap: false,
    quote: ["    f = open(path)", "    return f.read()"],
  };
  assert.deepEqual(selection(rows, 3, 4, "a.py"), want);
  assert.deepEqual(selection(rows, 4, 3, "a.py"), want);
});

test("selection of only removed lines uses the old numbers", () => {
  const got = selection(diffRows(DIFF), 2, 2, "a.py");
  assert.equal(got.removed, true);
  assert.equal(lines(got), "11 (removed)");
  assert.deepEqual(got.quote, ["    return open(path).read()"]);
});

test("selection mixing removed and current lines marks each quoted line", () => {
  const got = selection(diffRows(DIFF), 1, 3, "a.py");
  assert.deepEqual([got.from, got.to, got.removed, got.mixed], [10, 11, false, true]);
  assert.deepEqual(got.quote, [
    " def load(path):",
    "-    return open(path).read()",
    "+    f = open(path)",
  ]);
});

test("selection across two hunks notes the lines it skips", () => {
  const got = selection(diffRows(DIFF), 6, 8, "a.py");
  assert.deepEqual([got.from, got.to, got.gap], [14, 41, true]);
  assert.deepEqual(got.quote, ["def save(path, text):", "…", "import os"]);
});

test("selection of rows that are not lines is nothing", () => {
  assert.equal(selection(diffRows(DIFF), 0, 0, "a.py"), null);
  assert.equal(selection(diffRows(DIFF), 11, 11, "a.py"), null);
});

test("selection starting on a hunk header does not count as crossing one", () => {
  const got = selection(diffRows(DIFF), 0, 1, "a.py");
  assert.deepEqual([got.from, got.to, got.gap], [10, 10, false]);
});

test("where names the file and lines", () => {
  assert.equal(where({ path: "a.py", from: 3, to: 3 }), "a.py:3");
  assert.equal(where({ path: "a.py", from: 3, to: 9 }), "a.py:3-9");
  assert.equal(where({ path: "a.py", from: 3, to: 4, removed: true }), "a.py:3-4 (removed)");
});

test("locate finds the comment's last line on the right side of the diff", () => {
  const rows = diffRows(DIFF);
  assert.equal(locate({ from: 11, to: 12 }, rows), 4);
  assert.equal(locate({ from: 11, to: 11, removed: true }, rows), 2);
  assert.equal(locate({ from: 41, to: 41 }, rows), 8);
  assert.equal(locate({ from: 41, to: 41, removed: true }, rows), 9);
  assert.equal(locate({ from: 99, to: 99 }, rows), -1);
  assert.equal(locate({ from: 2, to: 2, removed: true }, fileRows("a\nb\nc")), -1);
});

test("outdated is true only when all the lines are shown and differ", () => {
  const c = { from: 2, to: 3, quote: ["b", "c"] };
  assert.equal(outdated(c, fileRows("a\nb\nc\nd")), false);
  assert.equal(outdated(c, fileRows("a\nb\nC\nd")), true);
  assert.equal(outdated(c, fileRows("a\nb")), false);
  assert.equal(outdated({ ...c, mixed: true }, fileRows("a\nX\nY")), false);
  assert.equal(outdated({ ...c, removed: true }, fileRows("a\nX\nY")), false);
});

test("sortComments orders by file, then line, then id", () => {
  const list = [
    { id: "c10", path: "b", from: 1 },
    { id: "c2", path: "a", from: 9 },
    { id: "c3", path: "a", from: 2 },
    { id: "c1", path: "b", from: 1 },
  ];
  assert.deepEqual(
    sortComments(list).map((c) => c.id),
    ["c3", "c2", "c1", "c10"],
  );
});

test("shortQuote keeps the first and last four lines of a long quote", () => {
  const quote = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
  assert.deepEqual(shortQuote(quote), [
    "l1",
    "l2",
    "l3",
    "l4",
    "… (22 more lines)",
    "l27",
    "l28",
    "l29",
    "l30",
  ]);
  assert.equal(shortQuote(quote.slice(0, 10)).length, 10);
});

test("formatReview writes the message the agent gets", () => {
  const text = formatReview({
    root: "/repo",
    note: " Fix these, then run the tests. ",
    comments: [
      {
        id: "c2",
        path: "README.md",
        from: 3,
        to: 3,
        quote: ["Run `make all`"],
        text: "The target is `make build`.\n",
      },
      {
        id: "c1",
        path: "src/app.py",
        from: 12,
        to: 14,
        quote: ["f = open(path)", "", "return f.read()"],
        text: "Close the file;\nuse a with block.",
      },
    ],
  });
  assert.equal(
    text,
    [
      "Review comments (2 files) in /repo",
      "",
      "Fix these, then run the tests.",
      "",
      "[c2] README.md:3",
      "> Run `make all`",
      "",
      "The target is `make build`.",
      "",
      "[c1] src/app.py:12-14",
      "> f = open(path)",
      ">",
      "> return f.read()",
      "",
      "Close the file;",
      "use a with block.",
    ].join("\n"),
  );
});

test("formatReview with one file and no note", () => {
  const text = formatReview({
    root: "/repo",
    note: "",
    comments: [
      { id: "c1", path: "a", from: 1, to: 1, removed: true, quote: ["x"], text: "why?" },
    ],
  });
  assert.equal(text, "Review comments (1 file) in /repo\n\n[c1] a:1 (removed)\n> x\n\nwhy?");
});

test("formatReview asks for replies when given a folder, and marks follow-ups and reopened comments", () => {
  const text = formatReview({
    root: "/repo",
    note: "",
    replies: "/home/me/.herdr/review/repo-abc123",
    comments: [
      { id: "c3", path: "a", from: 1, to: 1, quote: ["x"], text: "new comment" },
      {
        id: "c1",
        path: "a",
        from: 5,
        to: 5,
        quote: ["y"],
        text: "first comment",
        state: "open",
        reply: "Not what I meant.",
      },
      {
        id: "c2",
        path: "b",
        from: 2,
        to: 2,
        quote: ["z"],
        text: "second comment",
        state: "open",
        resend: true,
      },
    ],
  });
  assert.equal(
    text,
    [
      "Review comments (2 files) in /repo",
      "Reply to each comment by writing a file named after its id, such as c3.md, in /home/me/.herdr/review/repo-abc123/",
      'Start the file with the line "Status: resolved" if the comment is dealt with, or "Status: open" if you need my answer. Then your reply.',
      "",
      "[c3] a:1",
      "> x",
      "",
      "new comment",
      "",
      "[c1] a:5 (follow-up)",
      "> y",
      "",
      "Not what I meant.",
      "",
      "[c2] b:2 (reopened)",
      "> z",
      "",
      "second comment",
    ].join("\n"),
  );
});

test("unsent is the drafts, the follow-ups and the reopened", () => {
  const list = [
    { id: "c1" },
    { id: "c2", state: "open" },
    { id: "c3", state: "open", reply: "more" },
    { id: "c4", state: "open", resend: true },
    { id: "c5", state: "resolved" },
    { id: "c6", state: "draft" },
  ];
  assert.deepEqual(
    unsent(list).map((c) => c.id),
    ["c1", "c3", "c4", "c6"],
  );
  assert.equal(stateOf(list[0]), "draft");
});

test("replyFolder is inside the reviewed folder", () => {
  assert.equal(
    replyFolder("/Users/me/work/repo", "0a1b2c3d"),
    "/Users/me/work/repo/.herdr/review/0a1b2c3d",
  );
  assert.equal(
    replyFolder("/Users/me/work/repo/", "0a1b2c3d"),
    "/Users/me/work/repo/.herdr/review/0a1b2c3d",
  );
});

test("parseReply reads the status line, however it is dressed", () => {
  assert.deepEqual(parseReply("Status: resolved\nFixed with a with block.\n"), {
    status: "resolved",
    text: "Fixed with a with block.",
  });
  assert.deepEqual(
    parseReply("**Status:** open\r\n\r\nWhich target did you mean?"),
    { status: "open", text: "Which target did you mean?" },
  );
  assert.deepEqual(parseReply("status: Resolved"), { status: "resolved", text: "" });
  assert.deepEqual(parseReply("Status: done - see below\nok"), {
    status: "resolved",
    text: "ok",
  });
  assert.deepEqual(parseReply("Just an answer.\nStatus: resolved"), {
    status: null,
    text: "Just an answer.\nStatus: resolved",
  });
});

test("applyReply adds the reply once and sets the state", () => {
  const c = { id: "c1", state: "open", text: "why?" };
  assert.equal(applyReply(c, "Status: resolved\nFixed.", 1), true);
  assert.deepEqual(
    [c.state, c.thread],
    ["resolved", [{ by: "agent", text: "Fixed.", at: 1 }]],
  );
  // Re-reading the same file before re-sending leaves reopened state intact.
  c.state = "open";
  c.resend = true;
  assert.equal(applyReply(c, "Status: resolved\nFixed.", 2), false);
  assert.equal(c.state, "open");
  // A rewritten reply replaces the agent's last one. A reply after mine appends.
  assert.equal(applyReply(c, "Status: open\nFixed, I think?", 3), true);
  assert.deepEqual(c.thread, [{ by: "agent", text: "Fixed, I think?", at: 3 }]);
  c.thread.push({ by: "me", text: "No.", at: 4 });
  applyReply(c, "Status: resolved\nNow fixed.", 5);
  assert.deepEqual(
    c.thread.map((m) => m.by),
    ["agent", "me", "agent"],
  );
  assert.equal(c.state, "resolved");

  // A new resolved reply clears resend. A queued follow-up keeps the comment open.
  c.state = "open";
  c.resend = true;
  applyReply(c, "Status: resolved\nDone again.", 6);
  assert.equal(c.state, "resolved");
  assert.equal(c.resend, undefined);
  c.reply = "One more thing.";
  applyReply(c, "Status: resolved\nUpdated.", 7);
  assert.equal(c.state, "open");
  assert.equal(c.resolvedAt, undefined);
});

test("applyReply ignores drafts, empty files, and leaves the state alone without a status line", () => {
  assert.equal(applyReply({ id: "c1" }, "Status: resolved\nx", 1), false);
  const c = { id: "c2", state: "open" };
  assert.equal(applyReply(c, "  \n", 1), false);
  assert.equal(applyReply(c, "Looking into it.", 1), true);
  assert.equal(c.state, "open");
});

test("markSent opens everything sent and moves follow-ups into the thread", () => {
  const list = [
    { id: "c1" },
    {
      id: "c2",
      state: "resolved",
      reply: "again",
      resend: true,
      thread: [{ by: "agent", text: "done", at: 1 }],
    },
    {
      id: "c3",
      state: "open",
      resend: true,
      thread: [{ by: "agent", text: "fixed", at: 1 }],
    },
  ];
  markSent(list, 9);
  assert.deepEqual(list[0], { id: "c1", state: "open" });
  assert.deepEqual(list[1], {
    id: "c2",
    state: "open",
    thread: [
      { by: "agent", text: "done", at: 1 },
      { by: "me", text: "again", at: 9 },
    ],
  });
  assert.deepEqual(list[2].thread[1], { by: "me", text: "Reopened.", at: 9 });
  applyReply(list[2], "Status: resolved\nfixed properly", 10);
  assert.deepEqual(
    list[2].thread.map((m) => m.text),
    ["fixed", "Reopened.", "fixed properly"],
  );
});

// ---------------------------------------------------------------- sets

const tabs = (map) => (id) => map[id];
const always = () => true;

test("findSet is per tab, machine and folder", () => {
  const sets = [
    newSet("t1", null, "/a", "k1"),
    newSet("t2", null, "/a", "k2"),
    newSet("t1", "vps", "/a", "k3"),
    newSet("t1", null, "/b", "k4"),
  ];
  assert.equal(findSet(sets, "t1", null, "/a").key, "k1");
  assert.equal(findSet(sets, "t2", null, "/a").key, "k2");
  assert.equal(findSet(sets, "t1", "vps", "/a").key, "k3");
  assert.equal(findSet(sets, "t1", undefined, "/b").key, "k4");
  assert.equal(findSet(sets, "t3", null, "/a"), undefined);
});

test("migrate turns the old per-folder store into closed sets", () => {
  let n = 0;
  const sets = migrate(
    {
      "|/repo": { seq: 4, note: "", comments: [{ id: "c2" }] },
      "vps|/x": { seq: 1, note: "hi", comments: [] },
      "|/empty": { seq: 3, note: "", comments: [] },
    },
    100,
    () => `k${++n}`,
  );
  assert.deepEqual(
    sets.map((s) => [
      s.key,
      s.tab,
      s.on,
      s.root,
      s.seq,
      s.closedAt,
      s.comments.length,
    ]),
    [
      ["k1", null, null, "/repo", 4, 100, 1],
      ["k2", null, "vps", "/x", 1, 100, 0],
    ],
  );
});

test("sweep follows tab names and marks a set closed when its tab is gone", () => {
  const set = { ...newSet("t1", null, "/a", "k1"), comments: [{ id: "c1" }] };
  const sets = [set];
  assert.equal(
    sweep(sets, tabs({ t1: { name: "fix login", named: true } }), always, 10),
    true,
  );
  assert.deepEqual([set.name, set.named, set.closedAt], ["fix login", true, undefined]);
  assert.equal(
    sweep(sets, tabs({ t1: { name: "fix login", named: true } }), always, 11),
    false,
  );
  assert.equal(sweep(sets, tabs({}), () => false, 12), false);
  assert.equal(set.closedAt, undefined);
  assert.equal(sweep(sets, tabs({}), always, 13), true);
  assert.equal(set.closedAt, 13);
  sweep(sets, tabs({ t1: { name: "fix login", named: true } }), always, 14);
  assert.equal(set.closedAt, undefined);
});

test("sweep clears closed sets after 30 days, empty closed sets at once, and old resolved comments", () => {
  const old = {
    ...newSet("gone", null, "/a", "k1"),
    comments: [{ id: "c1" }],
    closedAt: 1,
  };
  const empty = { ...newSet("gone2", null, "/a", "k2"), closedAt: 30 * DAY };
  const open = {
    ...newSet("t1", null, "/a", "k3"),
    comments: [
      { id: "c1", state: "resolved", resolvedAt: 1 },
      { id: "c2", state: "resolved", resolvedAt: 29 * DAY },
      { id: "c3", state: "open" },
      { id: "c4", state: "resolved" },
    ],
  };
  const sets = [old, empty, open];
  sweep(sets, tabs({ t1: { name: "1", named: false } }), always, 30 * DAY + 2);
  assert.deepEqual(
    sets.map((s) => s.key),
    ["k3"],
  );
  assert.deepEqual(
    open.comments.map((c) => c.id),
    ["c2", "c3", "c4"],
  );
  assert.equal(open.comments[2].resolvedAt, 30 * DAY + 2);

  const loose = newSet("", null, "/a", "k4");
  const legacy = {
    ...newSet(null, null, "/a", "k5"),
    comments: [{ id: "c1" }],
    closedAt: 30 * DAY,
  };
  const more = [loose, legacy];
  sweep(more, tabs({}), always, 30 * DAY + 2);
  assert.deepEqual(
    more.map((s) => [s.key, Boolean(s.closedAt)]),
    [
      ["k4", false],
      ["k5", true],
    ],
  );
});

test("adoptable picks the one closed set whose tab had the same given name", () => {
  const closed = {
    ...newSet("old", null, "/a", "k1"),
    name: "fix login",
    named: true,
    comments: [{ id: "c1" }],
    closedAt: 1,
  };
  const sets = [closed];
  assert.equal(adoptable(sets, "new", "fix login", true, null, "/a"), closed);
  assert.equal(adoptable(sets, "new", "fix login", false, null, "/a"), null);
  assert.equal(adoptable(sets, "new", "other", true, null, "/a"), null);
  assert.equal(adoptable(sets, "new", "fix login", true, null, "/b"), null);
  assert.equal(adoptable(sets, "new", "fix login", true, "vps", "/a"), null);
  sets.push({
    ...newSet("old2", null, "/a", "k2"),
    name: "fix login",
    named: true,
    comments: [{ id: "c1" }],
    closedAt: 2,
  });
  assert.equal(adoptable(sets, "new", "fix login", true, null, "/a"), null);
  sets.pop();
  sets.push({ ...newSet("new", null, "/a", "k3"), comments: [{ id: "c1" }] });
  assert.equal(adoptable(sets, "new", "fix login", true, null, "/a"), null);
  assert.equal(
    adoptable([{ ...closed, named: false }], "new", "fix login", true, null, "/a"),
    null,
  );
});

test("attach hands a closed set to a tab, renumbering when the tab has comments already", () => {
  const closed = () => ({
    ...newSet("old", null, "/a", "k1"),
    seq: 2,
    note: "old note",
    comments: [{ id: "c1", seen: "x" }, { id: "c2" }],
    closedAt: 1,
  });
  let from = closed();
  let sets = [from, newSet("new", null, "/a", "k9")];
  assert.equal(attach(sets, from, "new", null, "/a"), from);
  assert.deepEqual(
    [
      sets.length,
      from.tab,
      from.closedAt,
      from.key,
      from.comments.map((c) => c.id),
    ],
    [1, "new", undefined, "k1", ["c1", "c2"]],
  );

  from = closed();
  const own = { ...newSet("new", null, "/a", "k9"), seq: 5, comments: [{ id: "c5" }] };
  sets = [from, own];
  assert.equal(attach(sets, from, "new", null, "/a"), own);
  assert.deepEqual(
    [
      sets.length,
      own.seq,
      own.comments.map((c) => c.id),
      own.comments[1].seen,
    ],
    [1, 7, ["c5", "c6", "c7"], undefined],
  );
  // Attaching a set that is no longer in `sets` changes nothing.
  const detached = closed();
  assert.equal(attach(sets, detached, "new", null, "/a"), own);
  assert.equal(sets.length, 1);
});

test("applyReply records when a comment was resolved", () => {
  const c = { id: "c1", state: "open" };
  applyReply(c, "Status: resolved\nok", 50);
  assert.equal(c.resolvedAt, 50);
  applyReply(c, "Status: open\nactually no", 60);
  assert.equal(c.resolvedAt, undefined);
});

// ---------------------------------------------------------------- markdown, drawn

const MD = [
  "# Title", // 1
  "", // 2
  "A paragraph that", // 3
  "runs over two lines.", // 4
  "", // 5
  "## Section", // 6
  "- first item", // 7
  "  - nested under it", // 8
  "- second item", // 9
  "", // 10
  "  still the second item", // 11
  "", // 12
  "1. one", // 13
  "2. two", // 14
  "", // 15
  "| a | b |", // 16
  "|---|---|", // 17
  "| 1 | 2 |", // 18
  "", // 19
  "```js", // 20
  "const x = 1;", // 21
  "", // 22
  "# not a heading", // 23
  "```", // 24
  "> a quote", // 25
  "carried on", // 26
  "", // 27
  "```mermaid", // 28
  "graph TD", // 29
  "  A --> B", // 30
  "```", // 31
  "Setext", // 32
  "------", // 33
  "---", // 34
  "last line", // 35
].join("\n");

test("markdownBlocks splits a file into the blocks a reader sees, with their lines", () => {
  const blocks = markdownBlocks(MD + "\n");
  assert.deepEqual(
    blocks.map((b) => `${b.kind} ${b.from}-${b.to}`),
    [
      "md 1-1",
      "md 3-4",
      "md 6-6",
      "md 7-7",
      "md 8-8",
      "md 9-9",
      "md 11-11",
      "md 13-13",
      "md 14-14",
      "table-row 16-17",
      "table-row 18-18",
      "code 21-21",
      "code 22-22",
      "code 23-23",
      "md 25-26",
      "mermaid 28-31",
      "md 32-33",
      "md 34-34",
      "md 35-35",
    ],
  );
  assert.equal(blocks[1].text, "A paragraph that\nruns over two lines.");
  assert.equal(blocks[1].para, true);
  assert.equal(blocks[3].text, "- first item");
  assert.equal(blocks[3].listItem, true);
  assert.equal(blocks[3].listDepth, undefined);
  assert.equal(blocks[4].text, "- nested under it");
  assert.equal(blocks[4].listItem, true);
  assert.equal(blocks[4].listDepth, 1);
  assert.equal(blocks[5].text, "- second item");
  assert.equal(blocks[5].listItem, true);
  assert.equal(blocks[6].text, "still the second item");
  assert.equal(blocks[6].para, true);
  assert.equal(blocks[6].listDepth, 1);
  assert.deepEqual(blocks[9].cells, ["a", "b"]);
  assert.equal(blocks[9].header, true);
  assert.deepEqual(blocks[10].cells, ["1", "2"]);
  assert.equal(blocks[10].header, false);
  assert.deepEqual(
    blocks.slice(11, 14).map((b) => [b.lang, b.codeGroup, b.text]),
    [
      ["js", 1, "const x = 1;"],
      ["js", 1, ""],
      ["js", 1, "# not a heading"],
    ],
  );
  assert.equal(blocks[14].para, true);
  assert.equal(blocks[15].code, "graph TD\n  A --> B");
  assert.equal(blocks[16].text, "Setext\n------");
  assert.equal(blocks[16].para, undefined);
  for (let i = 1; i < blocks.length; i++) {
    assert.ok(blocks[i].from > blocks[i - 1].to);
  }
});

test("markdownBlocks keeps an unclosed fence to the end, and handles an empty file", () => {
  const open = markdownBlocks("text\n\n```mermaid\ngraph TD\n  A --> B");
  assert.deepEqual(
    open.map((b) => `${b.kind} ${b.from}-${b.to}`),
    ["md 1-1", "mermaid 3-5"],
  );
  assert.equal(open[1].code, "graph TD\n  A --> B");
  assert.deepEqual(markdownBlocks(""), []);
  assert.deepEqual(markdownBlocks("\n\n"), []);
});

test("wrapParagraphBlock reflows paragraphs to pixel width, maps source lines, and balances inline formatting", () => {
  const [para] = markdownBlocks(
    "This has **bold text that\nwraps onto** the next line with [a link](https://example.com/very/long/url) and more words.",
  );
  // Wide pane: joins the two source lines into a single visual line.
  const wide = wrapParagraphBlock(para, 900, 1);
  assert.equal(wide.length, 1);
  assert.equal(wide[0], para);

  // Narrow pane: reflows into multiple visual lines with balanced `**` and source line ranges.
  const narrow = wrapParagraphBlock(para, 220, 7);
  assert.ok(narrow.length >= 3);
  assert.ok(narrow.every((b) => b.paraGroup === 7));
  assert.equal(narrow[0].from, 1);
  assert.equal(narrow[narrow.length - 1].to, 2);
  // Bold is balanced on every line where it appears.
  for (const b of narrow) {
    const count = (b.text.match(/\*\*/g) ?? []).length;
    assert.equal(count % 2, 0, `unbalanced bold in: ${b.text}`);
  }
  // Link stays intact as one atomic token.
  assert.ok(narrow.some((b) => b.text.includes("[a link](https://example.com/very/long/url)")));

  // Explicit hard line breaks (`  \n`) always split even on a wide pane.
  const [hard] = markdownBlocks("Line one  \nLine two");
  const splitHard = wrapParagraphBlock(hard, 900, 2);
  assert.deepEqual(
    splitHard.map((b) => [b.from, b.to, b.text]),
    [
      [1, 1, "Line one"],
      [2, 2, "Line two"],
    ],
  );

  // Top-level and nested list items each wrap with depth-appropriate markers.
  const listBlocks = markdownBlocks(
    "- A very long bullet sentence with **bold words that wrap** across visual lines.\n" +
      "1. A numbered item that also wraps across multiple visual lines here.\n" +
      "- [x] A completed task item that wraps across multiple visual lines.\n" +
      "- Parent item\n" +
      "  - Nested child item that also wraps onto a second visual line here.\n" +
      "    - Grandchild item\n",
  );
  assert.equal(listBlocks[0].listItem, true);
  assert.equal(listBlocks[1].listItem, true);
  assert.equal(listBlocks[2].listItem, true);
  assert.equal(listBlocks[3].listItem, true);
  assert.equal(listBlocks[3].listDepth, undefined);
  assert.equal(listBlocks[4].listItem, true);
  assert.equal(listBlocks[4].listDepth, 1);
  assert.equal(listBlocks[5].listItem, true);
  assert.equal(listBlocks[5].listDepth, 2);

  const wrappedBullet = wrapParagraphBlock(listBlocks[0], 220, 10);
  assert.ok(wrappedBullet.length >= 2);
  assert.equal(wrappedBullet[0].listMarker, "•");
  assert.equal(wrappedBullet[1].listMarker, "");
  assert.equal(wrappedBullet[0].listIndent, wrappedBullet[1].listIndent);
  assert.ok(wrappedBullet[0].listIndent >= 18);

  const wrappedNum = wrapParagraphBlock(listBlocks[1], 220, 11);
  assert.ok(wrappedNum.length >= 2);
  assert.equal(wrappedNum[0].listMarker, "1.");
  assert.equal(wrappedNum[1].listMarker, "");

  const wrappedTask = wrapParagraphBlock(listBlocks[2], 220, 12);
  assert.ok(wrappedTask.length >= 2);
  assert.equal(wrappedTask[0].listMarker, "☑");

  const wrappedChild = wrapParagraphBlock(listBlocks[4], 200, 13);
  assert.ok(wrappedChild.length >= 2);
  assert.equal(wrappedChild[0].listMarker, "◦");
  assert.equal(wrappedChild[1].listMarker, "");
  assert.ok(wrappedChild.every((b) => b.listDepth === 1));

  const wrappedGrandchild = wrapParagraphBlock(listBlocks[5], 220, 14);
  assert.equal(wrappedGrandchild.length, 1);
  assert.equal(wrappedGrandchild[0].listMarker, "▪");
  assert.equal(wrappedGrandchild[0].listDepth, 2);
});

test("markdownBlocks splits nested lists and indented item bodies with exact lines and depths", () => {
  const md = [
    "- Parent item", // 1
    "  continues here", // 2
    "  - Child one", // 3
    "    continues child one", // 4
    "    - Grandchild", // 5
    "  - [ ] Child task", // 6
    "- Four-space parent", // 7
    "    - Four-space child", // 8
    "        - Four-space grandchild", // 9
    "    - Four-space sibling", // 10
    "- Tab parent", // 11
    "\t- Tab child", // 12
    "\t\t- Tab grandchild", // 13
    "1. Step one", // 14
    "", // 15
    "   ```sh", // 16
    "   echo hi", // 17
    "", // 18
    "   echo bye", // 19
    "   ```", // 20
    "", // 21
    "   Trailing paragraph.", // 22
    "   1. Nested step", // 23
    "2. Step two", // 24
    "   | A | B |", // 25
    "   |---|---|", // 26
    "   | 1 | 2 |", // 27
    "   > Quoted inside step", // 28
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => [
      b.kind,
      b.from,
      b.to,
      b.listDepth ?? 0,
      Boolean(b.listItem),
      Boolean(b.para),
      b.quote ?? 0,
      b.text,
    ]),
    [
      ["md", 1, 2, 0, true, false, 0, "- Parent item\n  continues here"],
      ["md", 3, 4, 1, true, false, 0, "- Child one\n  continues child one"],
      ["md", 5, 5, 2, true, false, 0, "- Grandchild"],
      ["md", 6, 6, 1, true, false, 0, "- [ ] Child task"],
      ["md", 7, 7, 0, true, false, 0, "- Four-space parent"],
      ["md", 8, 8, 1, true, false, 0, "- Four-space child"],
      ["md", 9, 9, 2, true, false, 0, "- Four-space grandchild"],
      ["md", 10, 10, 1, true, false, 0, "- Four-space sibling"],
      ["md", 11, 11, 0, true, false, 0, "- Tab parent"],
      ["md", 12, 12, 1, true, false, 0, "- Tab child"],
      ["md", 13, 13, 2, true, false, 0, "- Tab grandchild"],
      ["md", 14, 14, 0, true, false, 0, "1. Step one"],
      ["code", 17, 17, 1, false, false, 0, "echo hi"],
      ["code", 18, 18, 1, false, false, 0, ""],
      ["code", 19, 19, 1, false, false, 0, "echo bye"],
      ["md", 22, 22, 1, false, true, 0, "Trailing paragraph."],
      ["md", 23, 23, 1, true, false, 0, "1. Nested step"],
      ["md", 24, 24, 0, true, false, 0, "2. Step two"],
      ["table-row", 25, 26, 1, false, false, 0, "| A | B |\n|---|---|"],
      ["table-row", 27, 27, 1, false, false, 0, "| 1 | 2 |"],
      ["md", 28, 28, 1, false, true, 1, "Quoted inside step"],
    ],
  );
  assert.equal(blocks[12].lang, "sh");
});

test("markdownBlocks handles indented sibling lists, unclosed list fences, setext headings, and indented code", () => {
  const md = [
    "  - Indented top one", // 1
    "  - Indented top two", // 2
    "", // 3
    "- With fence", // 4
    "  ```js", // 5
    "  x();", // 6
    "after fence", // 7
    "", // 8
    "- With indented code", // 9
    "", // 10
    "      indentedCode()", // 11
    "", // 12
    "1. Heading", // 13
    "   ---", // 14
    "", // 15
    "   Body under heading", // 16
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => [
      b.kind,
      b.from,
      b.to,
      b.listDepth ?? 0,
      Boolean(b.listItem),
      Boolean(b.para),
      b.text,
    ]),
    [
      ["md", 1, 1, 0, true, false, "- Indented top one"],
      ["md", 2, 2, 0, true, false, "- Indented top two"],
      ["md", 4, 4, 0, true, false, "- With fence"],
      ["code", 6, 6, 1, false, false, "x();"],
      ["md", 7, 7, 0, false, true, "after fence"],
      ["md", 9, 9, 0, true, false, "- With indented code"],
      ["md", 11, 11, 1, false, false, "    indentedCode()"],
      ["md", 13, 14, 0, false, false, "1. Heading\n   ---"],
      ["md", 16, 16, 1, false, true, "Body under heading"],
    ],
  );
});

test("markdownBlocks splits fenced code blocks per line, including empty and unclosed fences", () => {
  const md = [
    "```python", // 1
    "def hi():", // 2
    "", // 3
    "    return 1", // 4
    "```", // 5
    "", // 6
    "```", // 7
    "```", // 8
    "", // 9
    "~~~sh", // 10
    "echo a", // 11
    "echo b", // 12
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.from, b.to, b.lang, b.codeGroup, b.text]),
    [
      ["code", 2, 2, "python", 1, "def hi():"],
      ["code", 3, 3, "python", 1, ""],
      ["code", 4, 4, "python", 1, "    return 1"],
      ["code", 7, 8, "", 2, ""],
      ["code", 11, 11, "sh", 3, "echo a"],
      ["code", 12, 12, "sh", 3, "echo b"],
    ],
  );
});

test("markdownBlocks splits GFM tables per row with alignments, weights, and fallback", () => {
  const md = [
    "| Name | Score | Notes |", // 1
    "| :--- | :---: | ---: |", // 2
    "| Alice | 10 | `a|b` |", // 3
    "| Bob | 20 | ok |", // 4
    "", // 5
    "| just a pipe line |", // 6
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.from, b.to, b.tableGroup ?? 0]),
    [
      ["table-row", 1, 2, 1],
      ["table-row", 3, 3, 1],
      ["table-row", 4, 4, 1],
      ["md", 6, 6, 0],
    ],
  );
  assert.equal(blocks[0].header, true);
  assert.equal(blocks[1].header, false);
  assert.deepEqual(blocks[0].alignments, ["left", "center", "right"]);
  assert.deepEqual(blocks[1].cells, ["Alice", "10", "`a|b`"]);
  assert.deepEqual(blocks[0].weights, blocks[1].weights);
  assert.deepEqual(blocks[1].weights, blocks[2].weights);

  const withPic = markdownBlocks(
    "| A | B |\n|---|---|\n| ![one](a.png) | two |\n",
    (src) => pictureFile(src, "/repo/docs"),
  );
  assert.deepEqual(withPic[1].shownCells, ["", "two"]);
  assert.equal(withPic[1].pictures.length, 1);
  assert.equal(withPic[1].pictures[0].path, "/repo/docs/a.png");
});

test("markdownBlocks splits multi-paragraph and multi-part quotes with exact line ranges", () => {
  const md = [
    "> ## Quoted Heading", // 1
    "> First paragraph", // 2
    "> continues here.", // 3
    ">", // 4
    "> Second paragraph.", // 5
    ">", // 6
    "> - first item", // 7
    "> - second item", // 8
    ">", // 9
    ">   still second", // 10
    ">", // 11
    "> ```js", // 12
    "> const a = 1;", // 13
    ">", // 14
    "> const b = 2;", // 15
    "> ```", // 16
    "> | x | y |", // 17
    "> |---|---|", // 18
    "> | 1 | 2 |", // 19
    "> ---", // 20
    "> ```mermaid", // 21
    "> graph TD", // 22
    ">   A --> B", // 23
    "> ```", // 24
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => `${b.kind} ${b.from}-${b.to} q${b.quote}g${b.quoteGroup}`),
    [
      "md 1-1 q1g1",
      "md 2-3 q1g1",
      "md 5-5 q1g1",
      "md 7-7 q1g1",
      "md 8-8 q1g1",
      "md 10-10 q1g1",
      "code 13-13 q1g1",
      "code 14-14 q1g1",
      "code 15-15 q1g1",
      "table-row 17-18 q1g1",
      "table-row 19-19 q1g1",
      "md 20-20 q1g1",
      "mermaid 21-24 q1g1",
    ],
  );
  assert.equal(blocks[0].text, "## Quoted Heading");
  assert.equal(blocks[1].text, "First paragraph\ncontinues here.");
  assert.equal(blocks[1].para, true);
  assert.equal(blocks[4].text, "- second item");
  assert.equal(blocks[4].listItem, true);
  assert.equal(blocks[5].text, "still second");
  assert.equal(blocks[5].para, true);
  assert.equal(blocks[5].listDepth, 1);
  assert.deepEqual(
    blocks.slice(6, 9).map((b) => [b.lang, b.codeGroup, b.text]),
    [
      ["js", 1, "const a = 1;"],
      ["js", 1, ""],
      ["js", 1, "const b = 2;"],
    ],
  );
  assert.deepEqual(blocks[9].cells, ["x", "y"]);
  assert.deepEqual(blocks[10].cells, ["1", "2"]);
  assert.equal(blocks[12].code, "graph TD\n  A --> B");
  assert.equal(blockFor(blocks, 4), 1);
});

test("markdownBlocks tracks nested quote depth and separates distinct quote groups", () => {
  const md = [
    "> Outer one", // 1
    ">", // 2
    "> > Inner one", // 3
    "> >", // 4
    "> > Inner two", // 5
    ">", // 6
    "> Outer two", // 7
    "", // 8
    "> Separate quote", // 9
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => [b.from, b.to, b.quote, b.quoteGroup, b.text]),
    [
      [1, 1, 1, 1, "Outer one"],
      [3, 3, 2, 1, "Inner one"],
      [5, 5, 2, 1, "Inner two"],
      [7, 7, 1, 1, "Outer two"],
      [9, 9, 1, 2, "Separate quote"],
    ],
  );
});

test("markdownBlocks limits quote lazy continuation to plain paragraphs", () => {
  const md = [
    "> # Heading", // 1
    "outside heading", // 2
    "", // 3
    "> ```js", // 4
    "> x()", // 5
    "> ```", // 6
    "outside fence", // 7
    "", // 8
    ">", // 9
    "> body", // 10
    ">", // 11
    "outside empty", // 12
    "", // 13
    "> Title", // 14
    "> -----", // 15
    "outside setext", // 16
    "", // 17
    "> Quoted line", // 18
    "===", // 19
  ].join("\n");
  const blocks = markdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => [b.from, b.to, b.quote ?? 0, b.text]),
    [
      [1, 1, 1, "# Heading"],
      [2, 2, 0, "outside heading"],
      [5, 5, 1, "x()"],
      [7, 7, 0, "outside fence"],
      [10, 10, 1, "body"],
      [12, 12, 0, "outside empty"],
      [14, 15, 1, "Title\n-----"],
      [16, 16, 0, "outside setext"],
      [18, 18, 1, "Quoted line"],
      [19, 19, 0, "==="],
    ],
  );
});

test("markdownBlocks strips tabbed quote markers and drops empty-only quotes", () => {
  assert.deepEqual(markdownBlocks(">\n>"), []);
  const tabbed = markdownBlocks(">\tindented");
  assert.deepEqual(
    tabbed.map((b) => [b.from, b.to, b.quote, b.text]),
    [[1, 1, 1, "   indented"]],
  );
});

test("markdownBlocks lifts pictures inside split quote blocks without stray markers", () => {
  const blocks = markdownBlocks(
    "> Intro\n>\n> ![Shot](images/a.png)\n",
    (src) => pictureFile(src, "/repo/docs"),
  );
  assert.equal(blocks.length, 2);
  assert.deepEqual(
    blocks.map((b) => [b.from, b.to, b.quote, b.quoteGroup]),
    [
      [1, 1, 1, 1],
      [3, 3, 1, 1],
    ],
  );
  assert.equal(blocks[1].shown, "");
  assert.equal(blocks[1].pictures.length, 1);
  assert.equal(blocks[1].pictures[0].path, "/repo/docs/images/a.png");
});

test("blockFor finds the block of a line, or the one before a blank line", () => {
  const blocks = markdownBlocks(MD);
  assert.equal(blockFor(blocks, 4), 1);
  assert.equal(blockFor(blocks, 5), 1);
  assert.equal(blockFor(blocks, 30), 15);
  assert.equal(blockFor(blocks, 99), 18);
  assert.equal(blockFor(markdownBlocks("\n\ntext"), 1), -1);
});

test("bareFences strips opening fence languages, including in lists and quotes, without touching examples", () => {
  assert.equal(bareFences("```sh\ngit clone x\n```"), "```\ngit clone x\n```");
  assert.equal(bareFences('~~~ts title="a.ts"\nconst x = 1;\n~~~'), "~~~\nconst x = 1;\n~~~");
  assert.equal(
    bareFences("1. Link the mod:\n\n   ```sh\n   ./plugin.sh link\n   ```"),
    "1. Link the mod:\n\n   ```\n   ./plugin.sh link\n   ```",
  );
  assert.equal(
    bareFences("1. Link the mod:\n\n    ```python\n    print(1)\n    ```"),
    "1. Link the mod:\n\n    ```\n    print(1)\n    ```",
  );
  assert.equal(
    bareFences('> ```json\n> {"a": 1}\n> ```'),
    '> ```\n> {"a": 1}\n> ```',
  );
  assert.equal(
    bareFences("```text\n> quoted\n> ```\n```\n```js\nx\n```"),
    "```\n> quoted\n> ```\n```\n```\nx\n```",
  );
  assert.equal(
    bareFences("````md\n```sh\necho hi\n```\n````"),
    "````\n```sh\necho hi\n```\n````",
  );
  assert.equal(
    bareFences("```mermaid``` in a sentence\n\n```sh\nls\n```"),
    "```mermaid``` in a sentence\n\n```\nls\n```",
  );
  assert.equal(
    bareFences("Example:\n\n    ```sh\n    echo hi\n    ```"),
    "Example:\n\n    ```sh\n    echo hi\n    ```",
  );
  assert.equal(
    bareFences("1. Heading\n   ---\n\n    ```sh\n    echo hi\n    ```"),
    "1. Heading\n   ---\n\n    ```\n    echo hi\n    ```",
  );
  assert.match(textKey("hello"), /^[0-9a-f]{8}$/);
  assert.equal(textKey("hello"), textKey("hello"));
  assert.notEqual(textKey("hello"), textKey("world"));
});

test("bareFences returns text that has no fence marker unchanged", () => {
  const plain = [
    "# Title\r",
    "- item with `code` and ``two`` backticks",
    "> quote with ~~struck~~ text",
    "",
    "    indented code",
  ].join("\n");
  assert.equal(bareFences(plain), plain);
  assert.equal(bareFences(""), "");
});

test("isMarkdown goes by the file name", () => {
  assert.equal(isMarkdown("docs/README.md"), true);
  assert.equal(isMarkdown("a.MDX"), true);
  assert.equal(isMarkdown("a.md.txt"), false);
  assert.equal(isMarkdown(null), false);
});

test("pictureFile finds a picture's file from the folder of the document that names it", () => {
  assert.equal(pictureFile("images/a.png", "/repo/docs"), "/repo/docs/images/a.png");
  assert.equal(
    pictureFile("../images/a%20b.png?raw=1#top", "/repo/docs"),
    "/repo/images/a b.png",
  );
  assert.equal(pictureFile("100%-done.md", "/repo/docs"), "/repo/docs/100%-done.md");
  assert.equal(pictureFile("</abs/a.png>", "/repo"), "/abs/a.png");
  assert.equal(pictureFile("file:///abs/a.png", null), "/abs/a.png");
  assert.equal(pictureFile("file://localhost/abs/a.png", null), "/abs/a.png");
  assert.equal(pictureFile("file://remotehost/abs/a.png", "/repo"), null);
  assert.equal(pictureFile("https://example.com/a.png", "/repo"), null);
  assert.equal(pictureFile("mailto:user@example.com", "/repo"), null);
  assert.equal(pictureFile("//example.com/a.png", "/repo"), null);
  assert.equal(pictureFile("#section", "/repo"), null);
  assert.equal(pictureFile("a.png", null), null);
});

test("liftPictures takes pictures out of a block and says where their files are", () => {
  const wherePic = (src) => pictureFile(src, "/repo/docs");
  assert.deepEqual(liftPictures("![Alone](a.png)", wherePic), {
    text: "",
    pictures: [{ path: "/repo/docs/a.png", src: "a.png", alt: "Alone", width: null }],
  });
  assert.equal(
    liftPictures("See ![the shot](a.png) here.", wherePic).text,
    "See the shot here.",
  );
  const two = liftPictures(
    'Intro.\n<img src="a.png" width="233" alt="A"> <img src="../b.png">\nAfter.',
    wherePic,
  );
  assert.equal(two.text, "Intro.\nAfter.");
  assert.deepEqual(
    two.pictures.map((p) => [p.path, p.alt, p.width]),
    [
      ["/repo/docs/a.png", "A", 233],
      ["/repo/b.png", "", null],
    ],
  );
  assert.equal(
    liftPictures("| ![one](a.png) | ![two](b.png) |", wherePic).text,
    "| one | two |",
  );
  const linked = liftPictures("[![badge](a.png)](https://example.com)", wherePic);
  assert.equal(linked.text, "");
  assert.equal(linked.pictures[0].href, "https://example.com");
  const badWidth = liftPictures('<img src="a.png" width="-20"> <img src="b.png" width="1e400">', wherePic);
  assert.deepEqual(badWidth.pictures.map((p) => p.width), [null, null]);
  const listRuleFence = "1. Heading\n   ---\n\n    ```md\n   ![in](a.png)\n    ```";
  assert.deepEqual(liftPictures(listRuleFence, wherePic).pictures, []);
});

test("liftPictures leaves web pictures, code spans and fenced code as written", () => {
  const wherePic = (src) => pictureFile(src, "/repo");
  for (const text of [
    "![web](https://example.com/a.png)",
    "Write `![alt](a.png)` for a picture.",
    "```md\n![alt](a.png)\n```",
    "- item\n\n  ~~~\n  ![alt](a.png)\n  ~~~",
  ]) {
    assert.deepEqual(liftPictures(text, wherePic), { text, pictures: [] });
  }
  assert.equal(
    liftPictures("```\n![in](a.png)\n```\n![out](b.png)", wherePic).pictures.length,
    1,
  );
  assert.equal(
    liftPictures("```mermaid``` blocks:\n![out](b.png)", wherePic).pictures.length,
    1,
  );
  // CommonMark multi-backtick spans close only on a matching backtick run length.
  const multiSpan = liftPictures(
    "``a ``` b`` ![real](b.png) `x`",
    wherePic,
  );
  assert.deepEqual(
    multiSpan.pictures.map((p) => p.path),
    ["/repo/b.png"],
  );
});

test("markdownBlocks gives a block its pictures only when told where files are", () => {
  const text =
    "# Title\n\n![Shot](images/a.png)\n\nText with ![one](b.png) inside.\n\n```mermaid\ngraph TD\n```\n";
  assert.ok(markdownBlocks(text).every((b) => !("pictures" in b) && !("shown" in b)));
  const blocks = markdownBlocks(text, (src) => pictureFile(src, "/repo"));
  assert.deepEqual(
    blocks.map((b) => [
      b.kind,
      b.from,
      b.to,
      b.shown,
      (b.pictures ?? []).map((p) => p.path),
    ]),
    [
      ["md", 1, 1, undefined, []],
      ["md", 3, 3, "", ["/repo/images/a.png"]],
      ["md", 5, 5, "Text with one inside.", ["/repo/b.png"]],
      ["mermaid", 7, 9, undefined, []],
    ],
  );
  assert.equal(blocks[1].text, "![Shot](images/a.png)");
});

test("editorLines maps UTF-16 selections and cursors to 0-based rows without spilling past a trailing newline", () => {
  const text = "alpha\nbeta\ngamma\n";
  assert.deepEqual(editorLines(text, 0, 0, 3), { anchor: 0, head: 0 });
  assert.deepEqual(editorLines(text, 6, 6, 3), { anchor: 1, head: 1 });
  assert.deepEqual(editorLines(text, 6, 11, 3), { anchor: 1, head: 1 });
  assert.deepEqual(editorLines(text, 6, 13, 3), { anchor: 1, head: 2 });
  assert.deepEqual(editorLines(text, 13, 6, 3), { anchor: 1, head: 2 });
  assert.deepEqual(editorLines(text, 99, 99, 3), { anchor: 2, head: 2 });
  assert.deepEqual(editorLines("", 0, 0, 0), { anchor: 0, head: 0 });
});

test("splitMarkdown strips fence languages while keeping mermaid blocks, pictures and inner examples", () => {
  const doc = [
    "1. Link the mod into Herdr's mods folder:",
    "",
    "   ```sh",
    "   git clone https://github.com/kurtisvg/herdr-mods.git",
    "   ```",
    "",
    "![Shot](pic.png)",
    "",
    "```mermaid",
    "flowchart LR",
    "  A --> B",
    "```",
    "",
    "````markdown",
    "```sh",
    "echo example",
    "```",
    "````",
  ].join("\n");

  const segs = splitMarkdown(doc, (src) => pictureFile(src, "/dir"));
  assert.deepEqual(
    segs.map((s) => s.kind),
    ["md", "pictures", "mermaid", "md"],
  );
  assert.equal(
    segs[0].text,
    [
      "1. Link the mod into Herdr's mods folder:",
      "",
      "   ```",
      "   git clone https://github.com/kurtisvg/herdr-mods.git",
      "   ```",
      "",
      "",
    ].join("\n"),
  );
  assert.deepEqual(
    segs[1].items.map((p) => p.path),
    ["/dir/pic.png"],
  );
  assert.equal(segs[2].code, "flowchart LR\n  A --> B");
  assert.equal(segs[3].text, "\n````\n```sh\necho example\n```\n````");
});

test("splitMarkdown does not mistake inline triple-backtick code, indented code blocks, or nested list fences", () => {
  const wherePic = (src) => pictureFile(src, "/dir");
  const inline = "```mermaid``` blocks become pictures.\n\n![alt](pic.png)";
  const inlineSegs = splitMarkdown(inline, wherePic);
  assert.deepEqual(
    inlineSegs.map((s) => s.kind),
    ["md", "pictures"],
  );
  assert.equal(inlineSegs[0].text, "```mermaid``` blocks become pictures.\n");

  // One-line 4-space indented code block containing ```mermaid does not suppress later pictures.
  const indented = [
    "Example:",
    "",
    "    ```mermaid",
    "    ![example](ignored.png)",
    "",
    "![real](shown.png)",
  ].join("\n");
  const indentedSegs = splitMarkdown(indented, wherePic);
  assert.deepEqual(
    indentedSegs.map((s) => s.kind),
    ["md", "pictures"],
  );
  assert.deepEqual(
    indentedSegs[1].items.map((p) => p.path),
    ["/dir/shown.png"],
  );

  // Nested fences inside a 4-space-indented list item keep inner example pictures untouched.
  const nestedList = [
    "1. Outer list:",
    "",
    "    ````md",
    "    ```md",
    "    ![inner](ignored.png)",
    "    ```",
    "    ````",
    "",
    "![after](real.png)",
  ].join("\n");
  const listSegs = splitMarkdown(nestedList, wherePic);
  assert.deepEqual(
    listSegs.map((s) => s.kind),
    ["md", "pictures"],
  );
  assert.deepEqual(
    listSegs[1].items.map((p) => p.path),
    ["/dir/real.png"],
  );

  // Blank lines inside a fenced code block after an inline picture never split the fence.
  const fenceAfterPic = [
    "See ![shot](pic.png) here:",
    "```python",
    "def foo():",
    "    pass",
    "",
    "def bar():",
    "    pass",
    "```",
  ].join("\n");
  const fenceSegs = splitMarkdown(fenceAfterPic, wherePic);
  assert.deepEqual(
    fenceSegs.map((s) => s.kind),
    ["md", "pictures"],
  );
  assert.equal(
    fenceSegs[0].text,
    "See shot here:\n```\ndef foo():\n    pass\n\ndef bar():\n    pass\n```",
  );
  assert.deepEqual(
    fenceSegs[1].items.map((p) => p.path),
    ["/dir/pic.png"],
  );
});

test("splitMarkdown draws a mermaid fence under a list item and ends it with the item", () => {
  const wherePic = (src) => pictureFile(src, "/repo");
  const kinds = (text) => splitMarkdown(text, wherePic).map((s) => s.kind);

  const bullet = "- item\n\n  ```mermaid\n  graph TD\n  ```\n\n- next";
  const segs = splitMarkdown(bullet, wherePic);
  assert.deepEqual(
    segs.map((s) => [s.kind, s.code ?? s.text, s.open]),
    [
      ["md", "- item\n", undefined],
      ["mermaid", "  graph TD", false],
      ["md", "\n- next", undefined],
    ],
  );
  const numbered = "1. step\n\n   ```mermaid\n   graph TD\n   ```\n\n2. next";
  assert.deepEqual(kinds(numbered), ["md", "mermaid", "md"]);

  // A fence on the line of the list marker, or in a blockquote, stays code.
  assert.deepEqual(kinds("- ```mermaid\n  graph TD\n  ```"), ["md"]);
  assert.deepEqual(kinds("> ```mermaid\n> graph TD\n> ```"), ["md"]);

  // A line at the margin ends the list item, and the unclosed diagram with it.
  const dedent = "- item\n\n  ```mermaid\n  graph TD\nafter\n\n![p](a.png)";
  assert.deepEqual(
    splitMarkdown(dedent, wherePic).map((s) => [s.kind, s.open]),
    [
      ["md", undefined],
      ["mermaid", true],
      ["md", undefined],
      ["pictures", undefined],
    ],
  );
});

test("splitMarkdown puts pictures before a blockquote that starts with an empty quote line", () => {
  const segs = splitMarkdown("![p](a.png)\n\n>\n> quoted\n> more", (src) =>
    pictureFile(src, "/repo"),
  );
  assert.deepEqual(
    segs.map((s) => [s.kind, s.text]),
    [
      ["pictures", undefined],
      ["md", ">\n> quoted\n> more"],
    ],
  );
});

test("tokenizeLine colors common languages and preserves every character verbatim", () => {
  const js = '  export function greet(name = "Ada", n = 0x10) { return true; } // hi';
  const jsSpans = tokenizeLine(js, "js");
  assert.equal(jsSpans.map(([s]) => s).join(""), js);
  assert.deepEqual(
    jsSpans.filter(([, k]) => k !== null),
    [
      ["export", "keyword"],
      ["function", "keyword"],
      ["greet", "fn"],
      ['"Ada"', "string"],
      ["0x10", "number"],
      ["return", "keyword"],
      ["true", "const"],
      ["// hi", "comment"],
    ],
  );

  const py = "@route\ndef load(self, p: Path) -> None: # note";
  for (const line of py.split("\n")) {
    const spans = tokenizeLine(line, "py");
    assert.equal(spans.map(([s]) => s).join(""), line);
  }
  assert.equal(tokenizeLine("@route", "py")[0][1], "type");
  assert.deepEqual(
    tokenizeLine("def load(self, p: Path) -> None: # note", "py").filter(
      ([, k]) => k !== null,
    ),
    [
      ["def", "keyword"],
      ["load", "fn"],
      ["self", "const"],
      ["Path", "type"],
      ["None", "const"],
      ["# note", "comment"],
    ],
  );

  const rs = "#[derive(Clone)] pub fn first<'a>(x: &'a str) -> char { 'z' }";
  const rsSpans = tokenizeLine(rs, "rs");
  assert.equal(rsSpans.map(([s]) => s).join(""), rs);
  assert.deepEqual(
    rsSpans.filter(([, k]) => k !== null),
    [
      ["#[derive(Clone)]", "type"],
      ["pub", "keyword"],
      ["fn", "keyword"],
      ["first", "fn"],
      ["'a", "type"],
      ["'a", "type"],
      ["str", "type"],
      ["char", "type"],
      ["'z'", "string"],
    ],
  );

  assert.deepEqual(
    tokenizeLine('  "port": 8080,', "json").filter(([, k]) => k !== null),
    [
      ['"port"', "fn"],
      ["8080", "number"],
    ],
  );
  assert.deepEqual(
    tokenizeLine('export HOME="${USER_DIR}"', "sh").filter(([, k]) => k !== null),
    [
      ["export", "keyword"],
      ["HOME", "const"],
      ['"${USER_DIR}"', "string"],
    ],
  );
  assert.deepEqual(tokenizeLine("@font-face {", "css"), [["@font-face {", null]]);
  const css = "@media (max-width: 600px) { display: flex !important; }";
  const cssSpans = tokenizeLine(css, "scss");
  assert.equal(cssSpans.map(([s]) => s).join(""), css);
  assert.deepEqual(
    cssSpans.filter(([, k]) => k !== null),
    [
      ["@media", "keyword"],
      ["600", "number"],
      ["flex", "const"],
      ["!important", "keyword"],
    ],
  );
  const html = 'Text <img src="a.png" width="400"> more <!-- comment -->';
  const htmlSpans = tokenizeLine(html, "html");
  assert.equal(htmlSpans.map(([s]) => s).join(""), html);
  assert.deepEqual(
    htmlSpans.filter(([, k]) => k !== null),
    [
      ["<img", "keyword"],
      ["src", "type"],
      ['"a.png"', "string"],
      ["width", "type"],
      ['"400"', "string"],
      [">", "keyword"],
      ["<!-- comment -->", "comment"],
    ],
  );
  assert.deepEqual(tokenizeLine("plain text", "unknown"), [["plain text", null]]);
});

test("wrapMarkdown reflows prose paragraphs, blockquotes, and lists with hanging indents", () => {
  assert.equal(wrapMarkdown(""), "");
  assert.equal(
    wrapMarkdown("One two three\nfour five six seven eight nine.", 20),
    "One two three four\nfive six seven eight\nnine.",
  );
  assert.equal(
    wrapMarkdown("> Quoted prose that runs\n> across two lines and wraps.", 24),
    "> Quoted prose that runs\n> across two lines and\n> wraps.",
  );
  assert.equal(
    wrapMarkdown("> > Nested quote text that should wrap cleanly.", 24),
    "> > Nested quote text\n> > that should wrap\n> > cleanly.",
  );
  assert.equal(
    wrapMarkdown(
      "- First bullet item that is long enough to wrap.\n" +
        "* Second bullet item that wraps too.\n" +
        "+ Third bullet item.\n" +
        "10. Numbered item that wraps with four-space indent.",
      28,
    ),
    "- First bullet item that is\n" +
      "  long enough to wrap.\n" +
      "* Second bullet item that\n" +
      "  wraps too.\n" +
      "+ Third bullet item.\n" +
      "10. Numbered item that wraps\n" +
      "    with four-space indent.",
  );
  assert.equal(
    wrapMarkdown(
      "- First paragraph.\n\n  Second paragraph in the same list item wraps here.",
      28,
    ),
    "- First paragraph.\n\n  Second paragraph in the\n  same list item wraps here.",
  );
  assert.equal(
    wrapMarkdown("> - Quoted list item that wraps cleanly on continuation.", 26),
    "> - Quoted list item that\n>   wraps cleanly on\n>   continuation.",
  );
});

test("wrapMarkdown leaves code, tables, headings, rules, HTML, ref links, and hard breaks intact", () => {
  const doc = [
    "# A very long ATX heading that exceeds the wrap width and must stay on one line",
    "",
    "A very long Setext heading that exceeds the wrap width and must stay on one line",
    "===",
    "",
    "---",
    "***",
    "- - -",
    "",
    "```js",
    "const longLine = 'code inside backtick fence must never be wrapped even if long';",
    "```",
    "",
    "~~~txt",
    "code inside tilde fence must never be wrapped even if it is very long indeed",
    "~~~",
    "",
    "    indented code block line that is way longer than thirty columns and stays raw",
    "",
    "- Item with nested fence:",
    "",
    "  ```sh",
    "  echo 'nested fenced code block line that is way longer than thirty columns'",
    "  ```",
    "",
    "      indented code block inside list item that is way longer than thirty columns",
    "",
    "| Column One | Column Two | Column Three |",
    "| ---------- | ---------- | ------------ |",
    "| cell value | another very long cell value | third |",
    "",
    "Col A | Col B",
    "----- | -----",
    "very long borderless cell | another cell",
    "",
    '<div class="wide-container">HTML line that is longer than thirty columns</div>',
    "<!-- HTML comment line that is longer than thirty columns -->",
    "",
    "[ref-id]: https://example.com/a/very/long/reference/link/definition/path",
    "",
    "First line with two spaces  ",
    "Second line after spaces.",
    "",
    "First line with backslash\\",
    "Second line after slash.",
    "",
  ].join("\n");

  assert.equal(wrapMarkdown(doc, 30), doc);
});

test("wrapMarkdown avoids splitting inline links or overlong tokens and preserves EOL", () => {
  assert.equal(
    wrapMarkdown(
      "Read [the full documentation](https://example.com/very/long/path) right now.",
      30,
    ),
    "Read\n[the full documentation](https://example.com/very/long/path)\nright now.",
  );
  assert.equal(
    wrapMarkdown("See https://example.com/super/long/unbreakable/url here.", 25),
    "See\nhttps://example.com/super/long/unbreakable/url\nhere.",
  );
  assert.equal(
    wrapMarkdown("Use `a | b` in prose that is long enough to wrap cleanly.", 30),
    "Use `a | b` in prose that is\nlong enough to wrap cleanly.",
  );
  assert.equal(
    wrapMarkdown("Alpha beta\r\ngamma delta epsilon.\r\n", 18),
    "Alpha beta gamma\r\ndelta epsilon.\r\n",
  );
  assert.equal(
    wrapMarkdown("Alpha beta\ngamma delta", 40),
    "Alpha beta gamma delta",
  );
});

test("formatMarkdown pretty-prints GFM tables with alignments, padding, escaped pipes, and inline code", () => {
  const input = [
    "Intro paragraph that should wrap at thirty columns cleanly.",
    "",
    "| Name | Left | Center | Right |",
    "| --- | :--- | :---: | ---: |",
    "| a | `x|y` | ok | 5 |",
    "| banana | foo \\| bar | middle | 12345 |",
    "| short | only two |",
    "",
  ].join("\n");

  const expected = [
    "Intro paragraph that should",
    "wrap at thirty columns",
    "cleanly.",
    "",
    "| Name   | Left       | Center | Right |",
    "| ------ | :--------- | :----: | ----: |",
    "| a      | `x|y`      |   ok   |     5 |",
    "| banana | foo \\| bar | middle | 12345 |",
    "| short  | only two   |        |       |",
    "",
  ].join("\n");

  assert.equal(formatMarkdown(input, 30), expected);
});

test("formatMarkdown handles borderless tables, quoted tables, code fences, and non-table pipes", () => {
  const input = [
    "a | b | c",
    "---| :---: |---:",
    "1 | 22 | 3",
    "",
    "> | k | v |",
    "> |---|---|",
    "> | alpha | 1 |",
    "",
    "```md",
    "| raw | table |",
    "|---|---|",
    "| keep | untouched |",
    "```",
    "",
    "| stray | pipe | without | delimiter |",
  ].join("\n");

  const expected = [
    "| a   |   b   |    c |",
    "| --- | :---: | ---: |",
    "| 1   |  22   |    3 |",
    "",
    "> | k     | v   |",
    "> | ----- | --- |",
    "> | alpha | 1   |",
    "",
    "```md",
    "| raw | table |",
    "|---|---|",
    "| keep | untouched |",
    "```",
    "",
    "| stray | pipe | without | delimiter |",
  ].join("\n");

  assert.equal(formatMarkdown(input, 88), expected);
});

test("machineOf reads the machine from a tab id", () => {
  assert.equal(machineOf("tb1"), null);
  assert.equal(machineOf("devbox/tb1"), "devbox");
});

test("sameSize tolerates the precision that Herdr stores", () => {
  assert.ok(sameSize({ weight: 1.0589168 }, { weight: 1.0589168071746826 }));
  assert.ok(!sameSize({ weight: 1 }, { weight: 1.1 }));
  assert.ok(sameSize({ px: 320 }, { px: 320.2 }));
  assert.ok(!sameSize({ px: 320 }, { px: 400 }));
  assert.ok(!sameSize({ px: 320 }, { weight: 1 }));
  assert.ok(!sameSize({ px: 320 }, undefined));
});

test("samePanel compares the mode, and the sizes of an open panel", () => {
  const sizes = { main: { weight: 1.2 }, panel: { weight: 0.8 } };
  const wide = { main: { weight: 0.8 }, panel: { weight: 1.2 } };

  assert.ok(samePanel({ mode: "files", sizes }, { mode: "files", sizes }));
  assert.ok(!samePanel({ mode: "files", sizes }, { mode: "changes", sizes }));
  assert.ok(!samePanel({ mode: "files", sizes }, { mode: "files", sizes: wide }));
  // A tab that saved no sizes accepts the size that the panel has.
  assert.ok(samePanel({ mode: "files" }, { mode: "files", sizes: wide }));
  // A closed panel has no size to compare.
  assert.ok(samePanel({ mode: null, sizes }, { mode: null, sizes: wide }));
  assert.ok(samePanel({}, { mode: null, sizes }));
  assert.ok(!samePanel({ mode: null }, { mode: "files", sizes }));
});

test("editorLanguage maps extensions, special filenames, and edge-case paths", () => {
  const cases = [
    ["ts alias", "src/app.ts", "js"],
    ["tsx alias uppercase", "src/App.TSX", "js"],
    ["mjs alias", "scripts/build.mjs", "js"],
    ["jsonc alias", ".vscode/settings.jsonc", "json"],
    ["toml alias", "Cargo.toml", "yaml"],
    ["scss alias", "styles/theme.scss", "css"],
    ["zsh alias", "scripts/env.zsh", "bash"],
    ["windows path", "scripts\\env.zsh", "bash"],
    ["native python", "app.py", "py"],
    ["native pyi", "types.pyi", "pyi"],
    ["native rust", "src/lib.rs", "rs"],
    ["native go", "cmd/main.go", "go"],
    ["native sh", "bin/run.sh", "sh"],
    ["makefile without extension", "dir.v1/Makefile", "makefile"],
    ["shell dotfile", "home/.zshrc", "bash"],
    ["unknown dotfile", ".gitignore", "txt"],
    ["extensionless file under dotted dir", "dir.v1/README", "txt"],
    ["trailing dot", "file.", "txt"],
    ["empty path", "", "txt"],
    ["prototype property filename", "constructor", "txt"],
    ["prototype property extension", "file.constructor", "constructor"],
  ];

  for (const [name, path, expected] of cases) {
    assert.equal(editorLanguage(path), expected, name);
  }
});

test("wrapSpans leaves short lines intact and wraps long colored spans at spaces", () => {
  const short = tokenizeLine("const x = 1;", "js");
  assert.deepEqual(wrapSpans(short, 40), [short]);
  assert.deepEqual(wrapSpans([], 40), [[]]);
  assert.deepEqual(wrapSpans(short, 0), [short]);

  const line = 'const message = "hello world from herdr";';
  const spans = tokenizeLine(line, "js");
  const wrapped = wrapSpans(spans, 22);
  assert.deepEqual(
    wrapped.map((row) => row.map(([text]) => text).join("")),
    ['const message = ', '"hello world from ', 'herdr";'],
  );
  assert.equal(
    wrapped.flat().map(([text]) => text).join(""),
    line,
  );
  // Color kind stays attached to every piece of a split string literal.
  assert.deepEqual(wrapped[1], [['"hello world from ', "string"]]);
  assert.deepEqual(wrapped[2], [
    ['herdr"', "string"],
    [";", null],
  ]);
});

test("wrapSpans handles hard breaks, indentation, surrogates, and empty spans", () => {
  const cases = [
    {
      name: "indented unbroken token",
      spans: [["        https://example.com/very/long/path", "comment"]],
      maxCols: 20,
      expected: [
        [["        https://exam", "comment"]],
        [["ple.com/very/long/pa", "comment"]],
        [["th", "comment"]],
      ],
    },
    {
      name: "mid-line surrogate pair",
      spans: [["abcd😀ef", "string"]],
      maxCols: 5,
      expected: [
        [["abcd", "string"]],
        [["😀ef", "string"]],
      ],
    },
    {
      name: "single-column surrogate pair",
      spans: [["😀a", "string"]],
      maxCols: 1,
      expected: [
        [["😀", "string"]],
        [["a", "string"]],
      ],
    },
    {
      name: "all-spaces line",
      spans: [[" ".repeat(10), null]],
      maxCols: 4,
      expected: [
        [["    ", null]],
        [["    ", null]],
        [["  ", null]],
      ],
    },
    {
      name: "empty span skipped during wrap",
      spans: [
        ["", null],
        ["hello world", "string"],
      ],
      maxCols: 6,
      expected: [
        [["hello ", "string"]],
        [["world", "string"]],
      ],
    },
  ];

  for (const { name, spans, maxCols, expected } of cases) {
    assert.deepEqual(wrapSpans(spans, maxCols), expected, name);
  }
});

test("watchDir returns the normalized parent folder for an absolute file", () => {
  assert.equal(watchDir("/Users/kvg/repo/README.md"), "/Users/kvg/repo");
  assert.equal(watchDir("/Users/kvg/a/../b/doc.md"), "/Users/kvg/b");
  assert.equal(watchDir("/README.md"), "/");
  assert.equal(watchDir("/"), null);
  assert.equal(watchDir("notes.md"), null);
  assert.equal(watchDir(""), null);
  assert.equal(watchDir(null), null);
});

test("watchBatchMatches matches tracked files, root refreshes, and ancestor folders", () => {
  const dir = "/Users/kvg/repo";
  const targets = ["/Users/kvg/repo/README.md", "/Users/kvg/repo/images/arch.png"];

  // Direct file and picture matches.
  assert.ok(watchBatchMatches(["/Users/kvg/repo/README.md"], dir, targets));
  assert.ok(watchBatchMatches(["/Users/kvg/repo/images/arch.png"], dir, targets));

  // Root refresh (bounded queue overflow).
  assert.ok(watchBatchMatches(["/Users/kvg/repo"], dir, targets));
  assert.ok(watchBatchMatches(["/Users/kvg/repo/"], dir, targets));

  // Ancestor folder of a tracked picture.
  assert.ok(watchBatchMatches(["/Users/kvg/repo/images"], dir, targets));

  // Unrelated files and sibling directories do not match.
  assert.ok(!watchBatchMatches(["/Users/kvg/repo/src/index.js"], dir, targets));
  assert.ok(!watchBatchMatches(["/Users/kvg/repo/README.md.swp"], dir, targets));
  assert.ok(!watchBatchMatches(["/Users/kvg/repo/other/README.md"], dir, targets));
  assert.ok(!watchBatchMatches(["/Users/kvg/repo/images2"], dir, targets));

  // Empty or invalid inputs do not match.
  assert.ok(!watchBatchMatches([], dir, targets));
  assert.ok(!watchBatchMatches(["/Users/kvg/repo/README.md"], null, targets));
  assert.ok(!watchBatchMatches(["/Users/kvg/repo/README.md"], dir, []));
});

test("watchBatchMatches handles canonical paths from symlinked roots", () => {
  const targets = ["/tmp/notes.md", "/tmp/img/a.png"];
  assert.ok(watchBatchMatches(["/private/tmp/notes.md"], "/tmp", targets));
  assert.ok(watchBatchMatches(["/private/tmp/img/a.png"], "/tmp", targets));
  assert.ok(watchBatchMatches(["/private/tmp"], "/tmp", targets));
  assert.ok(!watchBatchMatches(["/private/tmp/other.txt"], "/tmp", targets));
});

test("watchBatchMatches handles files at the filesystem root", () => {
  assert.ok(watchBatchMatches(["/"], "/", ["/README.md"]));
  assert.ok(watchBatchMatches(["/README.md"], "/", ["/README.md"]));
  assert.ok(!watchBatchMatches(["/other.md"], "/", ["/README.md"]));
});

test("parseLineAnchor parses single lines and ranges and rejects non-line fragments", () => {
  assert.deepEqual(parseLineAnchor("#L42"), { from: 42, to: 42 });
  assert.deepEqual(parseLineAnchor("L42"), { from: 42, to: 42 });
  assert.deepEqual(parseLineAnchor("#l7"), { from: 7, to: 7 });
  assert.deepEqual(parseLineAnchor("#L42-L50"), { from: 42, to: 50 });
  assert.deepEqual(parseLineAnchor("#L42-50"), { from: 42, to: 50 });
  assert.deepEqual(parseLineAnchor("#L50-L42"), { from: 42, to: 50 });

  assert.equal(parseLineAnchor(""), null);
  assert.equal(parseLineAnchor("#"), null);
  assert.equal(parseLineAnchor("#heading-name"), null);
  assert.equal(parseLineAnchor("#L0"), null);
  assert.equal(parseLineAnchor("#L0-L5"), null);
  assert.equal(parseLineAnchor("#L42-"), null);
  assert.equal(parseLineAnchor("#L42x"), null);
});

test("resolveLink resolves any repo file and optional line anchor", () => {
  const current = "/repo/docs/guide.md";
  const root = "/repo";

  assert.deepEqual(resolveLink("../src/app.js#L42-L50", current, root), {
    path: "src/app.js",
    lines: { from: 42, to: 50 },
  });
  assert.deepEqual(resolveLink("other.md#L10", current, root), {
    path: "docs/other.md",
    lines: { from: 10, to: 10 },
  });
  assert.deepEqual(resolveLink("other.md#overview", current, root), {
    path: "docs/other.md",
    lines: null,
  });
  assert.deepEqual(resolveLink("src/a.ts?plain=1#L3", "/repo/README.md", "/repo/"), {
    path: "src/a.ts",
    lines: { from: 3, to: 3 },
  });
  assert.deepEqual(
    resolveLink("file:///repo/my%20file.py#L4-L8", current, root),
    { path: "my file.py", lines: { from: 4, to: 8 } },
  );
  assert.deepEqual(resolveLink("bad%ZZ.txt", current, root), {
    path: "docs/bad%ZZ.txt",
    lines: null,
  });
  assert.deepEqual(resolveLink("#L42", current, root), {
    path: "docs/guide.md",
    lines: { from: 42, to: 42 },
  });
  // Same-file anchor must not percent-decode literal `%XX` in `currentFile`.
  assert.deepEqual(resolveLink("#L42", "/repo/100%20done.md", root), {
    path: "100%20done.md",
    lines: { from: 42, to: 42 },
  });
  // Without a root (standalone viewer), returns normalized absolute path.
  assert.deepEqual(resolveLink("../src/app.js#L12", current), {
    path: "/repo/src/app.js",
    lines: { from: 12, to: 12 },
  });

  // Rejects external schemes, non-line same-file anchors, directories, and escapes.
  assert.equal(resolveLink("#heading", current, root), null);
  assert.equal(resolveLink("https://example.com/a.js#L1", current, root), null);
  assert.equal(resolveLink("mailto:user@example.com", current, root), null);
  assert.equal(resolveLink("javascript:alert(1)", current, root), null);
  assert.equal(resolveLink("//cdn.example.com/a.js", current, root), null);
  assert.equal(resolveLink("../src/", current, root), null);
  assert.equal(resolveLink("../../etc/passwd", current, root), null);
  assert.equal(resolveLink("/repo-other/a.js", current, root), null);
  assert.equal(resolveLink("file://remotehost/repo/a.js", current, root), null);
});

test("lineRangeOffsets maps 1-based line ranges to UTF-16 offsets", () => {
  const text = "alpha\nbeta\ngamma\n";
  assert.deepEqual(lineRangeOffsets(text, 1, 1), { start: 0, end: 5 });
  assert.deepEqual(lineRangeOffsets(text, 2, 3), { start: 6, end: 16 });
  assert.deepEqual(lineRangeOffsets(text, 3, 2), { start: 6, end: 16 });
  assert.deepEqual(lineRangeOffsets(text, 99, 100), { start: 11, end: 16 });
  assert.equal(text.slice(6, 16), "beta\ngamma");

  // Round-trips cleanly with editorLines.
  const range = lineRangeOffsets(text, 2, 3);
  assert.deepEqual(editorLines(text, range.start, range.end, 3), {
    anchor: 1,
    head: 2,
  });

  // Handles CRLF, empty middle lines, no trailing newline, and empty text.
  assert.deepEqual(lineRangeOffsets("one\r\ntwo\r\n", 1, 1), { start: 0, end: 3 });
  assert.deepEqual(lineRangeOffsets("one\r\ntwo\r\n", 2, 2), { start: 5, end: 8 });
  assert.deepEqual(lineRangeOffsets("a\n\nb\n", 2, 2), { start: 2, end: 2 });
  assert.deepEqual(lineRangeOffsets("solo", 1, 1), { start: 0, end: 4 });
  assert.deepEqual(lineRangeOffsets("", 1, 1), { start: 0, end: 0 });
});

test("nextHoveredBlock tracks hover without stale leaves clearing a newer block", () => {
  assert.equal(nextHoveredBlock(null, 2, true), 2);
  assert.equal(nextHoveredBlock(2, 3, true), 3);
  assert.equal(nextHoveredBlock(3, 2, false), 3);
  assert.equal(nextHoveredBlock(3, 3, false), null);
  assert.equal(nextHoveredBlock(null, 0, false), null);
});

test("shouldCopyQuote yields to editor, rendered markdown TextView, and non-empty drafts", () => {
  const base = {
    mod: true,
    key: "c",
    inEditor: false,
    inMarkdownPreview: false,
    hasQuote: true,
    hasDraftText: false,
  };

  assert.equal(shouldCopyQuote(base), true);
  assert.equal(shouldCopyQuote({ ...base, inMarkdownPreview: true }), false);
  assert.equal(shouldCopyQuote({ ...base, inEditor: true }), false);
  assert.equal(shouldCopyQuote({ ...base, hasDraftText: true }), false);
  assert.equal(shouldCopyQuote({ ...base, hasQuote: false }), false);
  assert.equal(shouldCopyQuote({ ...base, mod: false }), false);
  assert.equal(shouldCopyQuote({ ...base, key: "v" }), false);
});

test("parseFrontmatter parses scalars, lists, multiline values, and nested mappings", () => {
  const cases = [
    {
      name: "scalars, quotes, comments, and empty value",
      yaml: [
        "# leading comment",
        'title: "Hello: #not-a-comment"',
        "subtitle: 'It''s a card'",
        "url: https://example.com/docs#intro # trailing comment",
        "empty:",
      ],
      entries: [
        { key: "title", value: "Hello: #not-a-comment" },
        { key: "subtitle", value: "It's a card" },
        { key: "url", value: "https://example.com/docs#intro" },
        { key: "empty", value: "" },
      ],
    },
    {
      name: "flow and block sequences",
      yaml: [
        "tags: [markdown, \"ui, card\", 'herdr']",
        "blank_list: []",
        "authors:",
        "  - Ada Lovelace",
        "  - Grace",
        "    Hopper",
        "aliases:",
        "- zero-indent",
      ],
      entries: [
        { key: "tags", value: ["markdown", "ui, card", "herdr"] },
        { key: "blank_list", value: [] },
        { key: "authors", value: ["Ada Lovelace", "Grace Hopper"] },
        { key: "aliases", value: ["zero-indent"] },
      ],
    },
    {
      name: "plain multiline and block scalars",
      yaml: [
        "description: First line of",
        "  plain multiline text.",
        "",
        "  Second paragraph.",
        "notes: |",
        "  line one",
        "  line two",
        "summary: >-",
        "  folded across",
        "  two lines",
      ],
      entries: [
        { key: "description", value: "First line of plain multiline text.\nSecond paragraph." },
        { key: "notes", value: "line one\nline two" },
        { key: "summary", value: "folded across two lines" },
      ],
    },
    {
      name: "nested mapping",
      yaml: [
        "meta:",
        "  owner: team",
        "  review: required",
      ],
      entries: [{ key: "meta", value: "owner: team\nreview: required" }],
    },
  ];

  for (const tc of cases) {
    const doc = ["---", ...tc.yaml, "---", "", "# Heading"].join("\n");
    const fm = parseFrontmatter(doc);
    assert.ok(fm, tc.name);
    assert.equal(fm.from, 1, tc.name);
    assert.equal(fm.to, tc.yaml.length + 2, tc.name);
    assert.equal(fm.body, "\n# Heading", tc.name);
    assert.deepEqual(fm.entries, tc.entries, tc.name);
  }
});

test("parseFrontmatter handles BOM, CRLF line endings, and ... closing delimiter", () => {
  const crlf = "\uFEFF---\r\ntitle: Hello\r\n---\r\nBody";
  assert.deepEqual(parseFrontmatter(crlf), {
    entries: [{ key: "title", value: "Hello" }],
    from: 1,
    to: 3,
    body: "Body",
  });

  const dotClose = "---\nname: skill\n...\nBody";
  assert.deepEqual(parseFrontmatter(dotClose), {
    entries: [{ key: "name", value: "skill" }],
    from: 1,
    to: 3,
    body: "Body",
  });
});

test("parseFrontmatter rejects absent, unclosed, empty, or non-YAML blocks", () => {
  for (const input of [
    "",
    "# Heading\n---\ntitle: Hi\n---",
    "\n---\ntitle: Hi\n---",
    "----\ntitle: Hi\n----",
    "---\ntitle: Unclosed",
    "---\n---",
    "---\n# only a comment\n---",
    "---\nJust a prose paragraph\n---",
    "---\n  indented: orphan\n---",
  ]) {
    assert.equal(parseFrontmatter(input), null, `expected null for: ${JSON.stringify(input)}`);
  }
});

test("markdownBlocks and splitMarkdown emit frontmatter without shifting later line numbers", () => {
  const doc = [
    "---",
    "name: review-panel",
    "tags: [herdr, markdown]",
    "---",
    "",
    "# Title",
    "",
    "Body paragraph.",
  ].join("\n");

  const blocks = markdownBlocks(doc + "\n");
  assert.deepEqual(
    blocks.map((b) => `${b.kind} ${b.from}-${b.to}`),
    ["frontmatter 1-4", "md 6-6", "md 8-8"],
  );
  assert.deepEqual(blocks[0].entries, [
    { key: "name", value: "review-panel" },
    { key: "tags", value: ["herdr", "markdown"] },
  ]);
  assert.equal(blockFor(blocks, 2), 0);
  assert.equal(blockFor(blocks, 6), 1);

  const segs = splitMarkdown(doc, () => null);
  assert.deepEqual(
    segs.map((s) => s.kind),
    ["frontmatter", "md"],
  );
  assert.deepEqual(segs[0].entries, blocks[0].entries);
  assert.equal(segs[1].text.trim(), "# Title\n\nBody paragraph.");

  const onlyFm = splitMarkdown("---\ntitle: Solo\n---\n", () => null);
  assert.deepEqual(
    onlyFm.map((s) => s.kind),
    ["frontmatter"],
  );
});

test("partitionComments sorts open comments before resolved and optionally filters by path", () => {
  const comments = [
    { id: "c1", path: "b.js", from: 10, state: "resolved" },
    { id: "c2", path: "a.md", from: 5, state: "open" },
    { id: "c3", path: "a.md", from: 2, state: "resolved" },
    { id: "c4", path: "a.md", from: 1 },
  ];
  const all = partitionComments(comments);
  assert.deepEqual(
    all.open.map((c) => c.id),
    ["c4", "c2"],
  );
  assert.deepEqual(
    all.resolved.map((c) => c.id),
    ["c3", "c1"],
  );
  assert.deepEqual(
    all.ordered.map((c) => c.id),
    ["c4", "c2", "c3", "c1"],
  );

  const onlyMd = partitionComments(comments, "a.md");
  assert.deepEqual(
    onlyMd.ordered.map((c) => c.id),
    ["c4", "c2", "c3"],
  );
  assert.deepEqual(
    onlyMd.resolved.map((c) => c.id),
    ["c3"],
  );
});

test("resolveFileMode picks defaults and migrates legacy mdMode/commenting records", () => {
  assert.equal(resolveFileMode(null, "README.md", false), "comment");
  assert.equal(resolveFileMode(null, "app.js", false), "comment");
  assert.equal(resolveFileMode(null, "app.js", true), "comment");

  assert.equal(resolveFileMode({ fileMode: "comments" }, "app.js", false), "comments");
  assert.equal(resolveFileMode({ fileMode: "edit" }, "README.md", true), "edit");

  // Legacy saved state migration
  assert.equal(resolveFileMode({ mdMode: "rendered" }, "README.md", false), "comment");
  assert.equal(resolveFileMode({ mdMode: "comment" }, "README.md", false), "comment");
  assert.equal(resolveFileMode({ mdMode: "edit" }, "README.md", false), "edit");
  assert.equal(resolveFileMode({ commenting: true }, "app.js", false), "comment");
  assert.equal(resolveFileMode({ commenting: false }, "app.js", true), "edit");
});

test("markdownPreviewSegments keeps prose continuous while splitting around frontmatter, mermaid, and break lines", () => {
  const md = [
    "---",
    "title: Spec",
    "---",
    "# Intro",
    "",
    "First **bold** paragraph.",
    "Second line of first paragraph.",
    "",
    "Second paragraph.",
    "",
    "```go",
    "func main() {}",
    "```",
    "",
    "```mermaid",
    "graph TD;",
    "  A-->B;",
    "```",
    "",
    "Closing line.",
  ].join("\n");

  const segs = markdownPreviewSegments(md, null, [7]);
  assert.deepEqual(
    segs.map((s) => [s.kind, s.from, s.to]),
    [
      ["frontmatter", 1, 3],
      ["md", 4, 7],
      ["md", 9, 13],
      ["mermaid", 15, 18],
      ["md", 20, 20],
    ],
  );
  // Preserves fenced code language info for syntax highlighting
  assert.match(segs[2].text, /```go/);

  const idx = segs[1].text.indexOf("bold");
  assert.deepEqual(segmentOffsetToLines(segs[1], idx, idx + 4), {
    from: 6,
    to: 6,
  });

  const hl = segmentLinesToOffset(segs[1], 6, 6, "bold");
  assert.equal(segs[1].text.slice(hl.start, hl.end), "bold");

  const lineHl = segmentLinesToOffset(segs[1], 6, 7);
  assert.equal(
    segs[1].text.slice(lineHl.start, lineHl.end),
    "First **bold** paragraph.\nSecond line of first paragraph.",
  );
});

test("parseDiffChangedLines distinguishes pure additions from modified lines", () => {
  const diff = [
    "diff --git a/doc.md b/doc.md",
    "--- a/doc.md",
    "+++ b/doc.md",
    "@@ -2,0 +3,2 @@",
    "+added one",
    "+added two",
    "@@ -8,1 +10,3 @@",
    "-old",
    "+new 1",
    "+new 2",
    "+new 3",
    "@@ -15,2 +19,0 @@",
    "-deleted only",
  ].join("\n");

  const { added, modified } = parseDiffChangedLines(diff);
  assert.deepEqual([...added], [3, 4]);
  assert.deepEqual([...modified], [10, 11, 12]);
});

test("markdownPreviewSegments propagates reference link definitions across split segments", () => {
  const md = [
    "See [HTTP/1.1 Upgrade][upgrade], and [RFC][rfc].",
    "",
    "```mermaid",
    "graph TD;",
    "  A-->B;",
    "```",
    "",
    "Bottom section.",
    "",
    "[upgrade]: https://datatracker.ietf.org/doc/html/rfc9110#name-upgrade",
    "[rfc]:",
    "  https://datatracker.ietf.org/doc/html/rfc9110",
  ].join("\n");

  const segs = markdownPreviewSegments(md, null);
  assert.equal(segs[0].kind, "md");
  assert.match(segs[0].text, /\[upgrade\]: https:\/\/datatracker\.ietf\.org/);
  assert.match(segs[0].text, /\[rfc\]:\n  https:\/\/datatracker\.ietf\.org/);
  // Source line mapping still stays anchored to the original body length
  assert.equal(segs[0].from, 1);
  assert.equal(segs[0].to, 1);
  const hl = segmentLinesToOffset(segs[0], 1, 1);
  assert.equal(
    segs[0].text.slice(hl.start, hl.end),
    "See [HTTP/1.1 Upgrade][upgrade], and [RFC][rfc].",
  );
});

test("parseUntrackedCounts parses line counts and binary markers", () => {
  const out = parseUntrackedCounts("42\tsrc/new.js\x00-\timg/logo.png\x000\tempty.txt\x00");
  assert.deepEqual(out.get("src/new.js"), { add: 42, del: 0, binary: false });
  assert.deepEqual(out.get("img/logo.png"), { add: 0, del: 0, binary: true });
  assert.deepEqual(out.get("empty.txt"), { add: 0, del: 0, binary: false });
});

test("parseCommitLog and shortWhen parse NUL-delimited git log records", () => {
  assert.equal(shortWhen("3 hours ago"), "3h");
  assert.equal(shortWhen("2 weeks ago"), "2w");
  assert.equal(shortWhen("1 month ago"), "1mo");
  const raw =
    "abc12345\x1fabc1234\x1ffeat: hello\x1fKurtis\x1f5 minutes ago\x1fHEAD -> main, origin/main\0" +
    "def67890\x1fdef6789\x1ffix: bug\x1fAlice\x1f2 days ago\x1ftag: v1.0\0";
  const list = parseCommitLog(raw);
  assert.equal(list.length, 2);
  assert.deepEqual(
    {
      short: list[0].short,
      subject: list[0].subject,
      shortWhen: list[0].shortWhen,
      isHead: list[0].isHead,
      label: list[0].label,
    },
    {
      short: "abc1234",
      subject: "feat: hello",
      shortWhen: "5m",
      isHead: true,
      label: "main",
    },
  );
  assert.equal(list[1].isHead, false);
  assert.equal(list[1].label, "v1.0");
  assert.equal(list[1].shortWhen, "2d");
});

test("parseCommitFiles pairs name-status and numstat outputs", () => {
  const ns = "A\0new.md\0M\0src/app.js\0D\0old.png\0";
  const num = "18\t0\tnew.md\x005\t2\tsrc/app.js\x00-\t-\told.png\x00";
  assert.deepEqual(parseCommitFiles(ns, num), [
    { path: "new.md", status: "A", add: 18, del: 0, binary: false },
    { path: "src/app.js", status: "M", add: 5, del: 2, binary: false },
    { path: "old.png", status: "D", add: 0, del: 0, binary: true },
  ]);
});

test("buildSplitDiffPairs aligns context, pairs -/+ blocks, and tracks old/new line numbers", () => {
  const rows = diffRows([
    "@@ -10,4 +20,5 @@",
    " keep1",
    "-oldA",
    "-oldB",
    "+newA",
    "+newB",
    "+newC",
    " keep2",
    "+onlyAdd",
    "-onlyDel",
  ]);
  assert.equal(rows[1].oldN, 10);
  assert.equal(rows[1].n, 20);
  assert.equal(rows[7].oldN, 13);
  assert.equal(rows[7].n, 24);

  const pairs = buildSplitDiffPairs(rows);
  assert.equal(pairs.length, 8);
  assert.equal(pairs[0].kind, "hunk");
  // Context line appears on both sides with matching row index
  assert.equal(pairs[1].kind, "pair");
  assert.equal(pairs[1].left.index, 1);
  assert.equal(pairs[1].right.index, 1);
  // 2 removed paired with 3 added -> 3 pair rows, last has null left
  assert.equal(pairs[2].left.row.text, "oldA");
  assert.equal(pairs[2].right.row.text, "newA");
  assert.equal(pairs[3].left.row.text, "oldB");
  assert.equal(pairs[3].right.row.text, "newB");
  assert.equal(pairs[4].left, null);
  assert.equal(pairs[4].right.row.text, "newC");
  // Trailing context + pure add + pure del
  assert.equal(pairs[5].left.row.text, "keep2");
  assert.equal(pairs[5].right.row.text, "keep2");
  assert.equal(pairs[6].left, null);
  assert.equal(pairs[6].right.row.text, "onlyAdd");
  assert.equal(pairs[7].left.row.text, "onlyDel");
  assert.equal(pairs[7].right, null);
});

test("intralineDiffBounds and highlightSpanRange preserve syntax colors across wrapped lines", () => {
  const bounds = intralineDiffBounds("const foo = 1;", "const bar = 1;");
  assert.deepEqual(bounds, { left: [6, 9], right: [6, 9] });
  assert.equal(intralineDiffBounds("abc", "xyz"), null);
  assert.equal(intralineDiffBounds("same", "same"), null);

  const spans = [
    ["const", "keyword"],
    [" ", null],
    ["foo", null],
    [" = ", null],
    ["1", "number"],
    [";", null],
  ];
  const marked = highlightSpanRange(spans, bounds.left[0], bounds.left[1], "del");
  assert.deepEqual(marked, [
    ["const", "keyword"],
    [" ", null],
    ["foo", null, "del"],
    [" = ", null],
    ["1", "number"],
    [";", null],
  ]);
  const wrapped = wrapSpans(marked, 8);
  assert.equal(
    wrapped.flat().some((s) => s[0] === "fo" && s[2] === "del") ||
      wrapped.flat().some((s) => s[2] === "del"),
    true,
  );
});

test("commit-aware comments format @ <short> in where/formatReview and isolate by commit", () => {
  const workComment = {
    id: "c1",
    path: "src/app.js",
    from: 10,
    to: 12,
    quote: ["a", "b", "c"],
    text: "working change note",
  };
  const commitComment = {
    id: "c2",
    path: "src/app.js",
    from: 42,
    to: 42,
    commit: "a1b2c3d4e5f6070809",
    commitShort: "a1b2c3d",
    quote: ["oldLine()"],
    text: "why was this changed?",
  };
  assert.equal(where(workComment), "src/app.js:10-12");
  assert.equal(where(commitComment), "src/app.js:42 @ a1b2c3d");
  assert.equal(
    where({ path: "x.js", from: 3, to: 3, commit: "deadbeef1234" }),
    "x.js:3 @ deadbee",
  );

  const formatted = formatReview({
    root: "/repo",
    note: "",
    comments: [commitComment],
  });
  assert.match(formatted, /\[c2\] src\/app\.js:42 @ a1b2c3d/);

  assert.equal(commentMatchesOpen(workComment, { path: "src/app.js" }), true);
  assert.equal(
    commentMatchesOpen(workComment, { path: "src/app.js", commit: "a1b2c3d4e5f6070809" }),
    false,
  );
  assert.equal(
    commentMatchesOpen(commitComment, { path: "src/app.js", commit: "a1b2c3d4e5f6070809" }),
    true,
  );
  assert.equal(commentMatchesOpen(commitComment, { path: "src/app.js" }), false);
  assert.equal(
    commentMatchesOpen(commitComment, { path: "src/app.js", commit: "otherhash" }),
    false,
  );
});

test("per-file Viewed helpers track signatures, auto-uncheck on edits, and prune cleanly", () => {
  const f1 = { path: "src/a.js", status: "M", add: 4, del: 1, binary: false };
  const f2 = { path: "docs/b.md", status: "A", add: 20, del: 0, binary: false };
  assert.equal(fileChangeSignature(f1), "M:4:1:0");

  let m = {};
  assert.equal(isFileViewed(m, f1), false);
  m = toggleFileViewed(m, f1);
  assert.equal(isFileViewed(m, f1), true);
  assert.deepEqual(countViewedFiles([f1, f2], m), { viewed: 1, total: 2 });

  // Editing f1 changes its diff signature and automatically unchecks Viewed.
  const f1Edited = { ...f1, add: 6 };
  assert.equal(isFileViewed(m, f1Edited), false);

  // Commit files are tracked independently from working-tree files.
  m = toggleFileViewed(m, f2, "abc1234");
  assert.equal(isFileViewed(m, f2, "abc1234"), true);
  assert.equal(isFileViewed(m, f2, null), false);

  // Pruning drops stale working entries while preserving commit entries.
  const pruned = pruneWorkingViewed(m, [f1Edited, f2]);
  assert.equal(isFileViewed(pruned, f1), false);
  assert.equal(isFileViewed(pruned, f2, "abc1234"), true);

  // Toggling again unchecks cleanly.
  const unchecked = toggleFileViewed(pruned, f2, "abc1234");
  assert.equal(isFileViewed(unchecked, f2, "abc1234"), false);
});
