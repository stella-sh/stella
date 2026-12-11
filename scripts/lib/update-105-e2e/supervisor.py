#!/usr/bin/env python3
"""Stand-in for the #105 Rust supervisor, for the e2e proof only (scripts/verify-update-105-e2e.mjs).

Starts <root>/<slots.json activePath> as a launcher does: STELLA_LAUNCHER=1 with its channel on STELLA_LAUNCHER_SOCKET (the
jailed engine session.ts starts can't inherit an fd, and the host reconnects there across VM generations), a per-spawn status
file and spawn generation, the tree-signing key. The first start goes through session.ts (isolated home, headless
sway, private bus); every start after an exit 75 re-runs that same jailed engine command with the app folder slots.json
names now. Answers the app's sign requests (git notes, as the launchers do). Writes a JSON-lines timeline.

  python3 -I e2e-105-supervisor.py <repo> <root> <run name> <timeline.jsonl> <env json file>
"""
import base64, json, os, signal, socket, subprocess, sys, time

repo, root, name, timeline_path, env_file = sys.argv[1:6]
extra_env = json.load(open(env_file))
key = os.path.join(root, "launcher-signing.pem")
run_dir = os.path.join(root, "run")
os.makedirs(run_dir, exist_ok=True)
app_dir = os.path.join(root, "app")
t0 = time.monotonic()
timeline = open(timeline_path, "a", buffering=1)


def note(event, **data):
    line = {"t": round((time.monotonic() - t0) * 1000, 1), "at": time.time(), "event": event, **data}
    timeline.write(json.dumps(line) + "\n")
    print(f"[supervisor] {json.dumps(line)}", flush=True)


def slots():
    with open(os.path.join(root, "slots.json")) as f:
        return json.load(f)


if not os.path.exists(key):
    subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key], check=True)
pubkey = base64.b64encode(subprocess.run(["openssl", "ec", "-in", key, "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout).decode()


def git(*args):
    return subprocess.run(["git", "-C", app_dir, "-c", "user.name=Stella", "-c", "user.email=stella@localhost", *args], capture_output=True, text=True)


def sign(commit):
    tree = git("rev-parse", f"{commit}^{{tree}}").stdout.strip()
    if not tree:
        return False
    sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key], input=f"stella-tree-v1\n{tree}\n".encode(), capture_output=True, check=True).stdout
    return git("notes", "--ref", "stella-signed", "add", "-f", "-m", base64.b64encode(sig).decode(), commit).returncode == 0


head = git("rev-parse", "HEAD").stdout.strip()
note("signed-app-head", head=head[:12], ok=sign(head))

gen = 0
captured = None  # (argv, env, cwd) of the first jailed engine


def spawn_env(state):
    global gen
    gen += 1
    status = os.path.join(run_dir, f"status-{gen}.json")
    env = {
        **extra_env,
        "STELLA_LAUNCHER": "1",
        "STELLA_LAUNCHER_STARTUP_INFO": "1",
        "STELLA_LAUNCHER_STATUS_FILE": status,
        "STELLA_LAUNCHER_SPAWN_GEN": str(gen),
        "STELLA_LAUNCHER_PUBKEY": pubkey,
        "STELLA_LAUNCHER_SOCKET": sock_path,
    }
    return env, status


sock_path = os.path.join(run_dir, "launcher.sock")
if os.path.exists(sock_path):
    os.unlink(sock_path)
listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
listener.bind(sock_path)
listener.listen(4)
listener.settimeout(0.25)


def serve(alive):
    """Serves the app's connections until it exits; answers sign requests. Returns the exit code the app announced."""
    code = None
    while True:
        try:
            conn, _ = listener.accept()
        except socket.timeout:
            if not alive():
                return code
            continue
        note("channel-open", gen=gen)
        announced = serve_one(conn)
        conn.close()
        note("channel-closed", gen=gen)
        if announced is not None:
            code = announced


def serve_one(sock):
    code = None
    buf = b""
    sock.settimeout(None)
    while True:
        try:
            chunk = sock.recv(65536)
        except OSError:
            chunk = b""
        if not chunk:
            return code
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            try:
                msg = json.loads(line)
            except Exception:
                continue
            op = msg.get("op")
            if op == "sign":
                ok = sign(msg.get("commit", ""))
                note("sign", commit=str(msg.get("commit", ""))[:12], ok=ok)
                sock.sendall((json.dumps({"op": "sign-result", "id": msg.get("id"), "ok": ok, **({} if ok else {"error": "could not sign"})}) + "\n").encode())
            elif op == "startup":
                note("phase", phase=msg.get("phase"), gen=gen)
            elif op == "ready":
                note("phase", phase="ready", gen=gen)
            elif op == "exiting":
                code = msg.get("code")
                note("exiting", code=code, gen=gen)
            elif op in ("hold", "prepared"):
                note(op)
            elif op in ("failed", "startup-failed"):
                note(op, reason=str(msg.get("reason") or msg.get("error"))[:300])


def first_start(state):
    env, status = spawn_env(state)
    target = os.path.join(root, state["activePath"])
    note("spawn", gen=gen, path=state["activePath"], active=state["active"][:12], via="session.ts")
    start = subprocess.Popen(
        ["bun", "packages/desktop-rune/scripts/session.ts", "start", "--name", name, "--installed", "--app", target],
        cwd=repo, env={**os.environ, **env})
    if start.wait() != 0:
        note("session-start-failed", code=start.returncode)
        sys.exit(1)
    info = json.loads(subprocess.run(["bun", "packages/desktop-rune/scripts/session.ts", "info", "--name", name], cwd=repo, capture_output=True, text=True).stdout or "{}")
    pid = (info.get("pids") or {}).get("engine")
    global captured
    with open(f"/proc/{pid}/cmdline", "rb") as f:
        argv = [a.decode() for a in f.read().split(b"\0") if a]
    with open(f"/proc/{pid}/environ", "rb") as f:
        penv = dict(e.decode().split("=", 1) for e in f.read().split(b"\0") if b"=" in e)
    captured = (argv, penv, os.readlink(f"/proc/{pid}/cwd"), target)
    json.dump({"pid": pid, "argv": argv}, open(os.path.join(run_dir, "engine-cmd.json"), "w"))
    note("engine", pid=pid)
    return pid


def respawn(state):
    argv, penv, cwd, first_target = captured
    env, status = spawn_env(state)
    target = os.path.join(root, state["activePath"])
    penv = {k: v.replace(first_target, target) for k, v in penv.items()}
    if state["activePath"] == "app":
        penv.pop("STELLA_PREBUILT_RELEASE", None)
    else:
        penv["STELLA_PREBUILT_RELEASE"] = "1"
    penv.update(env)
    penv["STELLA_RUNE_T0"] = str(int(time.time() * 1000))
    argv = [a.replace(first_target, target) for a in argv]
    # The jail's writable overlay layers (home-jail/<n>/upper|work) can still be held by the run before (a runtime kept
    # across the restart lives in its jail): each generation gets its own.
    fresh = []
    for a in argv:
        parent, leaf = os.path.split(a)
        if "/home-jail/" in a and leaf in ("upper", "work"):
            a = os.path.join(f"{parent}-g{gen}", leaf)
            os.makedirs(a, exist_ok=True)
        fresh.append(a)
    argv = fresh
    log = open(os.path.join(run_dir, f"engine-{gen}.log"), "ab")

    note("spawn", gen=gen, path=state["activePath"], active=state["active"][:12], via="respawn")
    proc = subprocess.Popen(argv, cwd=cwd, env=penv, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    with open(os.path.join(run_dir, "supervisor-children.txt"), "a") as f:
        f.write(f"{proc.pid}\n")
    note("engine", pid=proc.pid)
    return proc


def gone(pid, timeout=10.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.005)
    return False


state = slots()
def pid_alive(p):
    try:
        os.kill(p, 0)
        return True
    except ProcessLookupError:
        return False


pid = first_start(state)
proc = None
restarts = 0
while True:
    code = serve((lambda: proc.poll() is None) if proc is not None else (lambda: pid_alive(pid)))
    if proc is not None:
        rc = proc.wait()
        note("exited", gen=gen, code=rc)
        code = rc if code is None else code
    else:
        note("exited", gen=gen, code=code, waited=gone(pid))
    if code != 75 or restarts >= 6:
        note("supervisor-done", code=code)
        break
    restarts += 1
    state = slots()
    proc = respawn(state)