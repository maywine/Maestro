# Maestro

在 Mac 上打开本机项目，或从 Windows 和 macOS 连接 Linux 开发机，使用 Codex 和 Antigravity。

使用本机项目时，在 Mac 上安装并登录所需的 CLI，然后在 Maestro 中选择「这台 Mac」。

使用远端项目时，在「开发机管理」中连接 Linux 主机或 WSL 发行版，点击「安装服务」。开发机会复用已有的镜像，或按架构从 GHCR 拉取对应版本。也可以在开发机上手动拉取镜像。

```sh
docker pull ghcr.io/maywine/maestro:latest
```

1. 打开 Maestro，选择「这台 Mac」或已连接的开发机，然后选择项目目录。
2. 新建会话，选择 Agent。
3. 发送文字或粘贴截图。在同一会话中查看结果并续聊。

[首次使用和桌面安装](docs/quickstart.md) · [部署和恢复](docs/service.md) · [下载 Windows、Apple 芯片 Mac 桌面包和离线镜像](https://github.com/maywine/Maestro/releases)

[命令行控制任务](docs/cli.md)
