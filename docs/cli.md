# 用命令行控制任务

在已启动服务的 Linux 开发机上运行 `~/.local/bin/maestro ctl`。下列示例假定该目录已加入 PATH。Mac 使用桌面包中的 `Contents/Resources/mac-service/maestro`，并将 `MAESTRO_DATA` 设为桌面用户数据目录下的 `local-service` 绝对路径。

```sh
maestro ctl list
maestro ctl start --project "$PWD" --agent codex --text '列出这个项目的测试入口'
maestro ctl events --id "$id" --after 0
```

把 start 返回的 JSON 字符串解码为会话 ID。用 list 读取当前 turn 和请求 key。所有成功结果写到标准输出，格式为 JSON。错误和写入操作编号写到标准错误。调用失败时退出码非零。网络中断后，用相同的参数和 `--operation` 编号重试写入。

| 命令 | 用法 |
|---|---|
| list | 用 `--project` 按项目根目录筛选 |
| start | 指定 `--project`，可用 `--agent` 选择 codex 或 agy |
| events | 指定 `--id`，翻页时用 `--after` 传入最后一条事件序号 |
| send | 指定 `--id` 和 `--turn`。和 start 一样可以传入 `--text` 或使用标准输入 |
| stop | 指定 `--id` 和 `--turn` |
| answer | 指定 `--id`、`--turn`、`--key` 和 `--answer`。选择题使用选项 ID |
| run | 指定 `--project`，从标准输入读取[工作流 JSON](control.md#启动工作流)并立即执行 |
| workflows | 指定 `--project` 查看工作流及步骤会话 ID |

自动化程序可通过 SSH 调用 CLI。请先核对执行账号和目录。控制接口说明见[开发文档](control.md)。

## 在手机浏览器查看进度和审批

在开发机的交互终端运行以下命令。使用手机信任的证书。地址需与证书中的主机名匹配，建议只在可信内网开放。

```sh
maestro mobile --listen dev.example.com:8765 --cert "$CERT" --key "$KEY"
```

在手机打开 `https://dev.example.com:8765`，输入终端显示的连接码。顶部优先列出待处理会话。核对目录、请求和选项，点击选项后再次确认。页面每四秒刷新。当前支持会话中的审批和提问。修复授权和发布决策仍在桌面处理。

持有连接码的人可以查看该账号的会话状态并回答请求。页面不保存连接码。点击「断开」清除当前页面的数据。在终端按 Ctrl+C 关闭入口并使连接码失效。服务八小时后自动关闭。仅在本机访问或通过受信任的 HTTPS 反向代理访问时，可使用默认的 `127.0.0.1:8765`。
