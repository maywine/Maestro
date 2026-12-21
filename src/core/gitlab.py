import json
import os
import re
import subprocess
import sys
from urllib.parse import quote, urlencode, urlsplit


def git(*args):
    result = subprocess.run(["git", *args], capture_output=True, timeout=8)
    return result.stdout.decode().strip() if result.returncode == 0 else ""


def remote(name):
    raw = git("remote", "get-url", name)
    scp = re.fullmatch(r"(?:[^@/]+@)?([\w.-]+):([^/].+)", raw)
    if scp:
        host, path = scp.groups()
    else:
        url = urlsplit(raw)
        if url.scheme not in ("ssh", "https", "http") or not url.hostname:
            return None
        host = url.hostname
        if url.port and url.scheme != "ssh":
            host += ":" + str(url.port)
        path = url.path.strip("/")
    path = re.sub(r"\.git$", "", path)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]+)?", host):
        return None
    if not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)+", path) or any(part in (".", "..") for part in path.split("/")):
        return None
    return host.lower(), path


def api(host, endpoint, pages=False):
    args = ["glab", "api"]
    if ":" not in host:
        args.extend(["--hostname", host])
    args.extend(["--method", "GET"])
    if pages:
        args.append("--paginate")
    env = dict(os.environ, GLAB_CHECK_UPDATE="false", GLAB_NO_PROMPT="true", GLAB_PAGER="cat")
    configured = env.get("GITLAB_HOST", "gitlab.com").split("://")[-1].rstrip("/").lower()
    if configured != host:
        for key in ("GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GITLAB_API_HOST"):
            env.pop(key, None)
    if ":" in host:
        env["GITLAB_HOST"] = host
    for key in ("JENKINS_AUTH", "GITLAB_REPO", "GLAB_DEBUG", "DEBUG"):
        env.pop(key, None)
    try:
        result = subprocess.run([*args, endpoint], capture_output=True, timeout=20, env=env)
    except FileNotFoundError:
        raise ValueError("请在开发机上安装 glab，并用 glab auth login 登录。")
    if result.returncode:
        if re.search(rb"\b(401|403)\b|auth login|unauthorized", result.stderr, re.I):
            raise ValueError("GitLab 拒绝访问，请检查 glab 登录状态和项目权限。")
        raise ValueError("GitLab 请求失败，请检查项目、合并请求编号和 glab 登录状态。")
    try:
        if not pages:
            data = json.loads(result.stdout)
            if not isinstance(data, dict):
                raise ValueError
            return data
        text = result.stdout.decode().strip()
        decoder = json.JSONDecoder()
        rows = []
        cursor = 0
        while True:
            page, cursor = decoder.raw_decode(text, cursor)
            if not isinstance(page, list) or not all(isinstance(row, dict) for row in page):
                raise ValueError
            rows.extend(page)
            while cursor < len(text) and text[cursor].isspace():
                cursor += 1
            if cursor == len(text):
                return rows
    except ValueError:
        raise ValueError("GitLab 响应不完整，请检查 glab 版本和连接。")


def web_url(raw):
    if not raw or not isinstance(raw, str) or re.search(r"[\s\\]", raw):
        return ""
    url = urlsplit(raw)
    if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password:
        return ""
    return raw


def locate(reference):
    branch = git("symbolic-ref", "-q", "--short", "HEAD")
    tracking = git("config", "--get", "branch." + branch + ".remote") if branch else ""
    names = list(dict.fromkeys([n for n in (tracking, "origin", "upstream") if n and not n.startswith("-")]))
    repos = list(dict.fromkeys(filter(None, (remote(name) for name in names))))
    if not repos:
        raise ValueError("当前仓库没有可识别的 GitLab 远程地址。请检查 origin 或 upstream。")
    host, source = repos[0]
    if reference:
        if re.fullmatch(r"!?[1-9][0-9]{0,9}", reference):
            return host, source, int(reference.lstrip("!"))
        url = urlsplit(web_url(reference))
        match = re.fullmatch(r"/(.+)/-/merge_requests/([1-9][0-9]{0,9})(?:/(?:diffs|commits|pipelines)?)?", url.path)
        if not match or (url.netloc.lower(), match.group(1)) not in repos:
            raise ValueError("请填写本仓库的 GitLab MR 链接或编号。跨仓库 MR 需要配置目标仓库的远程地址。")
        return url.netloc.lower(), match.group(1), int(match.group(2))
    if not branch:
        raise ValueError("当前工作树没有检出分支。请填写 MR 链接或编号。")
    project_id = api(host, "projects/" + quote(source, safe=""))["id"]
    query = urlencode(dict(state="opened", scope="all", source_branch=branch, per_page=100))
    candidates = set()
    for target_host, path in repos:
        if target_host != host:
            continue
        items = api(host, "projects/" + quote(path, safe="") + "/merge_requests?" + query, True)
        for item in items:
            if item["source_project_id"] == project_id and item["source_branch"] == branch:
                candidates.add((host, path, int(item["iid"])))
    if len(candidates) > 1:
        raise ValueError("此分支关联多个合并请求，请填写目标 MR 链接或编号。")
    return next(iter(candidates), None)


def version(item, host, path, number):
    refs = item.get("diff_refs") or {}
    head, base = refs.get("head_sha"), refs.get("base_sha")
    if not all(re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha or "") for sha in (head, base)) or item.get("sha") != head:
        raise ValueError("GitLab 尚未生成一致的差异版本，请稍后刷新。")
    url = web_url(item["web_url"])
    parsed = urlsplit(url)
    if (number != item["iid"] or parsed.netloc.lower() != host or
            parsed.path != "/" + path + "/-/merge_requests/" + str(number) or parsed.query or parsed.fragment):
        raise ValueError("GitLab 返回的合并请求与所选项目不一致。")
    return dict(url=url, base=base, head=head)


def discussions(rows, head):
    result = []
    for row in rows:
        notes = [n for n in row["notes"] if not n.get("system")]
        unresolved = [n for n in notes if n.get("resolvable") and n.get("resolved") is False]
        if not unresolved:
            continue
        first = unresolved[0]
        position = first.get("position") or {}
        body = "\n".join("@" + (note.get("author") or {}).get("username", "?") + "  " + note["body"]
                         for note in notes)
        result.append(dict(id=str(row["id"]), note=first["id"],
                           path=position.get("new_path") or position.get("old_path") or "",
                           line=position.get("new_line") or position.get("old_line"),
                           previous=bool(position.get("head_sha") and position["head_sha"] != head),
                           text=body if len(body) <= 4000 else body[:3950] + "\n…请打开原讨论查看全文。"))
    return result


def check_state(value):
    return {"FAILED": "FAILURE", "RUNNING": "IN_PROGRESS", "CANCELED": "CANCELLED",
            "CREATED": "QUEUED", "MANUAL": "ACTION_REQUIRED"}.get(value.upper(), value.upper())


def load(request):
    expected = request.get("expected")
    found = locate(expected["url"] if expected else request.get("reference", "").strip())
    if not found:
        return None
    host, path, number = found
    project = "projects/" + quote(path, safe="")
    endpoint = project + "/merge_requests/" + str(number)
    mr = api(host, endpoint)
    identity = version(mr, host, path, number)
    if expected:
        if identity != expected or mr["state"] != "opened":
            raise ValueError("MR 已关闭、合并或提交已改变。请刷新后核对最新版本。")
        return identity
    head = identity["head"]
    warnings = []
    checks = []
    pipeline = mr.get("head_pipeline") or mr.get("pipeline")
    if pipeline:
        if pipeline.get("sha") == head:
            checks.append(dict(name="GitLab 流水线 #" + str(pipeline["id"]),
                               state=check_state(pipeline["status"]), url=web_url(pipeline.get("web_url"))))
        else:
            warnings.append("GitLab 流水线提交与待审提交不同，未计入当前检查。")
    source_id = mr.get("source_project_id")
    if source_id:
        try:
            statuses = api(host, "projects/" + str(int(source_id)) + "/repository/commits/" + head + "/statuses?per_page=100", True)
            for status in statuses:
                if status.get("sha") != head:
                    continue
                checks.append(dict(name=status["name"], state=check_state(status["status"]),
                                   url=web_url(status.get("target_url")), optional=bool(status.get("allow_failure"))))
        except ValueError as error:
            warnings.append("无法读取提交检查。" + str(error))
    else:
        warnings.append("源项目不可用，无法读取提交检查。")
    threads = None
    try:
        threads = discussions(api(host, endpoint + "/discussions?per_page=100", True), head)
    except ValueError as error:
        warnings.append("无法读取讨论。" + str(error))
    paths = []
    try:
        for diff in api(host, endpoint + "/diffs?per_page=100", True):
            paths.append(diff.get("new_path") or diff["old_path"])
    except ValueError as error:
        warnings.append("无法读取改动文件。" + str(error))
    count = str(mr.get("changes_count") or len(paths))
    if not count.isdigit() or int(count) != len(paths):
        warnings.append("GitLab 返回的文件列表可能不完整，审阅时请核对本地差异。")
    latest = api(host, endpoint)
    if version(latest, host, path, number) != identity:
        raise ValueError("读取期间 MR 提交已改变，请刷新。")
    return dict(**identity, provider="gitlab", number=number, title=mr["title"],
                source=mr["source_branch"], target=mr["target_branch"],
                state={"opened": "OPEN", "merged": "MERGED", "closed": "CLOSED"}.get(latest["state"], latest["state"]),
                paths=paths, changedFiles=count, checks=checks, warnings=warnings, threads=threads,
                localHead=git("rev-parse", "--verify", "HEAD"))


try:
    payload = json.load(sys.stdin)
    os.chdir(payload["cwd"])
    print(json.dumps(load(payload), ensure_ascii=False))
except subprocess.TimeoutExpired:
    sys.exit("读取 GitLab 超时，请检查连接。")
except (KeyError, TypeError, AttributeError):
    sys.exit("GitLab 返回的数据不完整，请刷新。")
except OSError:
    sys.exit("无法访问开发机上的仓库或命令。")
except ValueError as error:
    sys.exit(str(error))
