# 接入 Maestro 服务

在开发机上运行 `~/.local/bin/maestro bridge`。远程程序可以通过 SSH 运行同一个命令。此连接有开发账号权限，只交给可信程序。不要直接转发到公网。

每行发送一个 JSON-RPC 2.0 请求。连接在收到响应前保持打开。使用整数 id 匹配响应。各方法使用 `control.v1.` 前缀。

```json
{"jsonrpc":"2.0","id":1,"method":"control.v1.list","params":{"project":{"cwd":"/srv/demo"}}}
```

| 方法 | 参数 | 结果 |
|---|---|---|
| list | 可省略 project 以读取本账号全部项目 | 会话、工作目录、轮次、进度和待处理请求 |
| events | id、after（首次为 0） | 会话快照与事件页。按最后一条事件的 seq 继续读取 |
| start | operation、project、agent、message.text | 新会话 ID。project 指定绝对路径 cwd 。可选填 name、codexBin 和 agyBin |
| send | id、turn、operation、message.text | 继续会话 |
| stop | id、turn、operation | 停止指定轮次 |
| answer | id、turn、operation、key、answer | 回答指定请求。选择题传选项 ID |

每次写入生成独立的 operation UUID。重试同一操作时保持参数不变。用 list 返回的 turn 和请求 key 提交回答。轮次改变时重新读取状态。

## 启动工作流

用 `control.v1.run` 提交 project、operation、confirmed（设为 true）和 workflow。示例 workflow 如下。

```json
{"parallel":1,"steps":[{"agent":"codex","prompt":"分析问题"},{"agent":"agy","prompt":"复核分析","depends":[1]}]}
```

用 `control.v1.workflows` 和相同的 project 查看进度。步骤编号从 1 开始，依赖只能指向前面的步骤。
