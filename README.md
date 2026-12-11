# 智能差旅费报销

公司内部的钉钉 H5 报销工具，支持差旅报销和普通费用报销。系统汇总费用和证明材料、生成报销单并提交 OA，后续审批和财务处理在钉钉完成。

## 主要能力

- 钉钉免登。差旅支持授权代报并从关联审批带入公司与预算。普通费用由本人办理，手动选择公司、预算和逐项费用科目。
- 每种报销按企业、报销人和经办人独立保存一笔当前报销，部门作为可更正的办理信息，跨部门查看本人最近 10 笔成功提交 OA 的记录。
- 统一上传发票、行程单、住宿明细、付款凭证和运单明细，支持本地 OCR、手工修正、多文件关联及材料校验。
- 按出差审批计算补助，支持分段行程、非补助时段和市内项目的实际出勤日。
- 生成公司模板 Excel；有材料时另生成票据汇总 PDF。提交使用不可变快照，异常通过重试、回查或人工核对处理。
- 成功明细只读，Excel 可重新生成；票据在钉钉审批中查看，服务器本地副本在成功核验后清理。

前端使用 Vue 3 + TypeScript，后端使用 FastAPI + SQLAlchemy/Alembic + SQLite，生产入口为 Nginx。OCR 默认使用 PP-OCRv6 small ONNX 模型与 ONNX Runtime CPU，不需要 GPU，也不调用付费 OCR 或大模型接口。

## 本地启动

准备 Node.js、uv，以及模型下载所需的网络；依赖版本以仓库锁文件和运行时配置为准。在仓库根目录执行：

```bash
make backend-install frontend-install
python3 backend/scripts/download-ocr-models.py --output backend/models/onnx
make dev
```

打开 <http://127.0.0.1:5173>，点击“使用固定测试身份”；后端为 <http://127.0.0.1:8000>。此模式使用合成管理员与独立开发数据，模型缺失时拒绝启动。

真实钉钉免登、本机正式公司联调和 macOS OCR 检查见[本地开发与联调](docs/DEVELOPMENT.md)。

## 服务器部署

CPU 生产环境使用 Linux x86_64/amd64（支持 AVX）与 Docker Compose v2。已发布镜像包含模型、Excel 模板和 Web 配置，服务器无需安装 Python 或 Node.js。

首次部署、运行检查、备份和升级回滚按服务器部署说明执行。正式 OA 接单前完成目标企业的权限、模板和提交验收。[服务器部署](docs/deployment/README.md) · [运行与运维](docs/OPERATIONS.md)

## 常用检查

```bash
make verify browser-smoke
make ocr-runtime-check
```

`make verify` 包含 Docker Compose 配置和 OCR 模型校验。与浏览器回归一起运行时，前端只构建一次。浏览器回归需要 Chromium、可从 `PATH` 执行的 LibreOffice Calc (`soffice`) 和中文字体。[协作与验证要求](AGENTS.md#验证要求) · [本机回归步骤](docs/DEVELOPMENT.md#组合浏览器回归)

## 文档

业务规则、技术参考、界面规范和运维专题集中在[文档索引](docs/README.md)。
