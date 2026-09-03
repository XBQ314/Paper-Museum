# PaperLibrary

本地中文论文馆的应用代码仓库。它提供论文目录扫描、元数据与 Tag 编辑、段落批注、中英对照阅读、公式渲染和阅读宽度调节。

详细使用方法参见 [`app/README.md`](app/README.md)。

## 本仓库管理什么

Git 跟踪以下内容：

- `app/` 中的 Python 服务、网页界面和启动脚本；
- 本地 KaTeX 公式渲染资源；
- 空的 `papers/` 目录结构；
- 项目说明和跨平台配置。

以下本地内容不会上传到 GitHub：

- `papers/`：论文、翻译 HTML、PDF、图片、Tag、批注和阅读状态；
- `collections/`：历史合集及其生成文件；
- `trash/`：从论文馆删除但仍可恢复的论文；
- `app/catalog-cache.json`：运行时生成的目录缓存。

因此，GitHub 只用于同步和维护应用代码，不能代替论文资料备份。

## 使用

克隆仓库后，将自己的论文目录复制到 `papers/`，然后启动：

- macOS：双击 `app/start-paper-library.command`
- Windows：双击 `app/start-paper-library.bat`

应用默认扫描项目根目录下的 `papers/`。每篇论文应使用一个独立文件夹，并包含 `paper.json` 和阅读器 HTML。
