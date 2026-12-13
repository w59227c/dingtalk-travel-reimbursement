# 智能差旅费报销

公司内部的钉钉 H5 报销工具，支持差旅报销和普通费用报销。系统汇总费用和证明材料、生成报销单并提交 OA，后续审批和财务处理在钉钉完成。

## 主要能力

- 钉钉免登。差旅支持授权代报并从关联审批带入公司与预算。普通费用由本人办理，手动选择公司、预算和逐项费用科目。
- 每种报销按企业、报销人和经办人保存一笔当前报销。更正办理部门时保留原单。历史可跨部门查看本人发起并提交成功的最近 10 笔报销，含为他人代报的记录。
- 统一上传发票、行程单、住宿明细、付款凭证和运单明细，支持本地 OCR、手工修正、多文件关联及材料校验。
- 按出差审批计算补助，支持分段行程、非补助时段和市内项目的实际出勤日。
- 生成公司模板 Excel，有材料时另生成票据汇总 PDF。按锁定快照提交，OA 创建结果不确定时先回查原任务或人工核对。
- 成功明细只读，Excel 可重新生成。票据在钉钉审批中查看，服务器本地副本在成功核验后清理。

前端使用 Vue 3 + TypeScript，后端使用 FastAPI + SQLAlchemy/Alembic + SQLite，生产入口为 Nginx。OCR 默认使用 PP-OCRv6 small ONNX 模型与 ONNX Runtime CPU，不需要 GPU，也不调用付费 OCR 或大模型接口。

## 本地启动

本地启动脚本支持 macOS arm64 和 Linux x86_64/amd64。准备 Make、Python 3、uv 和[项目指定版本的 Node.js](.node-version)。首次安装需要联网获取依赖和 [OCR 模型](backend/models/README.md)。在仓库根目录运行以下命令。

```bash
make backend-install frontend-install
python3 backend/scripts/download-ocr-models.py --output backend/models/onnx
make dev
```

打开[桌面版](http://127.0.0.1:5173/)或[手机版](http://127.0.0.1:5173/m)，点击「使用固定测试身份」。此模式使用合成管理员和开发数据库。后端在 <http://127.0.0.1:8000> 启动，模型缺失时停止启动。

切换到[真实钉钉联调](docs/DEVELOPMENT.md#选择本地运行模式)前，先核对组织、材料目录和 OA 开关。

## 服务器部署

CPU 生产环境使用 Linux x86_64/amd64（支持 AVX）与 Docker Compose v2。已发布镜像包含模型、Excel 模板和 Web 配置，服务器无需安装 Python 或 Node.js。

首次部署、运行检查、备份和升级回滚按服务器部署说明执行。正式 OA 接单前完成目标企业的权限、模板和提交验收。[服务器部署](docs/deployment/README.md) · [运行与运维](docs/OPERATIONS.md)

## 常用检查

常规验证需要 Docker Compose 和已下载的 OCR 模型。浏览器回归还需要中文字体、可从 `PATH` 运行的 LibreOffice Calc（`soffice`）和 Chromium。首次使用可执行 `make browser-smoke-install` 安装 Chromium。

```bash
make verify browser-smoke
make ocr-runtime-check
```

只改文档时运行 `make docs-check` 和 `git diff --check`。其他改动按[验证要求](AGENTS.md#验证要求)选择检查。[本机浏览器回归](docs/DEVELOPMENT.md#组合浏览器回归) · [OCR 联调](docs/DEVELOPMENT.md#macos-arm64-本地-ocr-联调)

## 文档

业务规则、技术参考、界面规范和运维专题集中在[文档索引](docs/README.md)。
