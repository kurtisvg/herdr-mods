// Tab bar role (`props.role === "tabs"`), adapted from Herdr 0.1.16's built-in
// `tabs` mod for the `review-panel` side panel.
//
// When the side panel holds `review-panel`, the right-hand buttons show Files,
// Changes, and Comments. They switch modes through `shared("review-panel.mode")`.
// Each tab remembers whether the side panel is open, its mode, and its size.
// Layouts without `review-panel` keep Herdr's standard `tabs` behavior.

import { div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import {
  layout,
  machines,
  openOverlay,
  panes,
  run,
  setShared,
  settings,
  shared,
  spaces,
  theme,
  window,
} from "herdr";
import { machineOf, sameSize, samePanel } from "./model.js";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// Matches a review-panel block by mod name or by current or legacy block id.
function findReviewNode(node) {
  if (!node) return null;
  if (
    node.content?.mod === "review-panel" ||
    node.id === "review-panel" ||
    node.id === "review"
  ) {
    return node;
  }
  for (const child of node.children ?? []) {
    const found = findReviewNode(child);
    if (found) return found;
  }
  return null;
}

// Matches a ports block inside the side panel stack.
function findPortsNode(node) {
  if (!node) return null;
  if (node.content?.mod === "ports" || node.id === "ports") {
    return node;
  }
  for (const child of node.children ?? []) {
    const found = findPortsNode(child);
    if (found) return found;
  }
  return null;
}

// Strips leading agent status glyphs while keeping an opening bracket or quote.
function cleanTitle(title) {
  return (title ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
}

// Unnamed tabs and tabs named after their program follow the agent's live
// title when that title carries task context. Custom tab names stay fixed.
function tabLabel(tab, lead) {
  const programName = lead?.program?.name;
  const fallback = tab.named ? tab.name : programName ?? "Terminal";
  if (!lead?.program?.agent) return fallback;

  const live = cleanTitle(lead.title);
  // cleanTitle strips a leading ~ or /, so test for paths after removing only
  // non-path prefix glyphs.
  const strippedForPath = (lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "");
  const isPath = /^[~/]|^[A-Za-z]:\\/.test(strippedForPath);
  const isInformative =
    Boolean(live) &&
    live !== lead.terminal &&
    live !== programName &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== lead.program.key;

  const usesAutoName = !tab.named || tab.name === programName;
  return usesAutoName && isInformative ? live : fallback;
}

function findParent(node, id) {
  for (const child of node?.children ?? []) {
    if (child.id === id) return node;
    const found = findParent(child, id);
    if (found) return found;
  }
  return null;
}

// The size of the node `id` and of its siblings, by node id. Dragging the
// boundary of a node that has a weight also changes its siblings' weights.
function sizesAround(root, id) {
  const sizes = {};
  for (const child of findParent(root, id)?.children ?? []) {
    const { px, weight } = child.size ?? {};
    if (!child.id) continue;
    if (typeof px === "number") sizes[child.id] = { px };
    else if (typeof weight === "number") sizes[child.id] = { weight };
  }
  return sizes;
}

// The saved side panel of each tab, by tab id: `{ mode, sizes }`. A null
// `mode` is a closed panel.
function loadSavedPanels() {
  // Earlier versions saved one mode per space under this key.
  localStorage.removeItem("panels");
  try {
    const parsed = JSON.parse(localStorage.getItem("tabPanels") ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore malformed saved state and start fresh.
  }
  return {};
}

const TAB_HEIGHT = 35;

function inkOn(hex) {
  const lin = (v) =>
    (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mixHex(background, foreground, weight) {
  return (
    "#" +
    [1, 3, 5]
      .map((i) => {
        const base = parseInt(background.slice(i, i + 2), 16);
        const ink = parseInt(foreground.slice(i, i + 2), 16);
        return Math.round(base + (ink - base) * weight)
          .toString(16)
          .padStart(2, "0");
      })
      .join("")
  );
}

function showHiddenSidebar(root) {
  const name = shared("layout");
  const key = JSON.stringify(["sidebar.width", name]);
  const remembered = shared(key) ?? shared("sidebar.width");
  const targetPx = typeof remembered === "number" && remembered >= 160 ? remembered : 268;
  run("layout.resize", { id: "sidebar", px: targetPx });
  run("layout.show", { id: "sidebar" });
  if (findNode(root, "sheet-left-margin")) {
    run("layout.hide", { id: "sheet-left-margin" });
  }
}

function macosTrafficLightPadding(root, sidebar, win) {
  if (
    win?.platform !== "macos" ||
    win.titlebar !== "none" ||
    win.fullscreen ||
    !root?.traffic_lights
  ) {
    return 11;
  }
  // A hidden or dragged-narrow sidebar can be narrower than the traffic lights.
  const zoom = Number(settings().zoom) || 1;
  const sidebarWidth = sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0;
  return Math.max(11, (root.traffic_lights[0] + 64) / zoom - sidebarWidth);
}

function resolvePanelState(root) {
  const panel = findNode(root, "panel");
  const body = findNode(root, "panel-body");
  const configured = shared("workspace.panels");
  const baseModes = Array.isArray(configured) ? configured : ["files", "changes"];
  const reviewNode = findReviewNode(body ?? panel);
  const hasReview = Boolean(reviewNode);
  const portsNode = findPortsNode(body ?? panel);
  const hasPorts = Boolean(portsNode);
  const enabled = [
    ...(hasReview
      ? [...baseModes.filter((m) => m === "files" || m === "changes"), "comments"]
      : baseModes),
    ...(hasPorts ? ["ports"] : []),
  ];

  const activeStackChild = body?.active ?? body?.children?.[0]?.id;
  const panelVisible = Boolean(panel) && !panel.hidden;
  const portsShown =
    hasPorts &&
    panelVisible &&
    (!body || body.type !== "stack" || activeStackChild === portsNode.id);
  const reviewShown =
    hasReview &&
    panelVisible &&
    (!body || body.type !== "stack" || activeStackChild === reviewNode.id);

  const sharedMode = shared("review-panel.mode");
  let activeMode = null;
  if (portsShown) {
    activeMode = "ports";
  } else if (hasReview) {
    if (reviewShown) {
      activeMode =
        sharedMode && sharedMode !== "ports" && enabled.includes(sharedMode)
          ? sharedMode
          : "changes";
    }
  } else if (panelVisible) {
    activeMode = body?.active ?? null;
  }

  const applyMode = (want) => {
    if (!want) {
      run("layout.hide", { id: "panel" });
      return;
    }
    if (want === "ports" && hasPorts) {
      if (body?.type === "stack" && body.active !== portsNode.id) {
        run("layout.select", { stack: "panel-body", child: portsNode.id });
      }
      if (panel?.hidden) run("layout.show", { id: "panel" });
      return;
    }
    if (hasReview) {
      setShared("review-panel.mode", want);
      if (body?.type === "stack" && body.active !== reviewNode.id) {
        run("layout.select", { stack: "panel-body", child: reviewNode.id });
      }
      if (panel?.hidden) run("layout.show", { id: "panel" });
      return;
    }
    run("layout.select", { stack: "panel-body", child: want });
    run("layout.show", { id: "panel" });
  };

  const sizes = sizesAround(root, "panel");

  // Shows what a tab saved: the size first, then the mode.
  const applyPanel = (saved) => {
    if (saved.mode) {
      for (const [id, size] of Object.entries(saved.sizes ?? {})) {
        if (sizes[id] && !sameSize(size, sizes[id])) {
          run("layout.resize", { id, ...size });
        }
      }
    }
    applyMode(saved.mode ?? null);
  };

  return { panel, enabled, activeMode, sizes, applyMode, applyPanel };
}

export class Tabs {
  init() {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.panels = loadSavedPanels();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  }

  // Switches one tab per wheel notch. Trackpads and smooth-scrolling mice emit
  // many small pixel deltas per gesture. The first 20 px switches one tab, and
  // each additional 60 px switches another, at most once every 100 ms.
  wheel(event) {
    if (event.delta_lines) {
      if (event.delta_lines.y) {
        run(event.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      }
      return;
    }

    const swipe = this.swipe;
    const now = Date.now();
    // Touchpad gestures often arrive only as move events, so a pause or a
    // direction reversal starts a fresh gesture.
    const reversed = event.delta.y * swipe.acc < 0;
    if (event.touch_phase === "started" || now - swipe.at > 250 || reversed) {
      swipe.acc = 0;
      swipe.steps = 0;
    }

    swipe.at = now;
    swipe.acc += event.delta.y;
    const threshold = swipe.steps ? 60 : 20;
    if (Math.abs(swipe.acc) < threshold || now - swipe.last < 100) return;

    swipe.acc -= Math.sign(swipe.acc) * threshold;
    swipe.steps++;
    swipe.last = now;
    run(event.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // Forgets the tabs that no longer exist. A machine that is not connected
  // lists no tabs, so its tabs stay.
  prunePanels() {
    const live = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
    const ready = new Set(
      machines()
        .filter((m) => m.layout === "ready")
        .map((m) => m.name ?? null),
    );
    for (const id of Object.keys(this.panels)) {
      if (!live.has(id) && ready.has(machineOf(id))) delete this.panels[id];
    }
  }

  // Remembers each tab's side panel across tab switches and restarts: whether
  // it is open, its mode, and its size. A tab that has no saved panel starts
  // with the panel closed. On startup, such a tab keeps the layout's panel.
  syncPanel(tab, panel, now, enabled, applyPanel) {
    if (!tab || !panel) return;

    if (tab.id !== this.tab) {
      const isInitialTab = this.tab === undefined;
      this.tab = tab.id;
      this.pending = null;
      this.prunePanels();

      if (!isInitialTab || Object.hasOwn(this.panels, tab.id)) {
        const saved = this.panels[tab.id] ?? {};
        const mode = enabled.includes(saved.mode) ? saved.mode : null;
        const want = { ...saved, mode };
        if (!samePanel(want, now)) {
          this.pending = { want, until: Date.now() + 1000 };
          applyPanel(want);
          return;
        }
      }
    }

    // Ignore the previous tab's panel state until the restore settles.
    if (this.pending) {
      if (!samePanel(this.pending.want, now) && Date.now() < this.pending.until) {
        return;
      }
      this.pending = null;
    }

    // A closed panel keeps the size that the tab saved while it was open.
    const old = this.panels[tab.id];
    const next = { mode: now.mode, sizes: now.mode ? now.sizes : old?.sizes };
    if (JSON.stringify(old) === JSON.stringify(next)) return;
    this.panels[tab.id] = next;
    try {
      localStorage.setItem("tabPanels", JSON.stringify(this.panels));
    } catch {
      // Ignore storage write errors so rendering still succeeds.
    }
  }

  render() {
    const palette = theme();
    const space = spaces().find((s) => s.active);
    const shown = space?.tabs ?? [];
    const activeIndex = shown.findIndex((tab) => tab.active);
    const selectedId = shown[activeIndex]?.id;
    if (selectedId !== this.selected || activeIndex !== this.selectedIndex) {
      this.selected = selectedId;
      this.selectedIndex = activeIndex;
      if (activeIndex >= 0) this.scroll.scroll_to_item(activeIndex);
    }

    const root = layout();
    const sidebar = findNode(root, "sidebar");
    const win = window();
    const lightsPadding = macosTrafficLightPadding(root, sidebar, win);
    const { panel, enabled, activeMode, sizes, applyMode, applyPanel } =
      resolvePanelState(root);
    const now = { mode: activeMode, sizes };
    this.syncPanel(shown[activeIndex], panel, now, enabled, applyPanel);

    // Stop mouse-down propagation on interactive controls so a draggable
    // titlebar block (`window_drag: true`) does not start a window drag.
    const stop = (_e, cx) => cx.stop_propagation();

    const iconButton = (id, content, label, action) =>
      div()
        .id(id)
        .size(28)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(palette.muted)
        .hover((s) => s.bg(palette.hover).text_color(palette.foreground))
        .accessibility_label(label)
        .tooltip(label)
        .on_mouse_down("left", stop)
        .on_click(action)
        .child(content);

    const openPortCount = (() => {
      const items = shared("ports.discovered")?.items;
      return Array.isArray(items) ? items.filter((item) => !item.system).length : 0;
    })();

    const panelButton = (id, text, icon, badge = 0) => {
      const on = activeMode === id;
      return h_flex()
        .id(`panel-${id}`)
        .h(28)
        .px(9)
        .gap(6)
        .flex_none()
        .items_center()
        .rounded(7)
        .text_size(12.5)
        .when(on, (el) => el.bg(palette.selected))
        .text_color(on ? palette.foreground : palette.muted)
        .hover((s) => s.bg(palette.hover))
        .on_mouse_down("left", stop)
        .on_click(() => applyMode(on ? null : id))
        .child(svg(icon).size(14))
        .child(text)
        .when(badge > 0, (el) =>
          el.child(
            div()
              .px(5)
              .rounded(4)
              .bg(on ? palette.hover : palette.raised)
              .text_size(10.5)
              .font_medium()
              .text_color(palette.accent)
              .child(String(badge)),
          ),
        );
    };

    const allPanes = panes();
    const onSheet = allPanes.filter((p) => p.tab === selectedId);
    const sheetColor =
      (onSheet.find((p) => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))
        ?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mixHex(sheetColor, sheetInk, 0.78);
    const hasSheet = Boolean(findNode(root, "sheet"));
    const foot = (side) =>
      svg(`mods/sheet-tabs/foot-${side}.svg`)
        .size(9)
        .absolute()
        .bottom(0)
        .text_color(sheetColor ?? palette.background);

    const renderTab = (tab, index) => {
      const lead =
        allPanes.find((p) => p.tab === tab.id && p.program?.agent) ??
        allPanes.find((p) => p.tab === tab.id);
      const program = lead?.program;
      const name = tabLabel(tab, lead);
      const programSheet = tab.active && sheetColor;
      const ink = tab.active ? sheetInk ?? palette.foreground : palette.muted;

      const tabEl = h_flex()
        .id(`tab-${tab.id}`)
        .h(hasSheet ? TAB_HEIGHT : 29)
        .px(hasSheet ? 13 : 10)
        .gap(7)
        .when(hasSheet, (el) => el.rounded_t(9))
        .when(!hasSheet, (el) =>
          el
            .rounded(7)
            .border(1)
            .border_color(tab.active ? palette.border : palette.chrome),
        )
        .items_center()
        .flex_none()
        .text_size(12.5)
        .when(tab.active, (el) =>
          el
            .bg(hasSheet ? (sheetColor ?? palette.background) : palette.raised)
            .font_medium(),
        )
        .when(!programSheet, (el) => el.hover((s) => s.bg(palette.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.pressed = index;
          if (e.click_count === 2) run("tab.rename", { id: tab.id });
        })
        .on_mouse_up("left", () => {
          const from = this.pressed;
          this.pressed = null;
          if (from !== null && from !== index && shown[from]) {
            const targetIndex = space.tabs.findIndex((x) => x.id === tab.id) + 1;
            run("tab.move", { id: shown[from].id, index: targetIndex });
          } else {
            run("tab.select", { id: tab.id });
          }
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({
            mod: "menu",
            kind: "popup",
            width: 200,
            props: { tab: "tab", target: { id: tab.id, space: space.id } },
          });
        })
        .when(Boolean(program?.icon), (el) =>
          el.child(
            div()
              .flex_none()
              .opacity(tab.active ? 1 : 0.6)
              .child(
                program.tint
                  ? svg(program.icon).size(14).text_color(ink)
                  : image(program.icon).size(14),
              ),
          ),
        )
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(Boolean(tab.zoomed), (el) =>
          el.child(
            svg("mods/pane/unzoom.svg")
              .size(12)
              .flex_none()
              .text_color(palette.accent),
          ),
        )
        .when(tab.status === "working", (el) =>
          el.child(
            svg("mods/workspace-chrome/spinner.svg")
              .size(12)
              .flex_none()
              .text_color(palette.working)
              .spin(900),
          ),
        )
        .when(tab.status === "blocked" || tab.status === "done", (el) =>
          el.child(div().size(6).rounded(3).bg(palette[tab.status])),
        )
        .when(tab.active, (el) =>
          el.child(
            div()
              .id(`close-${tab.id}`)
              .flex_none()
              .text_color(closeInk ?? palette.dim)
              .hover((s) => s.text_color(ink))
              .accessibility_label("Close tab")
              .tooltip("Close tab")
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                run("tab.close", { id: tab.id });
              })
              .child(svg("mods/pane/close.svg").size(12)),
          ),
        );

      if (!hasSheet) {
        return tabEl.when(index <= activeIndex, (el) =>
          el.on_size_change((_size, cx) => {
            this.scroll.scroll_to_item(activeIndex);
            cx.notify();
          }),
        );
      }

      return h_flex()
        .id(`tab-slot-${tab.id}`)
        .relative()
        .h(TAB_HEIGHT)
        .items_start()
        .flex_none()
        .when(tab.active, (el) => el.px(9))
        .when(index <= activeIndex, (el) =>
          el.on_size_change((_size, cx) => {
            this.scroll.scroll_to_item(activeIndex);
            cx.notify();
          }),
        )
        .child(tabEl)
        .when(tab.active, (el) => el.child(foot("left").left(0)))
        .when(tab.active, (el) => el.child(foot("right").right(0)));
    };

    const actionRow = (el) =>
      hasSheet ? el.h(TAB_HEIGHT).self_end().flex_none().items_center() : el.flex_none().items_center();

    return h_flex()
      .id("sheet-tab-row")
      .relative()
      .size_full()
      .min_w(0)
      .pl(lightsPadding)
      .pr(12)
      .gap(hasSheet ? 0 : 3)
      .when(!hasSheet, (el) =>
        el.items_center().bg(palette.chrome).border_b(1).border_color(palette.border),
      )
      .on_window_mouse_move((e) => {
        if (e.pressed_button !== "left") this.pressed = null;
      })
      .on_mouse_up("left", () => {
        this.pressed = null;
      })
      .on_scroll_wheel((e) => this.wheel(e))
      .when(Boolean(sidebar?.hidden), (el) =>
        el.child(
          actionRow(h_flex()).child(
            Button.new("restore-sidebar")
              .size(28)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .text_color(palette.muted)
              .hover((s) => s.bg(palette.hover).text_color(palette.foreground))
              .accessibility_label("Show sidebar")
              .tooltip("Show sidebar")
              .on_mouse_down("left", stop)
              .on_click(() => showHiddenSidebar(root))
              .child(svg("mods/workspace-chrome/sidebar.svg").size(15)),
          ),
        ),
      )
      .child(
        div()
          .relative()
          .flex_initial()
          .min_w(0)
          .h_full()
          .child(
            h_flex()
              .id("tab-scroll")
              .h_full()
              .when(hasSheet, (el) => el.items_end())
              .when(!hasSheet, (el) => el.items_center().gap(3))
              .overflow_x_scroll()
              .track_scroll(this.scroll)
              .on_size_change((_size, cx) => {
                if (activeIndex >= 0) {
                  this.scroll.scroll_to_item(activeIndex);
                  cx.notify();
                }
              })
              .children(shown.map(renderTab)),
          )
          .when(hasSheet && shown.length > 0, (el) =>
            el.child(
              Scrollbar.horizontal("tab-scroll")
                .viewport_from_layout()
                .absolute()
                .top(6)
                .left(0)
                .right(0)
                .h(9),
            ),
          ),
      )
      .child(
        actionRow(h_flex()).child(
          iconButton(
            "tab-new",
            svg("mods/workspace-chrome/plus.svg").size(15),
            "New tab",
            () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }),
          ),
        ),
      )
      .child(div().flex_1())
      .child(
        actionRow(h_flex().gap(2))
          .when(enabled.includes("files"), (el) =>
            el.child(panelButton("files", "Files", "mods/files/file.svg")),
          )
          .when(enabled.includes("changes"), (el) =>
            el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")),
          )
          .when(enabled.includes("comments"), (el) =>
            el.child(panelButton("comments", "Comments", "mods/review-panel/review.svg")),
          )
          .when(enabled.includes("ports"), (el) =>
            el.child(panelButton("ports", "Ports", "mods/ports/ports.svg", openPortCount)),
          )
          .when(Boolean(win?.buttons), (el) => {
            const isWindows = win.platform === "windows";
            const minGlyph = isWindows ? svg("mods/tabs/win-min.svg").size(16) : "−";
            const maxIcon = win.maximized ? "win-restore" : "win-max";
            const maxGlyph = isWindows ? svg(`mods/tabs/${maxIcon}.svg`).size(16) : "□";
            const closeGlyph = isWindows
              ? svg("mods/tabs/win-close.svg").size(16)
              : svg("mods/pane/close.svg").size(13);
            return el.child(
              h_flex()
                .ml(12)
                .gap(6)
                .flex_none()
                .child(iconButton("minimize", minGlyph, "Minimize", () => run("window.minimize")))
                .child(
                  iconButton(
                    "maximize",
                    maxGlyph,
                    win.maximized ? "Restore" : "Maximize",
                    () => run("window.maximize"),
                  ),
                )
                .child(
                  iconButton("close-window", closeGlyph, "Close window", () =>
                    run("window.close"),
                  ),
                ),
            );
          }),
      );
  }
}
