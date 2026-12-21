import base64
import json
import os
import re
import stat
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class LocalController(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Jenkins 请求发生重定向，请检查控制器地址和登录配置。")


def settings():
    url = os.environ.get("JENKINS_URL", "")
    auth = os.environ.get("JENKINS_AUTH", "")
    config = Path.home() / ".config/maestro/jenkins.json"
    if not url and config.exists():
        info = config.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("请确认 jenkins.json 归当前用户所有，且文件权限为 600。")
        data = json.loads(config.read_text())
        url, auth = data.get("url", ""), data.get("auth", "")
    if not url:
        raise ValueError("请在开发机上配置 JENKINS_URL 或 ~/.config/maestro/jenkins.json。")
    controller = urlsplit(url)
    if controller.scheme not in ("http", "https") or not controller.hostname or controller.username is not None or controller.query or controller.fragment:
        raise ValueError("请检查 Jenkins 控制器地址。")
    if auth and (controller.scheme != "https" or ":" not in auth):
        raise ValueError("使用 Jenkins 凭据时请配置 HTTPS 地址和用户令牌。")
    return controller, auth


def build_url(controller, value):
    url = urlsplit(value)
    prefix = controller.path.rstrip("/") + "/"
    if (url.scheme != controller.scheme or url.netloc.lower() != controller.netloc.lower()
            or not url.path.startswith(prefix) or url.query or url.fragment):
        raise ValueError("请使用已配置的 Jenkins 控制器上的构建链接。")
    match = re.fullmatch(r"((?:job/[^/]+/)+)([1-9][0-9]*)(?:/(?:console(?:Full)?/?)?)?", url.path[len(prefix):])
    if not match:
        raise ValueError("请填写包含具体构建号的 Jenkins 链接。")
    for name in match.group(1).split("/")[1::2]:
        for _ in range(4):
            if re.search(r"[\\?#\x00-\x1f]", name) or any(part in ("", ".", "..") for part in name.split("/")):
                raise ValueError("Jenkins 任务路径无效。")
            name = unquote(name)
    return controller.geturl().rstrip("/") + "/" + match.group(1) + match.group(2) + "/", int(match.group(2))


def revisions(data):
    values = set()
    for action in data.get("actions", []):
        if not action:
            continue
        values.add((action.get("lastBuiltRevision") or {}).get("SHA1"))
        for item in action.get("parameters") or []:
            if item.get("name") in ("GIT_COMMIT", "gitlabMergeRequestLastCommit", "gitlabAfter", "ghprbActualCommit", "sha1"):
                values.add(item.get("value"))
    return sorted({sha.lower() for sha in values if isinstance(sha, str) and re.fullmatch(r"[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?", sha)})


def read_build(value):
    controller, auth = settings()
    url, number = build_url(controller, value)
    query = urlencode(dict(tree="number,building,result,duration,actions[lastBuiltRevision[SHA1],parameters[name,value]]"))
    request = Request(url + "api/json?" + query, headers={"Accept": "application/json"})
    if auth:
        request.add_unredirected_header("Authorization", "Basic " + base64.b64encode(auth.encode()).decode())
    opener = build_opener(ProxyHandler({}), LocalController())
    with opener.open(request, timeout=12) as response:
        data = json.loads(response.read(2 * 1024 * 1024))
    if data.get("number") != number or not isinstance(data.get("building"), bool):
        raise ValueError("Jenkins 返回的构建与请求不一致。")
    result = data.get("result")
    if result not in ("SUCCESS", "FAILURE", "UNSTABLE", "ABORTED", "NOT_BUILT", None):
        result = "UNKNOWN"
    return dict(url=url, number=number, state="IN_PROGRESS" if data["building"] else result or "UNKNOWN",
                duration=data.get("duration"), revisions=revisions(data))


def monitor(payload):
    controller, auth = settings()
    url = payload["job"].rstrip("/") + "/"
    build_url(controller, url + "1/")
    if payload.get("checkOnly"):
        return {}
    sha = payload["commit"]
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha):
        raise ValueError("缺少待核对提交。")
    trigger = payload["trigger"]
    request = Request(url + ("buildWithParameters" if trigger else "api/json?" + urlencode(dict(
        tree="builds[number,building,result,actions[lastBuiltRevision[SHA1],parameters[name,value]]]{0,30}"))),
        data=urlencode(dict(GIT_COMMIT=sha)).encode() if trigger else None)
    if auth:
        request.add_unredirected_header("Authorization", "Basic " + base64.b64encode(auth.encode()).decode())
    with build_opener(ProxyHandler({}), LocalController()).open(request, timeout=15) as response:
        if trigger:
            if response.status not in (200,201,202):
                raise ValueError("构建触发未确认。")
            return {}
        data = json.loads(response.read(2 * 1024 * 1024))
    for item in data["builds"]:
        if revisions(item) == [sha]:
            build = read_build(url + str(item["number"]))
            if build["revisions"] == [sha]:
                return build
    return dict(state="QUEUED", url=url)


try:
    payload = json.load(sys.stdin)
    print(json.dumps(monitor(payload) if "job" in payload else read_build(payload["url"])))
except HTTPError as error:
    sys.exit("Jenkins 拒绝访问，请检查登录配置和权限。" if error.code in (401, 403) else "读取 Jenkins 构建失败，HTTP " + str(error.code))
except (URLError, OSError):
    sys.exit("无法连接 Jenkins 或读取配置，请检查开发机网络和证书。")
except (json.JSONDecodeError, KeyError, TypeError, AttributeError, UnicodeError):
    sys.exit("Jenkins 配置或构建响应无效。")
except ValueError as error:
    sys.exit(str(error))
