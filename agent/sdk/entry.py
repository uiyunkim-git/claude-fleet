"""Entry point of every packaged fleet job (`fleet job pack` sets it as the image's ENTRYPOINT).

1. Reads the package key from stdin (one line, from the runner) and decrypts the private
   inputs baked into the image (/opt/fleet/secret.age) into /work/secret, a tmpfs. The key is
   never written anywhere else. FLEET_SECRET_DIR points there.
2. Fetches the run's spec from the control plane (args, env, config, watch: none of it is in
   the container's environment, so the node shows only random ids) and runs the job's own
   command (the image's ENTRYPOINT + CMD, or + args) with that env and FLEET_CONFIG, streaming
   its stdout and stderr to the run's log (the container itself keeps no logs).
3. Optionally watches a folder (spec "watch") for jobs that can't call fleetlog themselves:
   new lines in log files (and metrics parsed from them), new images, finished checkpoints.
4. On exit (or SIGTERM from a cancel) uploads what is left, reports the last output lines
   when the job failed, and exits with the job's exit code.
"""
import collections
import glob
import json
import os
import re
import signal
import subprocess
import sys
import tarfile
import threading
import time

sys.path.insert(0, "/opt/fleet/py")
import fleetlog  # noqa: E402

FLEET = "/opt/fleet"
run = fleetlog.init()
tail = collections.deque(maxlen=80)
stop = threading.Event()


def say(msg):
    run.text("[fleet] " + msg)


def decrypt_secret():
    key = sys.stdin.readline().strip()
    src = os.path.join(FLEET, "secret.age")
    if not os.path.exists(src):
        return
    if not key:
        raise SystemExit("[fleet] this package has private inputs but no key was given")
    dest = "/work/secret"
    os.makedirs(dest, mode=0o700, exist_ok=True)
    kf = "/work/.key"
    fd = os.open(kf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, (key + "\n").encode())
    os.close(fd)
    try:
        p = subprocess.Popen([os.path.join(FLEET, "bin", "age"), "-d", "-i", kf, src], stdout=subprocess.PIPE)
        with tarfile.open(fileobj=p.stdout, mode="r|") as t:
            t.extractall(dest)
        if p.wait() != 0:
            raise SystemExit("[fleet] could not decrypt the private inputs")
    finally:
        os.remove(kf)
    os.environ["FLEET_SECRET_DIR"] = dest
    say("private inputs decrypted into %s" % dest)


def fetch_spec():
    if not run.client:
        return {}, {}
    r = run.client.request("GET", "spec")
    return (r.get("spec") or {}), (r.get("config") or {})


def command(spec):
    with open(os.path.join(FLEET, "cmd.json")) as f:
        c = json.load(f)
    args = spec.get("args")
    argv = (c.get("entrypoint") or []) + (args if args else (c.get("cmd") or []))
    if not argv:
        raise SystemExit("[fleet] the image has no command (set CMD in its Dockerfile or pass args)")
    return argv, c.get("workdir") or None


# ---------- folder watch ----------
STEP_DIR = re.compile(r"^(?:step|global_step|iter|it|epoch|ckpt|checkpoint)?[_-]?(\d+)$", re.I)


def last_int(name):
    m = re.findall(r"\d+", os.path.basename(name))
    return int(m[-1]) if m else None


def signature(path):
    total, newest = 0, 0
    if os.path.isdir(path):
        for root, _, files in os.walk(path):
            for f in files:
                try:
                    st = os.stat(os.path.join(root, f))
                except OSError:
                    continue
                total += st.st_size
                newest = max(newest, st.st_mtime)
    else:
        try:
            st = os.stat(path)
            total, newest = st.st_size, st.st_mtime
        except OSError:
            pass
    return (total, newest)


class Watch:
    def __init__(self, spec):
        self.dir = spec.get("dir") or "/work/out"
        self.logs = spec.get("logs") or []
        self.images = spec.get("images") or []
        self.artifacts = spec.get("artifacts") or []
        self.regex = re.compile(spec["metrics"]) if spec.get("metrics") else None
        self.settle = float(spec.get("settle", 30))
        self.delete = bool(spec.get("delete_artifacts", True))
        self.pos = {}       # log file -> bytes read
        self.partial = {}   # log file -> unfinished last line
        self.seen = {}      # path -> (signature, first time seen with it)
        self.done = set()   # uploaded images and artifacts

    def match(self, patterns):
        out = []
        for p in patterns:
            out += glob.glob(os.path.join(self.dir, p), recursive=True)
        return sorted(set(out))

    def stable(self, path, secs, final):
        sig = signature(path)
        prev = self.seen.get(path)
        now = time.time()
        if not prev or prev[0] != sig:
            self.seen[path] = (sig, now)
            return final and sig[0] > 0
        return final or now - prev[1] >= secs

    def poll(self, final=False):
        for f in self.match(self.logs):
            try:
                with open(f, "rb") as fh:
                    fh.seek(self.pos.get(f, 0))
                    data = fh.read()
                    self.pos[f] = fh.tell()
            except OSError:
                continue
            if not data:
                continue
            text = self.partial.get(f, "") + data.decode("utf8", "replace")
            lines = text.split("\n")
            self.partial[f] = "" if final else lines.pop()
            name = os.path.relpath(f, self.dir)
            for line in lines:
                if not line:
                    continue
                run.text("[%s] %s" % (name, line))
                if self.regex:
                    m = self.regex.search(line)
                    if m:
                        g = {k: v for k, v in m.groupdict().items() if v is not None}
                        step = g.pop("step", None)
                        run.log(g, int(float(step)) if step is not None else None)
        for f in self.match(self.images):
            if f in self.done or not os.path.isfile(f) or not self.stable(f, 3, final):
                continue
            # samples/step_00000500/000.png: the numbered folder is the step, the rest of the path the key.
            parts = [p for p in os.path.relpath(os.path.dirname(f), self.dir).split(os.sep) if p and p != "."]
            nums = [i for i, p in enumerate(parts) if STEP_DIR.match(p)]
            if nums:
                step = int(STEP_DIR.match(parts[nums[-1]]).group(1))
                del parts[nums[-1]]
            else:
                step = last_int(f)
            run.image("/".join(parts) or "images", f, step=step, caption=os.path.basename(f))
            self.done.add(f)
        for a in self.match(self.artifacts):
            if a in self.done or not self.stable(a, self.settle, final):
                continue
            rel = os.path.relpath(a, self.dir)
            # Queued: uploads run in the background so logs and images keep flowing; the job's
            # end waits for all of them (run.finish) before the container is removed.
            say("queued %s for upload%s" % (rel, " (removed here once uploaded)" if self.delete else ""))
            run.artifact(rel, a, delete=self.delete, wait=False)
            self.done.add(a)

    def loop(self):
        while not stop.wait(5):
            try:
                self.poll()
            except Exception as e:  # keep watching
                say("watch: %s" % e)


def pump(stream):
    buf = []
    last = time.time()
    for raw in iter(stream.readline, b""):
        line = raw.decode("utf8", "replace")
        tail.append(line.rstrip("\n"))
        buf.append(line)
        if len(buf) >= 2000 or time.time() - last > 1:
            run.text("".join(buf).rstrip("\n"))
            buf, last = [], time.time()
    if buf:
        run.text("".join(buf).rstrip("\n"))


def main():
    try:
        spec, config = fetch_spec()
        decrypt_secret()
        argv, cwd = command(spec)
    except SystemExit as e:
        run.event(error=str(e))
        run.finish()
        return 1
    watch = None
    if spec.get("watch"):
        watch = Watch(spec["watch"])
        os.makedirs(watch.dir, exist_ok=True)
        threading.Thread(target=watch.loop, daemon=True).start()
    say("running %s" % " ".join(argv))
    env = dict(os.environ)
    env.update({str(k): str(v) for k, v in (spec.get("env") or {}).items()})
    env["FLEET_CONFIG"] = json.dumps(config)
    proc = subprocess.Popen(argv, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)

    def on_term(sig, frame):
        say("cancelled: stopping the job")
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)

    pumper = threading.Thread(target=pump, args=(proc.stdout,), daemon=True)
    pumper.start()
    try:
        code = proc.wait(timeout=None)
    except KeyboardInterrupt:
        code = proc.wait()
    pumper.join(timeout=10)
    stop.set()
    run.event(phase="collect")
    say("the job exited with code %d" % code)
    if watch:
        try:
            watch.poll(final=True)
        except Exception as e:
            say("watch: %s" % e)
    left = run._uploads.unfinished_tasks if run.client else 0
    if left:
        say("waiting for %d artifact upload(s) to finish" % left)
    run.finish()
    if left:
        say("uploads finished")
    if code != 0:
        run.event(error="exit code %d. Last output:\n%s" % (code, "\n".join(tail)))
    return code


if __name__ == "__main__":
    sys.exit(main())
