# session-resume

Enables resume sessions when the machine running `herdr-hc` restarts. Provides a
"Resume" button when resumable sessions are found. Remembers missing terminals for 7
days and skips conversations already running in another terminal.

**Supported harnesses:** Jetski, Codex, Claude Code, Pi, OpenCode, and fast-agent

Codex, Pi, OpenCode, and fast-agent work without setup. See the
[session reporting guide](../session-rename/README.md#claude-code-setup) for Claude Code setup and the
requirements for matching saved sessions.

## Install

1. Make sure each tracked machine has `python3` (3.9+) (`lsof` is used on macOS where it
   is built in, and is not needed on Linux):

   ```sh
   python3 --version    # 3.9 or later
   ```

2. Link `session-resume` into Herdr's mods folder (`~/.config/herdr-app/mods`):

   ```sh
   ./plugin.sh link session-resume
   ```

   Keep this repo in place because Herdr's mods folder stores a symlink to it.

3. Add the mod as a floating block in your custom layout (it stays hidden until there is
   something to resume). If you don't have a custom layout yet, clone `main`:

   ```sh
   herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
   ```

   In `~/.config/herdr-app/layouts/my-layout.json`, add this to a node's `floating` list
   (for example `"id": "sidebar-lists"`):

   ```json
   "floating": [
     { "id": "session-resume", "content": { "mod": "session-resume" }, "edge": "bottom", "align": "center" }
   ]
   ```

4. Check that Herdr loads the mod without errors:

   ```sh
   herdr-app check ~/.config/herdr-app/mods/session-resume    # prints "check passed"
   ```

5. Optional — bind a key in `~/.config/herdr-app/keys.json` to trigger resume without
   clicking:

   ```json
   { "global": { "<key>": "session-resume.resume_all" } }
   ```

## Notes

- Herdr does not watch files behind symlinks. Run `./plugin.sh reload session-resume`
  after editing files or pulling updates.

## Session matching

- Codex recovery requires a unique saved thread with the terminal title’s thread
  name in the working directory.
- Pi recovery requires a unique saved session with that name in the configured
  session directory for the working directory. Duplicate names and ephemeral
  sessions can still name the tab.
- OpenCode recovery matches the session passed via `-s`/`--session` (unless
  switched inside the TUI) or a unique saved root session matching the terminal
  title in the working directory.
