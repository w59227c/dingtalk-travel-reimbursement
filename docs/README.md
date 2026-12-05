# 文档索引

项目介绍和启动见[项目 README](../README.md)，改动边界与检查要求见[项目协作说明](../AGENTS.md)。

## 业务与界面

| 要查什么 | 文档 |
| --- | --- |
| 报销和代报行为、补助计算、材料要求、Excel 输出 | [报销业务规则](PRODUCT_CONTRACT.md) |
| 交互、文案、双端布局和窄屏验收 | [前端界面规范](FRONTEND_UI_GUIDELINES.md) |

## 开发与技术

| 要查什么 | 文档 |
| --- | --- |
| 本地启动、真钉钉联调和浏览器回归 | [本地开发与联调](DEVELOPMENT.md) |
| 报销流程、工作区一致性与实现约束 | [报销与钉钉 OA 技术参考](TECHNICAL_REFERENCE.md) |
| 提交回查、文件清理和历史兼容 | [状态机与恢复](TECHNICAL_REFERENCE.md#状态机重试和崩溃恢复) · [文件生命周期](TECHNICAL_REFERENCE.md#文件保留和清理规则) · [数据库版本](TECHNICAL_REFERENCE.md#数据库版本与历史兼容) |
| 本系统接口、钉钉调用和计量 | [API 参考](API_REFERENCE.md) |
| 钉钉应用及权限 | [权限和应用配置](TECHNICAL_REFERENCE.md#权限和应用配置) |
| OCR 模型与票面依据 | [模型目录](../backend/models/README.md) · [模型出处及许可](../backend/licenses/OCR-MODELS.md) · [旅客运输票面依据](TECHNICAL_REFERENCE.md#旅客运输票面依据) |
| 历史兼容样本 | [提交快照](../backend/tests/fixtures/reimbursement_snapshots/README.md) · [年度 JSON](../backend/tests/fixtures/holiday_json/README.md) · [年度放假通知](../backend/tests/fixtures/holiday_notices/README.md) |

## 部署与运维

| 要做什么 | 文档 |
| --- | --- |
| 安装、更新、回滚或备用源码部署 | [服务器部署](deployment/README.md) |
| 打开接单开关、验收一次真实 OA | [正式 OA 验收](deployment/README.md#正式-oa-验收) |
| 查服务故障和运行业务日志、备份恢复 | [运行、排障与恢复](OPERATIONS.md) |
| 人工核对 OA 结果或恢复异常任务 | [OA 异常人工核对](OPERATIONS.md#oa-异常人工核对) |
| 配置钉钉、节假日及镜像拉取的网络出口 | [出口放行清单](deployment/NETWORK_EGRESS.md) |
| 核对 CI 门禁、镜像标签、digest 和发布清单 | [CI 与镜像发布](CI_AND_RELEASE.md) |
