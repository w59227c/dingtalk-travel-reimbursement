# CI 与镜像发布

[`docker-publish.yml`](../.github/workflows/docker-publish.yml) 负责测试、构建、验证并发布前后端镜像。工作流不会连接服务器，也不会读取或生成生产 `.env`。

[`docs.yml`](../.github/workflows/docs.yml) 在 PR 和 `main` 分支推送时独立运行 `make docs-check`。它检查 Git 跟踪的 Markdown 内联链接、仓库内目标和标题锚点，不访问外部网址。仅移动源码也可能影响文档链接。镜像工作流不等待这项检查，合并前应单独查看结果。

## 触发规则

| 事件 | 执行动作 |
| --- | --- |
| Pull request | 后端与前端测试、Lint、生产构建、桌面及移动浏览器回归、Nginx 检查、两份 Docker 镜像构建及冒烟验证；不推送镜像 |
| `main` push | 完成相同门禁后，向 GHCR 推送两份带本次发布标签的镜像。两份均校验通过后更新 `main` |
| 受保护的 `v*` tag | 校验本次发布的两份镜像后更新同名版本标签。未受保护的版本标签会失败 |

只改 Markdown 的 PR 或 `main` 推送跳过镜像工作流，没有新的发布清单。发布版本标签时仍须通过镜像门禁。

前端任务执行 `make compose-config-release`。[校验脚本](../scripts/check-deployment-compose.sh)用 16C / 32 GiB 样例检查生产 Compose 和低内存覆盖配置，用最小样例检查 `compose.dev.yaml` 的资源限制。脚本预先导出旧标签，按部署手册使用 `env -u IMAGE_TAG`，验证发布配置从 `.env` 读取标签，前后端同标签，缺少标签时报错。脚本还核对四套样例的项目名和持久卷互不重合、生产项目名不变、源码部署的数据库目录与挂载点一致、恢复端口只绑定本机。实际部署前仍须核对项目名和配置。[首次部署](deployment/README.md#首次部署)

PR 使用 `pull_request` 事件，不使用 `pull_request_target`；第三方 Actions 固定到完整 commit SHA，前后端构建使用独立缓存范围。

## 前端与双端回归

Vitest 在两台 Ubuntu runner 上并行执行。每组对完整发现结果应用同一份[用例文件耗时基线](../frontend/vitest-ci-durations.json)，从耗时最长的文件起，逐个分到当前累计耗时较低的一组。基线中的值是成功 CI 的文件耗时，单位为毫秒，新文件按 1000 ms 参与分组。两组合计执行全部用例，每个文件只分到一组。ESLint、Nginx 策略和 Compose 配置检查在第一组执行。两组实际耗时长期偏离时，用近期成功运行的同一文件耗时中位数更新基线。本地 `make frontend-test` 执行全部用例，可传 `FRONTEND_TEST_SHARD=1/2` 或 `2/2` 单独复跑。

浏览器任务在一台 Ubuntu runner 上用 [CI 专用 Makefile](../.github/browser-smoke.mk) 并行安装锁定的前后端依赖。前端依赖就绪后，类型检查、生产构建可与 Chromium Headless Shell、LibreOffice Calc 和中文字体的安装并行。镜像构建和验证与测试并行。Web 镜像构建排除 `frontend/tests` 下的浏览器脚本和手动测试页，单独修改这些文件可复用构建缓存。

在 GitHub Actions 中，Playwright 安装 Chromium 及系统依赖、随后安装 LibreOffice Calc 和中文字体共用 **5 分钟**。到时终止安装，若进程仍未退出，10 秒后强制结束。安装失败会阻止浏览器回归和镜像发布。确认是软件源下载异常后，可在 Actions 中仅重跑失败任务。浏览器任务总时限仍为 15 分钟，本地复现不设这项安装时限。

脚本自测通过后，1440 px 桌面、390 px 手机和 320 px 窄屏手机共用一份构建产物并行运行。桌面和手机的设置测试单独排队，依次启动，窄屏组直接运行自己的设置测试。最多同时运行四个测试进程，各自使用独立的临时数据库和合成服务。所有测试通过才允许发布镜像。[本地复现步骤](DEVELOPMENT.md#组合浏览器回归)

日志中的 `TIMING` 按视口记录各进程的分段耗时，单位为毫秒。`settings-` 开头的阶段来自单独运行的设置测试。启动段包含合成服务就绪、Chromium 启动和测试数据准备。比较总耗时应使用相同视口组合和 runner 环境，避免把并行阶段的时间相加。

浏览器回归从已登录差旅工作区的资源记录中去重统计脚本和样式，包括预加载依赖。Vite 在构建时为至少 1 KiB 的 JS、MJS 和 CSS 生成 9 级 gzip 副本。测试读取实际副本，逐字节校验解压内容再统计压缩大小，小文件按原始大小计。主入口脚本上限为 250,000 字节，含入口的全部首屏脚本上限为 375,000 字节，样式上限为 55,000 字节。超限时检查新依赖和按需加载范围。钉钉容器环境、管理员设置和打开 PDF 后的额外下载不在这个场景内。

## 后端测试分片

CI 的后端测试在两台 Ubuntu runner 上并行执行，每台使用四个 pytest worker。两个分片按 pytest 用例 ID 分工，每个用例执行一次，参数化用例各有独立 ID。后端 Lint 在第一组执行。后端两个分片、前端两个分片、完整浏览器任务和镜像验证全部成功后，推送工作流才启动发布任务。

本地 `make backend-test` 执行完整后端测试集。

## 发布标签和清单

构建任务只读仓库，将后端和 Web 镜像导出为含 OCI 清单的归档，载入后按本地镜像 ID 做冒烟验证，记录实际配置摘要。PR 到此结束。推送时，两份归档和验证记录通过同一次运行的临时构建产物传递，保留 1 天。发布任务按构建任务返回的产物 ID 下载，并对照构建任务输出的 SHA-256 校验文件。产物缺失或过期时需重跑整个工作流。

[发布脚本](../scripts/push_tested_image.py)先核对两份归档与冒烟验证的配置摘要，再用 Skopeo 并行复制原始压缩层，保留清单摘要。每次发布都使用独立的 `sha-<完整 commit SHA>-<run ID>-<attempt>` 标签。只有两份远端清单及配置摘要都与本地匹配，才按 digest 更新 `main` 或版本标签，并回读核对。

单个镜像推送收到 `unknown blob` 时，重推同一镜像和本次发布标签。推送成功后，若回读本次独立标签时收到 `manifest unknown`，只重读该标签，不重复上传。推送和回读各自最多重试两次，依次等待 5 秒和 15 秒。

其他错误、重试耗尽或摘要不一致都会终止发布。上述回读重试不适用于本地归档、`main` 或版本标签。

发布 `main` 前，工作流检查较新的发布是否已经进入标签更新阶段。较新任务已开始更新标签时，较早任务的重跑在推送前停止，即使较新任务只更新了一个标签，或之后上传 `release.json` 失败。较新任务在测试、构建或发布镜像校验阶段失败时，旧任务仍可继续。

镜像名直接根据 GitHub 的 `<owner>/<repository>` 自动生成并转为小写，不需要人工维护：

```text
ghcr.io/<owner>/<repository>-backend
ghcr.io/<owner>/<repository>-web
```

推送任务使用 GitHub 自动提供的临时 `GITHUB_TOKEN`。仓库检出使用 `contents: read`，查询本工作流的发布记录使用 `actions: read`，推送镜像使用 `packages: write`。首次发布后应在 GitHub Packages 中确认镜像与仓库的关联及所需可见性。[GitHub 镜像发布指南](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images) · [GHCR 文档](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

发布成功后，在对应运行的 `release-<完整 commit SHA>-<attempt>` 制品中下载 `release.json`。清单包含源码版本 `revision`、模型清单摘要 `model_manifest_sha256`、共用标签 `image_tag`，以及带 digest 的镜像引用 `backend_image` 和 `web_image`。工作流设置的保留期为 90 天，部署时应随备份保留清单。[服务器更新与备份](deployment/README.md#更新)

## OCR 模型

模型二进制不提交到 Git。后端 Dockerfile 在独立构建阶段读取 `backend/app/ocr/model_manifest.json`，从官方地址下载两套 PP-OCRv6 small ONNX 模型，校验归档与逐文件 SHA-256，再复制到最终镜像。

下载失败、hash 不一致、压缩包包含危险路径或文件集合不匹配都会终止构建。运行时只读取镜像中的固定模型目录，不联网下载，也不会回退到浮动版本。BuildKit 缓存以 manifest 和下载脚本为输入，普通业务代码变化通常可以复用模型层，缓存机制参考 [Docker Actions 缓存指南](https://docs.docker.com/build/ci/github-actions/cache/)。

## `.env` 处理

构建镜像不需要 `.env`。Web 镜像以仓库根目录为构建上下文，使用[根目录的过滤规则](../.dockerignore)。后端镜像以 `backend/` 为构建上下文，使用[后端的过滤规则](../backend/.dockerignore)。两者都排除 `.env`、`.env.*` 和项目的本地模型压缩包。工作流还会放入测试标记，检查最终镜像配置、历史层和前端静态文件，防止环境文件或凭据进入镜像。

钉钉凭据、`SESSION_SECRET`、端口和其他运行参数属于部署环境，应在运行容器时通过环境变量或受保护的 `env_file` 提供。仓库中的环境示例文件只提供键名与安全默认值；Compose 的 `.env` 插值与容器环境注入的区别见 [Docker 环境变量指南](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/)。由于 Actions 不执行部署，不需要配置 GitHub Environment、SSH key、生产 Secrets 或 `DEPLOY_ENABLED`。

## 镜像验证

构建任务写入合成的环境文件和私密导出样例，检查它们未进入成品。工作流加载最终的 `linux/amd64` 镜像，运行[镜像冒烟脚本](../scripts/smoke-images.sh)验证镜像权限、凭据隔离、空库和旧库迁移、离线 OCR、内存及 Web 代理。代理检查包含后端地址变化后恢复。脚本还在断网的只读后端容器中用 LibreOffice Calc 将合成中文报销单转换为 PDF，并核对中文标题、宽字符和回车分行说明的字符数与末尾标记，以及接近上限的明细金额与合计。标准和低内存 OCR 的核对步骤见[运行与运维](OPERATIONS.md#本地-ocr-制品上架步骤)。冒烟通过后才登录 GHCR 并推送镜像，再核对远端 digest。

冒烟日志中的 `Nginx reconnect timing` 分别记录新网段创建、Web 接入、替代后端开始监听和代理等待的秒数，以及探测次数和恢复结果。检查保持同一 Web 容器，替代后端使用不同 IP。代理必须返回预期内容，且从替代服务监听到它经代理写完响应的单调时钟耗时 `proxy_wait` 小于 10 秒。该上限只适用于合成恢复测试。镜像检查还对比 JS、MJS 和 CSS 的原始与 gzip 响应，核对解压内容、类型、静态文件长度和缓存协商，确认直接访问压缩副本返回 404，API 就绪响应保持未压缩。带内容哈希的静态资源仅在 200、206 或 304 响应时允许缓存一年。缺失资源的 404 响应返回 `Cache-Control: no-store`，镜像冒烟同时检查正常资源和缺失脚本。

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
