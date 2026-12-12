# CI 与镜像发布

`.github/workflows/docker-publish.yml` 负责测试、构建、验证并发布前后端镜像。工作流不会连接服务器，也不会读取或生成生产 `.env`。

## 触发规则

| 事件 | 执行动作 |
| --- | --- |
| Pull request | 后端与前端测试、Lint、生产构建、桌面及移动浏览器回归、Nginx 检查、两份 Docker 镜像构建及冒烟验证；不推送镜像 |
| `main` push | 完成相同门禁后，向 GHCR 推送两份带本次发布标签的镜像。两份均校验通过后更新 `main` |
| 受保护的 `v*` tag | 校验本次发布的两份镜像后更新同名版本标签。未受保护的版本标签会失败 |

仅修改 Markdown 文件的分支推送或 PR 跳过该工作流。`make compose-config-release` 用 16C / 32 GiB 样例检查生产 Compose 和低内存覆盖配置，另用最小样例检查 `compose.dev.yaml` 的后端 3 GiB、128 进程和 Web 128 MiB、64 进程默认限制。

PR 使用 `pull_request` 事件，不使用 `pull_request_target`；第三方 Actions 固定到完整 commit SHA，前后端构建使用独立缓存范围。

## 前端与双端回归

前端任务安装锁定的前后端依赖和 Chromium，准备 LibreOffice Calc 和中文字体，执行 `make browser-smoke`。测试构建前端并使用临时数据库和合成服务，覆盖桌面 1440 px、移动 390 px 和 320 px。任一组失败都会阻止后续镜像任务。安装与本地复现见[开发文档](DEVELOPMENT.md)。

## 后端测试分片

CI 的后端测试在两台 Ubuntu runner 上并行执行，每台使用四个 pytest worker。两个分片按 pytest 用例 ID 分工，每个用例执行一次，参数化用例各有独立 ID。后端 Lint 在第一组执行。PR 镜像验证与正式镜像发布都要求两个分片和前端检查全部成功。

本地 `make backend-test` 执行完整后端测试集。

## 发布标签和清单

冒烟验证按不可变的本地镜像 ID 执行，并从检查镜像层的同一次导出中取得配置摘要。通过验证后，工作流按记录的 ID 以 `sha-<完整 commit SHA>-<run ID>-<attempt>` 推送，并逐一核对远端镜像的配置摘要。同一 commit 重新发布或重跑会使用新的发布标签。两份镜像校验通过后，按各自的 digest 更新 `main` 或版本标签，再核对标签所指向的 digest。

单个镜像推送收到 `unknown blob` 时，对同一镜像和本次发布标签最多再推两次，两次分别等待 5 秒和 15 秒。其他推送错误或重试耗尽会终止发布。推送成功后仍须通过远端摘要校验。

发布 `main` 前，工作流检查较新的发布是否已经进入标签更新阶段。较新任务已开始更新标签时，较早任务的重跑在推送前停止，即使较新任务只更新了一个标签，或之后上传 `release.json` 失败。较新任务在测试、构建或发布镜像校验阶段失败时，旧任务仍可继续。

镜像名直接根据 GitHub 的 `<owner>/<repository>` 自动生成并转为小写，不需要人工维护：

```text
ghcr.io/<owner>/<repository>-backend
ghcr.io/<owner>/<repository>-web
```

推送任务使用 GitHub 自动提供的临时 `GITHUB_TOKEN`。仓库检出使用 `contents: read`，查询本工作流的发布记录使用 `actions: read`，推送镜像使用 `packages: write`。首次发布后应在 GitHub Packages 中确认镜像与仓库的关联及所需可见性。[GitHub 镜像发布指南](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images) · [GHCR 文档](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

全部成功后，工作流上传 `release.json`，记录源码 commit、模型清单 hash、两份镜像共用的 `image_tag` 和前后端镜像 digest。Actions 上的清单保留 90 天。[服务器更新与备份](deployment/README.md#更新)

## OCR 模型

模型二进制不提交到 Git。后端 Dockerfile 在独立构建阶段读取 `backend/app/ocr/model_manifest.json`，从官方地址下载两套 PP-OCRv6 small ONNX 模型，校验归档与逐文件 SHA-256，再复制到最终镜像。

下载失败、hash 不一致、压缩包包含危险路径或文件集合不匹配都会终止构建。运行时只读取镜像中的固定模型目录，不联网下载，也不会回退到浮动版本。BuildKit 缓存以 manifest 和下载脚本为输入，普通业务代码变化通常可以复用模型层，缓存机制参考 [Docker Actions 缓存指南](https://docs.docker.com/build/ci/github-actions/cache/)。

## `.env` 处理

构建镜像不需要 `.env`。根目录、后端和前端构建上下文均排除 `.env`、`.env.*` 及本地模型压缩包；工作流还放入测试标记并检查最终镜像配置、历史层和前端静态文件，防止环境文件或凭据进入镜像。

钉钉凭据、`SESSION_SECRET`、端口和其他运行参数属于部署环境，应在运行容器时通过环境变量或受保护的 `env_file` 提供。仓库中的环境示例文件只提供键名与安全默认值；Compose 的 `.env` 插值与容器环境注入的区别见 [Docker 环境变量指南](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/)。由于 Actions 不执行部署，不需要配置 GitHub Environment、SSH key、生产 Secrets 或 `DEPLOY_ENABLED`。

## 镜像验证

两条镜像流水线都写入合成的环境文件和私密导出样例，检查它们未进入成品。工作流加载最终的 `linux/amd64` 镜像，运行[镜像冒烟脚本](../scripts/smoke-images.sh)验证镜像权限、凭据隔离、空库和旧库迁移、离线 OCR、内存及 Web 代理。代理检查包含后端地址变化后恢复。脚本还在断网的只读后端容器中用 LibreOffice Calc 将合成中文报销单转换为 PDF，并核对中文标题、宽字符和回车分行说明的字符数与末尾标记，以及接近上限的明细金额与合计。标准和低内存 OCR 的核对步骤见[运行与运维](OPERATIONS.md#本地-ocr-制品上架步骤)。冒烟通过后才登录 GHCR 并推送镜像，再核对远端 digest。

冒烟日志中的 `Nginx reconnect timing` 分别记录新网段创建、Web 接入、替代后端开始监听和代理等待的秒数，以及探测次数和恢复结果。替代后端的监听时间在代理探测结束后读取，计时与原有恢复断言分开。

前端 CI 任务执行单测、Lint、Nginx 策略和 Compose 配置检查。类型检查和生产构建由 PR 与发布共用的前端 Dockerfile 执行一次。Chromium 交互回归由本机按改动范围执行。[验证要求](../AGENTS.md#验证要求) · [组合浏览器回归](DEVELOPMENT.md#组合浏览器回归)

## 本地复现

后端镜像构建按锁文件安装 Python 依赖，仅在安装阶段挂载固定版本的 `uv`。容器启动直接运行虚拟环境中的迁移和服务命令。

本地不需要 `.env` 或宿主模型目录即可复现镜像构建和验证：

```bash
make images-build
make images-check
```

也可以单独检查模型下载器。不存在的目标目录用于下载两套模型，已有目录完全符合清单时会复用，不符合时会退出并保留原目录。

```bash
python3 backend/scripts/download-ocr-models.py --output /tmp/expense-ocr-models
```

Apple Silicon 上会通过 Docker 模拟 `linux/amd64`，适合构建检查；正式运行仍要求原生 Linux/amd64 和支持 AVX 的 CPU。实际服务器如何拉取镜像、保存 `.env`、挂载持久数据及升级回滚，由部署环境单独管理。

服务器使用方法见 [部署指南](deployment/README.md)。
