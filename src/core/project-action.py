import fcntl
import json
import os
import pathlib
import subprocess
import sys
import time
import uuid


def save(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False))
    temp.replace(path)


def execute(path, state, request):
    os.setsid()
    with open(os.devnull, "r+b") as null:
        for fd in (0, 1, 2):
            os.dup2(null.fileno(), fd)
    tail = bytearray()
    last = 0
    try:
        with subprocess.Popen(
            ["/bin/sh", "-c", request["command"]], cwd=request["cwd"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        ) as process:
            while True:
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    break
                tail.extend(chunk)
                del tail[:-65536]
                if time.monotonic() - last >= 0.25:
                    state["output"] = tail.decode(errors="replace")
                    save(path, state)
                    last = time.monotonic()
            state["exitCode"] = process.wait()
    except Exception as error:
        state["error"] = str(error)
    state.update(running=False, output=tail.decode(errors="replace"))
    save(path, state)


def main():
    request = json.load(sys.stdin)
    directory = pathlib.Path.home() / ".local/state/maestro/project-actions" / str(uuid.UUID(request["session"]))
    path = directory / "latest.json"
    if request["mode"] == "read" and not path.exists():
        print("null")
        return
    os.umask(0o077)
    directory.mkdir(parents=True, exist_ok=True)
    if request["mode"] == "run":
        base = pathlib.Path.home() / ".local/share/maestro/worktrees"
        cwd = pathlib.Path(request["cwd"]).resolve()
        if base in cwd.parents:
            root = base / cwd.relative_to(base).parts[0]
            tree_lock = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY)
            fcntl.flock(tree_lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    with (directory / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except BlockingIOError:
            locked = False
        state = json.loads(path.read_text()) if path.exists() else None
        if request["mode"] == "read":
            if locked and state and state["running"]:
                state.update(running=False, error="开发机上的命令进程已退出，未返回退出码。")
                save(path, state)
        elif not locked:
            sys.exit("此会话已有项目命令正在运行。")
        else:
            state = dict(name=request["name"], command=request["command"], cwd=request["cwd"], running=True, output="")
            save(path, state)
            if os.fork() == 0:
                try:
                    execute(path, state, request)
                finally:
                    os._exit(0)
        print(json.dumps(state, ensure_ascii=False))


if __name__ == "__main__":
    main()
