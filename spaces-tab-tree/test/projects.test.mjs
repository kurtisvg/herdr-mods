import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeProjectsConfig,
  folderMatchesPrefix,
  parsePrefixes,
  upsertProject,
  deleteProject,
  toggleSpaceInProject,
  resolveProjects,
} from "../projects.js";

test("folderMatchesPrefix handles exact dirs, child dirs, tilde, and trailing wildcard", () => {
  assert.equal(folderMatchesPrefix("/workspace/homelab", "/workspace/homelab"), true);
  assert.equal(folderMatchesPrefix("/workspace/homelab/infra", "/workspace/homelab"), true);
  assert.equal(folderMatchesPrefix("/workspace/homelab2", "/workspace/homelab"), false);
  assert.equal(folderMatchesPrefix("/workspace/herdr-mods", "/workspace/herdr*"), true);
  assert.equal(folderMatchesPrefix("/workspace/herdr-web-app", "/workspace/herdr*"), true);
  assert.equal(folderMatchesPrefix("/home/kurtis/code/a", "~/code", "/home/kurtis"), true);
});

test("upsertProject, toggleSpaceInProject, and deleteProject maintain normalized state", () => {
  let cfg = normalizeProjectsConfig(null);
  cfg = upsertProject(cfg, {
    name: "Herdr",
    color: "ansi4",
    spaces: ["s1"],
    prefixesText: "/workspace/herdr*, /workspace/herdr-mods",
  });
  assert.equal(cfg.items.length, 1);
  assert.equal(cfg.items[0].id, "herdr");
  assert.deepEqual(cfg.items[0].prefixes, ["/workspace/herdr*", "/workspace/herdr-mods"]);

  cfg = toggleSpaceInProject(cfg, "herdr", "s2");
  assert.deepEqual(cfg.items[0].spaces, ["s1", "s2"]);
  cfg = toggleSpaceInProject(cfg, "herdr", "s1");
  assert.deepEqual(cfg.items[0].spaces, ["s2"]);

  cfg = upsertProject(cfg, { name: "Herdr", color: "ansi2", spaces: [] });
  assert.equal(cfg.items.length, 2);
  assert.equal(cfg.items[1].id, "herdr-2");

  cfg = deleteProject(cfg, "herdr-2");
  assert.equal(cfg.items.length, 1);
});

test("resolveProjects combines explicit spaces, prefixes, worktree inheritance, and urgency", () => {
  const cfg = {
    version: 1,
    items: [
      { id: "herdr", name: "Herdr", color: "ansi4", spaces: ["s-main"], prefixes: ["/workspace/herdr*"] },
      { id: "homelab", name: "Homelab", color: "ansi2", spaces: ["s-home"], prefixes: [] },
    ],
  };
  const sMain = { id: "s-main", name: "herdr-mods", folder: "/workspace/herdr-mods", status: "working", active: true, tabs: [] };
  const sWt = { id: "s-wt", name: "herdr-mods-wt", folder: "/workspace/.herdr-worktrees/feat", status: "idle", active: false, tabs: [] };
  const sWeb = { id: "s-web", name: "herdr-web-app", folder: "/workspace/herdr-web-app", status: "done", active: false, tabs: [] };
  const sHome = { id: "s-home", name: "homelab", folder: "/workspace/homelab", status: "blocked", active: false, tabs: [] };
  const rows = [
    { w: sMain, parent: null },
    { w: sWt, parent: sMain },
    { w: sWeb, parent: null },
    { w: sHome, parent: null },
  ];

  const res = resolveProjects(cfg, rows, [], "herdr");
  assert.equal(res.activeId, "herdr");
  assert.equal(res.activeName, "Herdr");
  assert.deepEqual(res.spaceIds, ["s-main", "s-wt", "s-web"]);
  assert.equal(res.hiddenBlockedCount, 1);
  assert.equal(res.urgency.get("herdr").status, "done");
  assert.equal(res.urgency.get("homelab").status, "blocked");
  assert.equal(res.snapshot.bySpaceId["s-wt"].name, "Herdr");

  const activeOnly = resolveProjects(cfg, rows, [], "active");
  assert.equal(activeOnly.activeId, "active");
  assert.deepEqual(activeOnly.spaceIds, ["s-main", "s-web", "s-home"]);

  const allView = resolveProjects(cfg, rows, [], "missing-id");
  assert.equal(allView.activeId, "all");
  assert.equal(allView.spaceIds, null);
});

test("parsePrefixes splits commas and newlines", () => {
  assert.deepEqual(parsePrefixes(" /a/b/ , /c/d\n/a/b "), ["/a/b", "/c/d"]);
});
