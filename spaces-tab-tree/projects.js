// Pure project grouping, membership resolution, and config helpers for
// `spaces-tab-tree` and `agents-by-tab-name`.

export const PROJECT_COLORS = [
  { key: "ansi4", hex: "#5b8def", label: "Blue" },
  { key: "ansi6", hex: "#22a99a", label: "Teal" },
  { key: "ansi2", hex: "#3fae6a", label: "Green" },
  { key: "ansi3", hex: "#e3814f", label: "Orange" },
  { key: "ansi5", hex: "#8b7cf6", label: "Purple" },
  { key: "ansi1", hex: "#d9649a", label: "Pink" },
];

const COLOR_BY_KEY = new Map(PROJECT_COLORS.map((c) => [c.key, c.hex]));
const STATUS_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

export function projectColorHex(key) {
  return COLOR_BY_KEY.get(key) ?? PROJECT_COLORS[0].hex;
}

export function normalizeProjectsConfig(raw) {
  const items = [];
  const seen = new Set();
  const list = Array.isArray(raw?.items) ? raw.items : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const color = COLOR_BY_KEY.has(item.color) ? item.color : PROJECT_COLORS[items.length % PROJECT_COLORS.length].key;
    const spaces = Array.isArray(item.spaces)
      ? [...new Set(item.spaces.filter((s) => typeof s === "string" && s.trim()))]
      : [];
    const prefixes = Array.isArray(item.prefixes)
      ? [...new Set(item.prefixes.map((p) => normalizePath(p)).filter(Boolean))]
      : [];
    items.push({ id, name, color, spaces, prefixes });
  }
  return { version: 1, items };
}

export function normalizePath(raw) {
  const s = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!s) return "";
  if (s === "/") return "/";
  return s.replace(/\/+$/, "");
}

export function parsePrefixes(raw) {
  if (!raw) return [];
  return [
    ...new Set(
      String(raw)
        .split(/[,\n]+/)
        .map((s) => normalizePath(s))
        .filter(Boolean),
    ),
  ];
}

export function formatPrefixes(prefixes) {
  return Array.isArray(prefixes) ? prefixes.join(", ") : "";
}

export function folderMatchesPrefix(folder, prefix, homeDir = "") {
  let f = normalizePath(folder);
  let p = normalizePath(prefix);
  if (!f || !p) return false;
  if (homeDir) {
    const h = normalizePath(homeDir);
    if (p === "~") p = h;
    else if (p.startsWith("~/")) p = `${h}/${p.slice(2)}`;
    if (f === "~") f = h;
    else if (f.startsWith("~/")) f = `${h}/${f.slice(2)}`;
  }
  if (p.endsWith("*")) {
    const base = p.slice(0, -1);
    return base.length > 0 && f.startsWith(base);
  }
  return f === p || f.startsWith(`${p}/`);
}

export function slugifyProjectId(name, existingIds = new Set()) {
  const base =
    String(name ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project";
  if (!existingIds.has(base)) return base;
  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

export function upsertProject(config, draft) {
  const norm = normalizeProjectsConfig(config);
  const name = String(draft?.name ?? "").trim();
  if (!name) return norm;
  const color = COLOR_BY_KEY.has(draft?.color)
    ? draft.color
    : PROJECT_COLORS[norm.items.length % PROJECT_COLORS.length].key;
  const spaces = Array.isArray(draft?.spaces)
    ? [...new Set(draft.spaces.filter((s) => typeof s === "string" && s.trim()))]
    : [];
  const prefixes = Array.isArray(draft?.prefixes)
    ? [...new Set(draft.prefixes.map((p) => normalizePath(p)).filter(Boolean))]
    : parsePrefixes(draft?.prefixesText ?? "");

  const existingIds = new Set(norm.items.map((p) => p.id));
  const id =
    draft?.id && existingIds.has(draft.id)
      ? draft.id
      : slugifyProjectId(name, existingIds);

  const nextItem = { id, name, color, spaces, prefixes };
  const exists = existingIds.has(id);
  const items = exists
    ? norm.items.map((p) => (p.id === id ? nextItem : p))
    : [...norm.items, nextItem];
  return { version: 1, items };
}

export function deleteProject(config, id) {
  const norm = normalizeProjectsConfig(config);
  return {
    version: 1,
    items: norm.items.filter((p) => p.id !== id),
  };
}

export function toggleSpaceInProject(config, projectId, spaceId) {
  const norm = normalizeProjectsConfig(config);
  return {
    version: 1,
    items: norm.items.map((p) => {
      if (p.id !== projectId) return p;
      const has = p.spaces.includes(spaceId);
      return {
        ...p,
        spaces: has
          ? p.spaces.filter((s) => s !== spaceId)
          : [...p.spaces, spaceId],
      };
    }),
  };
}

function spaceFolder(space, allPanes) {
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  const live = (allPanes ?? []).find((p) => tabs.has(p.tab) && p.cwd)?.cwd;
  return live || space.folder || "";
}

function higherStatus(a, b) {
  return (STATUS_RANK[b] ?? 0) > (STATUS_RANK[a] ?? 0) ? b : a;
}

// Resolves project membership, worktree inheritance, per-project urgency, and
// the currently active space filter.
export function resolveProjects(
  rawConfig,
  orderedRows,
  allPanes,
  rawActiveId,
  homeDir = "",
) {
  const config = normalizeProjectsConfig(rawConfig);
  const byProjectId = new Map(config.items.map((p) => [p.id, new Set()]));
  const explicitBySpace = new Map();
  const bySpaceId = new Map();

  // Pass 1: explicit space ID membership
  for (const project of config.items) {
    const set = byProjectId.get(project.id);
    const wanted = new Set(project.spaces);
    for (const row of orderedRows) {
      const id = row.w.id;
      if (wanted.has(id)) {
        set.add(id);
        if (!explicitBySpace.has(id)) explicitBySpace.set(id, project);
        if (!bySpaceId.has(id)) bySpaceId.set(id, project);
      }
    }
  }

  // Pass 2: folder prefix rules
  for (const project of config.items) {
    if (!project.prefixes.length) continue;
    const set = byProjectId.get(project.id);
    for (const row of orderedRows) {
      const id = row.w.id;
      const folder = spaceFolder(row.w, allPanes);
      const fallback = row.w.folder || "";
      if (
        project.prefixes.some(
          (p) =>
            folderMatchesPrefix(folder, p, homeDir) ||
            (fallback && fallback !== folder && folderMatchesPrefix(fallback, p, homeDir)),
        )
      ) {
        set.add(id);
        if (!bySpaceId.has(id)) bySpaceId.set(id, project);
      }
    }
  }

  // Pass 3: worktrees inherit their parent main-checkout space's project(s)
  // unless the worktree was explicitly assigned to a project of its own.
  for (const row of orderedRows) {
    if (!row.parent) continue;
    const id = row.w.id;
    if (explicitBySpace.has(id)) continue;
    for (const project of config.items) {
      const set = byProjectId.get(project.id);
      if (set.has(row.parent.id)) {
        set.add(id);
        if (!bySpaceId.has(id)) bySpaceId.set(id, project);
      }
    }
  }

  // Compute urgency summary per project
  const urgency = new Map();
  for (const project of config.items) {
    const set = byProjectId.get(project.id);
    let status = null;
    let blocked = 0;
    let done = 0;
    let working = 0;
    for (const row of orderedRows) {
      if (!set.has(row.w.id)) continue;
      const s = row.w.status;
      if (s === "blocked") blocked += 1;
      else if (s === "done") done += 1;
      else if (s === "working") working += 1;
      status = higherStatus(status, s);
    }
    urgency.set(project.id, {
      status,
      count: set.size,
      blocked,
      done,
      working,
    });
  }

  // Determine effective active filter
  const validProject = config.items.find((p) => p.id === rawActiveId) ?? null;
  let activeId = "all";
  let activeName = null;
  let activeColor = null;
  let spaceIds = null;

  if (rawActiveId === "active") {
    activeId = "active";
    activeName = "Active";
    const allowed = new Set();
    for (const row of orderedRows) {
      const s = row.w.status;
      if (row.w.active || s === "blocked" || s === "done" || s === "working") {
        allowed.add(row.w.id);
        if (row.parent) allowed.add(row.parent.id);
      }
    }
    spaceIds = orderedRows.filter((r) => allowed.has(r.w.id)).map((r) => r.w.id);
  } else if (validProject) {
    activeId = validProject.id;
    activeName = validProject.name;
    activeColor = projectColorHex(validProject.color);
    const set = byProjectId.get(validProject.id);
    spaceIds = orderedRows.filter((r) => set.has(r.w.id)).map((r) => r.w.id);
  }

  // Count blocked spaces outside the current filter so the switcher can alert.
  const allowedSet = spaceIds ? new Set(spaceIds) : null;
  let hiddenBlockedCount = 0;
  if (allowedSet) {
    for (const row of orderedRows) {
      if (!allowedSet.has(row.w.id) && row.w.status === "blocked") {
        hiddenBlockedCount += 1;
      }
    }
  }

  const bySpaceObj = {};
  for (const [sid, proj] of bySpaceId.entries()) {
    bySpaceObj[sid] = {
      id: proj.id,
      name: proj.name,
      color: projectColorHex(proj.color),
    };
  }

  return {
    config,
    activeId,
    activeName,
    activeColor,
    spaceIds,
    byProjectId,
    bySpaceId,
    urgency,
    hiddenBlockedCount,
    snapshot: {
      activeId,
      activeName,
      activeColor,
      spaceIds,
      bySpaceId: bySpaceObj,
    },
  };
}
