import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid


def git(cwd, *args, check=True):
    return subprocess.run(["git", "-C", str(cwd)] + list(args), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=check)


def value(cwd, *args):
    result = git(cwd, *args, check=False)
    return os.fsdecode(result.stdout).rstrip("\n") if result.returncode == 0 else ""


def inspect(cwd, root, branch, base):
    if not base:
        base = value(cwd, "symbolic-ref", "-q", "HEAD")
    status = dict(root=str(root), base=base, head="", baseHead="", merged="unknown", changes=[], missing=False)
    if not root.exists():
        registered = git(cwd, "worktree", "list", "--porcelain", "-z").stdout.split(b"\0")
        if b"worktree " + os.fsencode(root) in registered:
            raise ValueError("工作树目录缺失，Git 仍保留登记。请检查开发机。")
        status["missing"] = True
        return status
    if (root.resolve() != root or not (root / ".git").is_file()
            or value(root, "rev-parse", "--show-toplevel") != str(root)
            or value(root, "symbolic-ref", "-q", "HEAD") != branch
            or root == cwd or root in cwd.parents):
        raise ValueError("工作树的路径或分支已改变，请检查开发机。")
    common = value(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not common or common != value(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"):
        raise ValueError("工作树与项目不属于同一仓库。")
    status["head"] = value(root, "rev-parse", "--verify", "HEAD")
    if base.startswith("refs/heads/") and base != branch:
        status["baseHead"] = value(cwd, "show-ref", "--verify", "--hash", base)
    if status["baseHead"] and status["head"]:
        code = git(root, "merge-base", "--is-ancestor", status["head"], status["baseHead"], check=False).returncode
        status["merged"] = {0: "merged", 1: "unmerged"}.get(code, "unknown")
    raw = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignored", "--ignore-submodules=none").stdout
    status["changes"] = [os.fsdecode(row) for row in raw.split(b"\0") if row][:100]
    return status


def check_project_commands(root):
    directory = Path.home() / ".local/state/maestro/project-actions"
    for path in directory.glob("*/lock"):
        with path.open("r") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                state = json.loads((path.parent / "latest.json").read_text())
                cwd = Path(state["cwd"]).resolve()
                if root == cwd or root in cwd.parents:
                    raise ValueError("工作树中仍有项目命令正在运行。")


def main():
    request = json.load(sys.stdin)
    tree_id = str(uuid.UUID(request["id"]))
    root = Path.home() / ".local/share/maestro/worktrees" / tree_id
    cwd = Path.cwd().resolve()
    branch = "refs/heads/maestro/" + tree_id
    expected = request["tree"]
    result = inspect(cwd, root, branch, expected.get("base"))
    if request["mode"] == "treeClean" and not result["missing"]:
        for directory in request.get("busyDirectories", []):
            location = Path(directory).resolve()
            if root == location or root in location.parents:
                raise ValueError("工作树仍有在途会话、排队消息或定时任务，请先处理。")
        lock = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY)
        try:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("工作树中仍有项目命令正在运行。")
            check_project_commands(root)
            result = inspect(cwd, root, branch, expected.get("base"))
            if (result["changes"] or result["merged"] != "merged" or result["head"] != expected.get("head")
                    or result["baseHead"] != expected.get("baseHead")):
                raise ValueError("工作树尚有文件、分支尚未合并或提交已改变。请刷新后重试。")
            git(cwd, "worktree", "remove", str(root))
            result["missing"] = True
        finally:
            os.close(lock)
    print(json.dumps(result))


try:
    main()
except subprocess.CalledProcessError as error:
    sys.exit(os.fsdecode(error.stderr).strip() or "Git 操作失败。")
except (ValueError, OSError) as error:
    sys.exit(str(error))
