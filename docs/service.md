# 部署和恢复

Mac 本机项目使用客户端自带的服务，以当前用户身份运行。服务的 SQLite 数据库位于 Electron 用户数据目录下的 `local-service/sessions.db`，桌面缓存位于同一用户数据目录下的 `maestro.sqlite`。Agent 使用所选项目目录，并沿用当前用户的登录状态和原生会话历史。

使用默认的 `codex` 时，Mac 本机服务优先连接已运行的 Codex 守护进程。可在终端运行 `codex app-server daemon version` 查看状态。常用 CLI 路径中找不到 `codex` 时，Maestro 还会查找 `$CODEX_HOME/packages/app-server-daemon/current/bin/codex`。`CODEX_HOME` 默认为 `~/.codex`。

守护进程未运行或连接初始化失败时，Maestro 改用独立的 `codex app-server`。已发送的请求不会因断线而自动重发。Maestro 只关闭自己的连接。守护进程使用启动时的环境变量。如果指定了其他 CLI 路径、设置了 `CODEX_EXEC_SERVER_URL` 或存在 `~/.config/maestro/agent-proxy.env`，Maestro 直接使用独立进程。

连接 Linux 开发机时，每个 Linux 登录账号运行一个服务。安装脚本使用当前账号的 UID 和 GID 启动容器。桌面的 SSH 连接调用宿主机上的 `~/.local/bin/maestro bridge`。该程序把标准输入输出转发到账号自己的 Unix 套接字。容器内的适配器使用另一条 SSH 连接运行宿主机 CLI。

## 安装 Docker 镜像

客户端安装或升级服务时，会选择与 Linux 开发机架构匹配的镜像。开发机优先使用通过 `docker load` 导入或之前拉取的匹配镜像。首次联网安装时，开发机从 GitHub Container Registry 拉取对应版本。离线安装可从 GitHub Release 单独下载镜像。

首次手动部署时，在开发机上下载并解压该版本的 `Maestro-service-<版本>-installer.tar.gz`，进入解压目录后运行 `./scripts/install-service.sh`。脚本从 GitHub 拉取与安装包相同版本的镜像，并为当前账号配置服务。私有包需要先在开发机上用具有包读取权限的账号登录 `ghcr.io`。[下载服务安装包](https://github.com/maywine/Maestro/releases)

需要离线安装时，同时下载架构匹配的镜像和 `SHA256SUMS`。以下命令在存放下载文件的目录运行。

```sh
version='<版本>'
arch=$(docker version --format '{{.Server.Arch}}')
sha256sum --ignore-missing -c SHA256SUMS
docker load -i "Maestro-service-$version-linux-$arch.tar.gz"
mkdir -p maestro-install
tar -xzf "Maestro-service-$version-installer.tar.gz" -C maestro-install
./maestro-install/scripts/install-service.sh
```

要单独拉取镜像，使用 `docker pull ghcr.io/maywine/maestro:<版本>`。Docker 根据引擎架构自动选择镜像。`latest` 指向最新稳定版本。

## 连接宿主机

默认连接宿主机的回环地址，端口为 22。首次安装时可用 `MAESTRO_HOST_PORT=<端口> ./scripts/install-service.sh` 指定端口。宿主机公钥来自 `/etc/ssh/ssh_host_*_key.pub`。若 sshd 使用独立的密钥或账号配置，请核对并修改 `~/.config/maestro/ssh_config` 和同目录的 `known_hosts`。容器中该配置目录挂载为 `/config`。服务专用公钥在 authorized_keys 中限于回环来源。

## 运行 CLI 时访问模型服务

Maestro 通过非交互 SSH 启动宿主机上的 Codex 和 agy。安装或升级时，如果开发账号尚无 `~/.config/maestro/agent-proxy.env`，安装脚本会把当前终端已导出的 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY、NO_PROXY 及对应的小写变量保存到该文件，权限为 600。

若 Codex 报告 `workspace routing discovery failed`，检查开发机到模型服务的网络。需要更新代理时，请编辑上述文件，每行填写一个 `变量名=值`，值按原文填写。下一次启动 CLI 即可使用新值。

## 保留历史

在「开发机管理」中选择开发机，可查看桌面端和服务端版本、运行 Agent 的账号，以及该账号默认使用的 Codex 和 agy 路径与版本。版本一致时，界面会显示「已是最新版本」。

要核对某个项目实际使用的 CLI，打开「项目设置」，点击「检测连接」。如已填写自定义 CLI 路径，检测会使用表单中的路径。旧版服务只支持显示 CLI 是否可用。

新版正式客户端首次启动时，会检查已保存的开发机，包括 SSH 主机、WSL 发行版和「这台 Mac」。连接到版本较低的 Maestro 服务后，客户端会自动安排升级。离线时会保留待检查记录，重新连接后继续。首次安装服务仍需点击「安装服务」。

「开发机管理」会显示准备、等待空闲和切换服务的进度。升级期间无需再次提交。若有会话需要处理，请在「受升级影响的会话」中点击「查看会话」。已暂停的队列可以继续或撤回。

看到「正在等待会话和队列空闲」后，可以退出客户端。开发机会等运行中、排队或待核对的会话处理完毕，再切换版本并检查服务身份。

升级失败时，请按错误提示处理后点击「重试升级」。如果旧服务无法报告版本，或客户端没有自动安排升级，请先核对版本，再点击「手动升级」。两种方式都会等会话和队列空闲后再切换。Linux 开发机切换失败时，维护进程会尝试恢复旧镜像。维护日志位于 `~/.local/state/maestro-updates/latest.log`。

手动安装脚本会直接切换容器，请先确认该账号的会话和队列已空闲。会话事件、原生 ID、操作回执和审批状态保存在 `~/.local/state/maestro`。备份时先停止该用户的服务容器，再复制整个目录。恢复后挂载原目录。本机 SQLite 缓存位于 Electron 用户数据目录的 maestro.sqlite 中。

正常断开桌面后，CLI 继续工作。若容器或开发机重启，服务核对原生记录。对于能够从 Codex 原生轮次确认的结果，服务补齐输出。若 CLI 未提供可确认的结果，界面显示「执行情况待检查」。用户可以检查已保存的输出和原终端，再决定是否继续。服务重启前的审批内容保留在时间线中。

## 定位实现

`service/` 负责 Unix 套接字、SQLite 事务、任务进程、请求去重和恢复。`src/service/` 负责协议适配器的进程入口和终端历史查询。`src/core/codex.ts` 与 `src/core/agy.ts` 将原生协议转换为会话事件。`src/core/workspace.ts` 管理桌面连接与待确认回执，`src/core/store.ts` 在同一事务内更新已读序号和消息缓存。

桌面端使用 TypeScript 和 React。运行 `npm run typecheck` 检查桌面 IPC、服务适配器和测试的类型。运行 `npm run build` 后，Electron 从 `dist/desktop/` 加载主进程和预加载脚本。服务容器使用 Node.js 直接运行 `src/service/worker.ts`。

agy 的 ACP 可能把缺少工作区信息的终端会话标记为当前查询目录。`service/agy_scope.go` 在宿主机上核对 ACP 已返回的候选 ID。它先读取原生摘要库中的工作区 URI。若摘要缺少目录，则使用终端输入记录的工作区字段或按目录保存的最近会话 ID。宿主机只返回目录匹配结果。桌面选中会话后才请求消息。

续聊时，Codex 通过原生写入锁检查会话占用。对于 agy 已保存的原生会话，宿主机程序在启动 ACP 前取得对应的会话锁，并持有到进程退出。原终端仍持锁时，服务保留历史并报告占用原因。恢复 Codex 轮次时，若原生记录显示中断却缺少结束时间，服务补回该轮已保存的输出，并保留「执行情况待检查」状态。

[Windows 10 实测环境和验收结果](acceptance.md)


## 构建与发布服务镜像

在源码仓库运行 `npm run dist:service -- amd64` 或 `npm run dist:service -- arm64`，生成可供 `docker load` 导入的镜像、镜像清单和安装包。发布机需要 Docker Buildx。可以分别使用两种架构的原生构建机，也可以使用已配置目标平台模拟器的构建机。镜像和清单位于 `release/service-images/<版本>/`。构建桌面包需要 go.mod 指定的 Go 工具链。运行 `npm run dist:win` 或 `npm run dist:mac` 即可。从源码直接部署仅用于开发，在仓库中执行 `./scripts/install-service.sh --build`。

推送与 `package.json` 版本一致的 `v<版本>` 标签会触发 GitHub Actions。流程先运行 CI，在两个架构的 Linux 运行器上分别构建并启动服务，并在 Windows x64 和 Apple 芯片 Mac 上分别打包和验证桌面 ZIP。全部通过后发布 GHCR 多架构镜像和 GitHub Release。Release 中的 `SHA256SUMS` 涵盖桌面 ZIP、服务镜像、镜像清单和离线安装包。[发布流程](../.github/workflows/service-images.yaml)

[控制接口](control.md)
