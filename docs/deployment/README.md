# 服务器部署

适用于 Linux x86_64/amd64、支持 AVX 且已安装 Docker Compose v2 的服务器。发布镜像已包含 OCR 模型、Excel 模板和 Web 配置。公开镜像可匿名拉取。使用私有镜像时，先为部署主机配置 GHCR 读取权限。

受限网络部署前，请按[生产服务器出口放行清单](NETWORK_EGRESS.md)分别开放应用运行与 Docker 拉取镜像所需的域名和端口。

[首次部署](#首次部署) · [更新](#更新) · [回滚](#回滚) · [正式 OA 验收](#正式-oa-验收) · [备用源码部署](#备用源码部署)

## 首次部署

先用 `docker compose ls` 核对同机已有项目。项目名决定服务和命名卷的归属。下表列出未另行指定项目名时的组合。

| 用途 | Compose 文件与环境样例 | 项目名 |
| --- | --- | --- |
| 正式发布镜像 | [compose.yaml](compose.yaml) 与 [16C / 32 GiB 样例](../../.env.production.16c32g.example) | `dingtalk-travel-reimbursement` |
| 独立测试镜像环境 | [compose.dev.yaml](compose.dev.yaml) 与 [最小生产样例](../../.env.production.example) | `dingtalk-travel-reimbursement-test` |
| 本地源码开发 | [docker-compose.yml](../../docker-compose.yml) 与 [开发样例](../../.env.example) | `dingtalk-travel-reimbursement-local` |

**源码 Compose 与正式发布镜像的默认项目名相同。** 本地开发的独立项目名来自开发样例的 `COMPOSE_PROJECT_NAME`。同机测试必须另用项目名、两份独立数据卷和空闲端口。已有测试主机升级时如需复用旧测试卷，固定传入 `-p 原项目名` 或设置原 `COMPOSE_PROJECT_NAME`，先确认它不属于正式项目。

测试服务器仍以生产模式启动。`compose.dev.yaml` 固定读取同目录的 `.env`。复制最小生产样例为 `.env`，填写测试专用的应用和管理员等必填配置，并将目标发布清单的 `image_tag` 写入 `IMAGE_TAG`。此组合默认限制后端 3 GiB、128 个进程，Web 128 MiB、64 个进程。复用 16C 样例会覆盖这些限制。

同机测试时在测试目录的 `.env` 里设置 `APP_BIND_ADDRESS=127.0.0.1` 和空闲端口，例如 `APP_PORT=18080`。测试前设置 `DINGTALK_OA_WORKER_ENABLED=false` 和 `ATTENDANCE_CALENDAR_SYNC_ENABLED=false`，再运行 `env -u IMAGE_TAG docker compose -f compose.dev.yaml config --images` 核对两份镜像。后续拉取和启动沿用同一文件、项目名和 `env -u IMAGE_TAG` 前缀。整库恢复另见[整库恢复的开放条件](../OPERATIONS.md#整库恢复的开放条件)。

### 配置并启动正式镜像

把本目录的 `compose.yaml` 放入部署目录。首次部署时，将仓库根目录的 `.env.production.16c32g.example` 复制为部署目录的 `.env`。

```text
/opt/dingtalk-travel-reimbursement/
├── compose.yaml
└── .env
```

这套配置面向 16 核、32 GiB 内存、100 GiB 磁盘的服务器。后端限制为 12 核、16 GiB，Web 限制为 1 核、256 MiB，持久材料逻辑上限为 30 GiB。OCR 使用 8 个 CPU 线程，工作进程上限为 8 GiB。保持 `OCR_CONCURRENCY=1`。剩余资源留给宿主系统、Docker、页缓存、备份和突发任务。

启动前，在私密 `.env` 中填写同一个钉钉企业内部应用的 `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`、`DINGTALK_CORP_ID` 和 `DINGTALK_AGENT_ID`，配置至少一个初始管理员 `ADMIN_USER_IDS`，并用 `openssl rand -hex 32` 生成 `SESSION_SECRET`。首次部署保持 `DINGTALK_OA_WORKER_ENABLED=false`。[权限和应用配置](../TECHNICAL_REFERENCE.md#权限和应用配置)

从目标发布清单取得 `image_tag`，写入 `.env` 的 `IMAGE_TAG`。通过 `env -u IMAGE_TAG` 运行 Compose，使它读取部署目录的标签，避免终端已导出的旧值覆盖 `.env`。缺少标签时 Compose 会停止。将旧配置中的 `IMAGE_TAG=main` 换成发布标签。拉取前检查 `config --images` 输出的两个仓库和标签是否与清单一致。[发布标签和清单](../CI_AND_RELEASE.md#发布标签和清单)

```bash
cd /opt/dingtalk-travel-reimbursement &&
  chmod 600 .env &&
  env -u IMAGE_TAG docker compose config --images
```

核对两份镜像后，在同一目录执行。

```bash
env -u IMAGE_TAG docker compose pull &&
  env -u IMAGE_TAG docker compose up -d --pull never --wait --wait-timeout 300 &&
  env -u IMAGE_TAG docker compose ps
```

访问地址由 `.env` 中的 `APP_BIND_ADDRESS` 和 `APP_PORT` 决定。16C/32 GiB 示例默认监听 `127.0.0.1:8080`，供本机 HTTPS 反向代理访问，并启用 `SESSION_COOKIE_SECURE=true`。采用直接 HTTP 入口时，按实际网络配置绑定地址和端口，并将 `SESSION_COOKIE_SECURE` 设为 `false`。以下检查使用默认端口，修改后需同步替换：

```bash
curl -fsS http://127.0.0.1:8080/api/ready
env -u IMAGE_TAG docker compose logs --tail=100 backend web
```

### 启用 OA 提交

完成迁移、模板映射与权限预检，并核对待处理任务后，在后端实际读取的环境文件中设置 `DINGTALK_OA_WORKER_ENABLED=true`。正式 `compose.yaml` 默认使用 `.env`。若指定 `APP_ENV_FILE`，在指定文件中修改 worker 设置，端口和容器资源仍由 Compose 读取的变量决定。沿用当前部署的标签重建容器。[上线前检查](#上线前检查)

```bash
env -u IMAGE_TAG docker compose up -d --force-recreate --pull never --no-build --wait --wait-timeout 300
```

在实际入口读取 `/api/config/public`，确认 `data.oaSubmissionEnabled` 为 `true`，再进行正式 OA 联调或接单。

## 更新

**升级前核对管理员名单。** 旧版按员工追加的管理员名单没有企业标识。请先用原企业的管理员账号在受控环境核对授权，确认至少一个配置在 `ADMIN_USER_IDS` 中的初始管理员能登录。升级后由初始管理员在设置中按当前企业重新选择这些员工并保存，核实其权限。已有按部门的授权继续有效。旧全局记录保留在数据库中，不能直接复制到新企业。回滚到旧版本前也须复核旧名单，避免已撤销的权限重新生效。

每个企业使用独立的数据库和暂存卷。恢复时核对企业配置与备份来源，切勿只更改企业凭据继续使用另一企业的卷。

从目标成功发布的 `release.json` 取得 `image_tag`。先停止接单与后台处理（停止 `web`、`backend`），备份同一时点的 `sqlite_data` 和 `reimbursement_staging`。在现有备份记录里保存当前部署的 `image_tag`、两份镜像 digest 和私密配置，或随备份保留当前部署的发布清单。备份完成后，将目标标签写入 `.env` 的 `IMAGE_TAG`，按首次部署中的命令核对 `config --images` 输出。确认两份镜像都属于目标发布后，在部署目录执行以下命令。容器启动会自动迁移数据库。

```bash
env -u IMAGE_TAG docker compose pull &&
  env -u IMAGE_TAG docker compose up -d --pull never --wait --wait-timeout 300
```

拉取失败会停止命令。若放弃升级，将 `.env` 的标签恢复为备份记录中的原值。用 `env -u IMAGE_TAG docker compose images` 查看运行中的镜像，需要核对时以发布清单中的两份 digest 为准。

启用连续附件预览的版本需同步更新后端 Compose 配置，保留只读根文件系统及新版 `compose.yaml` 中专用于 LibreOffice 套接字的 `/var/tmp` 临时挂载。

### 迁移故障

遇到旧库升级错误时先保留现场并一致性备份，记录原 `alembic_version`。包含修复的镜像可核验并续跑早期 0029 留下的匹配结构。持续出现 I/O 错误时先排查存储。[迁移修复与兼容细节](../TECHNICAL_REFERENCE.md#数据库版本与历史兼容)

旧镜像报 `SQLITE_IOERR_GETTEMPPATH`（6410）时，可在实际传给后端的环境文件中暂设 `TMPDIR=/tmp/expense` 后重建容器。当前镜像在迁移前自动准备临时目录。

### OCR 配置兼容

OCR 镜像内置经过校验的 PP-OCRv6 small ONNX 模型，默认使用 ONNX Runtime CPU。旧 `.env` 的 `OCR_ENGINE=paddle_static` 由新版映射到默认引擎，镜像内模型路径保持兼容。`OCR_CPU_THREADS` 控制每个模型的算子线程数，使用目标服务器的批量样本决定线程配置。

## 低内存测试机

默认 `OCR_MEMORY_PROFILE=standard` 适用于正常资源配置。约 2 核、1.6 GiB 的测试主机可使用本目录的 `compose.low-memory.yaml` 作为覆盖配置：后端限制为 1 GiB / 1.5 核、OCR 算子 2 线程、BLAS 1 线程，并启用 `OCR_MEMORY_PROFILE=low`。该模式减少检测工作图及模型临时缓存内存，保留原始材料与相同模型，密集小字可能漏检，须核对业务样本；这不是对任意允许上传文件的内存保证。

必须先确认目标镜像已支持 `OCR_MEMORY_PROFILE`，再按上方更新流程备份并启用覆盖。将低内存覆盖文件放到服务器 `compose.yaml` 同目录并命名为 `compose.override.yaml`，Docker Compose 会自动合并。若已有同名文件，先保留并合并原配置。

```bash
env -u IMAGE_TAG docker compose config --quiet &&
  env -u IMAGE_TAG docker compose up -d --pull never --wait --wait-timeout 300
```

移除低内存覆盖配置并重建容器即可恢复基础配置。宿主仍须为操作系统、Web、文件校验进程和页缓存保留内存。以批量业务样本实测宿主 MemAvailable、PSI 和 cgroup OOM 计数。正式服务器继续使用标准模式，低内存配置仅供测试机按需启用。

## 回滚

新差旅快照在每条关联审批中记录 `categoryRuleVersion=2`，动态出差类别还记录 `sourceTravelTypeLabel`。即使数据库 revision 相同，旧后端也可能拒绝包含这些字段的快照。回滚前应在隔离副本中验证目标版本能读取已有快照并恢复在途任务。保留快照原文和哈希，不能删字段绕过校验。[快照兼容规则](../TECHNICAL_REFERENCE.md#一次创建正式-oa)

先停止接单及 worker，记录当前数据库 revision，并核对目标后端镜像的 `alembic heads`、数据库约束和快照格式兼容性。**不能仅改镜像标签就跨数据库版本回滚**：旧镜像无法识别新 revision，启动时的 `alembic upgrade head` 会失败；部分降级还会因业务记录或审计证据而被明确拒绝。

数据库 revision 相同时仍需核对快照、模板映射、普通费用科目、材料和跨部门工作区的兼容性。[当前 revision、降级限制和快照格式](../TECHNICAL_REFERENCE.md#数据库版本与历史兼容)

确认兼容后，从目标发布的 `release.json` 或部署备份取得 `image_tag`，写入部署目录 `.env` 的 `IMAGE_TAG`。按更新步骤核对两份镜像，再拉取及启动。长期回滚使用部署备份里的标签和 digest。[发布标签和清单](../CI_AND_RELEASE.md#发布标签和清单)

历史发布可能只有版本标签或 `sha-<完整 commit>`。如果拉取的 digest 与备份或发布清单不符，可把已记录的两个完整 `仓库@sha256:…` 引用填入下面的变量并执行。两次拉取与打标都成功后，将 `.env` 的 `IMAGE_TAG` 设为 `local-rollback`，通过现有 Compose 启动本机刚拉取的镜像。

```bash
backend_release='<backend_image 完整引用>'
web_release='<web_image 完整引用>'
docker pull "$backend_release" && docker pull "$web_release" &&
  docker tag "$backend_release" "${backend_release%@*}:local-rollback" &&
  docker tag "$web_release" "${web_release%@*}:local-rollback"
```

```bash
env -u IMAGE_TAG docker compose up -d --pull never --no-build --wait --wait-timeout 300
```

恢复跟随主线时，按日常更新步骤使用最新一次成功发布的标签拉取和启动。

存在数据库版本或快照不兼容时，优先发布修复版本。确需恢复旧版本，应在停机状态下同时恢复升级前同一时点的 SQLite、staging 与匹配镜像，保留当前数据副本供审计；恢复后先保持 `DINGTALK_OA_WORKER_ENABLED=false`，核对备份之后已经发生的钉钉提交、附件与检查点，再决定恢复接单。不要强改 `alembic_version`、强行丢弃证据或只恢复一个持久卷。

回滚至旧 Paddle 镜像时，从 `.env` 移除 `OCR_ENGINE=onnxruntime` 或改为 `paddle_static`，让旧镜像按原配置启动。

## 数据

`sqlite_data` 保存数据库，`reimbursement_staging` 保存报销附件和生成文件。升级或重建容器不会删除它们；不要执行 `docker compose down -v`。这两个 volume 应在同一时间点一起备份。

完整恢复演练、就绪检查和提交核对步骤见[运行与运维](../OPERATIONS.md#备份与恢复)。

## 正式 OA 验收

### 上线前检查

- [ ] 已轮换所有曾在对话、日志或临时脚本中出现过的测试 Secret；
- [ ] 生产配置只通过受控环境变量或密钥系统注入，仓库没有真实凭证；
- [ ] 已按实际启用的接口开通相应权限，包括启用姓名查询时所需的通讯录搜索权限。应用可见范围和可信域名正确。[权限和应用配置](../TECHNICAL_REFERENCE.md#权限和应用配置)
- [ ] 生产 `processCode`、AgentId、CorpId 确认属于同一企业应用；
- [ ] 已确认生产报销模板可通过钉钉普通 OA API 发起。管理员已完成 inspect、报销基础字段、代报的报销人和报销部门、出差公司和预算来源的映射，以及 Schema 指纹确认。
- [ ] 每个出差模板的日期字段、出差类别选项和关联控件允许范围已经确认；
- [ ] 启用[普通费用报销](../PRODUCT_CONTRACT.md#普通费用报销)时，已单独确认普通费用模板及指纹。用本人身份在桌面和手机核对报销主体、预算代码、逐笔费用科目及材料要求。分别在未关联审批和已关联本人审批时核对报销单及票据汇总预览，无需额外发起真实 OA。
- [ ] 钉钉模板的审批人、条件分支和抄送已经由业务负责人检查；
- [ ] 已核对各出差模板返回的实际抄送操作和接收人，正反样本验证只有实际接收人能代报。授权与草稿切换已分别在桌面和移动端验收。
- [ ] Excel 正式模板已用 Microsoft Excel 验证打开与打印。预算代码、补助规则和费用类别通过业务验收。[业务验收依赖](../PRODUCT_CONTRACT.md#业务验收依赖)
- [ ] 已向员工说明统一上传的用途确认、行程自动匹配与人工确认、单张票据超过 500 元的付款凭证规则、铁路豁免及金额按人民币填写的口径。
- [ ] SQLite 已迁移到[当前 head](../TECHNICAL_REFERENCE.md#数据库版本与历史兼容)，SQLite 与 staging 持久卷均可备份恢复；
- [ ] 部署文件仍保持 `DINGTALK_OA_WORKER_ENABLED=false`，未在预检前消费正式任务；
- [ ] 已列出所有非终态 submission，没有任何未经确认便会在 worker 开启后被处理的历史任务；
- [ ] 在原生 Linux/amd64 目标机核对断网启动、持久卷恢复和实际 HTTP/HTTPS 入口。用脱敏独立票据验证 OCR 与可用资源，`/api/ready` 正常。
- [ ] 完整自动测试、类型检查、Lint、构建、Compose 和 Nginx 门禁通过；
- [ ] 请求日志可按请求 ID 检索；业务任务及恢复依据通过受权访问的任务状态和恢复审计定位，不要求普通日志输出 `submissionId`。`MANUAL_REVIEW` 有明确值班责任人；
- [ ] 若配置详情 URL，已分别在实际使用的 PC 和移动端钉钉验证；否则保留通用审批入口。
- [ ] 准备单次真实综合验收时，再显式设置 `DINGTALK_OA_WORKER_ENABLED=true`，并确认租约覆盖单次远端超时和检查点余量。

### 一次真实提交演练

以下演练以差旅报销为例，只发起一次经确认的正式提交。执行前由业务负责人确认：

- 测试员工和当前部门；
- 报销模板和出差模板；
- 至少一张属于该员工、状态为已完成且同意的出差审批；
- 至少两份脱敏原始文件，覆盖票据/发票和只附加材料；
- 所属公司、预算代码、日期、金额和补助；
- 本次会真正启动测试模板的审批流，审批人已知情。

验收步骤：

1. 从钉钉工作台进入 H5 并免登；
2. 页面自动恢复或准备报销，选择或重新确认本人已通过的出差审批，确认公司/预算只读带入且项目标签正确；检查多选限制；
3. 统一上传多份原件，核对阶段进度、用途分类、单列表预览和编辑；确认不明确用途，核对行程候选元信息和推荐；验证网约车缺行程单、住宿缺住宿明细文件、需要付款凭证的单张票据未关联凭证均阻止提交，按费用定位补齐后解除限制；
4. 填写一部分内容并等待“已保存”，刷新确认费用、材料引用、关联审批及补助恢复；
5. 在核对页打开「报销单.xlsx」，检查姓名、部门、预算代码项目、费用行、补助、合计及中文显示。打开「票据汇总.pdf」，检查原件完整、顺序正确。分别从预览工具栏下载 `.xlsx` 和 `.pdf`，核对格式与文件名。境外样本核对管理员设置的每日标准及自动计算总额。用快照重新生成 Excel 时，以关键单元格核对内容。工作簿的时间元数据可能导致整体哈希变化。
6. 点击一次正式提交，等待最新内容保存和确认，不在处理中另建报销；
7. 观察状态经过校验、生成、上传、创建和回读，最终成为 `SUBMITTED`；
8. 打开钉钉 OA，逐项核对[模板映射与实际值](../TECHNICAL_REFERENCE.md#报销模板固定业务字段)。使用日期区间控件时核对起止日期和时长，已映射报销人或报销部门时一并核对。
9. 确认关联审批可打开正确出差实例；
10. 确认附件恰好为票据汇总 PDF、最终 Excel，并逐个预览/下载；检查汇总页数、发票与关联材料顺序、图像完整性和实际打印可读性；
11. 刷新页面，再用同一办理身份从另一浏览器打开原单。通过[只读查询](../API_REFERENCE.md#正式提交和恢复)核对提交编号和审批实例均未变化，确认钉钉只有一张 OA。不要在正式演练中再次发送提交请求。
12. 确认服务器本地副本随后被安全清理，OA 中远端附件仍可正常访问；
13. 在受控业务界面核对审批业务编号和实例 ID。验收记录只保留版本、测试时间和脱敏的检查结果，排查时用请求编号关联。日志和验收记录不得包含审批标识、凭据、员工信息、生产材料哈希或票据正文。

只有这一项综合验收和全部代码门禁都通过后，才能把当前集成标记为可投入生产使用。

## 备用源码部署

源码部署使用仓库根目录的 Compose 配置和已校验的宿主模型。以下命令在仓库根目录执行。[模型目录](../../backend/models/README.md)

目标服务器使用 Linux x86_64/amd64。Apple Silicon Mac 上的 Docker Compose 会通过
`TARGET_PLATFORM=linux/amd64` 将前后端统一构建为目标架构；本机运行时使用模拟架构，适合
构建和联调，不建议承担正式 OCR：

```bash
cp .env.production.example .env
chmod 600 .env
# 填写钉钉应用凭据和 AgentId、管理员 userId，并用 `openssl rand -hex 32` 生成 SESSION_SECRET
make deploy
```

`make deploy` 会先检查 Compose 展开、Nginx 安全策略和本地 OCR 模型，再构建并等待容器
健康检查通过；可用 `make logs` 查看日志。只想预检而不启动时执行 `make deploy-check`。随后验证
`http://127.0.0.1:8080/api/ready`。如需其他设备直接使用 HTTP，还需在 `.env` 中设置合适的
`APP_BIND_ADDRESS`；如需反向代理，可选用 HTTP 或 HTTPS 入口。发布前可执行
`make verify`，一次完成后端测试/Lint、前端测试/类型检查/Lint/构建和部署静态检查。

首次启动保持 `DINGTALK_OA_WORKER_ENABLED=false`。通过上线前检查并确认接单时，在仓库根目录的 `.env` 中将其设为 `true`，重新运行 `make deploy`，再核对实际入口的 `/api/config/public` 中 `data.oaSubmissionEnabled`。[上线前检查](#上线前检查) · [worker 行为](../TECHNICAL_REFERENCE.md#运行方式)
