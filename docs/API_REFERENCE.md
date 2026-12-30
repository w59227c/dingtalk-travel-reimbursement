# 报销系统与钉钉接口参考

本参考涵盖报销服务接口和钉钉外部调用。工作区一致性、快照、任务恢复及清理规则见[技术参考](TECHNICAL_REFERENCE.md)。

- 本系统接口。[健康检查](#健康检查) · [身份和设置](#身份和设置) · [模板目录](#模板目录) · [自动保存和持久文件](#自动保存和持久文件) · [票据分类关键词](#费用类别与票据分类关键词) · [节假日与调休](#节假日与调休) · [正式提交和恢复](#正式提交和恢复) · [日志与排查](#日志与排查)
- 外部调用。[钉钉接口调用清单](#钉钉接口调用清单) · [调用诊断与恢复](#调用诊断与恢复)

## 本系统 API

以下接口均带 `/api` 前缀。健康检查、公共配置和登录入口可在登录前访问。其他业务接口校验有效 Session。登录后的 POST、PUT、PATCH 和 DELETE 均须传 `X-CSRF-Token`，包括只读查询和预览。管理员接口额外校验管理员权限。钉钉原生 Excel 下载通过签名凭证校验所绑定的有效 Session。

草稿和材料写入在最终事务内复核原会话，管理员人工恢复还会复核实际登录人的管理员授权。等待期间原会话失效返回 401，授权已撤销返回 403。已经提交的任务继续按原状态机处理。

开发 OpenAPI 记录核心登录、草稿、材料及提交的成功信封。参数校验失败返回 `success/error/requestId` 信封。原件、单页 PNG、打印版 PDF 和原格式 Excel 直接返回二进制内容。

### 健康检查

| 方法与路径 | 用途 |
|---|---|
| `GET /api/health` | 无需登录。存活检查返回 `status=ok` |
| `GET /api/ready` | 无需登录。就绪检查返回 `status` 和各项 `checks`，未就绪返回 HTTP 503 |

`checks.tempStorage` 的 `ok` 表示目录与容量检查通过，`busy` 表示已达到逻辑总量上限，`full` 表示磁盘可用空间不足，`unknown` 表示本次检查达到扫描上限。后三种状态保留其他业务入口，上传时独立核算并在容量不足时返回 `503 / TEMP_STORAGE_FULL`。目录不可用返回 `not_ready`，整个就绪检查返回 503。

### 身份和设置

| 方法与路径 | 用途 |
|---|---|
| `GET /api/config/public` | 返回页面标题 `appTitle`、CorpId、Client ID、Mock 开关、上传及费用限制和 OA 提交开关 |
| `POST /api/auth/dingtalk` | 用一次性 `authCode` 建立服务端 Session |
| `POST /api/auth/mock` | 仅在显式启用 Mock 的开发或测试环境，用服务端固定测试身份建立 Session |
| `GET /api/me` | 恢复登录身份和同一 Session 内稳定的 CSRF token，前端在内存中持有该 token。有有效代报上下文时返回报销人、经办人和办理部门 |
| `GET /api/me/reimbursement-employees?q=` | 有代报权限时查询同企业可用的员工候选 |
| `POST /api/me/reimbursement-context` | 核实同企业目标员工并签发代报上下文，`userId=null` 返回本人 |
| `POST /api/me/department/for-general-reimbursement` | 普通费用首次填写时，校验本人当前有效部门并更新 Session 的办理部门。已有其他部门的当前单时，使用原单部门更正接口 |
| `POST /api/me/department/from-travel-approval` | 传 `processInstanceId`、`profileKey` 和 `queryWindow`，按核验后的出差审批确定办理部门。返回 `selectionRequired=true` 时，从 `departments` 选择部门，带上 `selectedDepartmentId` 再请求。代报时返回更新后的办理上下文 |
| `GET /api/admin/reimbursement-statistics?month=YYYY-MM` | 仅管理员。按上海时间查询本企业当月成功提交的报销。返回 `month` 和 `travel`（差旅）、`general`（普通费用）、`total`（合计），各含去重报销人数 `people` 和单量 `count`。合计人数跨类型去重，无记录返回零，月份无效返回 422 |
| `GET/PUT /api/admin/reimbursement-delegation` | 按企业读取或保存员工及直接部门代报授权。配置损坏时管理员读取到 `valid=false`、空名单和原配置的 `revision`，用该版本作为 `expectedRevision` 重新保存。修复前代报请求返回 `503 / REIMBURSEMENT_DELEGATION_INVALID` |
| `GET /api/settings` | 登录员工读取报销计算设置 |
| `GET/PUT /api/admin/settings` | 读取或按 revision 保存系统设置、当前企业的额外管理员员工和直接部门 |
| `GET /api/admin/directory/departments` | 系统管理员读取企业的部门目录和同步状态，无成功目录时 `items` 为 `null` |
| `POST /api/admin/directory/departments/sync` | 系统管理员发起全量同步。首次打开用 `onlyIfMissing` 避免重复发起，手动同步可重新读取。有同步任务进行时返回 HTTP 202，后台完成或失败记录归入发起请求的排查编号 |
| `GET /api/admin/directory/employees?q=` | 系统管理员按姓名或准确 userId 查找员工 |
| `GET /api/admin/directory/labels?kind=&ids=` | 系统管理员回查已配置员工或部门的显示名称 |
| `POST /api/auth/logout` | 校验 CSRF 后注销 Session |

公共配置中的 `oaSubmissionEnabled` 是布尔值，直接来自 `DINGTALK_OA_WORKER_ENABLED`。前端以它判断是否允许发起新 OA 提交；该字段不代表真实权限或远端能力预检结果。公共响应不包含应用 Secret 或 AgentId。

按出差审批确定部门时，传 `openFirstDraft=true` 可在工作区为空且部门已确定后建单并取得 `reservedDraftId`。`keepCurrentWorkspace=true` 优先，传入后不建单。可兼容传入 `currentDepartmentId`，该值不参与部门判定。已有单据通过[草稿部门接口](#工作区与草稿)更正部门。

代报业务请求以 `X-Reimbursement-Context` 携带服务器签发的办理上下文。上下文绑定企业、实际登录 Session 和报销人，办理部门也由服务端确认。管理员权限和 CSRF 继续使用实际登录 Session。员工搜索要求代报授权，响应只包含选择办理对象需要的员工资料。

姓名搜索需要钉钉应用的 `qyapi_addresslist_search` 权限。通过准确的员工 `userId` 使用现有成员详情接口完成选择，目标员工必须位于应用可读取的通讯录范围内。代报、额外管理员和代报授权的员工搜索按成员详情中的当前部门 ID 读取名称，同一次查询合并重复部门的读取。部门名称查询共用两秒时限，结果附上时限内取得的 `departmentNames`。姓名和 `userId` 始终可用于核对，设置页的已授权员工标签也显示 `userId`。

桌面和移动设置共用部门和员工选择器。授权仍按所选 ID 保存，已保存的条目可回查名称。配置文件管理员、额外员工和已授权部门的直接成员均可获得系统管理员权限。后端用实际登录人核验部门管理员权限和 CSRF，管理员写操作读取当前钉钉部门归属。

管理员与代报授权的部门选择和部门标签读取同一份目录。同步从企业根节点按直属下级遍历钉钉应用可见的树，每批最多读取四个部门，整轮上限为 180 秒、5,000 个部门及 64 层。同一企业只允许一轮同步。SQLite 的现有 `settings` 表按企业隔离保存部门 ID、名称、父 ID 和同步状态。全部读取成功后才替换目录，失败或进程中断保留上一份完整快照。该目录用于浏览与展示名称，管理员和代报权限仍按实际员工归属核验，报销部门仍采用当前员工的可选部门。

### 模板目录

| 方法与路径 | 用途 |
|---|---|
| `POST /api/admin/oa/templates/catalog/inspect` | 读取候选报销/出差模板 Schema，展示字段供映射 |
| `GET /api/admin/oa/templates/catalog` | 读取当前确认配置和兼容状态 |
| `PUT /api/admin/oa/templates/catalog` | 按配置版本确认整个模板目录 |
| `GET /api/admin/oa/templates/general` | 管理员读取普通费用报销模板。已配置时返回当前已存指纹 `schemaFingerprint` 和上次管理员确认的 `confirmedSchemaFingerprint`，尚未配置时返回 `data=null` |
| `POST /api/admin/oa/templates/general/inspect` | 管理员带 CSRF 传 `processCode`，读取并校验模板，返回绑定字段及 `schemaFingerprint` |
| `PUT /api/admin/oa/templates/general` | 管理员传 `processCode`、`expectedConfigVersion` 和 `schemaFingerprint`，重新核验后确认模板，成功时返回与读取接口相同的配置。版本或指纹不符返回 409 |
| `GET /api/admin/general-approval-query-policy` | 管理员读取当前企业和应用的普通费用审批查询排除规则及版本 |
| `POST /api/admin/general-approval-query-templates` | 管理员带 CSRF 读取可选模板，查询参数 `refresh=true` 要求刷新 |
| `PUT /api/admin/general-approval-query-policy` | 管理员按 `expectedRevision` 保存 `excludedProcessCodes`，新增排除项须经过目录核验 |
| `GET /api/oa/reimbursements/options` | `kind=travel`（默认）返回公司、预算、出差模板和 `attendanceCalendar`。`kind=general` 返回公司、预算和带 `categoryId` 的 `subjectOptions`，仅限本人办理 |
| `GET /api/oa/travel-approvals?from=&to=&q=` | 查询当前报销人已通过的出差审批，同时返回同次核验的 `reimbursementOptions`；代报时只返回抄送给实际经办人的候选 |
| `GET /api/oa/general-approvals` | 普通费用查询本人可见审批。未传 `processCode` 时返回可见类别。查询选中类别可传 `from/to`，未指定时用 `days`（1–30，默认 30），支持 `q`、`cursor` 和 `refresh` |
| `POST /api/admin/oa/travel-approvals/diagnose` | 管理员带 CSRF 只读复现查询。`userId` 最多 128 字符，`approvalIdentifier` 最多 512 字符，去除首尾空白后均须非空，不能含 ASCII 空格或控制字符 |
| `POST /api/admin/receipts/diagnose` | 管理员带 CSRF，通过 multipart 字段 `files[]` 上传单张票据，查看识别文字、解析器及关键词分类依据，禁止缓存 |

`GET /api/oa/reimbursements/options` 默认刷新模板。`reuseRecent=true` 可复用最近 60 秒内核验通过的目录，`background=true` 将复用窗口放宽至 5 分钟。`storedOnly=true` 优先于这两个选项，只读已保存的目录，供预览后同步选项。出差审批查询可传 `reuseRecentOptions=true` 复用近期目录，仍按本次请求查询审批。[模板变更保护](TECHNICAL_REFERENCE.md#模板变更保护)

差旅审批候选中的 `sourceTravelTypeValue` 标识来源选项。动态映射下，候选的 `subsidyTripType` 和模板的 `subsidyTripTypeMappings` 按核验后的来源名称判定补助类别。来源合写长短期时，由报销模板中的目标类别决定。显式返回 `null` 表示无法确定补助类别，客户端不得根据选项编号推断。

出差审批候选字段超过[关联限制](PRODUCT_CONTRACT.md#审批查询)时，`unavailableReason` 指出超长字段及上限。可编辑草稿在预览、复核或锁单时发现已关联的审批字段超长，返回 `422 / TRAVEL_APPROVAL_FIELDS_UNAVAILABLE`，可取消该审批后重新选择。

### 自动保存和持久文件

[工作区与草稿](#工作区与草稿) · [材料上传与识别](#材料上传与识别) · [附件预览与原生下载](#附件预览与原生下载)

创建、保存和复核由页面自动调用。`expectedRevision` 使用服务端返回的整数版本。创建传 `0`，操作已有草稿传正整数。除下表标明的查询参数外，均在 JSON 请求体中传入。若返回 `409 / REIMBURSEMENT_DRAFT_REVISION_CONFLICT`，先回读原单和材料，再核对本页改动。[保存与回读](TECHNICAL_REFERENCE.md#自动保存和恢复)

#### 工作区与草稿

创建、查询草稿列表和读写工作区时，`kind` 默认 `travel`，普通费用传 `general`。查询报销记录时省略 `kind` 可跨类型查询。

| 方法与路径 | 用途 |
|---|---|
| `POST /api/calculate/totals` | 带 CSRF 传 `items` 和可选的 `trip` 或 `trips`，由服务端计算费用、补助和合计，不保存草稿 |
| `POST /api/reimbursements/drafts` | 传 `input`。新建或替换时可用 `expectedDepartmentId` 和 `expectedDepartmentName` 指定本页确认的部门，服务端按有效部门核验。`reuseExisting=true` 复用当前单时保留原部门。确认新开须同时传 `replacesDraftId` 和 `replacesDraftRevision`。成功返回 201 |
| `GET /api/reimbursements/workspace` | 按报销类型跨部门读取当前记录；多笔旧稿返回待选择候选 |
| `POST /api/reimbursements/workspace/open` | 使用 `draftId`、`workspaceVersion` 和所选单的 `expectedRevision` 确认完整候选集合，恢复所选当前单的办理上下文并退出其他旧工作区 |
| `PUT /api/reimbursements/drafts/{draftId}/department` | 按 `expectedRevision` 更正原单部门，手选时传 `departmentId`。差旅省略 `selection` 时复核已保存的整组审批。返回 `draft`、`selectedDepartment` 和适用的 `reimbursementContext` |
| `POST /api/reimbursements/drafts/{draftId}/recover` | 按失败来源单的 `expectedRevision` 幂等恢复明确未创建 OA 的内容及原件。恢复资格见[正式提交和恢复](#正式提交和恢复) |
| `GET /api/reimbursements/drafts` | 按 `offset` 和 `limit` 分页读取元数据，默认从 0 开始取 50 笔，每页最多 100 笔。恢复当前单使用 `/workspace` |
| `GET /api/reimbursements/submission-history` | 跨部门读取当前登录人发起的最近 10 笔 `SUBMITTED` 记录，返回原部门及冻结汇总 |
| `GET /api/reimbursements/drafts/{draftId}` | 恢复填写内容、计算结果和已关联审批 |
| `PUT /api/reimbursements/drafts/{draftId}` | 按 `expectedRevision` 自动保存完整或未完成的输入。无关联审批且已关闭补助的差旅草稿忽略表单携带的旧计补输入 |
| `DELETE /api/reimbursements/drafts/{draftId}?expectedRevision=` | 删除未锁定草稿及其本地文件。上传仍在写入时返回 `409 / REIMBURSEMENT_FILE_BUSY`，等本次处理结束后重新读取版本再删除 |
| `PUT /api/reimbursements/drafts/{draftId}/related-approvals` | 按查询窗口复核，按请求顺序原子替换并返回关联审批。核验失败时仍可提交原顺序的已保存审批严格子集，剩余审批标记待核验。新增审批、更改查询凭据或重新核验全部审批仍须通过完整核验。无关联审批的旧单段补助重新关联时标记待核对。移除最后一张以 `selections: []` 携带 `expectedRevision`，在同一事务关闭补助并清除计补输入，保留原部门 |
| `GET /api/reimbursements/drafts/{draftId}/general-approvals` | 读取已关联的普通费用审批摘要。重复传 `instanceId` 可指定子集，部分失败时信封附带 `failures` 和 `requestId` |
| `PUT /api/reimbursements/drafts/{draftId}/general-approvals` | 传 `expectedRevision` 和 `instanceIds`。新增时复核全部所选审批，超时返回 `504 / OA_GENERAL_APPROVAL_CHECK_TIMEOUT`，核验期间检测到断连则取消并记录 `499 / OA_GENERAL_APPROVAL_CANCELLED`，均不写入草稿。仅移除时无需远端复核 |
| `POST /api/reimbursements/drafts/{draftId}/review` | 实时刷新对应报销模板，校验选项及材料原件，普通费用另复核关联审批的归属和可读取性，通过后标记 `REVIEW_READY` |

工作区查询一次返回完整候选集合，多笔旧稿另附 `workspaceVersion`。确认时服务端重新核对所有候选的 ID 和版本。旧客户端可用 `candidates` 代替 `workspaceVersion` 和 `expectedRevision`，两种格式不能混用。重复确认可打开已保留且版本相同的原单。成功返回 `selectedDepartment` 和适用的 `reimbursementContext`。列表及工作区 GET 仍接受旧版部门提示。[工作区切换与回读](TECHNICAL_REFERENCE.md#工作区切换与回读)

从[报销记录](TECHNICAL_REFERENCE.md#报销记录)打开成功单据时，草稿详情、文件清单和按草稿查询提交任务的 GET，以及 Excel 预览和凭证签发的 POST，均传查询参数 `history=true`。服务端核对登录人是否为原 OA 发起人。历史文件清单只提供元数据。此参数不授予原件或页内附件预览权限。

关联审批 PUT 每笔最多选 20 张，不能重复。差旅传[审批选择](TECHNICAL_REFERENCE.md#保存选择时再次证明)数组 `selections`，普通费用传实例 ID 数组 `instanceIds`。两种报销在外部核验后均复核原登录身份。期间已注销、过期或身份不符时返回 `401 / UNAUTHORIZED`，不更新草稿版本。

差旅草稿 PUT 可以保留原关联中已经停用的公司或预算，以便先保存费用再重选审批。公司、预算和项目以服务端已保存的关联为准。仅修改这些输入字段不能更换财务选项。

保存草稿时，已填金额（含未完成行）与可计算的补助合计超限返回 `422 / REIMBURSEMENT_TOTAL_EXCEEDED`。若历史未完成行或补助调标使 `DRAFT` 或 `REVIEW_READY` 超限，读取详情、通过 `reuseExisting` 复用已有单据、恢复失败单及重试恢复时均保留真实版本、输入和分项金额，返回 `totals.totalExceeded=true`，`totalAmount` 和 `uppercaseAmount` 均为 `null`。恢复中仍以 `recoveryPending` 限制编辑。合计仍超限时保存、Excel 与票据汇总预览、复核和提交均拒绝。正常及已锁定响应格式不变。

差旅可编辑草稿的 `input.editingState` 可含严格布尔值 `legacySubsidyReviewRequired`，为 `false` 时省略。其 `trip` 和 `trips[]` 可含 `pendingAttendanceDates`，最多 3,660 个日期，空时省略。申请补助且仍需核对旧稿或出勤时，预览、复核和新提交返回 `409 / REIMBURSEMENT_DRAFT_NOT_READY`。确认没有出勤的 `attendanceDates: []` 仍须保留。

#### 材料上传与识别

| 方法与路径 | 用途 |
|---|---|
| `GET /api/reimbursements/drafts/{draftId}/files` | 返回同一版本的 `draftId`、`revision` 和 `items`。待写入或写入中的材料另列在 `pendingUploads`，没有时省略 |
| `GET /api/reimbursements/drafts/{draftId}/files/{fileId}/content` | 返回图片或 PDF 原件 |
| `GET /api/reimbursements/drafts/{draftId}/files/{fileId}/preview/layout` | PDF 兼容预览，按页序返回 `[{width,height}]`，单位为 PDF 点 |
| `GET /api/reimbursements/drafts/{draftId}/files/{fileId}/preview/pages/{pageNumber}` | PDF 兼容预览，返回一页受限尺寸 PNG，`pageNumber` 可取 1–30 |
| `POST /api/reimbursements/drafts/{draftId}/files?expectedRevision=&role=&attachmentKind=&autoClassify=` | 通过 multipart 字段 `files[]` 上传一份材料。默认 `EXPENSE_SOURCE/other/false`，统一入口使用 `ATTACHMENT_ONLY/other/true`，指定付款凭证使用 `ATTACHMENT_ONLY/payment_proof/false` |
| `PATCH /api/reimbursements/drafts/{draftId}/files/{fileId}` | 按 revision 修改文件名、角色、`attachmentKind` 或 `materialEdits`。显式传角色或用途（含同值）即人工确认。改为费用来源须核验原件并通过单页检查。原件丢失或损坏时返回 `REIMBURSEMENT_DRAFT_FILE_CHANGED`（409）。缺失时先删除可编辑单的文件记录再上传，完整性异常请管理员核对原件 |
| `DELETE /api/reimbursements/drafts/{draftId}/files/{fileId}?expectedRevision=` | 删除一份未锁定草稿文件。原件校验不一致时返回 `409 / REIMBURSEMENT_DRAFT_FILE_CHANGED`，保留 `DELETING` 和配额，恢复原件后重试 |
| `POST /api/reimbursements/drafts/{draftId}/files/clear` | 按确认范围对应的 `expectedRevision` 清空草稿文件及来源费用，保留手工费用。成功返回 `draftId`、`revision` 和 `deletedFileIds`。遇到版本冲突须重新读取并确认范围。完整性异常与单文件删除相同，须回读清单确认剩余文件 |
| `POST /api/reimbursements/drafts/{draftId}/files/{fileId}/ocr` | 可传 `tripYear`（2000–2100）。仅 `pending/needs_confirmation` 重新分类；`classified/confirmed` 的费用来源、行程单、住宿明细和运单明细沿用既定用途识别，其他材料和付款凭证拒绝单独 OCR 请求 |

上传要求有效会话、草稿归属、可编辑状态、revision 和 CSRF，按企业、报销人及实际经办人校验归属。请求体上限默认 25 MiB，包含 multipart 边界和分部头。单文件上限加 1536 字节预留量须同时满足请求体上限和 25 MiB 代理上限。`attachmentKind` 可用 `other`、`itinerary`、`hotel_bill`、`payment_proof` 和 `waybill`，费用来源仅用 `other`。原件、页面尺寸和单页预览统一校验归属、文件状态、有效期、大小与 SHA-256，响应禁止缓存。[材料限额](PRODUCT_CONTRACT.md#文件解析和资源防护)

上传成功返回 201，`data` 包含 `draftId`、`revision` 和 `file`。可选查询参数有以下限制。

- `manualItineraryAssociation=true` 仅用于 `ATTACHMENT_ONLY/itinerary`。
- `uploadOperationId` 为 32 位小写十六进制字符串，仅限 `role=ATTACHMENT_ONLY` 且 `autoClassify=false`。响应丢失时先回读文件列表和版本。以当前版本重试同一编号，若活动记录的内容摘要、大小、文件名、角色、用途和手动关联标记均匹配，返回已有文件记录和当前版本。该返回值只确认已登记的上传结果，原件完整性仍在预览和提交时核验。
- 同一编号仍在写入或草稿正在独占清理时返回 `429 / UPLOAD_BUSY`。编号对应的已上传文件不再匹配时返回 `409 / UPLOAD_OPERATION_CONFLICT`。另一次上传与活动文件内容重复时返回 `409 / REIMBURSEMENT_FILE_DUPLICATE`。核对后只重试未成功的文件。

单文件超限返回 `413 / FILE_TOO_LARGE`。报销单保留的文件数或总大小超限分别返回 `413 / REIMBURSEMENT_FILE_LIMIT` 和 `413 / REIMBURSEMENT_DRAFT_STORAGE_LIMIT`。

上传接收超时返回 `408 / UPLOAD_RECEIVE_TIMEOUT`，单份文件处理总超时返回 `504 / UPLOAD_PROCESSING_TIMEOUT`。管理员票据诊断总超时返回 `504 / OCR_TIMEOUT`。已保存材料的 OCR 总超时可能仍返回 200，应检查 `data.file.ocrStatus=FAILED` 及文件内 `ocrResult.error.code` 或 `materialClassification.error.code` 的值 `OCR_TIMEOUT`。失败结果的 `categoryId` 和相关票种字段可保留同一费用来源的有效证据。

上传和票据诊断的 multipart 缺少结束边界时返回 `400 / MALFORMED_MULTIPART`。原件缺失或完整性异常时，识别响应可能仍为 HTTP 200，须检查 `ocrStatus=FAILED` 及 `ocrResult` 或 `materialClassification` 的 `REIMBURSEMENT_DRAFT_FILE_CHANGED`。提交前校验发现同类问题时返回 409。缺失的可编辑原件可先删除记录再上传，校验不一致或已锁定时由管理员核对备份。存储暂时不可用时按 `503 / REIMBURSEMENT_STAGING_UNAVAILABLE` 处理。

OCR 请求体可传严格布尔值 `allowUploadOverlap: true`，仅供本批新上传、未被费用引用且仍为 `pending/NOT_REQUESTED` 的统一分类文件使用，默认 `false`。服务器在识别前后核对企业、报销人、实际经办人、代报授权和可编辑状态、上传时保存的输入指纹及文件状态标记，原子写回对应文件；这一路径不增加整份报销 revision，返回当时最新 revision。旧文件、失败后重试或不符合条件的请求返回 `409 / REIMBURSEMENT_FILE_PIPELINE_NOT_ALLOWED`，由普通严格 revision 路径处理重试。输入指纹仅在服务器保存。上传校验和 OCR 的执行限制见[文件校验与资源限制](TECHNICAL_REFERENCE.md#文件校验与资源限制)。

首次识别只返回单份文件，其 `revision` 可能包含其他页面的操作。若超过本批上传确认的版本，须回读同版本的草稿和文件清单，核对后再保存或提交。

文件返回对象的 `materialClassification` 独立于 `ocrResult`，缺省可为 `null`：

```json
{
  "status": "needs_confirmation",
  "kind": "unknown",
  "reason": "未能确定材料用途，请确认",
  "pageCount": 2
}
```

`reason` 和 `pageCount` 可为 `null`。指定用途上传多页 PDF 时，`materialClassification` 返回 `status=confirmed`、指定的 `kind` 和已验证的 `pageCount`。历史文件可能缺少页数，改为票据时仍复验原件。可选的 `reasonCode` 区分需上传单页票据的 `single_page_required` 和未读全、可重试的 `incomplete_read`。状态转换与重识别规则见[文件角色、预览和保存位置](TECHNICAL_REFERENCE.md#文件角色预览和保存位置)。识别失败保存原请求编号，普通 OCR 从 `ocrResult.error.requestId` 回读，分类失败从 `materialClassification.error.requestId` 回读。已进入执行的请求中断时沿用同一编号。

材料 PATCH 支持 `materialEdits`。上传或编辑的响应丢失时，读取当前草稿和文件确认结果。对比实际文件修改和费用引用，发现真实冲突时要求重新核对。服务端按当前或同时更新的材料用途校验字段，并沿用草稿 revision 检查。人工编辑保存在 OCR JSON 的独立内部键中，文件响应以 `materialEdits` 返回，OCR 重新识别和中断恢复保留同用途下的修正。改用途清理旧用途字段。明确清空的字段用 `null` 表示，空明细集合可清除已识别的逐条数据。人工元数据用于展示和核对，费用计算和最终材料仍使用已保存的费用字段及原件，自动匹配继续依据原始识别证据。运单识别输出独立的 `waybillDetails`，包含可选抬头字段及逐条运单，有原生文字的续页可沿用已确认的运单表格信息。明确用途的运单未提取到字段时保留识别失败状态，原件仍可关联。

付款凭证还可返回独立 `file.paymentDetails`，字段为 `amount/date/description/categoryId`，均为可空字符串；缺少识别证据时整个对象也可为空。`amount` 仅作明确人民币金额的参考。该信息独立于费用候选 `ocrResult`，费用通过 `paymentProofFileIds` 关联付款凭证。

#### 附件预览与原生下载

| 方法与路径 | 用途 |
|---|---|
| `POST /api/reimbursements/drafts/{draftId}/attachment-preview/{kind}` | 使用有效 Session、CSRF 和已保存的 `expectedRevision`。`excel` 返回报销单打印版式 PDF，`bundle` 返回票据汇总 PDF。两种预览均按报销类型刷新可编辑单据的 OA 模板，复核选项、明细及材料，代报另查审批抄送。普通费用须有至少一笔费用和一份有效材料。锁定单沿用冻结快照。生成槽忙时返回 429，生成超时返回 504。客户端断开会取消生成并在收尾后释放槽位 |
| `POST /api/reimbursements/drafts/{draftId}/excel-preview` | 传保存后的 `expectedRevision`，返回原格式 `.xlsx`。对可编辑单据，生成前将已中断的识别任务标为失败 |
| `GET /api/reimbursements/drafts/{draftId}/excel-preview?expectedRevision=` | 使用当前登录 Session，按指定 revision 返回原格式 `.xlsx`，保持票据识别状态 |
| `POST /api/reimbursements/drafts/{draftId}/excel-preview-ticket` | 传 `expectedRevision`，校验归属、状态、版本、关联材料及适用的补助快照。返回 `downloadUrl`、有效期 60 秒的 `downloadToken` 和 `fileType=xlsx` |
| `GET /api/reimbursements/drafts/{draftId}/excel-preview/native` | 用 `X-Reimbursement-Download-Token` 校验凭证与绑定的 Session，按凭证记录的版本及历史范围返回原格式 `.xlsx`，保持票据识别状态 |
| `GET /api/reimbursements/drafts/{draftId}/excel-preview/native-failure` | 用当前登录 Session 和相同的 `X-Reimbursement-Download-Token` 查询原生下载错误及请求编号。无记录、凭证无法核验或绑定不符时返回 `data=null` |

带关联审批的可编辑普通费用单生成 Excel（含打印版 PDF 和原生下载）时，模板刷新和关联复核共用 195 秒，审批读取最多 180 秒。核验超时返回 `504 / OA_GENERAL_APPROVAL_CHECK_TIMEOUT`。签发下载凭证时不执行这轮远端复核。

可编辑报销的 Excel 预览、凭证签发、下载、打印、核对和提交发现已上传原件缺失或校验不一致时返回 `409 / REIMBURSEMENT_DRAFT_FILE_CHANGED`。继续恢复失败单时，已激活的目标副本不完整会返回 `409 / REIMBURSEMENT_RECOVERY_FILES_UNAVAILABLE`，保留待恢复状态。

- 活动文件待分类、待确认、正在识别，或来源票据尚未归入费用且未确认保留为材料时，预览、复核和提交返回 `409 / REIMBURSEMENT_DRAFT_NOT_READY`。已上传的运单明细未关联到有活动来源票据或手工发票原件的快递费用时，返回同一错误。
- 签发凭证成功后，下载仍会核对识别终态和来源票据用途。材料未就绪时先处理材料，再按最新版本申请凭证。凭证失效或与草稿不匹配时，原生下载返回 `401 / EXCEL_PREVIEW_TICKET_INVALID`。
- 文件生成后再次核对版本与登录会话。生成依据发生变化时，Excel 下载、打印预览或票据汇总预览返回 `409 / REIMBURSEMENT_PREVIEW_CHANGED`，请按最新内容重新预览。
- 锁定单的冻结原件已清理时，票据汇总预览返回 `409 / REIMBURSEMENT_BUNDLE_UNAVAILABLE`，请到钉钉 OA 查看。
- 可编辑差旅的分段补助与当前审批数量、标识或日期不符时，签发、下载、页内预览及复核均返回 `409 / REIMBURSEMENT_SUBSIDY_APPROVAL_MISMATCH`，需按当前审批核对补助并保存。旧市内单段须对应唯一一张日期一致的审批，已有标识必须匹配。
- 已关联审批且未申请补助或核算补助合计为零时，缺少费用日期返回 `409 / REIMBURSEMENT_DRAFT_NOT_READY`。最早至最晚费用日与每一张实际审批的日期范围都错开时（包括只落在审批空档），预览、复核及新提交返回 `409 / REIMBURSEMENT_TRAVEL_DATE_MISMATCH`。明确选择零出勤日和日标准为零均适用。[预览与冻结输入](TECHNICAL_REFERENCE.md#excel-预览与最终-excel)

### 费用类别与票据分类关键词

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/expense-categories` | 返回费用类别，校验当前报销会话 |
| `GET /api/admin/receipt-keywords` | 管理员读取分类关键词 |
| `POST /api/admin/receipt-keywords` | 新增关键词 |
| `PUT /api/admin/receipt-keywords/{mappingId}?expectedRevision=` | 修改关键词或移动类别 |
| `DELETE /api/admin/receipt-keywords/{mappingId}?expectedRevision=` | 删除关键词 |

关键词写入校验管理员权限和 CSRF。新增和修改接收 `keyword` 和 `categoryId`，市内交通费可传 `transportType`，福利费可传 `welfareType`。关键词规范化后至少两个字符，最多保存 500 条。系统生成的补助和自动兜底的「其他」不接受关键词。[服务端校验](../backend/app/api/receipt_keywords.py)

列表、创建和修改返回的每条规则包含 `revision`。修改和删除须在查询参数 `expectedRevision` 中原样传回本次编辑或确认删除时看到的版本（64 位小写十六进制）。缺少或格式无效返回 422，规则已删除返回 `404 / RECEIPT_KEYWORD_NOT_FOUND`，同编号内容已变返回 `409 / RECEIPT_KEYWORD_CHANGED`。此时刷新列表供用户核对，禁止自动套用新版本重试。新增达到上限返回 `409 / RECEIPT_KEYWORD_LIMIT`。发布后旧页面需刷新再操作。

### 节假日与调休

年度通知、JSON 和手工修正均要求七类节日在适用年内各有放假日。`complete=false` 且 `sourceYears` 含本年表示该年来源待修正，管理员可以修改或删除。列表和解析预览中的日期按有效来源合并，编辑接口保留待修正的原始安排。跨年生效日期改变时，对应年份的版本也会更新。只有相邻年贡献的记录应回到对应来源年度处理。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/admin/attendance-calendars` | 读取已保存的年度安排 |
| `GET /api/admin/attendance-calendars/{year}/edit` | 读取该年度来源的逐日贡献及旧版基底，返回可编辑的日期段和 `editContext` |
| `POST /api/admin/attendance-calendars/parse` | 离线解析 `{text}` 或手工修正，返回来源、问题、日期差异、`previewDigest` 和 `expectedRevisions`，只读 |
| `POST /api/admin/attendance-calendars/apply` | 重新解析同一份输入并核对摘要和版本，原子更新相关年度。相同内容可幂等重试 |
| `DELETE /api/admin/attendance-calendars/{year}?revision=…` | 校验来源年度 revision 后移除该年度来源的所有日期（含跨年贡献），并暂停该年度自动获取。仅修改跨年贡献也会更新来源年度的 revision |
| `GET /api/admin/attendance-calendars/sync` | 读取自动获取状态 |
| `POST /api/admin/attendance-calendars/sync` | 指定 `{year}` 立即获取，返回 `attempt`，已有租约而暂缓时返回 `202` |

以上接口要求管理员权限，POST 和 DELETE 校验 CSRF。解析与保存的 JSON 请求体最多 128 KB，`text` 最多 20,000 字及 64 KB UTF-8。纯手工录入传空 `text` 和 `correction: {year, ranges: [{name, startDate, endDate, working}]}`，年份为 1–9999 的整数，最多 80 段，每段最多 32 天，`working` 为布尔值。编辑已有年度时还传打开时返回的 `editContext: {year, expectedRevisions}`，保存时核对打开和预览两次的版本。仅有跨年补充的年度通过来源年度修改。自动解析、手工修正和重新编辑共用同一套日期、冲突与年度覆盖校验。

- 提莫 JSON 要求整数 `code=0` 和 1–366 条 `holiday` 记录。键为 `MM-DD`，须与同年度的完整 `date` 一致。每条记录的 `holiday` 字段为布尔放假标志。
- holiday-cn JSON 要求整数 `year` 和 1–400 条 `days` 记录，`isOffDay` 为布尔放假标志，日期可涉及相邻年。
- 两种 JSON 均检查日期、名称、重复字段和全年七类节日覆盖。放假标志取反为 `working`。解析使用日期、名称和放假标志，错误响应省略输入原文。

手动获取同时返回年度状态和本次 `attempt`。失败时含 `errorCode`、`message` 和 `requestId`。单次请求和整轮超时均使用 `CALENDAR_SYNC_TIMEOUT`，连接异常用 `CALENDAR_SYNC_NETWORK`。[市内出勤与节假日](PRODUCT_CONTRACT.md#市内出勤与节假日) · [持久化和同步约束](TECHNICAL_REFERENCE.md#补助输入与年度日历)

### 正式提交和恢复

| 方法与路径 | 用途 |
|---|---|
| `POST /api/oa/reimbursements/{draftId}/submit` | 接受新提交或返回已有任务时为 HTTP 202；worker 关闭时拒绝新提交 |
| `GET /api/oa/reimbursements/submissions/{submissionId}` | 按任务 ID 轮询进度 |
| `GET /api/oa/reimbursements/drafts/{draftId}/submission` | 按草稿只读查找已有任务，用于另一设备或浏览器存储丢失后的恢复 |
| `POST /api/oa/reimbursements/submissions/{submissionId}/recheck` | 当前办理人凭 CSRF 请求重新核对已知 OA 实例。无需额外参数 |
| `POST /api/admin/oa/reimbursements/submissions/{submissionId}/recover` | 管理员凭 CSRF 补录核实的实例，或确认未创建，继续处理原任务 |

差旅核对实时刷新模板。公司或预算失效分别返回 `422 / REIMBURSEMENT_COMPANY_OPTION_INVALID` 或 `422 / REIMBURSEMENT_BUDGET_OPTION_INVALID`，刷新总时限耗尽返回 `504 / DINGTALK_REQUEST_TIMEOUT`。原始行程结束早于开始时，核算、预览、核对和新提交均返回 `422 / INVALID_DATE_RANGE`。

代报新提交在锁单前检查经办人的有效发起部门。没有可用部门时返回 `409 / OA_INITIATOR_DEPARTMENT_UNAVAILABLE`，保留原草稿。

差旅提交采集材料至锁单期间，若模板绑定变化、需重新确认，或已生成的快照不再匹配最新映射和所选项，返回 409。对应错误为 `REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED`、`OA_TEMPLATE_CONFIRMATION_REQUIRED` 或 `REIMBURSEMENT_SNAPSHOT_INVALID`。本次不锁单、不创建任务。已有任务继续幂等回读。

普通费用核对和正式提交锁定前都刷新模板并复核关联审批。预算代码已停用时返回 `422 / REIMBURSEMENT_BUDGET_OPTION_INVALID`，重选后可继续。可编辑预览和核对时，已选科目的类别变化返回 `409 / REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED`。可保存其他修改，原类别和材料关联保留。新增科目或确认新类别时，请求中的类别必须符合当前目录，否则保存返回相同错误。员工确认新类别后重新核对所需材料。这些检查中的单次钉钉请求或整轮检查超时均返回 `504 / OA_GENERAL_APPROVAL_CHECK_TIMEOUT`，草稿仍可编辑，revision 和提交任务保持原状。其他提交超时仍按结果待确认处理。

提交已复核版本时，用 `Idempotency-Key` 传规范 UUID，`expectedRevision` 传复核后的版本。页面用 `expectedTotalAmount` 传员工确认的金额，最多两位小数。

```http
POST /api/oa/reimbursements/{draftId}/submit
X-CSRF-Token: <当前会话token>
Idempotency-Key: 11111111-1111-4111-8111-111111111111
Content-Type: application/json

{"expectedRevision": 8, "expectedTotalAmount": "972.39"}
```

新提交的确认总额与服务端核算不一致，或核算后到锁单期间补助明细已变化，均返回 `409 / REIMBURSEMENT_TOTAL_CHANGED`。本次不锁单、不创建任务，需重新计算并请员工核对。客户端重试结果未明的请求时保留原幂等键和确认总额。

服务端先按当前身份查找草稿已有的提交记录，若存在则直接返回原任务。worker 关闭时仍可查询已有任务。此时新提交返回 `503 / OA_SUBMISSION_DISABLED`，草稿保持可编辑，服务端不会构建快照、创建任务或发起远端操作。

任务正在上传附件时，进度响应的 `data` 如下。

```json
{
  "submissionId": "22222222-2222-4222-8222-222222222222",
  "draftId": "33333333-3333-4333-8333-333333333333",
  "status": "UPLOADING",
  "statusVersion": 5,
  "attemptCount": 1,
  "processInstanceId": null,
  "businessId": null,
  "approvalUrl": null,
  "error": null,
  "pollAfterMs": 1500,
  "createdAt": "2026-01-12T02:30:00Z",
  "updatedAt": "2026-01-12T02:30:03Z",
  "submittedAt": null
}
```

`SUBMITTED`、`FAILED_FINAL` 和 `MANUAL_REVIEW` 的 `pollAfterMs` 均为 `0`。仅 `SUBMITTED` 表示 OA 提交已核实成功。`FAILED_FINAL` 另返回 `recoveryAvailability`，`available` 可尝试恢复，`expired` 表示已过期，`unavailable` 表示当前不可恢复。恢复时仍需核验版本及原件。[失败报销与材料恢复](TECHNICAL_REFERENCE.md#失败报销与材料恢复)

下列情况可进入 `FAILED_RETRYABLE`，客户端继续查询同一任务。

| 后台阶段 | 错误码 |
|---|---|
| 创建前核验超时或失租 | `DINGTALK_OA_VALIDATION_TIMEOUT`、`DINGTALK_OA_VALIDATION_INTERRUPTED` |
| 审批详情首次返回空内容 | `DINGTALK_OA_EMPTY_DETAIL_RETRY` |
| 上传准备或签名上传中断 | `DINGTALK_STORAGE_PREPARATION_INTERRUPTED`、`DINGTALK_STORAGE_PUT_INTERRUPTED` |
| 已创建审批回读或未关联附件清理中断 | `DINGTALK_OA_READBACK_INTERRUPTED`、`DINGTALK_STORAGE_CLEANUP_INTERRUPTED` |

锁单后实时补助类别发生变化时，后台停止创建并记录 `TRAVEL_APPROVAL_TYPE_CHANGED`。[任务重试规则](TECHNICAL_REFERENCE.md#哪些操作能自动重试)

按任务或草稿查询均只读，无需 CSRF。默认校验企业、报销人及经办人，报销人本人也可查询他人为其代报且已成功的任务。按草稿查询另支持[历史范围](#工作区与草稿)。找不到可见任务时返回 `404 / REIMBURSEMENT_SUBMISSION_NOT_FOUND`。

人工恢复传 `action` 和一行 1–500 字符的 `verificationNote`。`ATTACH_INSTANCE` 须传已核实的 `processInstanceId`。`CONFIRM_NOT_CREATED` 省略实例 ID。遇到结果未知的附件时，须在确认远端文件不存在后传 `confirmUncertainUploadsAbsent=true`。

重新核对与人工恢复都沿用原任务，均不会再次创建 OA。worker 关闭时，两者返回 `503 / OA_SUBMISSION_DISABLED`，已成功任务的重新核对直接返回原状态。[人工恢复与审计](TECHNICAL_REFERENCE.md#人工恢复与审计)

前端在发送第一次 POST 之前，把同一 `draftId` 的 UUID 幂等键保存在 `sessionStorage`。同一页面重复点击会合并成同一个请求；刷新后优先按保存的 `submissionId` 继续轮询。若换设备或浏览器存储丢失，锁定草稿通过只读 draft 查询找到服务器已有任务，不再次 POST。

### 日志与排查

以下接口读取留存诊断，均校验系统管理员 Session 与 CSRF，返回 `Cache-Control: no-store`。请求日志按企业隔离，系统事件反映当前部署状态。

| 方法与路径 | 参数和结果 |
| --- | --- |
| `POST /api/admin/diagnostics/request-logs/search` | 传完整 `requestId`，可带 `afterId`。返回最近记录、此前异常、留存活动统计及本页时间线，续查使用 `nextAfterId` |
| `POST /api/admin/diagnostics/request-logs/list` | 接收 `hours`、`category`、`outcome`、`employeeId` 和 `cursor`。默认最近 24 小时的异常。续查带回 `nextCursor`，沿用同一编号上界 |
| `POST /api/admin/diagnostics/request-logs/system-events` | 接收 `hours` 和 `beforeId`，默认最近 7 天。续查使用 `nextBeforeId` |
| `POST /api/admin/diagnostics/request-logs/employees` | 传 `query`。完整 userId 优先查本地，按姓名复用钉钉通讯录搜索并合并本地候选。返回 `items`，最多 20 项。通讯录不可用时保留本地候选并附带 `warning` |
| `POST /api/admin/diagnostics/request-logs/export` | `scope=requests` 用列表筛选，`scope=request` 指定 `requestId`，`scope=system` 可指定 `hours`。返回 JSON |

`hours` 可取 1、24、168 或 336。日志和事件每页最多 50 条。请求记录的分页游标失效时返回 `409 / REQUEST_LOG_CURSOR_EXPIRED`，索引不可用时返回 `503 / REQUEST_LOG_UNAVAILABLE`。

请求导出包含留存时间线和来源编号，单次最多 500 个请求和 5,000 条事件。系统事件导出最多 5,000 条。返回生成时间和截断状态，员工筛选只保留已筛选标记。导出记录查询审计。[采集与权限边界](TECHNICAL_REFERENCE.md#请求排查) · [排障操作](OPERATIONS.md#日志与诊断)

## 钉钉接口调用清单

| 目的 | 方法与路径 | 关键输入 |
|---|---|---|
| 组织 access token | `POST /v1.0/oauth2/{corpId}/token` | 后端 Client ID、Client Secret |
| 免登码换 `userId` | `POST /topapi/v2/user/getuserinfo` | 一次性免登码 |
| 读取员工和 `unionId` | `POST /topapi/v2/user/get` | 当前 `userId` |
| 按姓名搜索可代报员工 | `POST /v1.0/contact/users/search` | 姓名关键词，限量返回匹配员工 ID |
| 读取部门 | `POST /topapi/v2/department/get` | 员工合法部门 ID |
| 浏览直接子部门 | `POST /topapi/v2/department/listsub` | 当前查看的部门 ID，组织架构从根部门 1 开始 |
| 读取企业审批模板目录 | `GET /v1.0/workflow/processes/userVisibilities/templates` | `nextToken/maxResults`，不传员工 `userId` |
| 读取员工可见审批模板目录 | `GET /v1.0/workflow/processes/userVisibilities/templates` | 当前员工 `userId`、`nextToken/maxResults` |
| 读取审批 Schema | `GET /v1.0/workflow/forms/schemas/processCodes` | `processCode` |
| 查询审批实例 ID | `POST /v1.0/workflow/processes/instanceIds/query` | 模板、时间窗、报销人、状态 |
| 读取审批详情 | `GET /v1.0/workflow/processInstances` | `processInstanceId` |
| 取得审批附件空间 | `POST /v1.0/workflow/processInstances/spaces/infos/query` | 冻结的 OA 发起人 `userId`、应用 `agentId` |
| 申请文件上传信息 | `POST /v1.0/storage/spaces/{spaceId}/files/uploadInfos/query` | `unionId`、文件名和大小 |
| 上传文件字节 | 对钉钉返回的短时签名 HTTPS URL 发起 `PUT` | 指定请求头和原始字节。每份文件每轮最多传输 3 次，换票共享次数 |
| commit 文件 | `POST /v1.0/storage/spaces/{spaceId}/files/commit` | `unionId`、`uploadKey`、文件元数据 |
| 探测已 commit 文件 | `POST /v1.0/storage/spaces/{spaceId}/dentries/{fileId}/query` | `unionId` |
| 回收确定的孤儿文件 | `DELETE /v1.0/storage/spaces/{spaceId}/dentries/{fileId}` | `unionId`、`toRecycleBin=true` |
| 创建正式 OA | `POST /v1.0/workflow/processInstances` | 锁定并持久化的创建请求 |

Workflow 适配代码见 [workflow.py](../backend/app/integrations/dingtalk/workflow.py)，Storage 适配代码见 [storage.py](../backend/app/integrations/dingtalk/storage.py)。

共享客户端在实际发送前按固定操作名及触发场景累计进程内调用次数，包含 token 获取、HTTP 重试和 token 失效后重试。`app.integrations.dingtalk.usage` 日志只记录 `upstreamOperation/apiTrigger/apiRetry/apiAttemptCount`，不记录 URL、请求参数、员工、审批标识或表单。缓存命中单独记录 `cacheOutcome`。这些是本进程的尝试计数，不代表企业整体用量或钉钉计费额度；原始文件上传的签名 HTTPS PUT 不计入 OpenAPI 尝试数。

组织用量以钉钉控制台计量为准。核对接口计量、额度和限流时查阅对应组织套餐及接口说明。[标准版计量公告](https://dingtalk.apifox.cn/doc-3537979) · [普通 OA 接口清单](https://dingtalk.apifox.cn/doc-3568297) · [限流说明](https://open.dingtalk.com/document/development/how-to-process-api-throttling-on-the-dingtalk-server)

### 调用诊断与恢复

排障按页面的本系统请求编号查 `requestId`。日志提供固定操作名、HTTP 状态、脱敏的钉钉 `upstreamErrorCode`、旧接口 `upstreamSubcode`、安全格式的 `upstreamRequestId` 或连接故障分类。旧 OAPI 和应用凭证请求使用同样的字段。

旧 OAPI 的 `errcode=88` 有有效子码时按子码分类，原码和子码照常写入日志。无子码的 `88` 仍按超时处理。回包中某个代码字段报成功、其他代码字段报错时，按明示的错误分类和记录。明确的权限、IP 白名单和企业额度错误优先于 HTTP 状态归类，不触发瞬时退避重试或误触发凭证刷新。

共享目录读取不完整或共享摘要、表单读取抛出业务错误时，等待方日志通过 `sourceRequestId` 指向实际调用。员工页面展示安全中文说明与处理方式。OA 后台日志与错误响应使用同一个 `oa-` 编号，重试和人工核对页面都展示该编号。

钉钉的 `needAuth` 和 `processSetupNoPermission` 归为权限错误。遇到 OA 创建、附件 commit 或回读异常时，按原任务处理。[附件提交](TECHNICAL_REFERENCE.md#上传冻结清单中的生成文件) · [OA 回读](TECHNICAL_REFERENCE.md#回读才算成功) · [核对期与恢复](TECHNICAL_REFERENCE.md#哪些操作绝不能直接重放)

普通费用浏览的调用量取决于模板目录页数，以及员工所选类别在查询范围内的记录数。以下按每页 100 个模板、每页实例列表最多 20 个 ID 估算，未计入 token、重试和身份读取。

| 操作 | 目录仅一页、查询 30 天、所选类别无审批 |
| --- | ---: |
| 首次打开类别 | 1（目录 1） |
| 选定类别，目录仍有效 | 1（所选类别列表 1） |
| 同一会话、同类别和日期均命中 5 分钟缓存 | 0 |
| 主动刷新所选类别 | 2（目录 1＋所选类别列表 1） |

上例打开并选择类别共 2 次。若所选类别在同一时间窗里有 25 个实例，冷读取通常为 1 次目录＋2 次列表＋25 次详情。列表和详情用量只随所选类别变化。本人已验证且仍有效的详情摘要可跨会话复用。
