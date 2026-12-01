# GitHub Actions 镜像构建与发布

`.github/workflows/docker-publish.yml` 负责测试、构建、验证并发布前后端镜像。工作流不会连接服务器，也不会读取或生成生产 `.env`。

## 触发规则

| 事件 | 执行动作 |
| --- | --- |
| Pull request | 后端与前端测试、Lint、生产构建、Nginx 检查、两份 Docker 镜像构建及冒烟验证；不推送镜像 |
| `main` push | 完成相同门禁后，向 GHCR 推送两份带本次发布标签的镜像。两份均校验通过后更新 `main` |
| 受保护的 `v*` tag | 校验本次发布的两份镜像后更新同名版本标签。未受保护的版本标签会失败 |

仅修改 `docs/**` 或 Markdown 文件的分支推送或 PR 不触发该工作流。两个本地镜像都通过冒烟验证后，工作流以 `sha-<完整 commit SHA>-<run ID>-<attempt>` 推送已验证的镜像并逐一核对远端镜像配置。同一 commit 的另一轮发布或重跑会使用不同标签。两份镜像校验通过后，按各自的 digest 更新 `main` 或版本标签，再确认两个标签分别指向对应 digest。发布 `main` 前，工作流会检查较新推送的各次执行。只要较新任务已进入标签更新阶段，较早任务的重跑便会在推送前停止，即使标签只更新了一部分，或更新后上传 `release.json` 失败。仅在测试、构建或发布镜像校验阶段失败的较新任务允许旧任务继续。

PR 使用 `pull_request` 事件，不使用 `pull_request_target`；第三方 Actions 固定到完整 commit SHA，前后端构建使用独立缓存范围。

镜像名直接根据 GitHub 的 `<owner>/<repository>` 自动生成并转为小写，不需要人工维护：

```text
ghcr.io/<owner>/<repository>-backend
ghcr.io/<owner>/<repository>-web
```

推送任务使用 GitHub 自动提供的临时 `GITHUB_TOKEN`。仓库检出使用 `contents: read`，查询本工作流的发布记录使用 `actions: read`，推送镜像使用 `packages: write`。首次发布后应在 GitHub Packages 中确认镜像与仓库的关联及所需可见性。[GitHub 镜像发布指南](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images) · [GHCR 文档](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

全部成功后，工作流上传 `release.json`，记录源码 commit、模型清单 hash、供两份镜像共用的 `image_tag` 和前后端镜像 digest。工作流不连接服务器。服务器继续用原有 Compose 配置手动升级。升级命令从成功的发布清单取得固定标签，拉取成功后启动。部署备份应保存所用标签与两份 digest，或保留清单副本。Actions 上的清单保留 90 天。

## OCR 模型

模型二进制不提交到 Git。后端 Dockerfile 在独立构建阶段读取 `backend/app/ocr/model_manifest.json`，从官方地址下载两套 PP-OCRv6 small ONNX 模型，校验归档与逐文件 SHA-256，再复制到最终镜像。

下载失败、hash 不一致、压缩包包含危险路径或文件集合不匹配都会终止构建。运行时只读取镜像中的固定模型目录，不联网下载，也不会回退到浮动版本。BuildKit 缓存以 manifest 和下载脚本为输入，普通业务代码变化通常可以复用模型层，缓存机制参考 [Docker Actions 缓存指南](https://docs.docker.com/build/ci/github-actions/cache/)。

## `.env` 处理

构建镜像不需要 `.env`。根目录、后端和前端构建上下文均排除 `.env`、`.env.*` 及本地模型压缩包；工作流还放入测试标记并检查最终镜像配置、历史层和前端静态文件，防止环境文件或凭据进入镜像。

钉钉凭据、`SESSION_SECRET`、端口和其他运行参数属于部署环境，应在运行容器时通过环境变量或受保护的 `env_file` 提供。仓库中的环境示例文件只提供键名与安全默认值；Compose 的 `.env` 插值与容器环境注入的区别见 [Docker 环境变量指南](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/)。由于 Actions 不执行部署，不需要配置 GitHub Environment、SSH key、生产 Secrets 或 `DEPLOY_ENABLED`。

## 镜像验证

工作流先加载最终的 `linux/amd64` 镜像，再执行 `scripts/smoke-images.sh`。检查包括：

- 镜像以非 root 用户运行，且不包含 `.env` 或测试凭据标记；
- 后端在断网、只读根文件系统下分别使用标准和低内存 ONNX Runtime CPU 模式识别合成出租车票和扫描行程单，检查金额、日期、类型和路线；
- 低内存模式在 700 MiB 硬限额下交替识别两种大小的合成图片，检查内存回归；
- 后端完成迁移并通过 production readiness；
- 在相同只读根与局部 tmpfs 下，额外从带较大材料元数据及部分 0029 列的合成旧库启动，验证迁移前已准备私有临时目录、材料记录完整保留并通过 production readiness；
- Web 镜像通过 Nginx 配置检查，并能代理 `/api/ready`；
- 推送后的 registry digest 对应刚刚通过测试的本地镜像。

容器冒烟检查全部通过后才登录 GHCR 并推送镜像，远端 digest 校验在推送后执行。
前端作业使用锁定的依赖执行 `make browser-smoke`，构建并验证桌面、手机和 320 px 的 Chromium 交互。该作业自行准备合成数据和本地服务，浏览器请求仅可访问该服务。通过后才能验证 PR 镜像或发布镜像。本地复现见[本地开发与联调](DEVELOPMENT.md#组合浏览器回归)。

## 本地复现

本地不需要 `.env` 或宿主模型目录即可复现镜像构建和验证：

```bash
make images-build
make images-check
```

也可以单独检查模型下载器，输出目录必须尚不存在：

```bash
python3 backend/scripts/download-ocr-models.py --output /tmp/expense-ocr-models
```

Apple Silicon 上会通过 Docker 模拟 `linux/amd64`，适合构建检查；正式运行仍要求原生 Linux/amd64 和支持 AVX 的 CPU。实际服务器如何拉取镜像、保存 `.env`、挂载持久数据及升级回滚，由部署环境单独管理。

服务器使用方法见 [部署指南](deployment/README.md)。
