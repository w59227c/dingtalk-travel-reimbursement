# 服务器部署

适用于 Linux x86_64/amd64、支持 AVX 且已安装 Docker Compose v2 的服务器。镜像公开可拉取，服务器无需登录 GHCR；OCR 模型、Excel 模板和 Web 配置已包含在镜像中。

受限网络部署前，请按[生产服务器出口放行清单](NETWORK_EGRESS.md)分别开放应用运行与 Docker 拉取镜像所需的域名和端口。

## 首次部署

把本目录的 `compose.yaml` 和服务器的私密 `.env` 放在同一目录。

```text
/opt/dingtalk-travel-reimbursement/
├── compose.yaml
└── .env
```

本目录的 `compose.yaml` 即为 16C / 32 GiB 内存 / 100 GiB 磁盘准备的资源配置；将项目
根目录的 `.env.production.16c32g.example` 复制为同目录 `.env`。该配置为后端限制 12 核、16 GiB，
OCR 单槽使用 8 个 CPU 线程并限制为 8 GiB，Web 限制 1 核、256 MiB，持久材料逻辑上限为
30 GiB；剩余资源保留给宿主系统、Docker、页缓存、备份和突发任务。当前程序只允许一个 OCR
执行槽，不要把 `OCR_CONCURRENCY` 改成大于 1。低资源测试服务器可参考 `compose.dev.yaml`。

启动前，在私密 `.env` 中填写同一个钉钉企业内部应用的 `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`、`DINGTALK_CORP_ID` 和 `DINGTALK_AGENT_ID`，配置至少一个初始管理员 `ADMIN_USER_IDS`，并用 `openssl rand -hex 32` 生成 `SESSION_SECRET`。首次部署保持 `DINGTALK_OA_WORKER_ENABLED=false`。[权限和应用配置](../DINGTALK_OA_INTEGRATION_DESIGN.md#15-权限和应用配置)

从目标成功发布的 `release.json` 取得 `image_tag`。拉取和启动使用同一个标签，确保前后端来自同一次发布。

```bash
release_tag='<release.json 中的 image_tag>'
cd /opt/dingtalk-travel-reimbursement &&
  chmod 600 .env &&
  IMAGE_TAG="$release_tag" docker compose config --quiet &&
  IMAGE_TAG="$release_tag" docker compose pull &&
  IMAGE_TAG="$release_tag" docker compose up -d --pull never --wait --wait-timeout 300 &&
  docker compose ps
```

访问地址由 `.env` 中的 `APP_BIND_ADDRESS` 和 `APP_PORT` 决定。16C/32 GiB 示例默认监听 `127.0.0.1:8080`，供本机 HTTPS 反向代理访问，并启用 `SESSION_COOKIE_SECURE=true`。采用直接 HTTP 入口时，按实际网络配置绑定地址和端口，并将 `SESSION_COOKIE_SECURE` 设为 `false`。以下检查使用默认端口，修改后需同步替换：

```bash
curl -fsS http://127.0.0.1:8080/api/ready
docker compose logs --tail=100 backend web
```

### 启用 OA 提交

完成迁移、模板映射与权限预检，并核对待处理任务后，在实际传给后端的环境文件中设置 `DINGTALK_OA_WORKER_ENABLED=true`。默认使用 `.env`，设置 `APP_ENV_FILE` 时使用其指定文件。沿用当前已部署的标签重建容器，使后端读取新配置、Web 重新连接后端。[上线前检查](../DINGTALK_OA_INTEGRATION_DESIGN.md#201-上线前检查)

```bash
release_tag='<当前部署的 image_tag>'
IMAGE_TAG="$release_tag" docker compose up -d --force-recreate --pull never --no-build --wait --wait-timeout 300
```

在实际入口读取 `/api/config/public`，确认 `data.oaSubmissionEnabled` 为 `true`，再进行正式 OA 联调或接单。

## 更新

从目标成功发布的 `release.json` 取得 `image_tag`。先停止接单与后台处理（停止 `web`、`backend`），备份同一时点的 `sqlite_data` 和 `reimbursement_staging`。在现有备份记录里保存当前部署的 `image_tag`、两份镜像 digest 和私密配置，或随备份保留当前部署的发布清单。备份完成后执行以下命令。容器启动会自动迁移数据库。

```bash
release_tag='<release.json 中的 image_tag>'
cd /opt/dingtalk-travel-reimbursement &&
  IMAGE_TAG="$release_tag" docker compose pull &&
  IMAGE_TAG="$release_tag" docker compose up -d --pull never --wait --wait-timeout 300
```

日常升级无需编辑 `.env`。本次标签通过命令传入，拉取失败会停止命令。用 `docker compose images` 查看运行中的镜像；需要核对时，以发布清单中的两份 digest 为准。日后执行可能重建容器的命令时，沿用当前部署的标签。

### 迁移故障

早期 0029 升级中断后若重启报 `duplicate column name: kind`，先保留并一致性备份现状。包含恢复补丁的镜像会核验已有列定义再安全续跑，结构不一致时停止启动。新版 0029 失败时整体回滚。持续出现 I/O 错误时先排查存储，保留现场和原 `alembic_version`。[迁移修复与兼容细节](../DINGTALK_OA_INTEGRATION_DESIGN.md#数据库版本与历史兼容)

镜像入口在迁移前准备 `TEMP_DIR/.spool` 私有目录，并把它传给 SQLite 作为临时目录。只读根文件系统下，`/tmp/expense` 的 tmpfs 挂载会遮住镜像内预建的 `.spool`；有数据的材料表重建可能需要磁盘临时文件，因此不能等应用启动时再创建。旧镜像因 `SQLITE_IOERR_GETTEMPPATH`（6410，表面报 `disk I/O error`）失败时，使用本目录 `env_file` 配置可暂在 `.env` 设置 `TMPDIR=/tmp/expense` 后重新创建容器；只用于 Compose 插值、没有传入容器的变量不会生效。新镜像自动准备目录，无需这项临时设置。

### OCR 配置兼容

OCR 镜像内置经过校验的 PP-OCRv6 small ONNX 模型，默认使用 ONNX Runtime CPU。旧 `.env` 的 `OCR_ENGINE=paddle_static` 由新版映射到默认引擎，镜像内模型路径保持兼容。`OCR_CPU_THREADS` 控制每个模型的算子线程数，使用目标服务器的批量样本决定线程配置。

## 低内存测试机

默认 `OCR_MEMORY_PROFILE=standard` 适用于正常资源配置。约 2 核、1.6 GiB 的测试主机可使用本目录的 `compose.low-memory.yaml` 作为覆盖配置：后端限制为 1 GiB / 1.5 核、OCR 算子 2 线程、BLAS 1 线程，并启用 `OCR_MEMORY_PROFILE=low`。该模式减少检测工作图及模型临时缓存内存，保留原始材料与相同模型，密集小字可能漏检，须核对业务样本；这不是对任意允许上传文件的内存保证。

必须先确认目标镜像已支持 `OCR_MEMORY_PROFILE`，再按上方更新流程备份并启用覆盖。将低内存覆盖文件放到服务器 `compose.yaml` 同目录并命名为 `compose.override.yaml`，Docker Compose 会自动合并。若已有同名文件，先保留并合并原配置。

```bash
release_tag='<当前部署的 image_tag>'
IMAGE_TAG="$release_tag" docker compose config --quiet &&
  IMAGE_TAG="$release_tag" docker compose up -d --pull never --wait --wait-timeout 300
```

移除低内存覆盖配置并重建容器即可恢复基础配置。宿主仍须为操作系统、Web、文件校验进程和页缓存保留内存。以批量业务样本实测宿主 MemAvailable、PSI 和 cgroup OOM 计数。正式服务器继续使用标准模式，低内存配置仅供测试机按需启用。

## 回滚

先停止接单及 worker，记录当前数据库 revision，并核对目标后端镜像的 `alembic heads`、数据库约束和快照格式兼容性。**不能仅改镜像标签就跨数据库版本回滚**：旧镜像无法识别新 revision，启动时的 `alembic upgrade head` 会失败；部分降级还会因业务记录或审计证据而被明确拒绝。

即使数据库 revision 相同，也须核对目标镜像能读取现有快照、模板映射、普通费用科目、材料和跨部门工作区。版本 13 的编号快照会阻止降到 0029 或更早版本。保留现有数据时，目标镜像须支持已写入的全部格式。[当前 revision、降级限制和快照格式](../DINGTALK_OA_INTEGRATION_DESIGN.md#数据库版本与历史兼容)

确认目标镜像支持当前数据库和已保存快照后，从目标发布的 `release.json` 或部署备份中取得 `image_tag`，代入上方更新命令。新发布的标签包含本次执行编号，同一提交重新发布时仍能选回原来通过验证的那一对镜像。Actions 发布清单保留 90 天，长期回滚以部署备份保存的标签和 digest 为准。

历史发布可能只有版本标签或 `sha-<完整 commit>`。如果拉取的 digest 与备份或发布清单不符，可把已记录的两个完整 `仓库@sha256:…` 引用填入下面的变量并执行。两次拉取与打标都成功后，将 `.env` 的 `IMAGE_TAG` 设为 `local-rollback`，通过现有 Compose 启动本机刚拉取的镜像。

```bash
backend_release='<backend_image 完整引用>'
web_release='<web_image 完整引用>'
docker pull "$backend_release" && docker pull "$web_release" &&
  docker tag "$backend_release" "${backend_release%@*}:local-rollback" &&
  docker tag "$web_release" "${web_release%@*}:local-rollback"
```

```bash
docker compose up -d --pull never --no-build --wait --wait-timeout 300
```

恢复跟随主线时，按日常更新步骤使用最新一次成功发布的标签拉取和启动。

存在数据库版本或快照不兼容时，优先发布修复版本。确需恢复旧版本，应在停机状态下同时恢复升级前同一时点的 SQLite、staging 与匹配镜像，保留当前数据副本供审计；恢复后先保持 `DINGTALK_OA_WORKER_ENABLED=false`，核对备份之后已经发生的钉钉提交、附件与检查点，再决定恢复接单。不要强改 `alembic_version`、强行丢弃证据或只恢复一个持久卷。

回滚至旧 Paddle 镜像时，从 `.env` 移除 `OCR_ENGINE=onnxruntime` 或改为 `paddle_static`，让旧镜像按原配置启动。

## 数据

`sqlite_data` 保存数据库，`reimbursement_staging` 保存报销附件和生成文件。升级或重建容器不会删除它们；不要执行 `docker compose down -v`。这两个 volume 应在同一时间点一起备份。

完整恢复演练、就绪检查和提交核对步骤见[运行与运维](../OPERATIONS.md#备份与恢复)。
