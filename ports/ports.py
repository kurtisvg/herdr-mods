# Discover listening TCP ports on this machine and map each to its owning process
# and Herdr terminal when possible.
#
# Run by the `ports` mod via: `python3 -c <script> <json>`
# Input (argv[1]):
#   { "terminals": { "<address>": { "pid": <int|null>, "fg_pid": <int|null> } } }
# Output (stdout):
#   { "ports": [ { "port", "bind", "pid", "process", "command", "cwd", "terminal", "system" }, ... ] }
#
# Requires Python 3.9+ and uses only the standard library.

import ipaddress
import json
import os
import re
import socket
import struct
import subprocess
import sys
from pathlib import Path

SYSTEM_PORTS = {22}
SYSTEM_PROCESSES = {"sshd", "tailscaled", "systemd-resolved", "docker-proxy"}


def decode_ipv4(hex_ip):
    raw = int(hex_ip, 16).to_bytes(4, sys.byteorder)
    return str(ipaddress.IPv4Address(raw))


def decode_ipv6(hex_ip):
    words = [int(hex_ip[i : i + 8], 16) for i in range(0, 32, 8)]
    raw = struct.pack("=4I", *words)
    return socket.inet_ntop(socket.AF_INET6, raw)


def parse_proc_net(path, ipv6=False):
    """Return list of (port, bind_addr, inode, uid) for LISTEN sockets in /proc/net/tcp*."""
    entries = []
    try:
        with open(path, encoding="utf-8") as f:
            next(f, None)  # header
            for line in f:
                parts = line.split()
                if len(parts) < 10 or parts[3] != "0A":  # 0A == TCP_LISTEN
                    continue
                ip_hex, port_hex = parts[1].split(":", 1)
                port = int(port_hex, 16)
                if port <= 0 or port > 65535:
                    continue
                bind = decode_ipv6(ip_hex) if ipv6 else decode_ipv4(ip_hex)
                uid = int(parts[7])
                inode = parts[9]
                entries.append((port, bind, inode, uid))
    except (OSError, ValueError):
        pass
    return entries


def linux_inode_owners(inodes):
    """Map socket inode strings to owning PIDs by scanning /proc/<pid>/fd."""
    if not inodes:
        return {}
    owners = {}
    remaining = set(inodes)
    try:
        entries = os.listdir("/proc")
    except OSError:
        return owners

    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        fd_dir = f"/proc/{pid}/fd"
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink(f"{fd_dir}/{fd}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                inode = target[8:-1]
                if inode in inodes and inode not in owners:
                    owners[inode] = pid
                    remaining.discard(inode)
        if not remaining:
            break
    return owners


def linux_ppid(pid, cache):
    if pid in cache:
        return cache[pid]
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        # comm is inside parentheses and may contain spaces or parentheses.
        rparen = stat.rfind(")")
        if rparen < 0:
            cache[pid] = 0
            return 0
        fields = stat[rparen + 2 :].split()
        ppid = int(fields[1]) if len(fields) > 1 else 0
    except (OSError, ValueError):
        ppid = 0
    cache[pid] = ppid
    return ppid


def linux_proc_info(pid):
    comm = ""
    cmdline = ""
    cwd = None
    try:
        comm = Path(f"/proc/{pid}/comm").read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        pass
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
        parts = [p.decode("utf-8", "replace") for p in raw.split(b"\0") if p]
        cmdline = " ".join(parts)[:240]
        if parts and (not comm or comm.lower() in {"mainthread", "main"}):
            comm = os.path.basename(parts[0]) or comm
    except OSError:
        pass
    try:
        cwd = os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        pass
    return comm, cmdline, cwd


def is_shared_service(cmdline):
    parts = cmdline.split()
    if not parts:
        return False
    exe = os.path.basename(parts[0]).lower()
    return exe == "opencode" and "serve" in parts[1:] and "--service" in parts[1:]


def find_terminal_linux(pid, pid_to_term, ppid_cache, proc_cache):
    cur = pid
    seen = set()
    while cur > 1 and cur not in seen:
        if cur in pid_to_term:
            return pid_to_term[cur]
        if cur not in proc_cache:
            proc_cache[cur] = linux_proc_info(cur)
        if is_shared_service(proc_cache[cur][1]):
            return None
        seen.add(cur)
        cur = linux_ppid(cur, ppid_cache)
    return None


def discover_linux(pid_to_term):
    sockets = parse_proc_net("/proc/net/tcp", ipv6=False) + parse_proc_net("/proc/net/tcp6", ipv6=True)
    if not sockets:
        return []
    inodes = {inode for _, _, inode, _ in sockets if inode != "0"}
    owners = linux_inode_owners(inodes)
    ppid_cache = {}
    proc_cache = {}
    my_uid = os.getuid()

    by_port = {}
    for port, bind, inode, uid in sockets:
        pid = owners.get(inode)
        comm, cmdline, cwd = ("", "", None)
        terminal = None
        if pid is not None:
            if pid not in proc_cache:
                proc_cache[pid] = linux_proc_info(pid)
            comm, cmdline, cwd = proc_cache[pid]
            terminal = find_terminal_linux(pid, pid_to_term, ppid_cache, proc_cache)

        is_system = (
            port in SYSTEM_PORTS
            or comm.lower() in SYSTEM_PROCESSES
            or is_shared_service(cmdline)
            or (uid == 0 and terminal is None and my_uid != 0)
        )
        entry = {
            "port": port,
            "bind": bind,
            "pid": pid,
            "process": comm or "unknown",
            "command": cmdline,
            "cwd": cwd,
            "terminal": terminal,
            "system": is_system,
        }
        prev = by_port.get(port)
        # Prefer entries with an identified PID/terminal, or IPv4 bind display.
        if prev is None or (prev["pid"] is None and pid is not None) or (prev["terminal"] is None and terminal is not None):
            by_port[port] = entry

    return sorted(by_port.values(), key=lambda x: (x["system"], x["port"]))


def discover_lsof(pid_to_term):
    output = b""
    for tool in ("lsof", "/usr/sbin/lsof"):
        try:
            output = subprocess.run(
                [tool, "-iTCP", "-sTCP:LISTEN", "-n", "-P", "-Fpcn"],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=6,
            ).stdout
            break
        except (OSError, subprocess.SubprocessError):
            continue

    by_port = {}
    pid = None
    comm = ""
    for line in output.decode("utf-8", "replace").splitlines():
        if not line:
            continue
        field, val = line[:1], line[1:]
        if field == "p":
            try:
                pid = int(val)
            except ValueError:
                pid = None
            comm = ""
        elif field == "c":
            comm = val
        elif field == "n" and pid is not None:
            match = re.search(r":(\d+)$", val)
            if not match:
                continue
            port = int(match.group(1))
            bind = val[: match.start()].strip("[]") or "*"
            terminal = pid_to_term.get(pid)
            is_system = port in SYSTEM_PORTS or comm.lower() in SYSTEM_PROCESSES
            if port not in by_port:
                by_port[port] = {
                    "port": port,
                    "bind": bind,
                    "pid": pid,
                    "process": comm or "unknown",
                    "command": comm,
                    "cwd": None,
                    "terminal": terminal,
                    "system": is_system,
                }
    return sorted(by_port.values(), key=lambda x: (x["system"], x["port"]))


def main():
    raw = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    terms = raw.get("terminals") if isinstance(raw, dict) else {}
    pid_to_term = {}
    if isinstance(terms, dict):
        for addr, info in terms.items():
            if not isinstance(info, dict):
                continue
            for key in ("fg_pid", "pid"):
                val = info.get(key)
                if isinstance(val, int) and val > 1:
                    pid_to_term[val] = addr

    ports = discover_linux(pid_to_term) if os.path.isdir("/proc/self/fd") else discover_lsof(pid_to_term)
    sys.stdout.write(json.dumps({"ports": ports}))


if __name__ == "__main__":
    main()
