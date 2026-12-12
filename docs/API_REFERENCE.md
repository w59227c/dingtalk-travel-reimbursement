# 报销系统与钉钉接口参考

本参考涵盖报销服务接口和钉钉外部调用。工作区一致性、快照、任务恢复及清理规则见[技术参考](TECHNICAL_REFERENCE.md)。

- 本系统接口。[身份](#身份和设置) · [模板目录](#模板目录) · [自动保存和持久文件](#自动保存和持久文件) · [票据分类关键词](#费用类别与票据分类关键词) · [节假日与调休](#节假日与调休) · [正式提交和恢复](#正式提交和恢复) · [日志与排查](#日志与排查)
- 外部调用。[钉钉接口调用清单](#钉钉接口调用清单) · [调用诊断与恢复](#调用诊断与恢复)

## 本系统 API

以下业务路径均带 `/api` 前缀。健康检查、公共配置和建立 Session 的登录入口可在登录前访问。其他业务接口校验有效 Session，写操作还校验当前 CSRF token。钉钉原生 Excel 下载通过签名凭证校验所绑定的有效 Session。管理员接口额外校验管理员权限，日志查询等 POST 读取接口也校验 CSRF。开发 OpenAPI 记录核心登录、草稿、材料及提交的成功信封，参数校验失败返回 `success/error/requestId` 信封。文件内容、PDF 单页 PNG 与 Excel 预览使用对应的二进制响应类型。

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
| `POST /api/me/department/from-travel-approval` | 从已核验出差审批和报销人有效部门解析本次报销部门。首次关联可传 `openFirstDraft`。工作区为空且部门已自动匹配或手选确认时，建立草稿并返回 `reservedDraftId`。代报时更新办理上下文 |
| `GET/PUT /api/admin/reimbursement-delegation` | 读取或按 revision 写入企业的员工及直接部门代报授权 |
| `GET /api/settings` | 登录员工读取报销计算设置 |
| `GET/PUT /api/admin/settings` | 读取或按 revision 保存系统设置、当前企业的额外管理员员工和直接部门 |
| `GET /api/admin/directory/departments` | 系统管理员读取企业的部门目录和同步状态，无成功目录时 `items` 为 `null` |
| `POST /api/admin/directory/departments/sync` | 系统管理员发起全量同步。首次打开用 `onlyIfMissing` 避免重复发起，手动同步可重新读取。有同步任务进行时返回 HTTP 202，后台完成或失败记录归入发起请求的排查编号 |
| `GET /api/admin/directory/employees?q=` | 系统管理员按姓名或准确 userId 查找员工 |
| `GET /api/admin/directory/labels?kind=&ids=` | 系统管理员回查已配置员工或部门的显示名称 |
| `POST /api/auth/logout` | 校验 CSRF 后注销 Session |

公共配置中的 `oaSubmissionEnabled` 是布尔值，直接来自 `DINGTALK_OA_WORKER_ENABLED`。前端以它判断是否允许发起新 OA 提交；该字段不代表真实权限或远端能力预检结果。公共响应不包含应用 Secret 或 AgentId。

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
| `GET /api/admin/oa/templates/general` | 管理员读取普通费用报销模板，尚未确认时返回 `data=null` |
| `POST /api/admin/oa/templates/general/inspect` | 管理员带 CSRF 传 `processCode`，读取并校验模板，返回绑定字段及 `schemaFingerprint` |
| `PUT /api/admin/oa/templates/general` | 管理员传 `processCode`、`expectedConfigVersion` 和 `schemaFingerprint`，重新核验后确认模板。版本或指纹不符返回 409 |
| `GET /api/admin/general-approval-query-policy` | 管理员读取当前企业和应用的普通费用审批查询排除规则及版本 |
| `POST /api/admin/general-approval-query-templates` | 管理员带 CSRF 读取可选模板，查询参数 `refresh=true` 要求刷新 |
| `PUT /api/admin/general-approval-query-policy` | 管理员按 `expectedRevision` 保存 `excludedProcessCodes`，新增排除项须经过目录核验 |
| `GET /api/oa/reimbursements/options` | 返回员工可选的公司、预算和出差模板信息 |
| `GET /api/oa/travel-approvals?from=&to=&q=` | 查询当前报销人已通过的出差审批，同时返回同次核验的 `reimbursementOptions`；代报时只返回抄送给实际经办人的候选 |
| `GET /api/oa/general-approvals` | 普通费用查询本人可见审批。未传 `processCode` 时返回可见类别。查询选中类别可传 `from/to`，未指定时用 `days`（1–30，默认 30），支持 `q`、`cursor` 和 `refresh` |
| `POST /api/admin/oa/travel-approvals/diagnose` | 管理员带 CSRF 输入员工及审批标识，只读复现查询并查看逐步诊断 |
| `POST /api/admin/receipts/diagnose` | 管理员带 CSRF，通过 multipart 字段 `files[]` 上传单张票据，查看识别文字、解析器及关键词分类依据，禁止缓存 |

### 自动保存和持久文件

`drafts` 为服务端 API 名称，下列创建、恢复、保存和复核由页面自动调用。

| 方法与路径 | 用途 |
|---|---|
| `POST /api/calculate/totals` | 带 CSRF 传 `items` 和可选的 `trip` 或 `trips`，由服务端计算费用、补助和合计，不保存草稿 |
| `POST /api/reimbursements/drafts` | 首次准备或 `reuseExisting` 恢复当前报销；确认新开须传 `replacesDraftId` 与 `replacesDraftRevision`，原 `expectedRevision=0` 保留 |
| `GET /api/reimbursements/workspace` | 按报销类型跨部门读取当前记录；多笔旧稿返回待选择候选 |
| `POST /api/reimbursements/workspace/open` | 使用 `draftId`、`workspaceVersion` 和所选单的 `expectedRevision` 确认完整候选集合，恢复所选当前单的办理上下文并退出其他旧工作区 |
| `PUT /api/reimbursements/drafts/{id}/department` | 按原单 revision 更正部门，差旅重新核验审批，保留明细、材料及原单 ID |
| `POST /api/reimbursements/drafts/{draftId}/recover` | 按来源 revision 幂等恢复明确未创建 OA 的失败内容与原件 |
| `GET /api/reimbursements/drafts` | 读取当前办理范围的记录元数据。工作区通过 `/workspace` 选择恢复对象 |
| `GET /api/reimbursements/submission-history` | 读取当前钉钉登录人跨部门、跨报销类型的最近 10 笔成功提交（`SUBMITTED`），返回原部门及冻结汇总 |
| `GET /api/reimbursements/drafts/{draftId}` | 恢复填写内容、计算结果和已关联审批 |
| `PUT /api/reimbursements/drafts/{draftId}` | 按 `expectedRevision` 自动保存完整或未完成的输入 |
| `DELETE /api/reimbursements/drafts/{draftId}?expectedRevision=` | 删除未锁定草稿及其本地文件 |
| `PUT /api/reimbursements/drafts/{draftId}/related-approvals` | 按查询窗口复核，按请求顺序原子替换并返回关联审批。`selections: []` 配合 `expectedRevision` 整组清空，保留原部门 |
| `GET /api/reimbursements/drafts/{draftId}/general-approvals` | 读取已关联的普通费用审批摘要。重复传 `instanceId` 可指定子集，部分失败时信封附带 `failures` 和 `requestId` |
| `PUT /api/reimbursements/drafts/{draftId}/general-approvals` | 传 `expectedRevision` 和 `instanceIds`，复核后替换普通费用关联审批 |
| `POST /api/reimbursements/drafts/{draftId}/review` | 检查完整性，实时复核普通费用关联审批的归属和可读取性，通过后标记 `REVIEW_READY` |
| `GET /api/reimbursements/drafts/{draftId}/files` | 读取持久附件清单 |
| `GET /api/reimbursements/drafts/{draftId}/files/{fileId}/content` | 返回图片或 PDF 原件 |
| `GET /api/reimbursements/drafts/{draftId}/files/{fileId}/preview/layout` | PDF 兼容预览，按页序返回 `[{width,height}]`，单位为 PDF 点 |
| `GET /api/reimbursements/drafts/{draftId}/files/{fileId}/preview/pages/{pageNumber}` | PDF 兼容预览，返回一页受限尺寸 PNG，`pageNumber` 可取 1–30 |
| `POST /api/reimbursements/drafts/{draftId}/files?expectedRevision=&role=&attachmentKind=&autoClassify=` | 单文件上传，使用 multipart 字段 `files[]`。默认为 `EXPENSE_SOURCE/other/false`，统一入口用 `ATTACHMENT_ONLY/other/true`，明确付款凭证用 `ATTACHMENT_ONLY/payment_proof/false`。可另传 `manualItineraryAssociation` 和 `uploadOperationId` |
| `PATCH /api/reimbursements/drafts/{draftId}/files/{fileId}` | 按 revision 修改文件名、角色、`attachmentKind` 或 `materialEdits`。显式传角色或用途（含同值）即人工确认。改为费用来源须核验原件并通过单页检查。原件丢失或损坏时返回 `REIMBURSEMENT_DRAFT_FILE_CHANGED`（409）。缺失时先删除可编辑单的文件记录再上传，完整性异常请管理员核对原件 |
| `DELETE /api/reimbursements/drafts/{draftId}/files/{fileId}?expectedRevision=` | 删除一份未锁定草稿文件。原件校验不一致时返回 `409 / REIMBURSEMENT_DRAFT_FILE_CHANGED`，保留 `DELETING` 和配额，恢复原件后重试 |
| `POST /api/reimbursements/drafts/{draftId}/files/clear` | 按确认范围对应的 `expectedRevision` 清空草稿文件及来源费用，保留手工费用。成功返回 `draftId`、`revision` 和 `deletedFileIds`。遇到版本冲突须重新读取并确认范围。完整性异常与单文件删除相同，须回读清单确认剩余文件 |
| `POST /api/reimbursements/drafts/{draftId}/files/{fileId}/ocr` | 仅 `pending/needs_confirmation` 重新分类；`classified/confirmed` 的费用来源、行程单、住宿明细和运单明细沿用既定用途识别，其他材料和付款凭证拒绝单独 OCR 请求 |
| `POST /api/reimbursements/drafts/{draftId}/attachment-preview/{kind}` | 使用有效 Session、CSRF 和已保存的 `expectedRevision`。`excel` 返回报销单打印版式 PDF，`bundle` 返回票据汇总 PDF。两种预览均复核可编辑普通费用的 OA 模板选项和可编辑代报草稿的审批抄送，锁定单沿用冻结快照。生成槽忙时返回 429，生成超时返回 504，客户端断开会取消生成并在收尾后释放槽位 |
| `POST /api/reimbursements/drafts/{draftId}/excel-preview` | 传保存后的 `expectedRevision`，返回原格式 `.xlsx`。从报销记录下载时传查询参数 `history=true` |
| `GET /api/reimbursements/drafts/{draftId}/excel-preview?expectedRevision=` | 使用当前登录 Session，按指定 revision 返回原格式 `.xlsx`，保持票据识别状态 |
| `POST /api/reimbursements/drafts/{draftId}/excel-preview-ticket` | 校验归属、状态、版本、关联材料及适用的补助快照，签发 60 秒有效的原生下载凭证。识别终态及来源票据用途在实际下载时复核。从报销记录打开时传查询参数 `history=true` |
| `GET /api/reimbursements/drafts/{draftId}/excel-preview/native` | 用 `X-Reimbursement-Download-Token` 校验凭证与绑定的 Session，按凭证记录的版本及历史范围返回原格式 `.xlsx`，保持票据识别状态 |
| `GET /api/reimbursements/drafts/{draftId}/excel-preview/native-failure` | 用当前登录 Session 和原签名凭证读取本次原生下载的业务错误及请求编号，无记录时返回空 |

差旅可编辑草稿的 `input.editingState` 可含严格布尔值 `legacySubsidyReviewRequired`，为 `false` 时省略。其 `trip` 和 `trips[]` 可含 `pendingAttendanceDates`，最多 3,660 个日期，空时省略。申请补助且仍需核对旧稿或出勤时，预览、复核和新提交返回 `409 / REIMBURSEMENT_DRAFT_NOT_READY`。确认没有出勤的 `attendanceDates: []` 仍须保留。

上传和票据诊断的 multipart 缺少结束边界时返回 `400 / MALFORMED_MULTIPART`。原件缺失或完整性异常时，识别响应可能仍为 HTTP 200，须检查 `ocrStatus=FAILED` 及 `ocrResult` 或 `materialClassification` 的 `REIMBURSEMENT_DRAFT_FILE_CHANGED`。提交前校验发现同类问题时返回 409。缺失的可编辑原件可先删除记录再上传，校验不一致或已锁定时由管理员核对备份。存储暂时不可用时按 `503 / REIMBURSEMENT_STAGING_UNAVAILABLE` 处理。

上传要求有效会话、草稿归属、可编辑状态、revision 和 CSRF，按企业、报销人及实际经办人校验归属。请求体上限默认 25 MiB。`attachmentKind` 可用 `other`、`itinerary`、`hotel_bill`、`payment_proof` 和 `waybill`，费用来源仅用 `other`。原件、页面尺寸和单页预览统一校验归属、文件状态、有效期、大小与 SHA-256，响应禁止缓存。[材料限额](PRODUCT_CONTRACT.md#文件解析和资源防护)

OCR 请求体可传严格布尔值 `allowUploadOverlap: true`，仅供本批新上传、未被费用引用且仍为 `pending/NOT_REQUESTED` 的统一分类文件使用，默认 `false`。服务器在识别前后核对企业、报销人、实际经办人、代报授权和可编辑状态、上传时保存的输入指纹及文件状态标记，原子写回对应文件；这一路径不增加整份报销 revision，返回当时最新 revision。旧文件、失败后重试或不符合条件的请求返回 `409 / REIMBURSEMENT_FILE_PIPELINE_NOT_ALLOWED`，由普通严格 revision 路径处理重试。上传接口保持不变；输入指纹仅在服务器保存，不返回文件 API。上传安全检查使用独立的单槽验证进程，重 OCR 保持原单执行槽并共享进程内有界 FIFO 等待队列；两通道都随本次页面请求执行，沿用现有数据结构和接口。

多笔旧稿由 `GET /api/reimbursements/workspace` 返回完整候选及 `workspaceVersion`。集合版本由全部候选的 ID 与 revision 生成，确认时在当前办理范围的 SQLite 写事务内重算。重复确认仍可打开已保留且版本相同的原单。旧客户端可继续提交候选数组。旧列表及工作区 GET 兼容旧客户端的部门提示，工作区 GET 读取完整集合且无需分页。

文件返回对象的 `materialClassification` 独立于 `ocrResult`，缺省可为 `null`：

```json
{
  "status": "needs_confirmation",
  "kind": "unknown",
  "reason": "未能确定材料用途，请确认",
  "pageCount": 2
}
```

`reason` 和 `pageCount` 可为 `null`。可选的 `reasonCode` 区分需上传单页票据的 `single_page_required` 和未读全、可重试的 `incomplete_read`。状态转换与重识别规则见[文件角色、预览和保存位置](TECHNICAL_REFERENCE.md#文件角色预览和保存位置)。识别失败保存原请求编号，普通 OCR 从 `ocrResult.error.requestId` 回读，分类失败从 `materialClassification.error.requestId` 回读。已进入执行的请求中断时沿用同一编号。

活动文件待分类、待确认、正在识别，或有来源票据尚未归入费用且尚未确认保留为材料时，预览、复核和提交返回 `409 / REIMBURSEMENT_DRAFT_NOT_READY`。已上传的运单明细须关联到有活动来源票据或手工发票原件的快递费用，否则返回同一错误。签发凭证返回 200 仅表示凭证已生成。识别仍在运行时可能签发成功，实际下载仍会因材料未就绪返回 409。请先处理材料并按最新版本重新申请凭证。文件生成后再次核对版本与登录会话。可编辑单的生成依据发生变化时，Excel 下载和打印预览返回 `409 / REIMBURSEMENT_PREVIEW_CHANGED`，请按最新内容重新预览。可编辑差旅的分段补助与当前审批数量、标识或日期不符时，签发、下载、页内预览及复核均返回 `409 / REIMBURSEMENT_SUBSIDY_APPROVAL_MISMATCH`，需按当前审批核对补助并保存。旧市内单段须对应唯一一张日期一致的审批，已有标识必须匹配。无补助且已关联审批时，缺少费用日期返回 `409 / REIMBURSEMENT_DRAFT_NOT_READY`，最早至最晚费用日与每一张实际审批的日期范围都错开时（包括只落在审批空档），返回 `409 / REIMBURSEMENT_TRAVEL_DATE_MISMATCH`。[预览与冻结输入](TECHNICAL_REFERENCE.md#excel-预览与最终-excel)

材料 PATCH 支持 `materialEdits`。上传或编辑的响应丢失时，读取当前草稿和文件确认结果。对比实际文件修改和费用引用，发现真实冲突时要求重新核对。服务端按当前或同时更新的材料用途校验字段，并沿用草稿 revision 检查。人工编辑保存在 OCR JSON 的独立内部键中，文件响应以 `materialEdits` 返回，OCR 重新识别和中断恢复保留同用途下的修正。改用途清理旧用途字段。明确清空的字段用 `null` 表示，空明细集合可清除已识别的逐条数据。人工元数据用于展示和核对，费用计算和最终材料仍使用已保存的费用字段及原件，自动匹配继续依据原始识别证据。运单识别输出独立的 `waybillDetails`，包含可选抬头字段及逐条运单，有原生文字的续页可沿用已确认的运单表格信息。明确用途的运单未提取到字段时保留识别失败状态，原件仍可关联。

付款凭证还可返回独立 `file.paymentDetails`，字段为 `amount/date/description/categoryId`，均为可空字符串；缺少识别证据时整个对象也可为空。`amount` 仅作明确人民币金额的参考。该信息独立于费用候选 `ocrResult`，费用通过 `paymentProofFileIds` 关联付款凭证。

### 费用类别与票据分类关键词

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/expense-categories` | 返回费用类别，校验当前报销会话 |
| `GET /api/admin/receipt-keywords` | 管理员读取分类关键词 |
| `POST /api/admin/receipt-keywords` | 新增关键词 |
| `PUT /api/admin/receipt-keywords/{mappingId}` | 修改关键词或移动类别 |
| `DELETE /api/admin/receipt-keywords/{mappingId}` | 删除关键词 |

关键词写入校验管理员权限和 CSRF。新增和修改接收 `keyword` 和 `categoryId`，市内交通费可传 `transportType`，福利费可传 `welfareType`。关键词规范化后至少两个字符，最多保存 500 条。系统生成的补助和自动兜底的「其他」不接受关键词。[服务端校验](../backend/app/api/receipt_keywords.py)

### 节假日与调休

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

普通费用核对和正式提交锁定前都刷新模板并复核关联审批。预算代码已停用时返回 `422 / REIMBURSEMENT_BUDGET_OPTION_INVALID`，重选后可继续。可编辑预览和核对时，已选科目的类别变化返回 `409 / REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED`。可保存其他修改，原类别和材料关联保留。新增科目或确认新类别时，请求中的类别必须符合当前目录，否则保存返回相同错误。员工确认新类别后重新核对所需材料。这些检查中的单次钉钉请求或整轮检查超时均返回 `504 / OA_GENERAL_APPROVAL_CHECK_TIMEOUT`，草稿仍可编辑，revision 和提交任务保持原状。其他提交超时仍按结果待确认处理。

提交请求：

```http
POST /api/oa/reimbursements/{draftId}/submit
X-CSRF-Token: <当前会话token>
Idempotency-Key: 11111111-1111-4111-8111-111111111111
Content-Type: application/json

{"expectedRevision": 8, "expectedTotalAmount": "972.39"}
```

服务端先按当前身份查找草稿已有的提交记录：若存在，直接返回原任务，worker 关闭时也可恢复。若没有原任务且 worker 关闭，则返回 HTTP 503，错误码 `OA_SUBMISSION_DISABLED`；检查发生在快照构建、草稿锁定和任务创建之前，草稿保持可编辑，不发生远端操作。按任务 ID 和草稿 ID 的 GET 查询继续可用。

进度响应的核心结构：

```json
{
  "submissionId": "...",
  "draftId": "...",
  "status": "UPLOADING",
  "statusVersion": 5,
  "attemptCount": 1,
  "processInstanceId": null,
  "businessId": null,
  "approvalUrl": null,
  "error": null,
  "pollAfterMs": 1500,
  "createdAt": "...",
  "updatedAt": "...",
  "submittedAt": null
}
```

终态的 `pollAfterMs` 为 `0`。按草稿恢复的 GET 不修改草稿、不新建任务、不需要 CSRF；它按企业、报销人和经办人校验可见范围，越权读取统一返回 404。

人工恢复传 `action` 和一行 1–500 字符的 `verificationNote`。`ATTACH_INSTANCE` 须传已核实的 `processInstanceId`。`CONFIRM_NOT_CREATED` 省略实例 ID。遇到结果未知的附件时，须在确认远端文件不存在后传 `confirmUncertainUploadsAbsent=true`。两类 POST 均返回原任务状态，实际推进任务需启用 worker。[人工恢复与审计](TECHNICAL_REFERENCE.md#人工恢复与审计)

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
| 上传文件字节 | 钉钉返回的短时签名 HTTPS URL | 返回的指定请求头和原始字节 |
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
