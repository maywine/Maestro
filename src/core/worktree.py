import contextlib
import fcntl
import filecmp
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import sys
import uuid
from typing import NamedTuple


def git(cwd, *args, check=True, env=None, input_data=None):
    return subprocess.run(["git", "-C", str(cwd)] + list(args), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=check, env=env, input=input_data)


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


def check_index(root):
    setting = git(root, "config", "--bool", "--get", "core.ignoreStat", check=False)
    if setting.returncode != 1 and (setting.returncode != 0 or setting.stdout.strip() != b"false"):
        raise ValueError("无法可靠核对文件修改，请检查 Git 的 core.ignoreStat 设置。")
    entries = git(root, "ls-files", "-v", "-z").stdout.split(b"\0")
    for entry in entries:
        if entry and not entry.startswith(b"H "):
            raise ValueError("Git 索引可能隐藏修改，请检查 assume-unchanged、skip-worktree 或冲突文件 " + os.fsdecode(entry[2:]))


def candidate_diff(root, *options):
    return git(root, "-c", "core.fsmonitor=false", "-c", "core.fileMode=true", "diff", "--no-renames",
               "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", *options, "HEAD", "--").stdout


class Candidate(NamedTuple):
    fingerprint: str
    tree: str
    contents: bytes
    paths: list


def checkout_contents(root, changes=(), capture=None):
    names = set(git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z").stdout.split(b"\0"))
    names.discard(b"")
    digest = hashlib.sha256()
    for name in sorted(names):
        path = root / os.fsdecode(name)
        if path.is_symlink():
            digest.update(name + b"\0link\0" + os.fsencode(os.readlink(path)) + b"\0")
            continue
        if not path.exists():
            continue
        if path.is_dir() and not any(path.iterdir()):
            continue
        if not path.is_file():
            raise ValueError("无法核对特殊文件或子模块，请手动检查。")
        mode = path.stat().st_mode
        digest.update(name + (b"\0executable\0" if mode & 0o100 else b"\0regular\0"))
        content = hashlib.sha256()
        copy = scratch_path(capture, os.fsdecode(name)) if capture is not None and name in changes else None
        with path.open("rb") as stream, (copy.open("xb") if copy else contextlib.nullcontext()) as output:
            for chunk in iter(lambda: stream.read(65536), b""):
                content.update(chunk)
                if output:
                    output.write(chunk)
        if copy:
            copy.chmod(mode & 0o777)
        digest.update(content.digest())
    return digest.digest()


def candidate_tree(root, head, changes):
    with tempfile.TemporaryDirectory(prefix="maestro-index-") as directory:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(directory) / "index"))
        options = ("--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fileMode=true")
        git(root, *options, "read-tree", head, env=env)
        git(root, *options, "--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul",
            env=env, input_data=b"\0".join(sorted(changes)) + b"\0")
        tree = git(root, *options, "write-tree", env=env).stdout.decode().strip()
    paths = git(root, "--no-replace-objects", "diff-tree", "-r", "--name-only", "--no-renames",
                "--ignore-submodules=none", "-z", head, tree, "--").stdout
    if set(paths.split(b"\0")) - {b""} != changes:
        raise ValueError("待交付文件与验收路径不一致，请核对 Git 转换规则。")
    return tree


def fingerprint(root, target, scope, capture=None, required=()):
    check_index(root)
    changes = set(candidate_diff(root, "--name-only", "-z").split(b"\0"))
    staged = set(candidate_diff(root, "--cached", "--name-only", "-z").split(b"\0"))
    if not staged.issubset(changes):
        raise ValueError("暂存区包含工作树中未体现的改动，请人工核对。")
    changes.update(git(root, "ls-files", "--others", "--exclude-standard", "-z").stdout.split(b"\0"))
    changes.update(os.fsencode(name) for name in required)
    changes.discard(b"")
    if not changes:
        raise ValueError("没有可验收的代码变更。请检查修复结果。")
    allowed = [target / path for path in scope.split("\n")]
    paths = [os.fsdecode(name) for name in sorted(changes)]
    for name in paths:
        path = root / name
        if not any(path == item or item in path.parents for item in allowed):
            raise ValueError("变更超出授权路径，请核对 " + name)
        if path.is_symlink() or path.parent.resolve() != path.parent or any(part.lower() == ".git" for part in path.relative_to(root).parts):
            raise ValueError("请手动核对含符号链接或特殊目录的变更。")
    head = value(root, "rev-parse", "--verify", "HEAD")
    contents = checkout_contents(root, changes, capture)
    tree = candidate_tree(root, head, changes)
    digest = hashlib.sha256((head + "\0" + tree + "\0").encode())
    digest.update(git(root, "ls-files", "-s", "-z").stdout)
    digest.update(contents)
    return Candidate(digest.hexdigest(), tree, contents, paths)


def run_acceptance(cwd, command, lock, environment="", nodes="", version="", repositories=None):
    with contextlib.ExitStack() as stack:
        output = stack.enter_context(tempfile.TemporaryFile())
        env = os.environ.copy()
        if repositories:
            for key in list(env):
                if key.startswith("MAESTRO_REPO_"):
                    del env[key]
            env.update(repositories)
        handles = (lock,)
        if environment:
            directory = Path.home() / ".local/state/maestro/environments"
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            key = hashlib.sha256(environment.casefold().encode()).hexdigest()
            lease = stack.enter_context((directory / key).open("a"))
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("测试环境正在使用，请等待当前验证结束后再授权。")
            env["MAESTRO_ENVIRONMENT"] = environment
            env["MAESTRO_NODES"] = nodes
            env["MAESTRO_CANDIDATE"] = version
            handles += (lease.fileno(),)
        with subprocess.Popen(["/bin/sh", "-c", command], cwd=cwd, stdin=subprocess.DEVNULL,
                              stdout=output, stderr=subprocess.STDOUT, start_new_session=True,
                              env=env, pass_fds=handles) as process:
            try:
                code = process.wait(timeout=1800)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                raise ValueError("验收命令运行超过 30 分钟，请核对工作树。")
        output.seek(max(0, output.seek(0, os.SEEK_END) - 16000))
        return code, output.read().decode("utf-8", "replace")


def resolve_commit(cwd, ref):
    if not re.fullmatch("[0-9a-f]{7,64}", ref):
        raise ValueError("请填写提交哈希。")
    sha = value(cwd, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
    if not sha:
        raise ValueError("找不到提交或哈希不唯一，请核对开发机上的 Git 历史。")
    return sha


def test_blobs(cwd, replay):
    files = {}
    for name in replay.get("tests", "").splitlines():
        parts = name.split("/")
        if any(part in ("", ".", "..") or part.lower() == ".git" for part in parts):
            raise ValueError("请检查独立测试文件路径。")
        entry = git(cwd, "ls-tree", "-z", replay["fixed"], "--", ":(literal)" + name).stdout
        meta, _, path = entry.partition(b"\t")
        if (os.fsdecode(path) != name + "\0" or
                not meta.startswith((b"100644 blob ", b"100755 blob "))):
            raise ValueError("原修复版本缺少普通测试文件 " + name)
        files[name] = (meta.split()[-1].decode(), int(meta[:6], 8) & 0o777)
    return files


def resolve_replay(cwd, replay):
    fixed = resolve_commit(cwd, replay["fixed"])
    if replay.get("before"):
        before = resolve_commit(cwd, replay["before"])
    else:
        parents = value(cwd, "rev-list", "-1", "--parents", fixed).split()[1:]
        if len(parents) != 1:
            raise ValueError("请为合并提交指定修复前的版本。根提交或浅克隆需要先补齐历史。")
        before = parents[0]
    if before == fixed or git(cwd, "merge-base", "--is-ancestor", before, fixed, check=False).returncode:
        raise ValueError("修复前版本必须是原修复提交的祖先。")
    replay.update(before=before, fixed=fixed)
    test_blobs(cwd, replay)
    return dict(before=before, fixed=fixed, subject=value(cwd, "show", "-s", "--format=%s", fixed))


def scratch_path(root, name):
    path = root / name
    if root not in path.parents or path.parent.resolve() != path.parent or path.is_symlink():
        raise ValueError("无法安全复制文件 " + name)
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def apply_candidate(candidate, scratch):
    patch = candidate_diff(candidate, "--binary", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/")
    if patch:
        subprocess.run(["git", "-C", str(scratch), "apply", "-p1", "--whitespace=nowarn", "-"],
                       input=patch, stderr=subprocess.PIPE, stdout=subprocess.PIPE, check=True)
    for name in git(candidate, "ls-files", "-z", "--others", "--exclude-standard").stdout.split(b"\0"):
        if not name:
            continue
        source = candidate / os.fsdecode(name)
        if not source.is_file() or source.resolve() != source:
            raise ValueError("不支持复制特殊文件或符号链接。")
        shutil.copy2(source, scratch_path(scratch, os.fsdecode(name)))


@contextlib.contextmanager
def temporary_checkout(cwd, path, head, candidate=None, empty=False):
    options = ("--no-replace-objects", "-c", "core.hooksPath=/dev/null") if candidate or empty else ()
    try:
        checkout = ("--no-checkout",) if candidate or empty else ()
        git(cwd, *options, "worktree", "add", "-q", "--detach", *checkout, str(path), head)
        if candidate:
            git(path, *options, "read-tree", candidate.tree)
            git(path, *options, "checkout-index", "--all")
            if checkout_contents(path) != candidate.contents:
                raise ValueError("工作树与待交付版本的检出内容不一致，请核对换行符和 Git 过滤器。")
        yield
    finally:
        registered = git(cwd, "worktree", "list", "--porcelain", "-z").stdout.split(b"\0")
        if b"worktree " + os.fsencode(path) in registered:
            git(cwd, *options, "worktree", "remove", "--force", str(path))


def accept_candidate(root, prefix, head, candidate, command, lock, environment="", nodes=""):
    with tempfile.TemporaryDirectory(prefix="maestro-accept-") as directory:
        scratch = Path(directory).resolve() / "checkout"
        with temporary_checkout(root, scratch, head, candidate):
            target = scratch / prefix
            if not target.is_dir() or target.resolve() != target:
                raise ValueError("检出版本缺少项目目录，或目录包含符号链接。")
            result = run_acceptance(target, command, lock, environment, nodes, candidate.fingerprint)
            check_index(scratch)
            if (value(scratch, "rev-parse", "HEAD") != head or value(scratch, "write-tree") != candidate.tree
                    or checkout_contents(scratch) != candidate.contents):
                raise ValueError("验收期间检出内容发生变化，请检查命令。")
            return result


def replay_check(request, cwd, prefix, candidate=None):
    replay = request["tree"]["replay"]
    head = replay["fixed"] if request["key"] == "reference" else replay["before"]
    files = test_blobs(cwd, replay)
    with tempfile.TemporaryDirectory(prefix="maestro-replay-") as directory:
        scratch = Path(directory).resolve() / "checkout"
        with temporary_checkout(cwd, scratch, head):
            if candidate:
                apply_candidate(candidate, scratch)
            target = scratch / prefix
            if not target.is_dir() or target.resolve() != target:
                raise ValueError("回放版本中缺少项目目录或目录包含符号链接。")
            for name, (blob, mode) in files.items():
                path = scratch_path(target, name)
                if path.exists():
                    path.unlink()
                with path.open("xb") as file:
                    file.write(git(cwd, "cat-file", "blob", blob).stdout)
                path.chmod(mode)
            lock = os.open(str(scratch), os.O_RDONLY | os.O_DIRECTORY)
            try:
                code, output = run_acceptance(target, request["message"]["text"], lock)
            finally:
                os.close(lock)
            return dict(exitCode=code, output=output)


def history_result(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            match = re.search(r"(?m)^(?:Process exited with code|Exit code:)\s*(-?\d+)\s*$", value[:640])
            if not match or len(re.findall(r"(?m)^Process exited with code ", value)) > 1:
                return None
            return int(match[1]), value
    if not isinstance(value, dict):
        return None
    meta = value.get("metadata") or {}
    code = value.get("exit_code", meta.get("exit_code") if isinstance(meta, dict) else None)
    if type(code) is not int or value.get("session_id"):
        return None
    return code, str(value.get("output", ""))


def history_tags(text):
    topics = {
        "故障切换": r"切主|故障转移|高可用|failover|switchover|重连|reconnect|\bcdc\b",
        "升级": r"升级|upgrade|预检|precheck",
        "数据迁移": r"迁移|migration|postgres|etcd",
        "磁盘": r"磁盘|disk|盘符",
        "分页": r"分页|pagination|paging",
        "并发": r"并发|竞态|race|concurrent|goroutine",
        "性能": r"性能|压测|吞吐|延迟|benchmark|latency",
        "集群": r"节点|集群|cluster|node",
        "国际化": r"国际化|i18n|翻译",
    }
    return [tag for tag, pattern in topics.items() if re.search(pattern, text, re.I)]


def history_command(command):
    if len(command) > 220 or "\n" in command or ".." in command.replace("/...", ""):
        return False
    return bool(re.fullmatch(r"(?:go (?:test|vet)(?: (?:-(?:v|short|race|count=\d+)|-run[ =]\^?Test[\w/]+\$?|\./[\w./-]+))+|"
                             r"\./run-ut\.sh [\w.-][\w./-]*_test\.go|make (?:unittest|validate|test|check|lint)|"
                             r"npm (?:test|run (?:lint|check|typecheck))|(?:python3 -m )?pytest [\w.-][\w./-]*\.py)", command))


def history_arguments(payload):
    if payload.get("type") == "function_call" and payload.get("name") == "exec_command":
        return json.loads(payload["arguments"])
    if payload.get("type") != "custom_tool_call" or payload.get("name") != "exec":
        return None
    wrapper = re.fullmatch(r'\s*text\(\s*await tools\.exec_command\((\{[^{}]+\})\)\s*\);?\s*', payload["input"])
    if not wrapper:
        return None
    return json.loads(re.sub(r'([{,]\s*)(cmd|workdir|yield_time_ms|max_output_tokens)\s*:', r'\1"\2":', wrapper[1]))


def test_history(cwd):
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
    hints, stats = [], {}
    budget = 36 * 1024 * 1024
    try:
        import sqlite3
        db = max(home.glob("state_*.sqlite"), key=lambda p: p.stat().st_mtime_ns, default=None)
        if not db:
            return dict(hints=[], methods=[])
        with contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=1)) as connection:
            paths = connection.execute("SELECT DISTINCT rollout_path FROM threads WHERE cwd=? ORDER BY updated_at DESC LIMIT 80", (str(cwd),)).fetchall()
        for (name,) in paths:
            if not isinstance(name, str):
                continue
            path = Path(name).resolve()
            if home not in path.parents or path.suffix != ".jsonl" or not path.is_file():
                continue
            try:
                with path.open("rb") as log:
                    sample = log.read(min(65536, budget))
                    size = path.stat().st_size
                    if size > len(sample):
                        log.seek(max(len(sample), size - 1536 * 1024))
                        sample += b"\n" + log.read(min(budget - len(sample), 1536 * 1024))
            except OSError:
                continue
            budget -= len(sample)
            calls, failed, topics = {}, set(), []
            for line in sample.splitlines():
                try:
                    payload = json.loads(line)["payload"]
                    kind = payload.get("type")
                    key = payload.get("call_id")
                    if kind == "user_message":
                        topics = history_tags(str(payload.get("message", ""))[:2000])
                        continue
                    args = history_arguments(payload)
                    if args is not None:
                        if args.get("workdir") and Path(args["workdir"]).resolve() != cwd:
                            continue
                        command = args["cmd"].strip()
                        prefix = re.match(r"^(go test(?: -(?:short|race|v|count=\d+))* \./[\w./-]+)(?: |$)", command)
                        hint = prefix[1] if prefix else command
                        if len(hints) < 8 and history_command(hint) and hint not in hints:
                            hints.append(hint)
                        if key and history_command(command):
                            calls[key] = (command, topics)
                    elif kind in ("function_call_output", "custom_tool_call_output") and key in calls:
                        command, tags = calls.pop(key)
                        result = history_result(payload.get("output"))
                        if result is None:
                            continue
                        code, output = result
                        if code < 0 or code in (75, 126, 127) or re.search(r"no tests (?:to run|found|ran|collected)|ran 0 tests", output, re.I):
                            continue
                        if "[no test files]" in output and not re.search(r"(?m)^ok\s+", output):
                            continue
                        if command not in stats and len(stats) >= 240:
                            continue
                        item = stats.setdefault(command, dict(command=command, passed=0, failed=0, caught=0,
                                                              topics=[], source="codex"))
                        if code:
                            failed.add(command)
                            item["failed"] += 1
                        else:
                            item["passed"] += 1
                            if command in failed:
                                item["caught"] += 1
                                failed.remove(command)
                            item["topics"] = sorted(set(item["topics"] + tags + history_tags(command)))
                except (ValueError, KeyError, TypeError, AttributeError, OSError, RuntimeError):
                    continue
            if not budget:
                break
    except (OSError, ImportError, RuntimeError):
        pass
    except sqlite3.Error:
        pass
    return dict(hints=hints, methods=[v for v in stats.values() if v["passed"]])



def baseline_check(request, root, head, prefix, lock):
    tree = request["tree"]
    if tree.get("parent"):
        if tree.get("gitlab", {}).get("head") != head:
            raise ValueError("MR 版本与任务不一致。")
        raw = git(root, "--no-replace-objects", "cat-file", "commit", head).stdout
        parents = [row[7:].decode("ascii") for row in raw.split(b"\n\n", 1)[0].splitlines() if row.startswith(b"parent ")]
        if not parents or value(root, "--no-replace-objects", "cat-file", "-t", parents[0]) != "commit":
            raise ValueError("未找到 MR 第一父提交，请补齐提交历史。")
        head = parents[0]
    tests = tree.get("baselineTests", "")
    candidate = None
    if tests:
        candidate = fingerprint(root, root / prefix, tree["scope"])
        if candidate.fingerprint != tree.get("expectedFingerprint"):
            raise ValueError("回归测试版本发生变化，无法比较。")
    with tempfile.TemporaryDirectory(prefix="maestro-baseline-") as directory:
        scratch = Path(directory).resolve() / "checkout"
        with temporary_checkout(root, scratch, head, empty=True):
            git(scratch, "--no-replace-objects", "read-tree", head)
            if candidate:
                for name in tests.splitlines():
                    path = prefix + name
                    if path not in candidate.paths or not (root / path).is_file():
                        raise ValueError("未找到本轮修改的回归测试文件 " + name)
                    git(scratch, "--no-replace-objects", "--literal-pathspecs", "restore", "--staged",
                        "--source=" + candidate.tree, "--", path)
            git(scratch, "--no-replace-objects", "checkout-index", "--all")
            target = scratch / prefix
            if not target.is_dir() or target.resolve() != target:
                raise ValueError("基准缺少项目目录。")
            original = checkout_contents(scratch)
            if request["key"] == "planning":
                check_index(root)
                if checkout_contents(root) != original or value(root, "write-tree") != value(root, "rev-parse", head + "^{tree}"):
                    raise ValueError("只读阶段工作树偏离基准，请核对并恢复后再试。")
                return test_history(Path.cwd()) if tree.get("history") else dict(hints=[])
            revision = candidate.fingerprint if candidate else head
            if tree.get("expectedFingerprint", revision) != revision:
                raise ValueError("基准版本已变化，停止验证。")
            index = value(scratch, "write-tree")
            code, output = run_acceptance(target, request["message"]["text"], lock, tree.get("environment"), tree.get("nodes", ""), revision)
            check_index(scratch)
            if (value(scratch, "rev-parse", "HEAD") != head or not index or value(scratch, "write-tree") != index
                    or checkout_contents(scratch) != original):
                raise ValueError("命令修改了基准内容，结果无效。")
            return dict(exitCode=code, output=output, fingerprint=head if tree.get("parent") else revision)


def fix_inspection(request, cwd, root, branch):
    stage = request["key"]
    prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
    replay = request["tree"].get("replay")
    if replay and stage in ("reproducing", "reference"):
        return replay_check(request, cwd, prefix)
    if stage not in ("preparing", "resuming", "checking", "verifying", "planning", "baseline"):
        raise ValueError("未知的缺陷修复阶段。")
    base = value(cwd, "symbolic-ref", "-q", "HEAD")
    head = request["tree"].get("head")
    if stage == "preparing":
        if os.path.lexists(root) or root.parent.resolve() != root.parent:
            raise ValueError("任务工作树已存在，请核对原任务。")
        origin = request["tree"].get("gitlab")
        if replay:
            head = replay["before"]
        elif origin:
            head = origin["head"]
            if value(cwd, "cat-file", "-t", head) != "commit":
                raise ValueError("开发机没有此 MR 的提交，请取回对应的 Git 对象后重新创建任务。")
        elif head:
            base = request["tree"]["base"]
            if resolve_commit(cwd, head) != head:
                raise ValueError("无法核对批次基准提交。")
        else:
            head = value(cwd, "rev-parse", "--verify", "HEAD")
            if not head:
                raise ValueError("无法读取项目的基准提交。")
        if prefix and value(cwd, "cat-file", "-t", head + ":" + prefix.rstrip("/")) != "tree":
            raise ValueError("基准版本缺少项目目录，或目录包含符号链接。")
        root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        git(cwd, "worktree", "add", "-q", "--detach", "--no-checkout", str(root), head)
        created = root.stat()
        try:
            git(root, "checkout", "-q", "--no-track", "-b", branch[len("refs/heads/"):], head)
            return inspect_fix_tree(request, cwd, root, branch, base, head, prefix)
        except (OSError, ValueError, subprocess.CalledProcessError):
            attached = value(root, "symbolic-ref", "-q", "HEAD")
            if (os.path.samestat(created, root.lstat()) and attached in ("", branch)
                    and value(root, "rev-parse", "--verify", "HEAD") == head):
                git(cwd, "worktree", "remove", "--force", str(root))
                if attached == branch:
                    git(cwd, "update-ref", "--no-deref", "-d", branch, head)
            raise
    return inspect_fix_tree(request, cwd, root, branch, base, head, prefix)


def inspect_fix_tree(request, cwd, root, branch, base, head, prefix):
    stage = request["key"]
    target = root / prefix
    replay = request["tree"].get("replay")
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
        if stage in ("planning", "baseline"):
            result = baseline_check(request, root, head, prefix, lock)
            validate()
            return result
        scope = request["tree"]["scope"]
        before = fingerprint(root, target, scope)
        if stage == "verifying":
            return dict(fingerprint=before.fingerprint, paths=before.paths[:200], omitted=max(0, len(before.paths) - 200))
        test_path = request["tree"].get("testPath")
        if request["tree"].get("expectedFingerprint", before.fingerprint) != before.fingerprint:
            raise ValueError("两次验收之间工作树内容发生变化，未执行后续命令。")
        if test_path:
            test = target / test_path
            if (str(test.relative_to(root)) not in before.paths or test.resolve() != test
                    or not test.is_file() or not test.stat().st_size):
                raise ValueError("缺少指定的回归测试变更，请核对风险和测试路径。")
        if replay:
            result = replay_check(request, cwd, prefix, root)
        else:
            code, output = accept_candidate(root, prefix, head, before, request["message"]["text"], lock, request["tree"].get("environment"), request["tree"].get("nodes", ""))
            result = dict(exitCode=code, output=output)
        validate()
        if fingerprint(root, target, scope) != before:
            raise ValueError("验收期间工作树发生变化，请核对命令和代码。")
        return dict(fingerprint=before.fingerprint, **result)
    finally:
        os.close(lock)


def capture_fix(cwd, prefix, head, source, directory):
    key = str(uuid.UUID(source["id"]))
    root = Path.home().resolve() / ".local/share/maestro/worktrees" / key
    target = root / prefix
    status = inspect(cwd, root, "refs/heads/maestro/" + key, "", identity_only=True)
    if status["missing"] or status["head"] != head or target.resolve() != target or not target.is_dir():
        raise ValueError("修复工作树已移除或基准已改变。")
    directory.mkdir()
    candidate = fingerprint(root, target, source["scope"], capture=directory)
    if candidate.fingerprint != source["fingerprint"]:
        raise ValueError("修复内容与通过验收时不一致。")
    return candidate


def combine_file(target, original, versions):
    if target.exists() and not target.is_file():
        return False
    if not all(path.exists() for path in versions):
        if any(path.exists() for path in versions) or not target.is_file():
            return False
        target.unlink()
        return True
    if target.exists():
        shutil.copyfile(target, original)
        mode = target.stat().st_mode & 0o777
    else:
        mode = None
    current = versions[0]
    result_mode = current.stat().st_mode & 0o777
    shutil.copyfile(current, target)
    for incoming in versions[1:]:
        incoming_mode = incoming.stat().st_mode & 0o777
        if result_mode == mode:
            result_mode = incoming_mode
        elif incoming_mode not in (mode, result_mode):
            return False
        if filecmp.cmp(target, incoming, shallow=False):
            continue
        if mode is None:
            return False
        result = git(target.parent, "merge-file", "--", str(target), str(original), str(incoming), check=False)
        if result.returncode:
            return False
    target.chmod(result_mode)
    return True


def integration_check(request, cwd, directory, lock):
    head = request["tree"]["head"]
    prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
    versions = {}
    for source in request["snapshots"]:
        capture = directory / str(uuid.UUID(source["id"]))
        try:
            paths = capture_fix(cwd, prefix, head, source, capture).paths
        except (ValueError, OSError, subprocess.CalledProcessError) as error:
            return dict(state="stale", source=source["id"], detail=str(error))
        for path in paths:
            versions.setdefault(path, []).append(capture / path)
    scratch = directory / "checkout"
    repo = value(cwd, "rev-parse", "--show-toplevel")
    git(cwd, "clone", "-q", "--local", "--shared", "--no-checkout", "--", repo, str(scratch))
    git(scratch, "checkout", "-q", "--detach", head)
    target = scratch / prefix
    if not target.is_dir() or target.resolve() != target:
        raise ValueError("基准版本缺少项目目录，或目录包含符号链接。")
    conflicts = []
    for name, candidates in versions.items():
        try:
            path = scratch_path(scratch, name)
            if not combine_file(path, directory / "original", candidates):
                conflicts.append(name)
        except (ValueError, FileExistsError, NotADirectoryError, IsADirectoryError):
            conflicts.append(name)
    if conflicts:
        return dict(state="conflict", conflicts=conflicts[:50], count=len(conflicts))
    before = fingerprint(scratch, scratch, ".", required=versions)
    if request["mode"] == "fixBatchDeliver":
        if before.fingerprint != request["key"]:
            raise ValueError("重建内容与集成验收记录不一致。请重新验收。")
        return publish_delivery(request, cwd, prefix, scratch, versions)
    code, output = accept_candidate(scratch, prefix, head, before, request["message"]["text"], lock)
    if value(scratch, "rev-parse", "HEAD") != head or fingerprint(scratch, scratch, ".", required=versions) != before:
        return dict(state="invalid", detail="验收期间集成内容发生变化，请检查命令。", exitCode=code, output=output)
    return dict(state="passed" if code == 0 else "failed", exitCode=code, output=output,
                count=len(versions), fingerprint=before.fingerprint)


def delivery_location(request):
    key = str(uuid.UUID(request["operation"]))
    root = Path.home().resolve() / ".local/share/maestro/worktrees" / key
    return root, "maestro/" + key


def verify_delivery(request, cwd):
    root, branch = delivery_location(request)
    status = inspect(cwd, root, "refs/heads/" + branch, "", identity_only=True)
    if status["missing"] or status["head"] != request["tree"]["head"]:
        raise ValueError("交付工作树缺失或基准提交已改变。")
    if fingerprint(root, root, ".").fingerprint != request["key"]:
        raise ValueError("交付内容或暂存区已变化，请重新检查。")
    prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
    target = root / prefix
    if target.resolve() != target or not target.is_dir():
        raise ValueError("无法确认交付项目目录。")
    return dict(state="ready", tree=dict(id=root.name, cwd=str(target), branch=branch, base=request["tree"]["base"]))


def publish_delivery(request, cwd, prefix, scratch, paths):
    root, branch = delivery_location(request)
    ref = "refs/heads/" + branch
    head = request["tree"]["head"]
    root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.parent.resolve() != root.parent or os.path.lexists(root):
        raise ValueError("交付目录已存在或位置异常，未写入任何文件。")
    if value(cwd, "show-ref", "--verify", "--hash", ref):
        raise ValueError("交付分支已存在，请核对原工作树。")
    with tempfile.TemporaryDirectory(dir=root.parent, prefix=".delivery-") as area:
        stage = Path(area) / "worktree"
        git(cwd, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", str(stage), head)
        created_branch = False
        try:
            if not (stage / prefix).is_dir() or (stage / prefix).resolve() != stage / prefix:
                raise ValueError("无法确认交付目录。")
            for name in paths:
                source = scratch / name
                target = scratch_path(stage, name)
                if source.is_file() and not source.is_symlink():
                    shutil.copy2(source, target)
                elif not os.path.lexists(source):
                    target.unlink()
                else:
                    raise ValueError("请核对特殊文件 " + name)
            if fingerprint(stage, stage, ".").fingerprint != request["key"]:
                raise ValueError("交付工作树与集成验收内容不一致，请核对 Git 忽略规则和文件权限。")
            git(stage, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "--no-track", "-b", branch)
            created_branch = True
            if os.path.lexists(root):
                raise ValueError("交付目录已存在，请核对工作树。")
            git(cwd, "worktree", "move", str(stage), str(root))
        finally:
            if stage.exists():
                owned = (created_branch and value(stage, "symbolic-ref", "-q", "HEAD") == ref
                         and value(stage, "rev-parse", "--verify", "HEAD") == head)
                git(cwd, "worktree", "remove", "--force", str(stage))
                if owned:
                    git(cwd, "update-ref", "--no-deref", "-d", ref, head)
    return verify_delivery(request, cwd)


def check_batch(request, cwd):
    state = Path.home() / ".local/state/maestro/integrations"
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_id = str(uuid.UUID(request["id"]))
    if request["mode"] == "fixBatchDeliver":
        lock_id = "delivery-" + str(uuid.UUID(request["operation"]))
    with (state / lock_id).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("此前的集成验收或交付仍在运行，请稍后重新核对。")
        if request["mode"] == "fixBatchDeliver":
            root, _ = delivery_location(request)
            if os.path.lexists(root):
                return verify_delivery(request, cwd)
        with tempfile.TemporaryDirectory(prefix="maestro-check-") as directory:
            return integration_check(request, cwd, Path(directory).resolve(), lock.fileno())


def verified_commit_tree(cwd, sha, head, title):
    info = value(cwd, "--no-replace-objects", "show", "-s", "--no-notes", "--no-show-signature",
                 "--format=%T%x00%P%x00%cn <%ce>%x00%B", sha, "--").split("\0")
    if len(info) != 4:
        raise ValueError("无法读取发布提交。")
    tree, parents, committer, message = info
    if parents != head or message != title.rstrip(" \t") + "\n\nSigned-off-by: " + committer:
        raise ValueError("发布提交的父提交、提交说明或签署信息不一致，请人工核对。")
    return tree


def release_commit(request, cwd):
    plan = request["ship"]
    head = plan["base"]
    if request["mode"] == "releasePreview" and plan.get("commit"):
        commit = plan["commit"]
        branch = "maestro-release/" + str(uuid.UUID(plan["snapshot"]["id"]))
        if (plan.get("local") != branch
                or value(cwd, "show-ref", "--verify", "--hash", "refs/heads/" + branch) != commit
                or value(cwd, "--no-replace-objects", "show", "-s", "--format=%P", commit) != head):
            raise ValueError("已签署的本地提交、发布分支或父提交已改变，请核对。")
        raw = git(cwd, "--no-replace-objects", "diff", "--name-only", "--no-renames", "-z", head, commit, "--").stdout
        paths = [os.fsdecode(path) for path in raw.split(b"\0") if path]
        return dict(paths=paths[:200], count=len(paths))
    prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
    with tempfile.TemporaryDirectory(prefix="maestro-release-") as directory:
        capture = Path(directory).resolve() / "capture"
        candidate = capture_fix(cwd, prefix, head, plan["snapshot"], capture)
        with temporary_checkout(cwd, capture.parent / "verify", head, candidate):
            paths = candidate.paths
            if request["mode"] == "releasePreview":
                return dict(paths=paths[:200], count=len(paths))
        branch = "maestro-release/" + str(uuid.UUID(plan["snapshot"]["id"]))
        tests = [str(Path(name).relative_to(prefix or ".")) for name in paths
                 if (capture / name).is_file() and re.search(r"(^|/)(test_[^/]+|[^/]+(_test\.go|\.(test|spec)\.[^/]+))$", name)]
        ref = "refs/heads/" + branch
        existing = value(cwd, "show-ref", "--verify", "--hash", ref)
        if existing:
            tree = verified_commit_tree(cwd, existing, head, plan["title"])
            if tree != candidate.tree:
                raise ValueError("已有提交的文件树与验收记录不一致。")
            if value(cwd, "symbolic-ref", "-q", ref) or value(cwd, "show-ref", "--verify", "--hash", ref) != existing:
                raise ValueError("发布分支已改变，请核对本地提交。")
            return dict(commit=existing, local=branch, tests=tests)
        stage = capture.parent / "checkout"
        with temporary_checkout(cwd, stage, head):
            for name in paths:
                source = capture / name
                dest = scratch_path(stage, name)
                if source.is_file():
                    shutil.copy2(source, dest)
                else:
                    dest.unlink()
            git(stage, "add", "-A", "--", ".")
            check_index(stage)
            tree = git(stage, "write-tree").stdout.decode().strip()
            if tree != candidate.tree:
                raise ValueError("发布文件树与验收记录不一致，请核对文件模式和 Git 过滤器。")
            committed = git(stage, "commit", "-s", "-m", plan["title"], check=False)
            if committed.returncode:
                raise ValueError("提交失败，请检查开发机的 Git 身份、签名和提交钩子。")
            sha = value(stage, "rev-parse", "HEAD")
            if verified_commit_tree(stage, sha, head, plan["title"]) != tree:
                raise ValueError("提交内容或父提交发生变化，已停止发布。")
            git(cwd, "branch", "--no-track", branch, sha)
            return dict(commit=sha, local=branch, tests=tests)


def prevention_scan(request, cwd):
    keywords = request["checkIds"]
    rows = []
    for keyword in keywords:
        if len(keyword) < 2 or len(keyword) > 80 or "\n" in keyword:
            continue
        result = git(cwd, "grep", "-I", "-i", "-F", "-l", "-z", "-e", keyword, "HEAD", "--", ".", check=False)
        if result.returncode not in (0, 1):
            raise ValueError("无法搜索当前项目的已提交文件。")
        for raw in result.stdout.split(b"\0")[:20]:
            if raw:
                path = os.fsdecode(raw).partition(":")[2]
                if path and not re.search(r"[\x00-\x1f]", path):
                    rows.append(dict(keyword=keyword, path=path))
    return rows


def recent_fixes(cwd):
    if not value(cwd, "rev-parse", "--verify", "HEAD"):
        git(cwd, "rev-parse", "--git-dir")
        return []
    raw = git(cwd, "log", "-300", "--no-merges", "--no-show-signature", "-z",
              "--format=%H%x00%ct%x00%s%x00%b", "--", ".").stdout
    items = raw.decode("utf-8", "replace").split("\0")
    fixes = []
    for sha, timestamp, title, body in zip(items[::4], items[1::4], items[2::4], items[3::4]):
        if not re.search(r"\b(?:fix|bugfix|hotfix)(?:\b|\()|修复|修正", title, re.I):
            continue
        fixes.append(dict(id="git:" + sha, issue=title[:500], ended=int(timestamp) * 1000,
                          summary=body.strip()[:1000]))
    return fixes



def project_capabilities(cwd, head):
    if not re.fullmatch("[0-9a-f]{40}(?:[0-9a-f]{24})?", head) or value(cwd, "--no-replace-objects", "cat-file", "-t", head) != "commit":
        raise ValueError("无法读取项目验证能力对应的提交。")
    files = git(cwd, "--no-replace-objects", "ls-tree", "-r", "-z", "-l", head, "--", ".").stdout
    entries = {}
    for entry in files.split(b"\0"):
        if not entry:
            continue
        meta, raw = entry.split(b"\t", 1)
        mode, kind, sha, size = meta.split()
        name = raw.decode("utf-8", "replace")
        if kind == b"blob" and mode in (b"100644", b"100755") and re.fullmatch(r"[\w./@+-]{1,180}", name):
            entries[name] = (sha.decode(), int(size), mode == b"100755")
    rows, seen = [], set()

    def add(category, label, source, command=""):
        key = (category, label, command)
        if key not in seen and len(rows) < 80:
            rows.append(dict(category=category, label=label, source=source, command=command))
            seen.add(key)

    def content(name):
        sha, size, _ = entries[name]
        if size > 256 * 1024:
            return ""
        return git(cwd, "--no-replace-objects", "cat-file", "blob", sha).stdout.decode("utf-8", "replace")

    if "go.mod" in entries:
        add("test", "Go 短测试", "go.mod", "go test -short ./...")
        add("test", "Go 竞态检测", "go.mod", "go test -race ./...")
        add("static", "Go 静态检查", "go.mod", "go vet ./...")
    if "pytest.ini" in entries:
        add("test", "pytest", "pytest.ini", "python3 -m pytest")
    if "package.json" in entries:
        try:
            scripts = json.loads(content("package.json")).get("scripts", {})
            for name in sorted(scripts):
                if re.fullmatch(r"(?:test|lint|check|typecheck|validate|i18n)(?:[:.-][\w.-]+)*", name):
                    add("test" if name.startswith("test") else "static", name, "package.json", "npm run " + name)
        except (ValueError, AttributeError, TypeError):
            pass
    configs = []
    for name in sorted(entries, key=lambda path: (path.count("/"), path)):
        short = name.rsplit("/", 1)[-1]
        lower = name.lower()
        if name == ".gitlab-ci.yml":
            add("ci", "GitLab CI", name)
        if short.startswith("Jenkinsfile"):
            add("ci", "Jenkins", name)
        if name.startswith(".github/workflows/") and lower.endswith((".yaml", ".yml")):
            add("ci", "GitHub Actions", name)
        if "/migrations/" in "/" + lower and lower.endswith((".sql", ".go", ".py")):
            add("database", "数据库迁移", name)
        if re.search(r"(^|[-_/])(ha|upgrade|failover|cluster|deploy|lab|sds)([-_/.]|$)", lower) and lower.endswith((".sh", ".yaml", ".yml")):
            add("lab", "实机或集群脚本", name)
        if short in ("run-ut.sh", "run-tests.sh", "check-all.sh", "validate.sh", "test.sh", "lint.sh") and entries[name][2]:
            add("test" if "test" in short or "ut." in short else "static", short, name, "./" + name)
        if name in ("go.mod", "AGENTS.md", "Makefile", "GNUmakefile", ".gitlab-ci.yml", "pyproject.toml", "package.json") or short.startswith(("Jenkinsfile", "README", "docker-compose", "compose.")) or name.startswith((".github/workflows/", "docs/")) and lower.endswith((".md", ".yml", ".yaml")):
            configs.append(name)
    for name in configs[:36]:
        data = content(name)
        if name in ("Makefile", "GNUmakefile"):
            for target in re.findall(r"(?m)^([a-zA-Z][\w.-]*)\s*:", data):
                if re.fullmatch(r"(?:test|unittest|unit-test|check|validate|lint|vet|i18n|race|e2e|integration)(?:[-._][\w.-]+)?", target):
                    category = "lab" if target.startswith(("e2e", "integration")) else "test" if "test" in target or "race" in target else "static"
                    add(category, target, name, "make " + target if category != "lab" else "")
        for raw in re.findall(r"(?<![\w./-])(?:go test(?: -(?:race|short|v|count=\d+))* \./[\w./-]+|make (?:unittest|test|validate|check|lint)|npm test|python3 -m pytest)(?![\w./-])", data):
            if len(raw) <= 140 and ".." not in raw.replace("/...", ""):
                add("test" if "test" in raw else "static", raw[5:] if raw.startswith("make ") else raw, name, raw)
        for regex, label in [(r"postgres(?:ql)?|lib/pq|jackc/pgx", "PostgreSQL"), (r"\betcd\b", "etcd"), (r"\bmysql\b", "MySQL"), (r"\bredis\b", "Redis")]:
            if re.search(regex, data, re.I):
                add("database", label, name)
        if re.search(r"多节点|主备切换|故障注入|实机|failover|high availability", data, re.I):
            add("lab", "高可用与故障恢复", name)
    tools = [tool for tool in ("go", "make", "python3", "pytest", "node", "npm", "psql", "etcdctl", "docker", "podman", "glab", "jenkins-cli") if shutil.which(tool)]
    return dict(head=head, items=rows, tools=tools)




def joint_checkout(member, directory):
    cwd = Path(member["project"]["cwd"]).resolve()
    alias = member["alias"]
    if not re.fullmatch("[A-Z][A-Z0-9_]{0,29}", alias):
        raise ValueError("请检查仓库代号。")
    scratch = directory / alias
    scratch.mkdir()
    prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
    fmt = value(cwd, "rev-parse", "--show-object-format")
    if fmt not in ("sha1", "sha256"):
        raise ValueError("无法确认 Git 对象格式。")
    objects = value(cwd, "rev-parse", "--path-format=absolute", "--git-path", "objects")
    if not Path(objects).is_absolute() or "\n" in objects:
        raise ValueError("无法核对 Git 对象目录。")
    git(scratch, "init", "-q", "--object-format=" + fmt)
    (scratch / ".git/objects/info/alternates").write_text(objects + "\n")
    opts = ("--no-replace-objects", "-c", "core.hooksPath=/dev/null")
    revisions = []
    env = dict(os.environ, GIT_AUTHOR_NAME="Maestro", GIT_COMMITTER_NAME="Maestro",
               GIT_AUTHOR_EMAIL="joint@localhost", GIT_COMMITTER_EMAIL="joint@localhost",
               GIT_AUTHOR_DATE="2000-01-01T00:00:00Z", GIT_COMMITTER_DATE="2000-01-01T00:00:00Z")

    def commit(tree, *parents):
        args = [arg for parent in parents for arg in ("-p", parent)]
        return git(scratch, *opts, "commit-tree", tree, *args, "-m", "joint check", env=env).stdout.decode().strip()

    if member.get("source"):
        original = capture_fix(cwd, prefix, member["head"], member["source"], directory / ("capture-" + alias))
        revisions.append(commit(original.tree, member["head"]))
    for reference in member.get("refs") or []:
        sha = reference["head"]
        if value(scratch, *opts, "cat-file", "-t", sha) != "commit":
            raise ValueError(alias + " 缺少待审提交，请先取回 Git 对象。")
        revisions.append(sha)
    head = revisions[0]
    for sha in revisions[1:]:
        merged = git(scratch, *opts, "merge-tree", "--write-tree", head, sha, check=False)
        if merged.returncode:
            raise ValueError(alias + " 联合版本存在冲突、历史缺失或 Git 不支持 merge-tree --write-tree。请核对版本。")
        head = commit(merged.stdout.decode().strip(), head, sha)
    tree = value(scratch, *opts, "rev-parse", head + "^{tree}")
    if not tree or member.get("tree", tree) != tree:
        raise ValueError(alias + " 的组合内容已变化，请重新预览。")
    git(scratch, *opts, "checkout", "-q", "--detach", head)
    target = scratch / prefix
    if not target.is_dir() or target.resolve() != target:
        raise ValueError(alias + " 的组合版本缺少有效项目目录。")
    check_index(scratch)
    return scratch, target, head, tree, checkout_contents(scratch)


def joint_check(plan):
    with tempfile.TemporaryDirectory(prefix="maestro-joint-") as temp:
        directory = Path(temp).resolve()
        snapshots = [joint_checkout(m, directory) for m in plan["members"]]
        result = dict(trees=[s[3] for s in snapshots])
        if not plan["command"]:
            return result
        paths = {"MAESTRO_REPO_" + m["alias"]: str(s[1]) for m, s in zip(plan["members"], snapshots)}
        lock = os.open(str(directory), os.O_RDONLY | os.O_DIRECTORY)
        lab = plan.get("lab") or {}
        fingerprint = hashlib.sha256("\n".join(result["trees"]).encode()).hexdigest()
        try:
            args = (lock, lab.get("name"), lab.get("nodes"), fingerprint, paths)
            try:
                code, output = run_acceptance(snapshots[0][1], plan["command"], *args)
            finally:
                if lab.get("restore"):
                    restore_code, restore_output = run_acceptance(snapshots[0][1], lab["restore"], *args)
                    result.update(restoreCode=restore_code, restoreOutput=restore_output)
        finally:
            os.close(lock)
        if lab and not code:
            versions = [line.strip() for line in output.splitlines() if line.strip().startswith("MAESTRO_OBSERVED_VERSION ")]
            if versions != ["MAESTRO_OBSERVED_VERSION " + fingerprint]:
                code, output = 1, "无法确认实机组合版本。\n" + output
        for member, (scratch, _, head, tree, contents) in zip(plan["members"], snapshots):
            check_index(scratch)
            if (value(scratch, "rev-parse", "HEAD") != head or value(scratch, "write-tree") != tree
                    or checkout_contents(scratch) != contents):
                raise ValueError(member["alias"] + " 的联合版本被命令修改。")
            if member.get("source"):
                cwd = Path(member["project"]["cwd"]).resolve()
                prefix = os.fsdecode(git(cwd, "rev-parse", "--show-prefix").stdout).rstrip("\n")
                capture_fix(cwd, prefix, member["head"], member["source"], directory / ("verify-" + member["alias"]))
        result.update(exitCode=code, output=output)
        return result



def main():
    request = json.load(sys.stdin)
    if request["mode"] in ("releaseCommit", "releasePreview"):
        print(json.dumps(release_commit(request, Path.cwd().resolve())))
        return
    if request["mode"] == "preventionScan":
        print(json.dumps(prevention_scan(request, Path.cwd().resolve())))
        return
    if request["mode"] == "fixDeliveryVerify":
        print(json.dumps(verify_delivery(request, Path.cwd().resolve())))
        return
    if request["mode"] in ("fixBatchCheck", "fixBatchDeliver"):
        print(json.dumps(check_batch(request, Path.cwd().resolve())))
        return
    if request["mode"] == "jointCheck":
        print(json.dumps(joint_check(request["joint"])))
        return
    if request["mode"] == "projectCapabilities":
        print(json.dumps(project_capabilities(Path.cwd(), request["tree"]["head"])))
        return
    if request["mode"] == "fixBatchBase":
        cwd = Path.cwd()
        print(json.dumps(dict(head=value(cwd, "rev-parse", "--verify", "HEAD"),
                              branch=value(cwd, "symbolic-ref", "-q", "HEAD"))))
        return
    if request["mode"] == "causeCommits":
        print(json.dumps(recent_fixes(Path.cwd())))
        return
    if request["mode"] == "replayCommits":
        raw = git(Path.cwd(), "log", "-100", "--no-show-signature", "-z", "--format=%H%x00%s", "--", ".").stdout
        items = raw.decode("utf-8", "replace").split("\0")
        print(json.dumps([dict(hash=sha, subject=subject[:250]) for sha, subject in zip(items[::2], items[1::2])]))
        return
    if request["mode"] == "replayResolve":
        print(json.dumps(resolve_replay(Path.cwd().resolve(), request["tree"]["replay"])))
        return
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
