# Maestro 更新日志

## v0.5.12 · 2026-12-14 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.12)

- 打开长会话时先加载最近 100 条消息。向上滚动可自动加载更早的消息，翻页时保留阅读位置。聊天区最多同时显示 300 条消息，完整历史仍保存在本机。
- 点击「最新消息」可直接回到底部，继续跟随新回复。加载旧消息时快速滚回底部，已发出的加载请求不会把页面带回旧位置。
- 从「待处理」、桌面通知或引用链接可直接定位到其他页的消息。查看早期变更和用方向键调出历史输入时，无需先翻到对应页。

## v0.5.11 · 2026-12-14 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.11)

- Mac 本机项目使用默认的 `codex` 时，会优先连接已运行的 Codex 守护进程。连接初始化失败时，Maestro 会启动独立的 Codex 进程。指定自定义 CLI 路径的项目仍使用指定程序。
- 无需单独安装 Homebrew 版 Codex。常用路径中找不到 `codex` 时，Maestro 会查找官方托管包中的程序。点击「检测连接」可查看版本，重新打开 `/model` 可刷新模型列表。
- 续聊时，如果终端仍在执行任务，Maestro 会提示等待。空闲会话会应用新选择的模型和推理等级。

## v0.5.10 · 2026-12-14 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.10)

- 点击「加入草稿」打开引用弹窗后，可以直接编辑引用文字。确认时默认将编辑后的全文追加到草稿，也可以选中片段，只追加选中的内容。聊天记录保留原文。

## v0.5.9 · 2026-12-12 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.9)

- 「添加图片」现在会提示可多选，并显示已选张数。可以分次选择或连续粘贴，发送前可以逐张移除。每条消息最多 4 张，单张不超过 8 MB，合计不超过 16 MB。
- 批量选择时，损坏或超限的图片会显示提示，已成功添加的图片会按顺序保留在草稿中。

## v0.5.8 · 2026-12-12 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.8)

- 聊天输入框新增「上传文件」。可以多选本机文件，直接发送给 Codex 或 Antigravity，也可以先在草稿中补充要求。文件保存在开发机当前项目或工作树的 `.maestro-uploads` 目录，同名文件会分别保存。
- 上传中断时会清理未传完的文件。批量上传时，成功的文件会保留在草稿中，可以单独重试失败的文件。
- 修复查询开发机状态时偶发的 `EPIPE` 错误。

## v0.5.7 · 2026-12-12 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.7)

- 聊天回复中的文件引用现在会在标题旁显示目标路径，可以直接选中复制。长路径会自动换行，文件名中的空格和引用中的行号都会保留。更新桌面端后，历史回复也会显示路径。

## v0.5.6 · 2026-12-11 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.6)

- 修复切回会话时再次跳到旧提问的问题。从「待处理」或桌面通知打开提问后，点击「最新消息」，切走再回来会停在最新消息处。再次点击通知仍可定位到指定提问。

## v0.5.5 · 2026-12-10 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.5)

- 在侧栏确认「从开发机删除会话」后，开发机会删除这条 Maestro 会话及其消息记录。连接同一服务的其他客户端会在同步时移除会话并清理本地副本。离线客户端会在下次连接时处理。
- 请将各桌面客户端和开发机服务都更新到此版本。删除前请先结束当前轮次并处理排队消息。项目文件和 Codex、Antigravity 的原生历史会保留。

## v0.5.4 · 2026-12-10 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.4)

- 两台客户端连接同一账号下的同一个 Maestro 开发机服务后，侧栏会自动显示该服务管理的项目会话，包括已命名的空会话。任一端都可以改名，并在同一条会话中续聊。
- 更新两端桌面和开发机服务后，用保存旧会话名称的客户端连接一次，即可补传名称。离线时修改的名称会在重连后同步。从侧栏删除会话只影响当前客户端。

## v0.5.3 · 2026-12-10 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.3)

- Codex 多题卡片现在显示题号和填写进度。漏答时，点击「填写第 N 题」即可跳到首个未答问题，已填写的自定义回答会保留。补齐后即可一起提交。

## v0.5.2 · 2026-12-10 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.2)

- 更新 Mac 桌面端后，可在「开发机管理」中选择「这台 Mac」，点击「全部空闲后升级」。即使退出桌面端，本机服务也会等待会话结束、队列清空，再切换到新版本。
- 修复点击「最新消息」后聊天停止自动滚动的问题。展开工具输出、加载图片或调整窗口大小时，聊天会继续跟随新消息。手动上翻或填写提问时会保留阅读位置。

## v0.5.1 · 2026-12-10 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.1)

- Mac 的「添加开发机」窗口新增「选择本机目录」。SSH 地址留空即可浏览本机目录并添加项目。
- 后续对话已解决的 Codex 提问，可以在聊天卡片或「待处理」列表中点击「关闭提问」。原问题会保留在聊天记录中，关闭后不会发送回答，重启桌面端后也不会再次提醒。

## v0.5.0 · 2026-12-10 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.5.0)

- Apple 芯片 Mac 可以直接打开本机项目。选择「这台 Mac」和项目目录后，即可用本机已安装的 Codex 或 Antigravity 开始会话，无需配置 SSH 或 Docker。
- 本机服务随客户端提供。退出桌面后，任务可以在 Mac 上继续运行，消息和会话状态保存在本机。再次打开同一会话即可补读输出并续聊。

## v0.4.6 · 2026-12-07 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.6)

- Codex 会话支持 `/goal`。达到目标预算时保留排队消息。有排队消息时也能查询、暂停或恢复目标。断线后补回后续原生轮次的回复和文件变更，侧栏会提示是否需要恢复。
- 编辑期间若其他客户端替换了 Codex 目标，Maestro 会保留输入并请你重新确认。恢复目标时点击「停止生成」，会暂停目标并中断当前原生轮次，队列中的消息会保留。
- Antigravity 会话可用 `/goal 目标文字` 执行 agy 的原生目标。Maestro 保存目标，支持查询、暂停、编辑、恢复和清除。项目任务也支持这些操作。达到上限或被拒绝时，保留目标并暂停队列。恢复会把保存的目标重新提交到同一原生会话。
- Codex 多轮目标的文件变更按 Codex 原生轮次分别显示，可在「会话轮次报告」中选择每一轮。断线后会核对原生目标状态并合并已收到的文件变更。回答先前轮次的问题需要确认。
- Codex 会话支持 `/fast`。模型支持快速模式时，可以为当前会话开启或关闭快速模式，从后续轮次生效。`/fast status` 可查看当前设置。
- 在「项目设置」中可以删除本机的项目记录、项目命令、会话和草稿。确认前会显示开发机、目录和会话数量。开发机保留项目文件、Git 工作树和原生会话历史，已启用的定时任务会继续运行。
- 侧栏增大了项目名、会话名和状态文字的字号。当前项目和会话都用淡紫色竖线标出，待处理数量用琥珀色提示。

## v0.4.5 · 2026-12-04 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.5)

- 代码审阅按文件保存批注和选行，切换文件或重开桌面后可继续审阅，再将多份批注一起加入会话草稿。同一轮多次修改同一文件时，各次修改中的相同行可以分别勾选。
- 文件退出 Git 差异后，可在「待加入草稿的批注」中查看或移除已有批注。任一客户端执行 `/clear` 后，旧批注随上下文重置。
- 修复了桌面端「复制回复」和「复制原生会话 ID」可能提示复制失败的问题。[PR #2](https://github.com/maywine/Maestro/pull/2)
- 收起侧栏后，顶栏显示待处理请求的数量。窄窗口可从「更多会话操作」交接或重命名会话，在「会话详情」复制原生 ID。
- 首次接入可直接选用已有开发机。Windows 首页支持 SSH 和 WSL 连接。
- 草稿中的截图也可以打开预览并查看原始大小。按 Esc 返回缩略图。

## v0.4.4 · 2026-12-03 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.4)

- 「审阅变更 → 代码变更」扩大了代码区域，可点击「展开代码」使用整个审阅窗口。支持统一和并排视图、增删行统计与长行换行。切换视图或翻页后，已选代码行仍可随意见加入会话草稿。

## v0.4.3 · 2026-12-03 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.3)

- 空闲时发送 `/clear` 可在当前侧栏会话中清空聊天视图并重置上下文。`/clear 新名称` 同时更新会话名称。
- 使用新的 `/clear` 行为前，请同时更新桌面端和开发机上的 Maestro 服务。
- 输入 `/skill` 并按空格后，候选列表按名称显示技能，说明显示在下一行。长名称可使用整行宽度，悬停在说明上可查看完整文字。

## v0.4.2 · 2026-12-03 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.2)

- 「开发机管理」移除了「诊断项目」选择框。选择开发机后，可直接查看 Agent 运行账号默认使用的 Codex 和 agy 路径与版本。项目目录失效也不影响这项检查。
- 在「项目设置」中点击「检测连接」，可查看当前填写的 CLI 路径实际对应的可执行文件和版本。连接仅支持基础检测的旧版服务时，仍可查看各 CLI 是否可用。

## v0.4.1 · 2026-12-02 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.1)

- Antigravity 会话的底栏可显示工作目录、Git 分支，以及 Agent 报告的模型、思考强度、版本和上下文用量。
- 当开发机的 agy 支持 `agy usage --json` 时，底栏会按模型组显示剩余额度和重置时间。窗口可见时约每分钟刷新一次，轮次结束后会提前刷新。离线或查询失败时可查看上次结果和更新时间。
- 点击聊天记录中的图片可重新打开预览。选择「查看原始大小」可查看细节，按 Esc 返回原消息。已缓存的图片支持离线查看。
- 仓库新增中文更新日志，可按版本查阅功能变化、修复和发布记录。

## v0.4.0 · 2026-12-02 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.4.0)

- 在「审阅变更 → PR 与 CI」中，可请另一位 Agent 审阅 PR 的指定提交，再将逐行意见带回原会话。PR 更新后，旧意见会标为「先前版本审阅」。
- 在项目设置中可归档和恢复独立工作树的记录。分支合并后，可清理符合条件的工作树目录以释放空间，同时保留 Git 分支和会话记录。
- 项目任务支持立即运行或按分钟间隔重复运行。关闭桌面后，开发机仍会执行定时任务。重新打开桌面可查看最近 30 次执行记录。

## v0.3.6 · 2026-12-02 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.3.6)

- 侧栏会话顺序按项目保存在本机。收到消息时会话保持原位，新会话排在末尾。可拖动会话，也可用「上移」「下移」按钮调整顺序。
- 「开发机管理」顶部增加「添加开发机」按钮。首次打开且没有开发机时，直接显示连接表单。

## v0.3.5 · 2026-12-02 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.3.5)

- 修复了在 Python 3.6 开发机上安装或升级服务时出现 `unexpected keyword argument 'text'` 的问题。
- 修复了 SSH 环境使用 ASCII 编码时，中文维护状态可能导致读写或显示失败的问题。

## v0.3.4 · 2026-12-02 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.3.4)

- 选中回复、工具输出或报错中的文字，可将原文引用到草稿。点击「查看原回复」可跳回对应记录。
- 项目命令的日志也可引用到草稿。引用包含命令名称、选中的输出，以及退出码或「正在运行」状态。
- Codex 和 Antigravity 的输入框下方显示完整原生会话 ID，点击旁边的「复制」即可复制该 ID。

## v0.3.3 · 2026-12-01 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.3.3)

- 修复了 Windows 路径分隔符导致桌面压缩包校验失败的问题。此版本首次在 GitHub Release 中提供 Windows x64 和 macOS Apple Silicon 的桌面 ZIP 包。

## v0.3.2 · 2026-12-01 · [源码标签](https://github.com/maywine/Maestro/tree/v0.3.2)

- 发布流程增加 Windows x64 和 macOS Apple Silicon 桌面 ZIP 包的原生构建与校验。可下载的桌面包见 v0.3.3。

## v0.3.1 · 2026-12-01 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.3.1)

- 当输入框为空且没有附件时，按 ↑ 可调出本会话上次发送的文字。继续按 ↑ 或 ↓ 可浏览历史，越过最新一条会回到空白草稿。调出的文字可编辑后再次发送。

## v0.3.0 · 2026-12-01 · [源码提交](https://github.com/maywine/Maestro/commit/ae53c0508fa73815d5c1ef7a826495143dc65d9f)

此版本记录在源码中，以下功能首次随 v0.3.1 的 GitHub Release 发布。

- 可在 Codex 和 Antigravity 之间交接任务。新会话使用原工作目录，交接草稿包含目标、近期对话、工具结果和待处理问题，可在发送前编辑。
- 可修改排队消息的文字，保留图片和队列位置。Codex 还可将选中的排队消息追加到正在执行的轮次。
- 桌面在后台时，新审批或提问可触发系统通知。点击通知可跳到对应请求。
- 可在项目设置中保存 Shell 命令，在会话工作树中运行并查看输出和退出码。「PR 与 CI」可通过开发机上的 GitHub CLI 查看当前分支关联的 PR 和检查结果。

## v0.2.2 · 2026-12-01 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.2.2)

- 桌面包与 Linux 服务镜像分开分发。开发机优先复用已有镜像，联网时可拉取对应版本，离线时可从发布页单独下载镜像后导入。
- 开发机诊断聚焦 Codex 和 agy，显示运行账号、CLI 路径和版本。查看开发机状态时无需查询 GitHub 登录信息。

## v0.2.1 · 2026-12-01 · [GitHub Release](https://github.com/maywine/Maestro/releases/tag/v0.2.1)

- Windows 可直接连接 WSL 2 发行版并选择 Linux 账号。「开发机管理」支持安装、启动服务，以及等待会话空闲后升级。发布页提供 Linux amd64 和 arm64 的预构建服务镜像及离线安装所需文件。
- Codex 和 agy 均可将消息加入队列，在当前轮次结束后按顺序发送。关闭桌面后队列仍由开发机处理。
- 侧栏「待处理」汇总各项目的审批、技能选择、Codex 提问和失败轮次，点击即可定位到对应会话。
- 新建会话时可创建独立 Git 工作树和分支。「审阅变更」支持查看轮次报告、工作区差异和分支已提交的变更，并将行级意见加入草稿。

## v0.2.0 · 2026-12-01 · [源码标签](https://github.com/maywine/Maestro/tree/v0.2.0)

- 输入 `/` 即可筛选并补全当前 Agent 的命令。`/compact` 可压缩上下文，`/clear` 可在同一项目开启新会话并保留原会话。
- Codex 生成期间可追加文字或图片，也可在会话里回答选择题。按 Esc 可打开停止当前轮次的确认框。
- 可从侧栏删除本机保存的会话。开发机保留的原生历史仍可重新打开，打开失败时可直接重试。

## v0.1.0 · 2026-11-30 · [源码标签](https://github.com/maywine/Maestro/tree/v0.1.0)

- Windows 和 macOS 桌面客户端可通过 SSH 连接 Linux 开发机，在同一项目中创建 Codex 或 Antigravity 会话，也可打开终端中的原生历史并继续对话。
- 会话支持发送文字、粘贴截图、查看工具输出和处理审批。关闭桌面后开发机继续保存输出，重新连接可补读。未发送的草稿和截图保存在本机。
- 可切换模型和思考强度、选择技能。Codex 底栏可显示工作目录、Git 分支、CLI 版本，以及已报告的上下文用量和账号周额度。
