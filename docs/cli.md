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
