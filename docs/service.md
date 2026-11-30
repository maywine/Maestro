# 部署和恢复

每个 Linux 登录账号运行一个服务。安装脚本使用当前账号的 UID 和 GID 启动容器。桌面的 SSH 连接调用宿主机上的 `~/.local/bin/maestro bridge`。该程序把标准输入输出转发到账号自己的 Unix 套接字。容器内的适配器使用另一条 SSH 连接运行宿主机 CLI。

## 安装时下载依赖

如果安装在 `go mod download` 阶段提示连接 `proxy.golang.org` 超时，请在开发机终端导出当前网络使用的 `HTTPS_PROXY`。代理地址需要能从 Docker 构建容器访问。然后在同一终端重新运行 `./scripts/install-service.sh`。构建也会读取已导出的 `HTTP_PROXY`、`NO_PROXY` 及对应的小写变量。

## 连接宿主机

默认连接宿主机的回环地址，端口为 22。首次安装时可用 `MAESTRO_HOST_PORT=<端口> ./scripts/install-service.sh` 指定端口。宿主机公钥来自 `/etc/ssh/ssh_host_*_key.pub`。若 sshd 使用独立的密钥或账号配置，请核对并修改 `~/.config/maestro/ssh_config` 和同目录的 `known_hosts`。容器中该配置目录挂载为 `/config`。服务专用公钥在 authorized_keys 中限于回环来源。

## 运行 CLI 时访问模型服务

Maestro 通过非交互 SSH 启动宿主机上的 Codex 和 agy。安装或升级时，如果开发账号尚无 `~/.config/maestro/agent-proxy.env`，安装脚本会把当前终端已导出的 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY、NO_PROXY 及对应的小写变量保存到该文件，权限为 600。

若 Codex 报告 `workspace routing discovery failed`，检查开发机到模型服务的网络。需要更新代理时，请编辑上述文件，每行填写一个 `变量名=值`，值按原文填写。下一次启动 CLI 即可使用新值。

## 保留历史

升级时使用同一账号重新运行安装脚本。会话事件、原生 ID、操作回执和审批状态保存在 `~/.local/state/maestro`。备份时先停止该用户的服务容器，再复制整个目录。恢复后挂载原目录。本机 SQLite 缓存位于 Electron 用户数据目录的 maestro.sqlite 中。

正常断开桌面后，CLI 继续工作。若容器或开发机重启，服务核对原生记录。对于能够从 Codex 原生轮次确认的结果，服务补齐输出。若 CLI 未提供可确认的结果，界面显示「执行情况待检查」。用户可以检查已保存的输出和原终端，再决定是否继续。服务重启前的审批内容保留在时间线中。

## 定位实现

`service/` 负责 Unix 套接字、SQLite 事务、任务进程、请求去重和恢复。`src/service/` 负责协议适配器的进程入口和终端历史查询。`src/core/codex.mjs` 与 `src/core/agy.mjs` 将原生协议转换为会话事件。`src/core/workspace.mjs` 管理桌面连接与待确认回执，`src/core/store.mjs` 在同一事务内更新已读序号和消息缓存。

agy 的 ACP 可能把缺少工作区信息的终端会话标记为当前查询目录。`service/agy_scope.go` 在宿主机上核对 ACP 已返回的候选 ID。它先读取原生摘要库中的工作区 URI。若摘要缺少目录，则使用终端输入记录的工作区字段或按目录保存的最近会话 ID。宿主机只返回目录匹配结果。桌面选中会话后才请求消息。

续聊时，Codex 通过原生写入锁检查会话占用。对于 agy 已保存的原生会话，宿主机程序在启动 ACP 前取得对应的会话锁，并持有到进程退出。原终端仍持锁时，服务保留历史并报告占用原因。恢复 Codex 轮次时，若原生记录显示中断却缺少结束时间，服务补回该轮已保存的输出，并保留「执行情况待检查」状态。

[Windows 10 实测环境和验收结果](acceptance.md)
