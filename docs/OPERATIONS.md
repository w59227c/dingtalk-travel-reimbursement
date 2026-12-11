# 运行、排障与恢复

本文用于检查服务就绪、排查故障和恢复数据。安装、更新、回滚与正式接单见[服务器部署](deployment/README.md)。

- 服务启动和访问。[存活与就绪](#存活与就绪) · [入口与运行配置](#入口与运行配置)
- 日常运维与安全恢复。[资源排查](#资源排查) · [日志与诊断](#日志与诊断) · [备份与恢复](#备份与恢复)
- 专项处理。[OA 异常人工核对](#oa-异常人工核对) · [OCR 制品检查](#本地-ocr-制品上架步骤)

## 存活、就绪与部署边界

### 存活与就绪

- `GET /api/health` 只表示 FastAPI 进程存活，不访问依赖。
- `GET /api/ready` 检查 SQLite、迁移版本和关键表字段、Excel 模板、临时目录及持久暂存权限和空间、钉钉基础配置，以及已启用 OCR 的模型和依赖。响应只给出组件状态。模板和模型的内容校验可复用文件未变化时的结果，实际模型初始化和推理由启动自检完成。
- OCR 默认启用并纳入就绪检查；模型、固定 SHA 或锁定的 OCR 运行依赖不完整时返回 503，
  不会把缺少识别能力的实例标记为就绪。仅诊断或聚焦测试可显式设置 `OCR_ENABLED=false`。
- 生产启动会在独立受限子进程中完成一次真实模型初始化和空白图片推理；自检失败时 FastAPI 不接受流量。
- Compose 后端 healthcheck 使用 readiness，Web 容器等到后端可接单才启动，并同时检查首页和经代理访问的 `/api/ready`。
  Nginx 通过 Compose 网络的 Docker DNS 更新后端地址，单独重建后端后无需重启 Web。镜像以固定非 root 用户运行，后端没有宿主端口。

### 入口与运行配置

应用入口可以直接使用 HTTP，也可以放在 HTTP 或 HTTPS 反向代理之后。根目录源码部署示例默认
使用 `APP_BIND_ADDRESS=0.0.0.0`，便于员工设备直接访问；如果只允许本机反向代理访问，可改为 `127.0.0.1`。
Nginx 始终以同源方式提供 Vue 和 `/api`。`SESSION_COOKIE_SECURE=false` 兼容 HTTP；
只有所有浏览器入口都启用 HTTPS 时才应设为 `true`。

真实 `DINGTALK_CLIENT_SECRET` 和 `SESSION_SECRET` 由部署平台的 Secret 环境注入或受权限保护的
宿主机环境文件提供，不提交仓库、不进入镜像，也不要把会展开环境值的 Compose 配置输出保存或
发送。`.env.example` 提供键名和安全默认值，私密凭据留空。

应用 Nginx 关闭版本标识和含查询参数的访问日志，设置 CSP、`nosniff`、no-referrer 与受限
Permissions Policy；`/api`、认证和下载均为 `no-store`，仅 Vite 哈希资源长期缓存。它不依据
`remote_addr` 或调用方提供的 `X-Forwarded-For` 限流：认证、上传、OCR 和 Excel 的 IP/账号限流
由受控的入口层执行，入口层必须丢弃并重建外部转发头。正式材料与票据诊断上传请求均关闭 Nginx request
buffering，并使用同一请求总字节限制；无法避免的 client/proxy temp 路径位于 Web 容器受限 tmpfs，不写镜像层或宿主目录。
Web 容器以非 root、只读根文件系统、全部 capability drop、no-new-privileges、内存和 PID 上限运行。

收到 `408 / UPLOAD_RECEIVE_TIMEOUT` 时检查材料上传的网络及请求体接收时限。OCR 和钉钉附件上传使用各自的时限。[上传接收限制](TECHNICAL_REFERENCE.md#安全设计)
运行 `make nginx-policy-check` 可做仓库内静态策略检查。若本机安装了 Nginx，仍应在实际部署
环境对最终配置执行 `nginx -t`；本检查不冒充完整的 Nginx 解析验证。

根目录的源码 Compose 要求提供 `APP_ENV`，缺值时配置展开失败。`.env.example` 设为
`development`，`.env.production.example` 设为 `production`。服务器发布镜像的 Compose
在容器环境中直接固定 `APP_ENV=production`。生产启动仍会拒绝 Mock、占位凭据或过短的 Secret。

Compose 将上传缓存保留在 `/tmp/expense` 的 tmpfs，同时把报销原件、票据汇总 PDF 和待提交 Excel
保存在独立的 `reimbursement_staging` named volume（容器内固定为 `/app/staging`）。两者不能
相同或互相嵌套；不要把持久暂存路径改回 tmpfs。默认逻辑容量上限为 4 GiB，实际总量预留由
报销状态服务在数据库事务中执行。
后端只读容器为 LibreOffice 的进程套接字单独挂载有界 `/var/tmp`，预览文件仍在 `/tmp/expense` 中生成并清理。

## 运维与隐私

### 资源排查

- `OCR_MEMORY_PROFILE` 默认 `standard`。小内存测试机可用 `low`，需用实际业务样本核对密集小字。容器上限应与宿主可用内存一起评估。[OCR 运行配置](TECHNICAL_REFERENCE.md#ocr-运行配置) · [低内存测试机](deployment/README.md#低内存测试机)
- 小内存主机排查上传或 OCR 超时时，优先在一个长连接中读取 `/proc`、PSI 和对应 cgroup 的资源计数；避免每几秒重新启动 SSH、Docker CLI 或 Docker Compose 来采集状态，监测进程本身可能加剧内存回收与磁盘争用。累计 I/O、缺页和缓存回收计数须取同一时间段的差值，不得直接比较不同生命周期的累计总数来归因。
- 评估资源余量时同时检查宿主可用内存、内存/IO 压力、磁盘等待和 CPU 使用率；没有 OOM 或 CPU 平均值不高，不代表没有资源停顿。容器内存上限不是宿主物理内存预算，还须为操作系统、页缓存及其他服务保留余量。

### 日志与诊断

- 后端结构化日志记录请求编号、方法、路由模板、状态、耗时和安全错误类型。未匹配的路径显示 `(unmatched)`。钉钉
  OpenAPI 最终失败时另记录固定操作类型、HTTP 状态和经过字符白名单过滤的上游错误码，
  并通过固定 `failureKind` 区分请求超时和网络通信失败，以区分审批列表、审批详情、创建和附件操作。不记录钉钉响应正文、动态资源标识、查询
  参数、Cookie、票据 OCR 原文、证件号、票号或完整路线。Nginx access log 默认关闭；HTTP error log 输出到 `/dev/null`，因为其原生格式会附带无法脱敏的请求及上游 URL。代理错误仍向客户端返回真实 HTTP 状态，使用 HTTP/readiness 检查和容器状态发现代理故障；启动配置错误仍由 Nginx 向 stderr 报告。
- 审批候选查不到时，从系统设置的「出差审批诊断」核对目标审批、办理身份和查询范围。票据识别异常时，从「票据识别诊断」上传单份材料核对识别结果。两个入口的鉴权、资源上限和临时数据处理见[管理员审批诊断](TECHNICAL_REFERENCE.md#管理员审批诊断) · [票据诊断实现](TECHNICAL_REFERENCE.md#管理员票据识别诊断)。
- 管理员可在「系统设置 → 日志与排查」按时间、业务、结果和发起员工查看本企业的请求记录，也可按完整编号打开处理时间线。技术详情展示留存的调用尝试、重试、缓存观测和此前异常。系统事件展示 OCR 启动、服务就绪、OA 轮询、节假日同步和清理任务的通用故障与恢复。索引与业务库同目录，保留期最长 14 天。容器日志级别不影响采集。原始请求体和响应体不入索引。[技术参考](TECHNICAL_REFERENCE.md#请求排查)
- 请求记录覆盖已归属企业并写入诊断索引的事件。钉钉免登失败可按应用配置归属企业，断网或代理未转发给后端的请求需要从客户端或部署侧排查。系统事件来自应用接入的运行检查。代理、容器或启动命令先于应用失败时，由部署方查看容器状态和启动日志。
- 无服务器权限时，可在「日志与排查」的「请求记录」或「系统事件」页签设定范围，点击「导出日志」。排查单个请求时，可在结果摘要右侧下载此请求的时间线。下载的 `.private.json` 可直接交给排查人员或附到排查会话。文件达到上限时可缩小列表筛选重导，或按编号单独导出。
- 钉钉目录不可用时，可使用已有有效会话且能通过本地核验的系统管理员查看日志。按部门授权的管理员仍需核验当前部门归属。
- 未处理异常的日志保留 `INTERNAL_ERROR` 和安全异常类型，钉钉读取超时/网络异常保留固定 `failureKind=timeout/transport`；不记录异常正文、请求对象或 URL，OA 结果不确定时继续遵循回查和人工恢复要求。
- Uvicorn 的服务端异常日志同样通过安全 JSON 格式化，只保留异常类型；关闭其访问日志，不输出原始 traceback。SQLAlchemy 引擎另启用参数隐藏，避免数据库错误附带员工数据或业务绑定值。
- 服务启动和运行期间会清理遗留上传缓存；退出会立即清理当前 Session 尚未落入报销 staging 的缓存，不会越过报销权限和状态机删除持久文件。过期服务端 Session 在启动及请求期按 5 分钟门限清理。

### OA 异常人工核对

遇到 `MANUAL_REVIEW` 时按以下步骤处理。

1. 记录 `submissionId`、员工、模板、`oaCreateStartedAt`、错误码和已知 `processInstanceId`。
2. 若 OA 创建结果未知，在钉钉按发起人和创建时间查找候选。
3. 用持久的 `oa_request_json/hash` 比对全部已提交字段及发起身份，不能只看标题或金额。
4. 若 commit 结果未知，按空间、文件名、大小和哈希对应关系核对远端文件。
5. 明确存在 OA 时保留远端附件并补录结果。服务器先按冻结请求核验发起人、部门、全部表单字段和附件引用，再保存编号并恢复回读。
6. 只有明确无 OA 且明确的远端文件确属本任务时，才能批准孤儿回收。
7. 所有人工修改应记录操作者、时间、依据和最终结果。

员工在已有实例时可「重新核对」，实例未知时可到钉钉 OA「我发起的」查找。同笔费用等待原任务的结果，其他费用可另开报销。

管理员在「系统设置 → 异常提交恢复」填写提交编号，按证据选择「已找到审批」或「确认未创建」。核对说明记录核对位置、查询时间范围和结果。结果未知的远端附件须先二次核对。接口的适用状态和审计要求见[人工恢复与审计](TECHNICAL_REFERENCE.md#人工恢复与审计)。

更换记录后重新核对并填写。回读或附件清理仍在运行时，按当前处理中状态跟进。只有 `SUBMITTED` 表示成功提交已确认。操作失败时复制卡片里的请求编号排查。

清理失败转人工核对后，修复权限并重新确认可继续原任务。

### 备份与恢复

- SQLite 持久卷保存配置、Session、自动保存内容、附件元数据、模板目录、不可变提交快照、任务状态和远端操作检查点。原件、汇总 PDF 和 Excel 保存在独立 `reimbursement_staging` 持久卷。两个持久卷必须做一致性备份和恢复；只恢复一份会造成数据库哈希与文件不匹配，系统应停止提交而不是继续使用错误文件。短期 `sessions` 不作为业务恢复来源。
- 完整恢复演练应在隔离环境恢复同一时点的 SQLite 和 `reimbursement_staging`，执行当前 migration，运行 `/api/ready`，并核对草稿文件 SHA-256、提交快照和远端检查点。只恢复项目和设置的初始化演练不等于业务数据恢复。

## 本地 OCR 制品上架步骤

使用源码 Compose 时，按模型目录说明下载并校验制品，挂载 `OCR_MODEL_HOST_DIR`。发布镜像直接使用内置制品。本机 Apple Silicon 联调见开发文档。[模型目录](../backend/models/README.md) · [macOS OCR 联调](DEVELOPMENT.md#macos-arm64-本地-ocr-联调)

运行 `make ocr-models-check` 和 `make ocr-runtime-check`，部署后核对 `/api/ready` 并用脱敏独立票据抽查。修改推理或资源配置时另跑 `make ocr-runtime-check OCR_MEMORY_PROFILE=low`、`make ocr-memory-check` 和[离线镜像冒烟](CI_AND_RELEASE.md#镜像验证)。700 MiB 是固定合成内存回归的门槛，目标机仍需用业务样本验收完整服务资源。

服务器的域名和端口要求见[出口放行清单](deployment/NETWORK_EGRESS.md)。
