# 本地开发与联调

从源码首次启动见[项目 README](../README.md#本地启动)。联调前先[选择运行模式](#选择本地运行模式)。本文命令在仓库根目录执行。生产环境按[服务器部署](deployment/README.md)使用发布镜像。

## 代码与测试目录

前端报销页的入口是 [ReimburseView.vue](../frontend/src/views/ReimburseView.vue)。下表的前端目录相对于 `frontend/src/components/reimbursement/`，后端目录相对于 `backend/app/services/`。

| 改动内容 | 前端 | 后端 |
| --- | --- | --- |
| 当前单、代报、保存与回读 | `workspace/` | `reimbursement/` |
| 选择审批、核对出勤与补助 | `approvals/` | `oa/` 查询审批，`calendar/` 维护日历，`reimbursement/` 计算补助 |
| 上传、识别与关联材料 | `materials/` | `materials/`，票面解析在 `backend/app/ocr/` |
| 预览原件、费用单与票据汇总 | `preview/` | `reimbursement/` 校验预览内容，`materials/` 处理附件，共用渲染程序在服务根目录 |
| 核对与提交、异常恢复 | `submission/` 展示状态，`workspace/` 协调操作 | `submission/` 负责本地提交、恢复、清理和月度报销统计，`oa/` 负责钉钉审批创建与回查 |

前端扩展同一类功能时，先确认哪些规则由各入口共用。

- 新增材料用途时，在 [materialKinds.ts](../frontend/src/utils/materialKinds.ts) 核对用途标识、显示名和关联字段，在 [expenseProofs.ts](../frontend/src/utils/expenseProofs.ts) 维护材料要求。业务判断使用标识，中文名称只用于显示。
- 调整手机办理步骤时，用 [useReimbursementViewport.ts](../frontend/src/components/reimbursement/workspace/useReimbursementViewport.ts) 中的步骤标识定位，避免把差旅和普通费用的步骤序号写进校验逻辑。
- 员工查询复用 [EmployeeDirectorySearch.vue](../frontend/src/components/EmployeeDirectorySearch.vue)，选择与确认由各弹窗处理。两类 OA 模板共用 [OaTemplateCard.vue](../frontend/src/components/settings/OaTemplateCard.vue) 展示读取状态，分别维护字段校验和保存条件。

前端单测与被测文件放在一起，跨页面流程在 `frontend/src/views/` 回归。后端测试在 `backend/tests/` 下按上述五个服务目录归类。票面识别、数据库迁移和系统级检查分别放在 `ocr/`、`migrations/` 和 `system/`。共用文件位置由 [tests.paths](../backend/tests/paths.py) 提供，合成样本放在 `fixtures/`。

编写后端测试时，优先从 `tests.helpers` 复用以下数据和准备步骤。

- [OA 审批与存储](../backend/tests/helpers/oa.py)提供模拟工作流、草稿和提交任务。[普通费用审批](../backend/tests/helpers/general_oa.py)提供普通费用与采购审批模板，浏览器冒烟服务也从这里加载模拟工作流。[提交快照](../backend/tests/helpers/snapshots.py)用于构造差旅输入、审批和附件。
- [材料上传](../backend/tests/helpers/materials.py)负责准备草稿和上传文件，[票据生成器](../backend/tests/helpers/receipts.py)在内存中生成 PDF 和图片。
- [考勤日历](../backend/tests/helpers/attendance.py)提供年度通知和日历初始化步骤。[迁移配置](../backend/tests/helpers/migrations.py)每次创建独立的 Alembic 配置。

[conftest.py](../backend/tests/conftest.py) 中的 `enabled_manual_worker_client` 在应用启动时启用 OA 任务处理，同时让后台循环等待。测试可以显式调用 `run_once()` 控制任务执行时机。

## 避免重复回归

- **先确定规则及受影响的入口。** 写清哪些已有行为要保住，再顺着调用方查桌面与手机、首次操作与重试、保存与恢复、预览与提交中受影响的路径。沿用负责该规则的校验或状态来源。前端复用业务判断，界面按各自场景呈现。
- **跨状态改动先列验收清单。** 开始修改前，逐条写明初始状态、操作顺序和预期结果。涉及写入时，明确谁能操作、基于哪个版本、成功后应保存和返回什么，以及失败、超时或冲突后应保留什么、从哪一步继续。修复和评审共用同一份清单。
- **用完整操作验证异步结果。** 按影响覆盖正常成功、明确失败、仍在处理和结果未知。涉及保存或恢复时，把重试、迟到回包和刷新回读接着测，核对当前草稿与版本、已成功结果和下一步操作。批次进度的完成数与总数取自同一组实际参与该阶段的文件。
  并发测试应控制请求顺序。例如让 A 页保存成功后暂缓回包，等 B 页保存后再返回 A 页的响应，核对 A 页收到的版本号和内容都来自 A 页那次写入。
- **同时验证修复和原来正常的路径。** 把可复现的问题加到最贴近它的现有测试。触及识别规则时，用同一批彻底脱敏、保留票面布局与关键标签的样本对照改前改后，覆盖首次识别、重新识别和受影响的 PDF 补读，确认原本读对的字段仍正确。[识别与金额规则](PRODUCT_CONTRACT.md#文件解析和资源防护)
- **评审结论写明证据和范围。** 分清本次引入的回归、已有缺陷、需求调整和待复现风险。说明用什么入口、数据与操作确认过，以及哪些范围未验证。浏览器交互按实际操作验收。验收清单和适用回归均通过，且没有已知阻断问题时，本批即可收尾。[桌面、手机与评审](FRONTEND_UI_GUIDELINES.md#桌面手机与评审)
- **把同一规则维护在一处。** 金额、权限、数据校验与恢复条件写进业务契约。跨页面的交互原则与可见例外写进界面规范。实现细节由主题、组件和测试维护。新增条目时先判断它是否会改变用户操作、结果或验收，再决定是否需要补充说明。[业务契约](PRODUCT_CONTRACT.md) · [界面规范](FRONTEND_UI_GUIDELINES.md)

## 本地文件与清理

在仓库根目录运行 `make clean`，清理 pytest、Ruff 和 Python 字节码缓存，以及 `frontend/dist` 和根目录的 `node_modules`。
本机 `.env`、SQLite 数据、上传材料、OCR 模型、`backend/.venv` 和 `frontend/node_modules` 均已被 Git 忽略，清理时会保留。

临时导出的企业模板或诊断数据必须使用 `*.private.json` 或 `production-oa-*.json` 文件名，
这两类文件会在全仓库范围内被 Git 忽略，并从前后端 Docker 构建上下文排除。私密文件请放在源码和静态资源目录之外。Vite 开发服务额外拒绝这两种命名，构建不整目录复制 `public/`，只保留 `/project-icon.png`。新增静态资源优先从源码显式导入。

## 依赖与版本

- 前端提交 npm v3 `package-lock.json`，本地安装、CI 与容器构建统一使用 `npm ci --ignore-scripts`，构建阶段禁止改写锁文件。
- [前端依赖](../frontend/package.json)同时保留两个 TypeScript 版本。`@typescript/native` 提供 TypeScript 7 的原生 `tsc`，`typescript` 指向 TypeScript 6 API，供 `vue-tsc` 和 `typescript-eslint` 使用。`make frontend-typecheck` 同时检查原生项目和 Vue 组件。
- 本地开发和 CI 按 [.node-version](../.node-version) 选择 Node.js。Python 版本见 [.python-version](../backend/.python-version)，本地由 uv 管理，CI 读取同一文件。前端和后端的容器基础镜像见对应的 Dockerfile，两种语言的版本与开发和 CI 对齐。[前端 Dockerfile](../frontend/Dockerfile) · [后端 Dockerfile](../backend/Dockerfile)
- 后端业务请求使用 `httpx`，Starlette `TestClient` 使用测试依赖 `httpx2`。锁定版本见 [uv.lock](../backend/uv.lock)。
- 当前 npm 11 标准生成结果并未为全部依赖条目写入 `resolved`/`integrity`。这里不手工拼接 URL 或哈希，也不宣称具备完整的锁文件校验和覆盖；若上线环境把完整哈希作为供应链硬性要求，应在干净 npm 环境中重新生成并单独复核后再发布。
- 后端提交 `uv.lock`。本地安装、CI 安装和容器构建用 `--locked` 检查依赖声明和锁文件是否一致。测试和运行命令用 `--frozen` 读取已核对的锁文件。
- OCR 锁定 PaddleOCR 3.7.0、PaddleX 3.7.2 和 `opencv-contrib-python==4.10.0.84`。ONNX Runtime 不取消这条依赖链的版本约束，依据见 [PaddleOCR 打包配置](https://github.com/PaddlePaddle/PaddleOCR/blob/v3.7.0/pyproject.toml)和 [PaddleX 打包配置](https://github.com/PaddlePaddle/PaddleX/blob/v3.7.2/setup.py)。不要单独升级 OpenCV 或绕过约束；升级须成套更新兼容依赖和锁文件，并重跑二维码测试、支持平台的 OCR 运行时检查及镜像离线冒烟。

## 选择本地运行模式

三个启动脚本都使用本机服务。默认前端为 `http://127.0.0.1:5173`，后端为 `http://127.0.0.1:8000`，Vite 同源代理 `/api`。切换模式前先停止占用端口的旧服务。下表中的数据库和持久材料目录均相对于 `backend/data/`。

| 用途 | 命令 | 身份与配置 | 数据库 | 默认材料目录 |
| --- | --- | --- | --- | --- |
| 普通浏览器 | `make dev` | 固定合成管理员 | `dev.db` | `reimbursement-staging/` |
| [钉钉测试组织](#测试组织) | `make dev-dingtalk` | 测试应用变量或 `.env.dingtalk-dev` | `dev-dingtalk.db` | `reimbursement-staging/` |
| [正式公司本机联调](#使用正式公司配置在本机联调) | `make dev-dingtalk-prod` | 根目录 `.env` | `dev-dingtalk-prod.db` | `reimbursement-staging-prod/` |

**普通浏览器和钉钉测试组织默认共用材料目录。** 新建测试组织环境时，可在 `.env.dingtalk-dev` 中把 `REIMBURSEMENT_STAGING_DIR` 设为独立目录的绝对路径。已有材料时先核对数据库与原目录的对应关系。只改路径会使已有单据找不到原件。[普通启动脚本](../scripts/dev-backend.sh) · [钉钉启动脚本](../scripts/dev-dingtalk-backend.sh)

真实联调的 OA 开关取自对应配置。首次验证免登时保持 `DINGTALK_OA_WORKER_ENABLED=false`。启用后提交会创建目标组织的真实审批。

按[本地启动](../README.md#本地启动)安装依赖并准备模型。`make dev` 会检查模型、执行迁移并加载固定身份 `local-dev-user / 本地开发用户 / 本地开发部门`。需要分开看日志时，分别运行 `make dev-backend` 和 `make dev-frontend`。

### 使用源码 Compose 开发

若从源码用 Docker Compose 开发，新建环境使用 `.env.example` 的 `COMPOSE_PROJECT_NAME=dingtalk-travel-reimbursement-local`。已有环境先核对原项目名和数据库、材料卷，直接改名会让容器使用另一组卷。与正式服务共用 Docker 主机时，用独立配置和空闲端口，所有命令固定带同一个 `-p`，例如 `APP_ENV=development APP_PORT=18080 docker compose -p expense-local config --quiet`。确认未引用正式卷、真实凭据或后台接单配置后再启动。源码生产部署继续沿用实际生产项目名。

## 回归检查

按[项目验证要求](../AGENTS.md#验证要求)选择命令。后端全量测试默认使用 4 个进程，串行排查使用 `make backend-test BACKEND_TEST_WORKERS=0`。文档检查使用 `make docs-check` 核对 Git 跟踪的 Markdown 本地链接和标题锚点。接口参数、业务条件和命令示例还需与实际实现逐项比对。

并行用例隔离可写数据。串行用例复用数据时，在用例结束前将其恢复原状。异步测试以对应请求的响应或目标状态判断操作完成，避免依赖固定延时。

### 交互测试数据

前端报销测试共享[合成数据](../frontend/src/tests/fixtures/reimbursements.ts)中的草稿、材料、
会话和提交回执构造器。每次构造独立复制数据；嵌套字段覆盖会替换整个字段，测试须明确
提供所需的来源票据、手工费用、补助编辑状态及办理身份，避免依赖其他用例修改过的对象。
[网约车样本](../frontend/src/tests/fixtures/rideHailing.ts)为费用核对和行程匹配测试分别生成发票、费用及行程单。
验证异步回包顺序时，用 [deferred](../frontend/src/tests/deferred.ts) 为每次请求创建独立的 Promise。
保存与删除回读使用独立的后端序列化样例，保留空值、默认值、十进制表示和空引用省略；
不得用前端规范比较函数生成预期结果。响应丢失和真实并发差异仍分别验证。

### 组合浏览器回归

首次运行先用 `make browser-smoke-install` 安装 Chromium。报销单打印预览需要可从 `PATH` 执行的 `soffice`，以及 LibreOffice 能读取的 Noto Sans CJK SC 字体。生产镜像已内置两者。之后在仓库根目录运行：

```bash
make browser-smoke
```

以实际导出的 PDF 核对中文。若本机已装中文字体，预览里仍只剩数字或拉丁字母，先确认当前 `soffice` 能读取中文字体，尤其是精简的无界面版本。使用 Fontconfig 的版本可用 `FONTCONFIG_FILE` 指向含中文字体实际目录和可写缓存目录的配置，再运行 `make browser-smoke`。核对标题、姓名、费用说明及大写金额是否正常显示。

日常联调可用本机 LibreOffice。报销单预览涉及字体、换行、列宽或分页的改动，以本次按发布配置构建的后端 `linux/amd64` 镜像生成的 PDF 为验收依据。用含长项目名、多页明细的合成报销单检查首尾列显示和分页位置。[镜像本地复现](CI_AND_RELEASE.md#本地复现)

同时运行常规验证与浏览器回归时，使用 `make verify browser-smoke` 共用一次前端构建。浏览器输出的 `Startup assets` 记录主入口、首屏脚本总量及样式大小，计量范围和上限见[前端与双端回归](CI_AND_RELEASE.md#前端与双端回归)。

构建时分别聚合首屏用到的 Element Plus 控件和状态仓库，设置专用控件随设置页加载，报销记录、普通费用关联审批、OA 提交状态和已提交回执在首次展示时加载。

`make browser-smoke` 面向 macOS 和 Linux。先构建当前前端，执行公开资源、请求守卫和进程清理检查，再用锁定的 Playwright 和 Chromium 并行运行桌面（1440 px）、手机（390 px）和窄屏手机（320 px）三组。三组共用同一份构建产物，全部通过才算成功。浏览器安装独立于 `npm ci`。Playwright 版本变化后按[浏览器安装说明](https://playwright.dev/docs/browsers)重新安装，也可用 `BROWSER_SMOKE_EXECUTABLE_PATH` 指定已安装的 Chrome 或 Chromium。

本地可用 `make browser-smoke BROWSER_SMOKE_MODES=desktop` 单独复跑桌面场景，包含对应的设置测试。也可选 `mobile` 或 `narrow`。构建完成后，在 `frontend/` 运行 `npm run test:browser -- desktop` 可直接复跑。

推送前用 `make browser-smoke-ci` 检查已提交的本地 `HEAD`。命令打印本次验证的提交号，未提交改动不参与。Docker 首次联网安装依赖，后续可复用缓存。测试在断网的 Ubuntu 24.04（linux/amd64）容器中执行 `make browser-smoke`，与 CI 共用浏览器、字体和 LibreOffice 安装命令。容器退出后自动移除，失败截图等临时文件只在容器内保留。需要保留现场时用本机 `make browser-smoke`。

涉及焦点、布局或异步时序的偶发失败，先用旧版本验证触发条件，再反复测试受影响的操作，最后跑完整三组。

材料预览和付款凭证场景保留真实动画与点击。下拉选项等入场结束再点，关闭弹窗时等遮罩退出并确认弹窗已隐藏。对比耗时可查看同一视口的 `TIMING` 日志，分别比较 `materials-preview`、`payment-proof-travel` 和 `payment-proof-general`。

两笔费用共用付款凭证时，按费用说明定位操作行。确认关联、重新关联或解除关联后，等对应草稿的 PUT 成功且界面显示「已保存」，再核对焦点和服务端数据。取消操作仍需等过自动保存防抖期再回读，确认没有误写。

同一进程内的场景会复用草稿。测试应自行准备依赖的状态，尤其要在首次保存完成后再取对比快照。模拟写入失败时，等浏览器收到对应请求的失败响应再关闭页面，回读确认草稿版本未变，避免影响后续场景。

每个测试进程使用独立的操作系统临时目录、随机本地端口、SQLite 和 staging，执行当前 Alembic
迁移并准备合成模板。测试配置忽略 `.env` 和业务环境变量；浏览器不读取现有登录状态，
也不连接已经启动的开发或部署服务。后端使用合成审批和 Fake OCR，禁止外部钉钉请求、
OA worker 和审批创建。合成后端仍需加载行程单 PDF 解析，因此使用锁定的 `dev` 和 `ocr` 依赖。
现有预览、开发数据库和上传材料不会被复用或修改。

实际运行场景以[浏览器回归脚本](../frontend/tests/browser/smoke.mjs)为准。按本次改动补充人工检查时使用[界面验收清单](FRONTEND_UI_GUIDELINES.md#桌面手机与评审)。

检查结束后自动关闭浏览器和临时服务，超时强停覆盖服务子进程；成功时删除临时目录。
失败时打印保留目录，内含 `server.private.log`；页面可用时另存失败场景的 `*.private.png`。
每个测试进程的超时为 360 秒，随后执行有界退出清理，任一进程失败时命令返回非零退出码。
此命令验证附件预览生成和原件预览交互。原件单页渲染的失败模拟使用替代响应；真实 OCR 模型与钉钉／OA 使用对应专题检查。

### macOS arm64 本地 OCR 联调

Apple Silicon 可用锁定的 macOS arm64 CPU 依赖做本地测试。按普通浏览器步骤准备依赖和模型，再运行 `make ocr-runtime-check`。启动后访问 `http://127.0.0.1:8000/api/ready`，确认 HTTP 200 且 `data.checks.ocr` 为 `configured`。用脱敏独立票据核对日期、金额、类型和路线。生产资源和镜像检查按运维步骤执行。[OCR 制品检查](OPERATIONS.md#本地-ocr-制品上架步骤)

## 钉钉免登配置

后端使用固定的组织应用配置完成免登，浏览器只会读取 `DINGTALK_CLIENT_ID` 和
`DINGTALK_CORP_ID`；`DINGTALK_CLIENT_SECRET`、`DINGTALK_AGENT_ID` 与 `SESSION_SECRET`
只存在后端环境变量中。
联调应用需具备免登码换用户、读取员工及部门的权限，并配置实际访问地址。需要调试设置页时，在本机联调配置的 `ADMIN_USER_IDS` 中填写测试管理员的钉钉 userId，多个值用英文逗号分隔。生产权限和接单预检见[服务器部署](deployment/README.md#上线前检查)。

本地普通浏览器调试可以显式设置 `APP_ENV=development`、
`AUTH_MOCK_ENABLED=true` 和固定的 `AUTH_MOCK_USER_ID`、
`AUTH_MOCK_USER_NAME`、`AUTH_MOCK_DEPARTMENTS`。Mock 接口不接受请求传入的身份或管理员
标记，且生产配置发现 Mock 开启会直接拒绝启动。`.env.example` 默认关闭 Mock。HTTP 入口使用
`SESSION_COOKIE_SECURE=false`；只有确保所有用户入口都是 HTTPS 时才设为 `true`。生产环境仍需配置至少 32 字符的随机
`SESSION_SECRET`。

联调按公开配置、免登码换取 Session、读取当前身份的顺序检查。身份、CSRF、代报及草稿接口见 API 参考。[身份接口](API_REFERENCE.md#身份和设置) · [草稿接口](API_REFERENCE.md#工作区与草稿)

### 从钉钉测试真实 dev 免登

普通 `make dev-backend` 使用合成身份。Mock 模式在进程内拒绝钉钉 OpenAPI 和钉钉签名上传请求。需要联调真实免登时，可以创建
本机私密配置并填写真实组织应用信息：

```bash
cp .env.dingtalk-dev.example .env.dingtalk-dev
```

`.env.dingtalk-dev` 已被 Git 忽略，但不是必需文件：文件不存在时，脚本直接读取当前终端
已有的环境变量；显式设置 `DINGTALK_DEV_ENV_FILE` 后，指定文件不存在则拒绝启动。后端始终
要求真实的 `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`、`DINGTALK_CORP_ID` 和
`DINGTALK_AGENT_ID`。
开发配置中的 `SESSION_SECRET` 可留空，脚本会为本次进程生成随机值；重启后已有开发 Session
失效是预期行为。生产环境仍必须显式提供至少 32 字符的持久随机值。

#### 测试组织

运行 `make dev-dingtalk`，或分开运行 `make dev-dingtalk-backend` 和 `make dev-dingtalk-frontend`。上传临时目录为 `/tmp/dingtalk-travel-reimbursement-dingtalk-dev`。持久材料目录见[运行模式对照表](#选择本地运行模式)。

#### 使用正式公司配置在本机联调

运行 `make dev-dingtalk-prod`，或分开运行 `make dev-dingtalk-prod-backend` 和 `make dev-dingtalk-prod-frontend`。脚本固定使用[正式公司联调目录](#选择本地运行模式)和独立的会话 Cookie。新库仍需管理员确认模板目录。

#### 调试入口

两种真实免登模式都关闭 `AUTH_MOCK_ENABLED`，前端通过 Vite 将同源 `/api` 代理到本机后端。
联调前端显式设置 `VITE_DINGTALK_REMOTE_DEBUG=true`，按需动态加载锁定的
`dingtalk-h5-remote-debug@0.1.3`；只有钉钉调试平台生成的调试链接才会继续加载远程调试 SDK。
真实钉钉联调后端不启用 Uvicorn 热重载，以免 macOS 的重载子进程与图片/OCR 隔离子进程冲突；
修改后端代码后手动重启原来的联调命令。
普通 `dev-frontend`、测试和生产构建默认不初始化该工具。
PC 钉钉本机调试时，不配置 `DINGTALK_DEV_PUBLIC_HOST`，保持
`DINGTALK_DEV_COOKIE_SECURE=false`，在官方四端调试工具中填写
`http://127.0.0.1:5173`。如果改用外部 HTTPS 入口，则把
`DINGTALK_DEV_PUBLIC_HOST` 设置为不含协议、端口和路径的可信域名，将
`DINGTALK_DEV_COOKIE_SECURE=true`，并把该入口反向代理或安全隧道转发到前端端口；HTTPS
入口还必须支持 WebSocket 才能使用 Vite 热更新。若入口运行在本机，保持
`DINGTALK_DEV_BIND_ADDRESS=127.0.0.1`；只有可信代理从局域网连接时才改为 `0.0.0.0`。
最终必须从钉钉调试工具、工作台或钉钉内置浏览器打开配置地址，验证
`dd.requestAuthCode -> /api/auth/dingtalk -> /api/me`，而不是直接点击开发 Mock。
