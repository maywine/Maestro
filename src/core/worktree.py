import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import sys
import uuid


def git(cwd, *args, check=True):
    return subprocess.run(["git", "-C", str(cwd)] + list(args), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=check)


def value(cwd, *args):
    result = git(cwd, *args, check=False)
    return os.fsdecode(result.stdout).rstrip("\n") if result.returncode == 0 else ""


def inspect(cwd, root, branch, base, identity_only=False):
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
    if identity_only:
        return status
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


def fingerprint(root, target, scope):
    changes = set(git(root, "diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", "HEAD").stdout.split(b"\0"))
    staged = set(git(root, "diff", "--cached", "--name-only", "--no-renames", "--no-ext-diff", "-z", "HEAD").stdout.split(b"\0"))
    if not staged.issubset(changes):
        raise ValueError("暂存区包含工作树中未体现的改动，请人工核对。")
    changes.update(git(root, "ls-files", "--others", "--exclude-standard", "-z").stdout.split(b"\0"))
    changes.discard(b"")
    if not changes:
        raise ValueError("没有可验收的代码变更。请检查修复结果。")
    digest = hashlib.sha256(git(root, "rev-parse", "HEAD").stdout)
    digest.update(git(root, "ls-files", "-s", "-z").stdout)
    allowed = [target / path for path in scope.split("\n")]
    for name in sorted(changes):
        path = root / os.fsdecode(name)
        if not any(path == item or item in path.parents for item in allowed):
            raise ValueError("变更超出授权路径，请核对 " + os.fsdecode(name))
        digest.update(name + b"\0")
        if path.is_symlink():
            digest.update(b"link" + os.fsencode(os.readlink(path)) + b"\0")
        elif not path.exists():
            digest.update(b"deleted")
        elif path.is_file():
            digest.update(str(path.stat().st_mode).encode() + b"\0")
            content = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(65536), b""):
                    content.update(chunk)
            digest.update(content.digest())
        else:
            raise ValueError("无法核对特殊文件或子模块，请手动检查。")
    return digest.hexdigest()


def run_acceptance(cwd, command, lock):
    with tempfile.TemporaryFile() as output:
        with subprocess.Popen(["/bin/sh", "-c", command], cwd=cwd, stdin=subprocess.DEVNULL,
                              stdout=output, stderr=subprocess.STDOUT, start_new_session=True,
                              pass_fds=(lock,)) as process:
            try:
                code = process.wait(timeout=1800)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                raise ValueError("验收命令运行超过 30 分钟，请核对工作树。")
        output.seek(max(0, output.seek(0, os.SEEK_END) - 16000))
        return code, output.read().decode("utf-8", "replace")


def fix_inspection(request, cwd, root, branch):
    stage = request["key"]
    if stage not in ("preparing", "resuming", "checking", "verifying"):
        raise ValueError("未知的缺陷修复阶段。")
    prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
    target = root / prefix
    base = value(cwd, "symbolic-ref", "-q", "HEAD")
    head = request["tree"].get("head")
    if stage == "preparing":
        if root.exists():
            raise ValueError("任务工作树已存在，请核对原任务。")
        origin = request["tree"].get("gitlab")
        if origin:
            head = origin["head"]
            if value(cwd, "cat-file", "-t", head) != "commit":
                raise ValueError("开发机没有此 MR 的提交，请取回对应的 Git 对象后重新创建任务。")
        else:
            head = value(cwd, "rev-parse", "--verify", "HEAD")
            if not head:
                raise ValueError("无法读取项目的基准提交。")
        root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        git(cwd, "worktree", "add", "-q", "-b", branch[len("refs/heads/"):], str(root), head)
    lock = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("工作树中仍有命令正在运行。")
        def validate():
            status = inspect(cwd, root, branch, base, identity_only=True)
            if (not head or status["head"] != head or not target.is_dir()
                    or target.resolve() != target):
                raise ValueError("工作树或基准提交已改变，请人工核对。")
        validate()
        if stage in ("preparing", "resuming"):
            return dict(head=head, tree=dict(id=request["id"], cwd=str(target), base=base,
                                             branch=branch[len("refs/heads/"):]))
        scope = request["tree"]["scope"]
        before = fingerprint(root, target, scope)
        if stage == "verifying":
            return dict(fingerprint=before)
        code, output = run_acceptance(target, request["message"]["text"], lock)
        validate()
        if fingerprint(root, target, scope) != before:
            raise ValueError("验收期间工作树发生变化，请核对命令和代码。")
        return dict(fingerprint=before, exitCode=code, output=output)
    finally:
        os.close(lock)


def main():
    request = json.load(sys.stdin)
    tree_id = str(uuid.UUID(request["id"]))
    root = Path.home().resolve() / ".local/share/maestro/worktrees" / tree_id
    cwd = Path.cwd().resolve()
    branch = "refs/heads/maestro/" + tree_id
    if request["mode"] == "fixInspect":
        print(json.dumps(fix_inspection(request, cwd, root, branch)))
        return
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
