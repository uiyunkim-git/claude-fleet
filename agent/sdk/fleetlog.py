"""fleetlog: report a fleet job's progress to the control plane (standard library only).

Inside a job started by `fleet job submit`, FLEET_RUN_URL and FLEET_RUN_TOKEN are set and
everything below goes to the run's page in the web UI and to its folder on the control plane's
machine. Outside a job (FLEET_RUN_URL unset) every call does nothing, so the same code runs
locally.

    import fleetlog
    lr = fleetlog.config.get("lr", 1e-4)           # from `fleet job submit --config lr=3e-4`
    run = fleetlog.init(config={"batch": 64})      # merged into the run's config (shown in the UI)
    fleetlog.log({"loss": 0.31, "lr": 1e-4}, step=100)
    fleetlog.image("samples", "out/step100.png", step=100, caption="a cat")
    fleetlog.text("evaluating")
    fleetlog.artifact("checkpoints/step_100", "out/ckpt_100", delete=True)  # file or folder
    fleetlog.summary({"best_loss": 0.29})
    fleetlog.finish()                              # waits for uploads (also runs at exit)

Shell: `fleetlog log loss=0.31 lr=1e-4 --step 100`, `fleetlog image samples a.png --step 100`,
`fleetlog text "..."`, `fleetlog artifact name path [--delete]`, `fleetlog summary k=v`.

Artifacts of any size go up in 64 MB chunks; an interrupted upload resumes where it stopped.
"""
import atexit
import io
import json
import os
import queue
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

__all__ = ["init", "log", "image", "text", "artifact", "summary", "finish", "Run", "config"]

# The run's config from `fleet job submit --config k=v` (also in the FLEET_CONFIG environment variable).
try:
    config = json.loads(os.environ.get("FLEET_CONFIG") or "{}")
except ValueError:
    config = {}

CHUNK = 64 * 1024 * 1024


class _Client:
    def __init__(self, url, token):
        self.url = url.rstrip("/") + "/"
        self.token = token

    def request(self, method, path, data=None, query=None, ctype=None, tries=8, ok409=False):
        url = self.url + path + ("?" + urllib.parse.urlencode(query) if query else "")
        headers = {"Authorization": "Bearer " + self.token}
        if ctype:
            headers["Content-Type"] = ctype
        delay = 1.0
        for attempt in range(tries):
            req = urllib.request.Request(url, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    body = r.read()
                    return json.loads(body) if body[:1] in (b"{", b"[") else body
            except urllib.error.HTTPError as e:
                body = e.read()
                if e.code == 409 and ok409:
                    return json.loads(body)
                if e.code < 500 and e.code != 429:
                    raise RuntimeError("fleetlog: %s %s: HTTP %d %s" % (method, path, e.code, body[:300].decode("utf8", "replace")))
            except (urllib.error.URLError, OSError, TimeoutError):
                pass
            if attempt == tries - 1:
                raise RuntimeError("fleetlog: %s %s failed after %d tries" % (method, path, tries))
            time.sleep(delay)
            delay = min(delay * 2, 60)

    def post_json(self, path, obj):
        return self.request("POST", path, json.dumps(obj).encode(), ctype="application/json")


class Run:
    def __init__(self, url=None, token=None):
        url = url or os.environ.get("FLEET_RUN_URL")
        token = token or os.environ.get("FLEET_RUN_TOKEN")
        self.client = _Client(url, token) if url and token else None
        self.id = os.environ.get("FLEET_RUN_ID")
        self._metrics = []
        self._lines = []
        self._lock = threading.Lock()
        self._uploads = queue.Queue()
        self._step = 0
        self._closed = False
        self._errors = []
        if self.client:
            threading.Thread(target=self._flusher, daemon=True, name="fleetlog-flush").start()
            threading.Thread(target=self._uploader, daemon=True, name="fleetlog-upload").start()

    # ---- buffered metrics and text, sent every 2 s ----
    def _flusher(self):
        while not self._closed:
            time.sleep(2)
            self.flush()

    def flush(self):
        if not self.client:
            return
        with self._lock:
            metrics, self._metrics = self._metrics, []
            lines, self._lines = self._lines, []
        try:
            for i in range(0, len(metrics), 500):
                self.client.post_json("metrics", metrics[i:i + 500])
            if lines:
                self.client.request("POST", "log", "".join(lines).encode("utf8", "replace"), ctype="text/plain")
        except Exception as e:  # never break the job over reporting
            sys.stderr.write("%s\n" % e)

    def log(self, data, step=None):
        if step is None:
            step = self._step
            self._step += 1
        else:
            self._step = int(step) + 1
        d = {}
        for k, v in (data or {}).items():
            try:
                v = float(v.item() if hasattr(v, "item") else v)
            except (TypeError, ValueError):
                continue
            if v == v and v not in (float("inf"), float("-inf")):
                d[str(k)] = v
        if d:
            with self._lock:
                self._metrics.append({"s": step, "t": int(time.time() * 1000), "d": d})

    def text(self, line):
        with self._lock:
            self._lines.append(str(line).rstrip("\n") + "\n")

    def event(self, **ev):
        if self.client:
            self.client.post_json("event", ev)

    def summary(self, data):
        if self.client:
            self.client.post_json("config", {"summary": dict(data)})

    def config(self, data):
        if self.client and data:
            self.client.post_json("config", {"config": dict(data)})

    # ---- images ----
    def image(self, key, img, step=None, caption=None):
        if not self.client:
            return
        if hasattr(img, "save"):  # PIL image
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            data, ext = buf.getvalue(), ".png"
        elif isinstance(img, (bytes, bytearray)):
            data, ext = bytes(img), ".png"
        else:
            with open(img, "rb") as f:
                data = f.read()
            ext = os.path.splitext(str(img))[1].lower() or ".png"
        step = self._step if step is None else int(step)
        key = re.sub(r"[^A-Za-z0-9._/-]+", "-", str(key)).strip("/") or "images"
        name = "%s/%08d_%s%s" % (key, step, os.urandom(3).hex(), ext)
        try:
            self.client.request("PUT", "upload", data, ctype="application/octet-stream",
                                query={"kind": "media", "path": name, "offset": 0, "done": 1, "size": len(data),
                                       "key": key, "step": step, "caption": caption or ""})
        except Exception as e:
            sys.stderr.write("%s\n" % e)

    # ---- artifacts: files or folders, chunked and resumable ----
    def artifact(self, name, path, delete=False, wait=False):
        if not self.client:
            return
        done = threading.Event()
        self._uploads.put((str(name).strip("/"), str(path), delete, done))
        if wait:
            done.wait()

    def _uploader(self):
        while True:
            name, path, delete, done = self._uploads.get()
            try:
                self._upload_tree(name, path)
                if delete:
                    shutil.rmtree(path, ignore_errors=True) if os.path.isdir(path) else os.remove(path)
            except Exception as e:
                self._errors.append(str(e))
                sys.stderr.write("fleetlog: artifact %s: %s\n" % (name, e))
            finally:
                done.set()
                self._uploads.task_done()

    def _upload_tree(self, name, path):
        if os.path.isdir(path):
            for root, _, files in os.walk(path):
                for f in sorted(files):
                    full = os.path.join(root, f)
                    rel = os.path.relpath(full, path).replace(os.sep, "/")
                    self.upload_file(name + "/" + rel, full)
        else:
            self.upload_file(name, path)

    def upload_file(self, rel, full):
        size = os.path.getsize(full)
        st = self.client.request("GET", "upload", query={"kind": "artifacts", "path": rel})
        if st.get("done") and st.get("size") == size:
            return
        offset = st.get("size", 0) if not st.get("done") else 0
        if offset > size:
            offset = 0
        with open(full, "rb") as f:
            while True:
                f.seek(offset)
                chunk = f.read(CHUNK)
                last = offset + len(chunk) >= size
                q = {"kind": "artifacts", "path": rel, "offset": offset}
                if last:
                    q.update(done=1, size=size)
                r = self.client.request("PUT", "upload", chunk, query=q, ctype="application/octet-stream", tries=30, ok409=True)
                if isinstance(r, dict) and r.get("error"):
                    if "offset" in r["error"]:
                        offset = r.get("size", 0)  # the server has a different amount: continue from there
                        continue
                    raise RuntimeError(r["error"])
                offset += len(chunk)
                if last:
                    return

    def finish(self):
        if not self.client or self._closed:
            return
        self._uploads.join()
        self.flush()
        self._closed = True


_run = None


def init(project=None, name=None, config=None):
    """Start reporting (project and name are set by `fleet job submit`; config is merged in)."""
    global _run
    if _run is None:
        _run = Run()
        atexit.register(_run.finish)
    if config:
        _run.config(config)
    return _run


def _r():
    return _run or init()


def log(data, step=None): _r().log(data, step)
def image(key, img, step=None, caption=None): _r().image(key, img, step, caption)
def text(line): _r().text(line)
def artifact(name, path, delete=False, wait=False): _r().artifact(name, path, delete, wait)
def summary(data): _r().summary(data)
def finish(): _run and _run.finish()


def _kv(args):
    out = {}
    for a in args:
        k, _, v = a.partition("=")
        out[k] = v
    return out


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    cmd, rest = argv[0], argv[1:]
    step = None
    if "--step" in rest:
        i = rest.index("--step")
        step = int(rest[i + 1])
        rest = rest[:i] + rest[i + 2:]
    run = init()
    if cmd == "log":
        run.log(_kv(rest), step)
    elif cmd == "image" and len(rest) >= 2:
        run.image(rest[0], rest[1], step, rest[2] if len(rest) > 2 else None)
    elif cmd == "text":
        run.text(" ".join(rest))
    elif cmd == "artifact" and len(rest) >= 2:
        run.artifact(rest[0], rest[1], delete="--delete" in rest, wait=True)
    elif cmd == "summary":
        run.summary({k: float(v) if re.match(r"^-?[\d.eE+-]+$", v) else v for k, v in _kv(rest).items()})
    else:
        print(__doc__)
        return 2
    run.finish()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
