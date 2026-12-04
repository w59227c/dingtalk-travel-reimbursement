# 文档索引

## 项目入口

| 要做什么 | 从这里开始 |
| --- | --- |
| 了解工具用途、启动本地服务 | [项目 README](../README.md) |
| 修改功能或评审代码 | [项目协作说明](../AGENTS.md) |

## 开发与验证

| 要核对什么 | 文档 |
| --- | --- |
| 当前业务规则、补助、Excel 输出和材料限制 | [产品与业务契约](PRODUCT_CONTRACT.md) |
| API、草稿与提交状态机、迁移、恢复和清理 | [OA 集成设计](DINGTALK_OA_INTEGRATION_DESIGN.md) |
| 布局、交互、文案、桌面／手机和窄屏验收 | [前端界面规范](FRONTEND_UI_GUIDELINES.md) |
| 依赖安装、本地服务、浏览器回归和真实钉钉联调 | [本地开发与联调](DEVELOPMENT.md) |
| OCR 模型目录、下载及来源 | [本地模型说明](../backend/models/README.md) · [模型出处及许可](../backend/licenses/OCR-MODELS.md) |
| 历史兼容测试样本 | [提交快照](../backend/tests/fixtures/reimbursement_snapshots/README.md) · [年度 JSON](../backend/tests/fixtures/holiday_json/README.md) · [年度放假通知](../backend/tests/fixtures/holiday_notices/README.md) |

## 发布与运维

| 要做什么 | 文档 |
| --- | --- |
| 在服务器拉取镜像、更新或回滚 | [服务器部署](deployment/README.md) |
| 排查服务就绪和诊断日志、备份恢复或用源码部署 | [运行与运维](OPERATIONS.md) |
| 配置钉钉、节假日和镜像拉取的网络出口 | [出口放行清单](deployment/NETWORK_EGRESS.md) |
| 核对 CI 门禁、镜像标签、digest 和发布清单 | [GitHub Actions 镜像构建与发布](GITHUB_ACTIONS_SETUP.md) |

## 外部接口与票据依据

- 钉钉 API、日志计量及授权配置。[接口调用清单](DINGTALK_OA_INTEGRATION_DESIGN.md#10-钉钉接口调用清单) · [权限和应用配置](DINGTALK_OA_INTEGRATION_DESIGN.md#15-权限和应用配置)
- 审批附件的归属、引用和清理边界。[文件保留和清理规则](DINGTALK_OA_INTEGRATION_DESIGN.md#13-文件保留和清理规则)
- 旅客运输票面字段和分类判断依据。[旅客运输发票字段与多行程关系](research/PASSENGER_INVOICE_FIELDS_AND_MULTI_TRIP_RESEARCH.md)
