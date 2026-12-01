# Maestro

在 Windows 或 macOS 上管理 Linux 项目里的 Codex 和 Antigravity 会话。桌面断开后，开发机继续运行当前任务。

在「开发机管理」中连接 Linux 主机或 WSL 发行版，点击「安装服务」。开发机会复用已有的镜像，或按架构从 GHCR 拉取对应版本。也可以在开发机上手动拉取镜像。

```sh
docker pull ghcr.io/maywine/maestro:latest
```

1. 打开 Maestro，连接开发机，浏览并选择远端项目目录。
2. 新建会话，选择 Agent。
3. 发送文字或粘贴截图。在同一会话中查看结果并续聊。

[首次使用和桌面安装](docs/quickstart.md) · [部署和恢复](docs/service.md) · [下载 Windows、Apple 芯片 Mac 桌面包和离线镜像](https://github.com/maywine/Maestro/releases)
