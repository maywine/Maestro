import contextlib
import fcntl
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

home = Path.home()
data = home / ".local/state/maestro"
jobs = home / ".local/state/maestro-updates"
jobs.mkdir(parents=True, exist_ok=True, mode=0o700)
status = jobs / "status.json"
uid = str(os.getuid())
project = "maestro-" + uid
container = project + "-sessions-1"

def output(*args):
    return subprocess.check_output(args, universal_newlines=True, stdin=subprocess.DEVNULL).strip()

def save(**values):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=jobs, delete=False) as temp:
        json.dump(values, temp, ensure_ascii=False)
        temp.flush()
        os.fsync(temp.fileno())
    os.replace(temp.name, status)

def lock():
    file = (jobs / "lock").open("a")
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return file
    except BlockingIOError:
        file.close()
        return None

def service_value(method):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(3)
        client.connect(str(data / "service.sock"))
        client.sendall((json.dumps(dict(id=1, method=method, params={})) + "\n").encode())
        return json.loads(client.makefile("rb").readline())["result"]

def activity(db):
    queued = {}
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='queued_messages'").fetchone():
        queued = dict(db.execute("SELECT id,count(*) FROM queued_messages GROUP BY id"))
    result = []
    for sid, raw in db.execute("SELECT id,meta FROM sessions"):
        rec = json.loads(raw)
        if rec["state"] != "idle" or queued.get(sid):
            requests = rec.get("requests") or []
            result.append(dict(id=sid, agent=rec["agent"], cwd=rec["project"]["cwd"], state=rec["state"],
                               request=" · ".join(q["title"] for q in requests), queued=queued.get(sid, 0)))
    return result

def busy(db):
    if activity(db):
        return True
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='shipments'").fetchone():
        if db.execute("SELECT 1 FROM shipments WHERE busy=1 LIMIT 1").fetchone():
            return True
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='fix_deliveries'").fetchone():
        if db.execute("SELECT 1 FROM fix_deliveries WHERE state='creating' LIMIT 1").fetchone():
            return True
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='fix_integrations'").fetchone():
        if db.execute("SELECT 1 FROM fix_integrations WHERE state='running' LIMIT 1").fetchone():
            return True
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='fix_runs'").fetchone():
        query = "SELECT 1 FROM fix_runs WHERE phase NOT IN ('passed','closed','blocked')"
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='fix_batches'").fetchone():
            query += """ AND NOT (phase='queued' AND id IN (
                SELECT m.run FROM fix_batch_members m JOIN fix_batches b ON m.batch=b.id WHERE b.paused=1))"""
        return bool(db.execute(query + " LIMIT 1").fetchone())
    return False

def inspect():
    current = json.loads(status.read_text(encoding="utf-8")) if status.exists() else {}
    if current.get("phase") in ("building","preparing","waiting","installing"):
        guard = lock()
        if guard:
            current.update(phase="failed", detail="主机维护进程已退出。可重新安排升级。")
            guard.close()
    rows = []
    path = data / "sessions.db"
    if path.is_file():
        with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
            rows = activity(db)
    print(json.dumps(dict(update=current, sessions=rows)))

def install(root, image):
    env = dict(os.environ, MAESTRO_SERVICE_IMAGE=image)
    subprocess.run(["sh", str(root / "scripts/install-service.sh")], env=env, check=True, timeout=180)

def wait_ready(expected):
    for _ in range(60):
        try:
            result = service_value("hello")
            if expected and expected != result:
                raise RuntimeError("服务数据卷身份已更改。")
            return
        except (OSError, ValueError, KeyError):
            time.sleep(0.5)
    raise RuntimeError("等待服务启动超时。")

def upgrade(root, digest, version, image_id, guard):
    def phase(name, detail=""):
        save(phase=name, version=version, digest=digest, detail=detail)
    try:
        phase("preparing")
        image = "maestro-service:installed-" + image_id[7:]
        subprocess.run(["docker", "tag", image_id, image], check=True)
        names = output("docker","ps","-a","--format","{{.Names}}").splitlines()
        prior = output("docker","inspect","-f","{{.Id}}",container) if container in names else ""
        old_image = output("docker","inspect","-f","{{.Image}}",prior) if prior else ""
        backup = "maestro-service:rollback-" + digest
        if prior:
            subprocess.run(["docker","tag",old_image,backup],check=True)
        path = data / "sessions.db"
        if prior and not path.exists():
            raise RuntimeError("找不到运行中服务的数据卷。")
        expected = ""
        if path.exists():
            phase("waiting")
            with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=5)) as db:
                expected = db.execute("SELECT identity FROM service").fetchone()[0]
                if prior and busy(db) and output("docker","inspect","-f","{{.State.Running}}",prior) != "true":
                    subprocess.run(["docker","start",prior], check=True, timeout=40)
                    wait_ready(expected)
                while True:
                    if not busy(db):
                        db.execute("BEGIN IMMEDIATE")
                        try:
                            if not busy(db):
                                if prior:
                                    if output("docker","inspect","-f","{{.Id}}",container) != prior:
                                        raise RuntimeError("服务容器已更换，请重新检查。")
                                    if output("docker","inspect","-f","{{.State.Running}}",prior) == "true" and service_value("hello") != expected:
                                        raise RuntimeError("服务身份校验失败。")
                                    subprocess.run(["docker","stop",prior], check=True, timeout=40)
                                break
                        finally:
                            db.rollback()
                    time.sleep(3)
        try:
            phase("installing")
            install(root, image)
            wait_ready(expected)
        except Exception:
            if prior:
                install(root, backup)
                wait_ready(expected)
            raise
        phase("done")
    except Exception as err:
        phase("failed",str(err))
        raise
    finally:
        guard.close()

def schedule():
    root = Path(__file__).resolve().parent.parent
    digest, version, image_id = sys.argv[2:5]
    if not image_id.startswith("sha256:") or len(image_id) != 71 or any(c not in "0123456789abcdef" for c in image_id[7:]):
        raise ValueError("镜像 ID 无效。")
    if root.name != digest or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("无效的安装包。")
    guard = lock()
    if not guard:
        current = json.loads(status.read_text(encoding="utf-8")) if status.exists() else {}
        if current.get("digest") == digest:
            return
        raise RuntimeError("开发机已有升级在进行。")
    if len(sys.argv) > 5:
        sys.stderr.reconfigure(encoding="utf-8")
        expected_identity, expected_version = sys.argv[5:]
        if service_value("hello") != expected_identity:
            raise SystemExit("开发机服务身份已变化，请重新连接。")
        current_version = service_value("version")
        if current_version == version:
            return
        if current_version != expected_version:
            raise SystemExit("准备镜像期间服务版本已变化，请重新检查。")
    save(phase="preparing", digest=digest, version=version)
    with (jobs / "latest.log").open("wb") as log:
        subprocess.Popen([sys.executable,__file__,"run",digest,version,image_id,str(guard.fileno())],
                         stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True,pass_fds=(guard.fileno(),))
    guard.close()

if __name__ == "__main__":
    if sys.argv[1] == "inspect":
        inspect()
    elif sys.argv[1] == "schedule":
        schedule()
    elif sys.argv[1] == "run":
        upgrade(Path(__file__).resolve().parent.parent, sys.argv[2], sys.argv[3], sys.argv[4], os.fdopen(int(sys.argv[5]),"a"))
