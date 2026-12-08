// Ports: discovers listening TCP ports in your workspaces and opens them via a
// unified path-based proxy URL (`/proxy/<port>/`) on both `herdr-web` and desktop `herdr-app`.
//
// Usage:
//   1. Floating pill (auto-hides when no ports are open):
//      { "id": "ports", "content": { "mod": "ports", "props": { "proxy": "https://herdr.vangent.dev/proxy" } }, "edge": "bottom", "align": "center" }
//   2. Command palette / keybinding overlay: `mod.open { "name": "ports" }`
//   3. Embedded panel block: `{ "mod": "ports", "props": { "mode": "panel", "proxy": "https://herdr.vangent.dev/proxy" } }`
//
// When Herdr's mods/ports is a symlink to this folder, run `./plugin.sh reload ports`
// after editing files (or refresh the page in `herdr-web`).

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  notify,
  openOverlay,
  panes,
  placement,
  props,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";

const MOD = "ports";
const STATE_KEY = "ports.discovered";
const PROXY_KEY = "ports.proxy";
const ACTIVE_POLL_MS = 5000;
const IDLE_POLL_MS = 30000;

const machineOf = (address) =>
  address && address.includes("/") ? address.split("/")[0] : null;

function defaultBrowserProxyBase() {
  try {
    const loc = globalThis.location;
    if (!loc || !loc.origin || loc.origin === "null") return null;
    // Strip trailing filename if any, keeping any reverse-proxy prefix (e.g. /proxy/8080).
    let basePath = (loc.pathname || "/").replace(/\/[^/]*$/, "");
    basePath = basePath.replace(/\/+$/, "");
    return `${loc.origin}${basePath}/proxy`;
  } catch {
    return null;
  }
}

function normalizeBase(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed || null;
}

// Resolve the URL to open for a port on `machine` (null for primary/local machine).
// Checks:
//   1. Layout/overlay `props().proxy` (string or `{ [machine]: baseUrl }` map)
//   2. Shared `shared("ports.proxy")` (same string or map)
//   3. Browser origin `${origin}/proxy` when running inside `herdr-web`
//   4. Direct `http://localhost:<port>/` for local desktop `herdr-app` ports
function resolvePortUrl(machine, port, modProps) {
  const key = machine ?? "";
  const lookup = (cfg) => {
    if (typeof cfg === "string") return normalizeBase(cfg);
    if (cfg && typeof cfg === "object") {
      return normalizeBase(cfg[key] ?? cfg["*"] ?? null);
    }
    return null;
  };

  const configured = lookup(modProps?.proxy) ?? lookup(shared(PROXY_KEY));
  if (configured) {
    return `${configured}/${port}/`;
  }

  const browserBase = defaultBrowserProxyBase();
  if (browserBase) {
    return `${browserBase}/${port}/`;
  }

  if (!machine) {
    return `http://localhost:${port}/`;
  }
  return null;
}

function shortCwd(cwd) {
  if (!cwd) return "";
  return cwd.replace(/^\/home\/[^/]+/, "~").replace(/^\/Users\/[^/]+/, "~");
}

// Shortens the executable path in a command string so the primary label reads
// like `opencode serve --service` or `node docs-hugo/scripts/serve.mjs` instead
// of a raw `/proc/<pid>/comm` thread name like `MainThread`.
function formatCommandTitle(item) {
  const cmd = typeof item?.command === "string" ? item.command.trim() : "";
  if (cmd) {
    const spaceIdx = cmd.indexOf(" ");
    const exe = spaceIdx === -1 ? cmd : cmd.slice(0, spaceIdx);
    const rest = spaceIdx === -1 ? "" : cmd.slice(spaceIdx);
    const base = exe.includes("/") ? exe.slice(exe.lastIndexOf("/") + 1) : exe;
    const clean = `${base || exe}${rest}`.trim();
    if (clean) return clean;
  }
  return item?.process || "server";
}

function tabInfoByTerminal() {
  const tabNames = new Map(
    spaces()
      .flatMap((s) => s.tabs ?? [])
      .map((t) => [t.id, t.name || "Untitled"]),
  );
  const byTerm = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    byTerm.set(pane.terminal, {
      tab: pane.tab,
      tabName: tabNames.get(pane.tab) || pane.title || pane.terminal,
    });
  }
  return byTerm;
}

function collectMachinesAndTerminals() {
  const byMachine = new Map();
  for (const term of terminals()) {
    if (term.state !== "live") continue;
    const machine = machineOf(term.address);
    if (!byMachine.has(machine)) byMachine.set(machine, {});
    byMachine.get(machine)[term.address] = {
      pid: term.pid ?? null,
      fg_pid: term.foreground?.pid ?? null,
    };
  }
  if (byMachine.size === 0) {
    byMachine.set(null, {});
  }
  return byMachine;
}

export default class PortsView extends View {
  init(_props, cx) {
    this.script = null;
    this.busy = false;
    this.lastScan = 0;
    this.showSystem = false;
    this.error = null;

    if (checking()) return;

    this.scan(cx);
    cx.timer.every(2000, (cx) => {
      const now = Date.now();
      const interval = window()?.active ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      if (!this.busy && now - this.lastScan >= interval) {
        this.scan(cx);
      }
    });
  }

  isExpanded() {
    const p = props() ?? {};
    if (p.mode === "pill") return false;
    if (p.overlay || p.mode === "panel" || p.mode === "overlay") return true;
    // Floating blocks render as a compact pill; side-panel blocks render the full list.
    return !placement();
  }

  scan(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        this.script ??= await readTextFile(`${appHome()}/mods/${MOD}/ports.py`);
        if (!this.script) {
          this.error = "Unable to read ports.py";
          return;
        }
        const byMachine = collectMachinesAndTerminals();
        const discovered = [];
        await Promise.all(
          [...byMachine].map(async ([machine, termMap]) => {
            try {
              const res = await exec(
                "python3",
                ["-c", this.script, JSON.stringify({ terminals: termMap })],
                { on: machine, timeout: 10000 },
              );
              if (res.code !== 0) return;
              const parsed = JSON.parse(res.stdout || "{}");
              for (const item of parsed.ports ?? []) {
                discovered.push({ ...item, machine: machine ?? null });
              }
            } catch {
              // Ignore unreachable machines; keep partial results.
            }
          }),
        );
        discovered.sort((a, b) => {
          if (Boolean(a.system) !== Boolean(b.system)) return a.system ? 1 : -1;
          const ma = a.machine ?? "";
          const mb = b.machine ?? "";
          if (ma !== mb) return ma.localeCompare(mb);
          return a.port - b.port;
        });
        this.error = null;
        setShared(STATE_KEY, { updatedAt: Date.now(), items: discovered });
      } catch (err) {
        this.error = String(err);
      } finally {
        this.busy = false;
        this.lastScan = Date.now();
        cx.notify();
      }
    });
  }

  items() {
    const state = shared(STATE_KEY);
    return Array.isArray(state?.items) ? state.items : [];
  }

  openPort(item, cx) {
    const url = resolvePortUrl(item.machine, item.port, props());
    if (!url) {
      notify({
        title: `Port ${item.port}`,
        body: `Configure props.proxy (e.g. https://herdr.vangent.dev/proxy) to open ports on ${item.machine}.`,
        level: "warning",
      });
      return;
    }
    cx.open_url(url);
  }

  copyPort(item, cx) {
    const url = resolvePortUrl(item.machine, item.port, props());
    if (!url) {
      notify({
        title: `Port ${item.port}`,
        body: "No proxy URL configured for this machine.",
        level: "warning",
      });
      return;
    }
    cx.write_to_clipboard(url);
    notify({
      title: "Copied port URL",
      body: url,
      level: "info",
      timeout: 2500,
    });
  }

  focusTerminal(address) {
    if (!address) return;
    run("pane.focus", { terminal: address });
    const overlayId = props()?.overlay;
    if (overlayId) closeOverlay(overlayId);
  }

  renderPill() {
    const visible = this.items().filter((i) => !i.system);
    if (!visible.length) return div();

    const colors = theme();
    const label =
      visible.length === 1
        ? `Port ${visible[0].port}`
        : `${visible.length} ports`;
    const tooltip = visible
      .map((i) => `:${i.port} (${formatCommandTitle(i)})`)
      .join(", ")
      .slice(0, 300);

    return h_flex()
      .id("ports-pill")
      .h(28)
      .px(10)
      .gap(6)
      .items_center()
      .whitespace_nowrap()
      .text_size(12.5)
      .font_medium()
      .text_color(colors.accent)
      .cursor_pointer()
      .hover((style) => style.bg(colors.hover))
      .tooltip(`Open ports: ${tooltip}`)
      .on_click(() => {
        const p = props() ?? {};
        openOverlay({
          mod: MOD,
          kind: "dialog",
          width: 540,
          height: 440,
          props: { mode: "overlay", proxy: p.proxy ?? null },
        });
      })
      .child(svg(`mods/${MOD}/ports.svg`).size(12).flex_none())
      .child(label);
  }

  renderRow(item, termInfo, colors) {
    const url = resolvePortUrl(item.machine, item.port, props());
    const owner = item.terminal ? termInfo.get(item.terminal) : null;
    const title = formatCommandTitle(item);
    const subtitleParts = [];
    if (item.machine) subtitleParts.push(item.machine);
    if (owner?.tabName) subtitleParts.push(owner.tabName);
    else if (item.cwd) subtitleParts.push(shortCwd(item.cwd));
    const subtitle = subtitleParts.join(" · ");
    const rowId = `port-${item.machine ?? "local"}-${item.port}`;

    return h_flex()
      .id(rowId)
      .px(10)
      .py(8)
      .gap(10)
      .items_center()
      .rounded(6)
      .hover((style) => style.bg(colors.hover))
      .child(
        // Port badge
        div()
          .px(7)
          .py(2)
          .rounded(4)
          .bg(colors.chrome ?? colors.hover)
          .border_1()
          .border_color(colors.border)
          .text_size(12)
          .font_medium()
          .text_color(item.system ? colors.dim : colors.accent)
          .flex_none()
          .child(`:${item.port}`),
      )
      .child(
        // Command + tab/cwd details
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .cursor_pointer()
          .when(Boolean(item.command && item.command !== title), (el) =>
            el.tooltip(item.command),
          )
          .on_click((_ev, cx) => this.openPort(item, cx))
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .text_size(13)
                  .font_medium()
                  .text_color(colors.foreground)
                  .truncate()
                  .child(title),
              )
              .when(item.bind && item.bind !== "127.0.0.1" && item.bind !== "::1", (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(colors.dim)
                    .flex_none()
                    .child(item.bind),
                ),
              ),
          )
          .when(Boolean(subtitle), (el) =>
            el.child(
              div()
                .text_size(11.5)
                .text_color(colors.dim)
                .truncate()
                .child(subtitle),
            ),
          )
          .when(Boolean(url), (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(colors.muted ?? colors.dim)
                .truncate()
                .child(url),
            ),
          ),
      )
      .child(
        // Actions
        h_flex()
          .gap(4)
          .items_center()
          .flex_none()
          .when(Boolean(item.terminal), (el) =>
            el.child(
              div()
                .id(`${rowId}-term`)
                .px(7)
                .py(3)
                .rounded(4)
                .text_size(11.5)
                .text_color(colors.dim)
                .cursor_pointer()
                .hover((s) => s.bg(colors.background).text_color(colors.foreground))
                .tooltip("Focus owning terminal")
                .on_click(() => this.focusTerminal(item.terminal))
                .child("Tab"),
            ),
          )
          .child(
            div()
              .id(`${rowId}-copy`)
              .px(7)
              .py(3)
              .rounded(4)
              .text_size(11.5)
              .text_color(colors.dim)
              .cursor_pointer()
              .hover((s) => s.bg(colors.background).text_color(colors.foreground))
              .tooltip("Copy proxy URL")
              .on_click((_ev, cx) => this.copyPort(item, cx))
              .child("Copy"),
          )
          .child(
            div()
              .id(`${rowId}-open`)
              .px(8)
              .py(3)
              .rounded(4)
              .bg(colors.accent)
              .text_size(11.5)
              .font_medium()
              .text_color(colors.background)
              .cursor_pointer()
              .tooltip(url ? `Open ${url}` : "Open port")
              .on_click((_ev, cx) => this.openPort(item, cx))
              .child("Open"),
          ),
      );
  }

  renderPanel() {
    const colors = theme();
    const allItems = this.items();
    const systemCount = allItems.filter((i) => i.system).length;
    const shown = this.showSystem ? allItems : allItems.filter((i) => !i.system);
    const termInfo = tabInfoByTerminal();
    const overlayId = props()?.overlay;

    return v_flex()
      .size_full()
      .bg(colors.background)
      .text_color(colors.foreground)
      .child(
        // Header
        h_flex()
          .px(14)
          .py(10)
          .gap(8)
          .items_center()
          .border_b_1()
          .border_color(colors.border)
          .child(svg(`mods/${MOD}/ports.svg`).size(14).text_color(colors.accent).flex_none())
          .child(
            div()
              .flex_1()
              .text_size(13.5)
              .font_medium()
              .child("Workspace Ports"),
          )
          .when(systemCount > 0, (el) =>
            el.child(
              div()
                .id("ports-toggle-system")
                .px(7)
                .py(3)
                .rounded(4)
                .text_size(11.5)
                .text_color(this.showSystem ? colors.accent : colors.dim)
                .cursor_pointer()
                .hover((s) => s.bg(colors.hover))
                .on_click((_ev, cx) => {
                  this.showSystem = !this.showSystem;
                  cx.notify();
                })
                .child(this.showSystem ? "Hide system" : `System (${systemCount})`),
            ),
          )
          .child(
            div()
              .id("ports-refresh")
              .px(7)
              .py(3)
              .rounded(4)
              .text_size(11.5)
              .text_color(colors.dim)
              .cursor_pointer()
              .hover((s) => s.bg(colors.hover).text_color(colors.foreground))
              .on_click((_ev, cx) => this.scan(cx))
              .child(this.busy ? "Scanning…" : "Refresh"),
          )
          .when(Boolean(overlayId), (el) =>
            el.child(
              div()
                .id("ports-close")
                .px(6)
                .py(2)
                .rounded(4)
                .text_size(13)
                .text_color(colors.dim)
                .cursor_pointer()
                .hover((s) => s.bg(colors.hover).text_color(colors.foreground))
                .on_click(() => closeOverlay(overlayId))
                .child("×"),
            ),
          ),
      )
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .px(14)
            .py(8)
            .text_size(12)
            .text_color(colors.error ?? colors.dim)
            .child(this.error),
        ),
      )
      .child(
        // Port list
        v_flex()
          .id("ports-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scroll()
          .p(8)
          .gap(4)
          .when(shown.length === 0, (el) =>
            el.child(
              v_flex()
                .py(28)
                .items_center()
                .gap(4)
                .child(
                  div()
                    .text_size(13)
                    .text_color(colors.dim)
                    .child("No listening workspace ports detected"),
                )
                .child(
                  div()
                    .text_size(11.5)
                    .text_color(colors.muted ?? colors.dim)
                    .child("Start a dev server in any terminal and it will appear here."),
                ),
            ),
          )
          .children(shown.map((item) => this.renderRow(item, termInfo, colors))),
      );
  }

  render() {
    return this.isExpanded() ? this.renderPanel() : this.renderPill();
  }
}
