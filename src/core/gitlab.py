import hashlib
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


def api(host, endpoint, pages=False, method="GET", body=None):
    args = ["glab", "api"]
    if ":" not in host:
        args.extend(["--hostname", host])
    args.extend(["--method", method])
    if body is not None:
        args.extend(["--header", "Content-Type: application/json", "--input", "-"])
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
        result = subprocess.run([*args, endpoint], capture_output=True, timeout=20, env=env,
                                input=json.dumps(body).encode() if body is not None else None)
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


def discussion_text(notes):
    body = "\n".join("@" + (note.get("author") or {}).get("username", "?") + "  " + note["body"]
                     for note in notes if not note.get("system"))
    return body if len(body) <= 4000 else body[:3950] + "\n…请打开原讨论查看全文。"


def discussions(rows, head):
    result = []
    for row in rows:
        notes = [n for n in row["notes"] if not n.get("system")]
        unresolved = [n for n in notes if n.get("resolvable") and n.get("resolved") is False]
        if not unresolved:
            continue
        first = unresolved[0]
        position = first.get("position") or {}
        result.append(dict(id=str(row["id"]), note=first["id"], last=row["notes"][-1]["id"],
                           path=position.get("new_path") or position.get("old_path") or "",
                           line=position.get("new_line") or position.get("old_line"),
                           previous=bool(position.get("head_sha") and position["head_sha"] != head),
                           text=discussion_text(notes)))
    return result


def check_state(value):
    return {"FAILED": "FAILURE", "RUNNING": "IN_PROGRESS", "CANCELED": "CANCELLED",
            "CREATED": "QUEUED", "MANUAL": "ACTION_REQUIRED"}.get(value.upper(), value.upper())


def target_project_id(mr):
    return mr.get("target_project_id") or mr.get("project_id")


def check_scope(mr):
    pipeline = mr.get("head_pipeline") or mr.get("pipeline") or {}
    return (mr.get("source_project_id"), target_project_id(mr), mr["source_branch"], mr["target_branch"],
            *(pipeline.get(key) for key in ("id", "project_id", "sha", "ref", "tag", "status")))


def commit_checks(host, mr, head, warnings):
    checks = []
    source_id = mr.get("source_project_id")
    project_id = source_id
    branch = mr["source_branch"]
    query = dict(per_page=100, ref=branch)
    pipeline = mr.get("head_pipeline") or mr.get("pipeline")
    if pipeline:
        ref = pipeline.get("ref") or branch
        pipeline_id = pipeline.get("id")
        if pipeline.get("sha") != head:
            warnings.append("GitLab 流水线提交与待审提交不同，未计入当前检查。")
        elif (ref not in (branch, "refs/heads/" + branch, "refs/merge-requests/" + str(mr["iid"]) + "/head")
              or pipeline.get("tag") or type(pipeline_id) is not int or pipeline_id <= 0):
            warnings.append("无法确认当前 MR 的流水线或分支，请核对。")
            return checks
        else:
            project_id = pipeline.get("project_id", source_id)
            if (type(project_id) is not int or project_id <= 0
                    or project_id not in (source_id, target_project_id(mr))):
                warnings.append("流水线所属项目与 MR 源项目或目标项目不符，请核对。")
                return checks
            query.update(ref=ref, pipeline_id=pipeline_id)
            checks.append(dict(name="GitLab 流水线 #" + str(pipeline_id),
                               state=check_state(pipeline["status"]), url=web_url(pipeline.get("web_url"))))
    if not project_id:
        warnings.append("源项目不可用，无法读取提交检查。")
        return checks
    try:
        endpoint = "projects/" + str(int(project_id)) + "/repository/commits/" + head + "/statuses?"
        for status in api(host, endpoint + urlencode(query), True):
            if status.get("sha") != head or status.get("ref") not in (branch, query["ref"]):
                continue
            if status.get("project_id", project_id) != project_id:
                continue
            if "pipeline_id" in query:
                if "pipeline_id" in status and status["pipeline_id"] != query["pipeline_id"]:
                    continue
                nested = status.get("pipeline") or {}
                if (nested.get("id", query["pipeline_id"]) != query["pipeline_id"]
                        or nested.get("project_id", project_id) != project_id):
                    continue
            checks.append(dict(name=status["name"], state=check_state(status["status"]),
                               url=web_url(status.get("target_url")), optional=bool(status.get("allow_failure"))))
    except ValueError as error:
        warnings.append("无法读取提交检查。" + str(error))
    return checks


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
    checks = commit_checks(host, mr, head, warnings)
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
    if check_scope(latest) != check_scope(mr):
        raise ValueError("读取期间 MR 分支或流水线已改变，请刷新。")
    return dict(**identity, provider="gitlab", number=number, title=mr["title"],
                source=mr["source_branch"], target=mr["target_branch"],
                state={"opened": "OPEN", "merged": "MERGED", "closed": "CLOSED"}.get(latest["state"], latest["state"]),
                paths=paths, changedFiles=count, checks=checks, warnings=warnings, threads=threads,
                localHead=git("rev-parse", "--verify", "HEAD"))


def origin_identity():
    repo = remote("origin")
    raw = git("remote", "get-url", "--push", "--all", "origin")
    if not repo or not raw or "\n" in raw or raw != git("remote", "get-url", "origin"):
        return "", ""
    return "/".join(repo), hashlib.sha256(raw.encode()).hexdigest()


def validate_mr(host, path, number, branch, target, sha):
    project = "projects/" + quote(path, safe="")
    row = api(host, project + "/merge_requests/" + str(number))
    identity = version(row, host, path, number)
    if (row["state"] != "opened" or row["source_branch"] != branch or row["target_branch"] != target
            or row["source_project_id"] != api(host, project)["id"] or identity["head"] != sha):
        raise ValueError("MR 已关闭、换版或分支变化，停止自动操作。")
    return identity


def reply_author_id(note):
    author = note.get("author")
    ident = author.get("id") if isinstance(author, dict) else None
    return ident if type(ident) is int and ident > 0 else 0


def verify_discussion(host, endpoint, expected):
    ident = expected["id"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", ident):
        raise ValueError("讨论编号无效。")
    discussion = endpoint + "/discussions/" + ident
    current = api(host, discussion)
    notes = current["notes"]
    if expected.get("replyId"):
        if not notes or notes[-1]["id"] != expected["replyId"]:
            raise ValueError("讨论有新回复或原回复已变化，未关闭。")
        reply = notes[-1]
        if (not expected.get("replyBody") or reply.get("body") != expected["replyBody"]
                or not expected.get("replyAuthorId") or reply_author_id(reply) != expected["replyAuthorId"]):
            raise ValueError("原回复正文或作者已变化，或缺少核对记录，未关闭讨论。")
        notes = notes[:-1]
    if (current.get("id") != ident or not notes or notes[-1]["id"] != expected["last"]
            or discussion_text(notes) != expected["text"]):
        raise ValueError("讨论有新回复或内容已变化，已停止自动处理。")
    original = next((n for n in notes if n["id"] == expected.get("note") and n.get("resolvable") and not n.get("system")), None)
    if not original:
        raise ValueError("无法确认原始评论，请重新核对讨论。")
    position = original.get("position") or {}
    if ((position.get("new_path") or position.get("old_path") or "") != expected.get("path", "")
            or (position.get("new_line") or position.get("old_line")) != expected.get("line")):
        raise ValueError("原始评论位置已变化，请重新核对讨论。")
    if original.get("resolved") is False:
        return discussion, False
    if expected.get("replyId") and all(n.get("resolved") is True for n in notes if n.get("resolvable") and not n.get("system")):
        return discussion, True
    raise ValueError("讨论已解决或状态不明，请核对。")


def check_target(target, base):
    ref = "refs/heads/" + target
    result = subprocess.run(["git", "ls-remote", "--exit-code", "--heads", "origin", ref],
                            capture_output=True, timeout=25)
    heads = [line.split(b"\t")[0].decode() for line in result.stdout.splitlines() if line.endswith(b"\t" + ref.encode())]
    if result.returncode or len(heads) != 1 or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", heads[0]):
        raise ValueError("无法确认远端目标分支存在，请检查分支名称和连接。")
    if base is not None:
        if (not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", base)
                or subprocess.run(["git", "--no-replace-objects", "merge-base", "--is-ancestor", base, heads[0]],
                                  capture_output=True, timeout=25).returncode):
            raise ValueError("无法确认修复基准属于远端目标分支的历史。请取回最新目标分支并核对本地提交。")



def metadata_fields(host, project, spec):
    settings = spec.get("metadata") or {}
    fields = {}

    def items(key):
        return list(dict.fromkeys(v.strip() for v in settings.get(key, "").split(",") if v.strip()))

    def one(rows, message):
        if len(rows) != 1 or type(rows[0].get("id")) is not int or rows[0]["id"] <= 0:
            raise ValueError(message)
        return rows[0]["id"]

    for key, field in (("reviewers", "reviewer_ids"), ("assignees", "assignee_ids")):
        ids = []
        for name in items(key):
            if name in ("@me", "我"):
                rows = [api(host, "user")]
            else:
                username = name.lstrip("@")
                if not re.fullmatch(r"[a-zA-Z0-9_.-]+", username):
                    raise ValueError("请使用 GitLab 用户名或 @me。")
                users = api(host, "users?" + urlencode(dict(username=username)), True)
                rows = [u for u in users if u.get("username", "").lower() == username.lower()]
            ids.append(one([u for u in rows if u.get("state", "active") == "active"], "无法唯一确认 GitLab 用户 " + name))
        if ids:
            fields[field] = sorted(set(ids))
    milestone = settings.get("milestone", "").strip()
    if milestone:
        args = urlencode(dict(state="active", search=milestone, include_ancestors="true", per_page=100))
        rows = api(host, project + "/milestones?" + args, True)
        fields["milestone_id"] = one([r for r in rows if r.get("title") == milestone and r.get("state") == "active"],
                                     "未找到唯一的开放里程碑 " + milestone)
    labels = items("labels")
    for name in labels:
        args = urlencode(dict(search=name, include_ancestor_groups="true", per_page=100))
        rows = api(host, project + "/labels?" + args, True)
        if not any(r.get("name") == name for r in rows):
            raise ValueError("找不到已有标签 " + name)
    if labels:
        fields["labels"] = ",".join(labels)
    for name in ("description", "title"):
        if settings.get(name):
            fields[name] = settings[name]
    if settings.get("removeSource"):
        fields["remove_source_branch"] = True
    if settings.get("squash"):
        fields["squash"] = True
    return fields


def metadata_matches(row, fields):
    for key, expected in fields.items():
        if key in ("reviewer_ids", "assignee_ids"):
            users = row.get("reviewers" if key == "reviewer_ids" else "assignees") or []
            if not set(expected).issubset({u["id"] for u in users}):
                return False
        elif key == "labels":
            if not set(expected.split(",")).issubset(row.get("labels") or []):
                return False
        elif key == "milestone_id":
            if (row.get("milestone") or {}).get("id") != expected:
                return False
        elif key == "remove_source_branch":
            if not (row.get("should_remove_source_branch") or row.get("force_remove_source_branch")):
                return False
        elif row.get(key) != expected:
            return False
    return True


def apply_metadata(host, endpoint, branch, target, sha, fields, allow_update):
    def read():
        row = api(host, endpoint)
        if (row.get("state") != "opened" or row.get("sha") != sha or row.get("source_branch") != branch
                or row.get("target_branch") != target):
            raise ValueError("MR 版本或分支与本次发布不符，停止修改属性。")
        return row

    row = read()
    if metadata_matches(row, fields):
        return
    if allow_update:
        updates = fields.copy()
        if "labels" in updates:
            updates["add_labels"] = updates.pop("labels")
        for key, people in (("reviewer_ids", "reviewers"), ("assignee_ids", "assignees")):
            if key in updates:
                updates[key] = sorted(set(updates[key]) | {u["id"] for u in row.get(people) or []})
        api(host, endpoint, method="PUT", body=updates)
        if metadata_matches(read(), fields):
            return
    raise ValueError("GitLab MR 属性与授权不一致，请检查审核人、负责人、里程碑和标签。")



def release(payload):
    action, spec = payload["action"], payload["ship"]
    repo, key = origin_identity()
    previous = spec.get("mr") or {}
    url = previous.get("url")
    if action == "releaseOrigin":
        info = dict(repo=repo, remoteKey=key, target=spec["target"], branch=spec["branch"])
        if url and repo:
            local_only = dict(info, repo="", remoteKey="", pushDisabledReason="跨仓库 MR 不支持自动推送。仅可在本地提交。")
            parsed = urlsplit(web_url(url))
            if parsed.netloc.lower() + parsed.path.partition("/-/merge_requests/")[0] != repo:
                return local_only
            host, path, number = locate(url)
            project = "projects/" + quote(path, safe="")
            row = api(host, project + "/merge_requests/" + str(number))
            identity = version(row, host, path, number)
            target_id = target_project_id(row) or api(host, project)["id"]
            if not row.get("source_project_id") or row["source_project_id"] != target_id:
                return local_only
            if identity["head"] != spec["base"] or row["state"] != "opened":
                raise ValueError("来源 MR 版本已变更，请重新核对。")
            info.update(branch=row["source_branch"], target=row["target_branch"])
        return info
    if not repo or repo != spec["repo"] or key != spec["remoteKey"]:
        raise ValueError("origin 地址已变化或推送地址不唯一，请停止并核对。")
    host, path = repo.split("/", 1)
    project = "projects/" + quote(path, safe="")
    branch, target, sha = spec["branch"], spec["target"], spec.get("commit")
    for ref in (branch, target):
        if not ref or ref.startswith("-") or subprocess.run(["git", "check-ref-format", "refs/heads/" + ref]).returncode:
            raise ValueError("分支名无效。")
    if branch == target:
        raise ValueError("不能直接推送目标分支。")
    number = 0
    if url:
        mr_host, mr_path, number = locate(url)
        if (mr_host, mr_path) != (host, path):
            raise ValueError("自动发布仅支持 origin 同仓库 MR。")
    endpoint = project + "/merge_requests/" + str(number)
    if action in ("releaseTarget", "releasePush"):
        check_target(target, None if number else spec.get("base") or "")
    if action in ("releaseTarget", "releasePush"):
        fields = {} if spec.get("metadataApplied") else metadata_fields(host, project, spec)
        digest = hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest() if fields else ""
        if action == "releaseTarget":
            return dict(metadataKey=digest)
        if not spec.get("metadataApplied") and digest != spec.get("metadataKey", ""):
            raise ValueError("GitLab 属性解析结果已改变，请重新核对。")
    if action == "releasePush":
        project_info = api(host, project)
        if git("rev-parse", "--verify", "refs/heads/" + spec["local"]) != sha:
            raise ValueError("本地发布分支已改变，请人工检查。")
        if branch == project_info.get("default_branch"):
            raise ValueError("不能推送默认分支。")
        ref = "refs/heads/" + branch
        remote_ref = subprocess.run(["git", "ls-remote", "--heads", "origin", ref], capture_output=True, timeout=25)
        if remote_ref.returncode:
            raise ValueError("无法核对远程分支。")
        prior = remote_ref.stdout.split()[0].decode() if remote_ref.stdout else ""
        if number:
            identity = validate_mr(host, path, number, branch, target, prior)
            if prior != sha and (prior != spec["base"] or identity != previous):
                raise ValueError("远端 MR 已更新，请重新核对。")
        elif prior and prior != sha:
            raise ValueError("远端已有同名分支，请检查。")
        for note in spec.get("pending") or []:
            verify_discussion(host, endpoint, note)
        if prior != sha:
            if value_parent(sha) != spec["base"] or origin_identity() != (repo, key):
                raise ValueError("提交基准或仓库地址已改变。")
            lease = "--force-with-lease=" + ref + ":" + prior
            pushed = subprocess.run(["git", "-c", "push.pushOption=", "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                                     lease, "origin", sha + ":" + ref], capture_output=True, timeout=60)
            flag = b" " if number else b"*"
            if pushed.returncode or not any(line.startswith(flag + b"\t") for line in pushed.stdout.splitlines()):
                raise ValueError("推送未确认，请先核对远程分支。")
        if not number:
            query = urlencode(dict(state="opened", scope="all", source_branch=branch, per_page=100))
            existing = [row for row in api(host, project + "/merge_requests?" + query, True)
                        if row["source_project_id"] == project_info["id"] and row["source_branch"] == branch]
            if len(existing) > 1:
                raise ValueError("存在多个同源 MR，请核对。")
            row = existing[0] if existing else api(host, project + "/merge_requests", method="POST",
                       body={**dict(source_branch=branch, target_branch=target, title=spec["title"]), **fields})
            if row["target_branch"] != target or row["source_branch"] != branch or row["state"] != "opened":
                raise ValueError("MR 分支信息有误，请人工检查。")
            url = web_url(row["web_url"])
            if not url or locate(url)[:2] != (host, path):
                raise ValueError("MR 链接无法确认。")
        if fields:
            metadata_endpoint = project + "/merge_requests/" + str(locate(url)[2])
            apply_metadata(host, metadata_endpoint, branch, target, sha, fields, bool(number))
        return dict(url=url)
    identity = validate_mr(host, path, number, branch, target, sha)
    if action == "releaseValidate":
        return identity
    if action == "releaseReply":
        if not spec.get("reply") or not spec.get("pending"):
            raise ValueError("没有已授权的待回复讨论。")
        note = spec["pending"][0]
        reply_id = note.get("replyId")
        if reply_id and not spec["resolve"]:
            raise ValueError("未授权关闭讨论。")
        discussion, resolved = verify_discussion(host, endpoint, note)
        if resolved:
            return dict(replyId=reply_id, resolved=True)
        validate_mr(host, path, number, branch, target, sha)
        if reply_id:
            api(host, discussion, method="PUT", body=dict(resolved=True))
            return dict(replyId=reply_id, resolved=True)
        body = "已提交修复 " + sha + "，本地验收和独立审阅已通过，请复核。"
        posted = api(host, discussion + "/notes", method="POST", body=dict(body=body))
        return dict(replyId=posted["id"], replyBody=body if posted.get("body") == body else "",
                    replyAuthorId=reply_author_id(posted))
    info = load(dict(reference=url))
    if info["head"] != sha or info["state"] != "OPEN" or info["target"] != target or info["source"] != branch:
        raise ValueError("读取时 MR 发生变化。")
    for status in info["checks"]:
        if status["state"] == "FAILURE" and status["name"].startswith("GitLab 流水线 #"):
            pipeline = status["name"].split("#")[-1]
            if pipeline.isdigit():
                try:
                    jobs = api(host, project + "/pipelines/" + pipeline + "/jobs?scope[]=failed&per_page=100", True)
                    failures = [str(j["name"]) + " (" + str(j.get("failure_reason", "")) + ")" for j in jobs
                                if (j.get("commit") or {}).get("id") == sha and not j.get("allow_failure")]
                    if failures:
                        status["name"] += " · " + ", ".join(failures)[:800]
                except (ValueError, KeyError):
                    pass
        link = urlsplit(status["url"])
        if link.query or link.fragment:
            status["url"] = link._replace(query="", fragment="").geturl()
    return dict(mr=identity, checks=info["checks"], threads=info["threads"], warnings=info["warnings"])


def value_parent(sha):
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha):
        raise ValueError("提交号无效。")
    return git("--no-replace-objects", "show", "-s", "--format=%P", sha)


try:
    payload = json.load(sys.stdin)
    os.chdir(payload["cwd"])
    print(json.dumps(release(payload) if payload.get("action") else load(payload), ensure_ascii=False))
except subprocess.TimeoutExpired:
    sys.exit("读取 GitLab 超时，请检查连接。")
except (KeyError, TypeError, AttributeError):
    sys.exit("GitLab 返回的数据不完整，请刷新。")
except OSError:
    sys.exit("无法访问开发机上的仓库或命令。")
except ValueError as error:
    sys.exit(str(error))
