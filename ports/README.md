# ports

Discovers listening TCP ports in your workspaces and opens them via a unified path-based proxy URL (`/proxy/<port>/`) on both **`herdr-web`** and desktop **`herdr-app`**.

## How it works

1. **`ports.py`** runs on each tracked machine (via `exec("python3", ...)`, using only the Python standard library) to inspect listening TCP sockets (`/proc/net/tcp[6]` + `/proc/<pid>/fd` on Linux, `lsof` on macOS) and trace each server back to its owning Herdr terminal/tab.
2. **`herdr-web`** serves a path-based HTTP + WebSocket reverse proxy at `/proxy/<port>/` (stripping the `/proxy/<port>` prefix, setting `X-Forwarded-Prefix`, rewriting redirects and `Set-Cookie` paths, and tunneling over persistent multiplexed SSH `direct-tcpip` when `--connect-cmd` uses SSH).
3. **Same URL everywhere:** when configured with `props.proxy` (e.g. `"https://herdr.vangent.dev/proxy"`), clicking a port opens the exact same authenticated HTTPS URL in both `herdr-web` and desktop `herdr-app`. On `herdr-web`, `proxy` is optional and defaults automatically to `${location.origin}/proxy`.

## Layout setup

Add `ports` to the `panel-body` stack alongside `review-panel`. The `review-panel` tab bar will automatically show a **Ports** button next to **Files**, **Changes**, and **Comments** (with a live count badge when workspace servers are listening):

```json
{
  "id": "panel-body",
  "type": "stack",
  "children": [
    {
      "id": "review-panel",
      "type": "block",
      "content": { "mod": "review-panel" }
    },
    {
      "id": "ports",
      "type": "block",
      "content": {
        "mod": "ports",
        "props": {
          "proxy": "https://herdr.vangent.dev/proxy"
        }
      }
    }
  ],
  "active": "review-panel"
}
```

Or map specific machines to proxies while keeping local desktop ports on `localhost`:

```json
"props": {
  "proxy": {
    "herdr": "https://herdr.vangent.dev/proxy"
  }
}
```

You can also open Ports anytime as a dialog via `mod.open { "name": "ports" }`, or place it in a `floating` list to get an auto-hiding pill instead.

## Production SSH setup (for remote `herdr` container)

When `herdr-web` connects to `herdr-core` over SSH (`--connect-cmd="ssh ... kurtis@192.168.10.20 hc connect"`), the `herdr-web` SSH key in `authorized_keys` needs loopback port-forwarding allowed:

```text
command="hc connect",no-pty,no-agent-forwarding,no-X11-forwarding,permitopen="127.0.0.1:*",permitopen="[::1]:*" ssh-ed25519 ... herdr-web
```
