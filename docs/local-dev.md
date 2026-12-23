# 本地开发指南（2B-pencil 自用分支）

> 适用分支：`dev-local`（插件） + `dev`（同级 `CUI`）
> 本文记录本 fork 相对上游 `Urquelle/cui-visual-designer` 的本地化改造、环境路径与分阶段优化。
> 代码注释仍沿用上游的英文风格，本文与用户说明使用中文。

## 1. 环境路径

所有路径均**免安装到 Program Files、不改系统 PATH、不进 OneDrive 同步**。

| 板块 | 路径 | 说明 |
|---|---|---|
| CUI 库（`dev`） | `D:\OneDrive\Project\UI\CUI` | 插件默认自动识别同级 `../CUI`，无需设 `CUI_DIR` |
| 插件源码（`dev-local`） | `D:\OneDrive\Project\UI\cui-visual-designer` | 本仓库 |
| 现役 LLVM 工具链 | `D:\Software\llvm-mingw64\mingw64\bin\` | clang/LLD 23.1.8（MSYS2 便携包），`clang.exe` + `wasm-ld.exe` |
| 备用 WASI 工具链 | `D:\Software\wasi-sdk-35.0\` | 官方 wasi-sdk 35.0，不参与本插件构建，供纯算法 WASI 化或 `clang-format` 等工具使用 |
| Python | `%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe` | 需 `fontTools` / `Pillow`（生成 `cui-api.json` 与 CJK 子集） |
| 构建产物 | `D:\builder\cuidesigner\` | `obj\`、`cui-api.json`、`dsg_icons.inc`、`fidelity\`、`.vsix` |
| 已安装扩展 | `%USERPROFILE%\.codebuddycn\extensions\2b-pencil.cui-visual-designer-dev-1.2.1-dev.1\` | 与应用商店版 `urquelle.cui-visual-designer` 不冲突（商店版已卸载） |

`scripts/toolchain.js` 按 `环境变量 > 已知便携路径 > PATH` 的顺序自动解析 `CC`、`WASM_LD`、`PYTHON`、`BUILD_DIR`。运行 `npm run toolchain` 可查看当前解析结果：

```text
CC=D:\Software\llvm-mingw64\mingw64\bin\clang.exe
WASM_LD=D:\Software\llvm-mingw64\mingw64\bin\wasm-ld.exe
PYTHON=C:\Users\28977\AppData\Local\Python\pythoncore-3.14-64\python.exe
BUILD_DIR=D:\builder\cuidesigner
```

需要临时切换工具链或产物目录时，仍可用环境变量覆盖（例如 `BUILD_DIR=... npm run build`）。

## 2. 常用命令

```bash
cd D:/OneDrive/Project/UI/cui-visual-designer

npm run toolchain       # 查看自动解析的工具链与产物目录
npm run build           # 增量构建 media/designer.wasm + media/runtime.js
npm run build:clean     # 清空中间产物全量重建（CUI dev 切分支/大改后用）
npm test                # 9 个测试套件：API 一致性、代码生成、逐字节保真、交互等
npm run verify          # build + test
npm run dev             # 启动本地预览服务 http://localhost:8790
npm run package -- --out D:/builder/cuidesigner/cui-visual-designer-dev-1.2.1-dev.1.vsix
"D:/Program Files/CodeBuddy CN/bin/buddycn.cmd" --install-extension D:/builder/cuidesigner/cui-visual-designer-dev-1.2.1-dev.1.vsix --force
```

`media/designer.wasm`、`media/runtime.js`、`media/cjk.ttf` 是**.gitignore 的构建/资源产物**，但仍需留在 `media/` 内，因为 VSIX 只打包扩展目录内的文件。

## 3. 本 fork 相对上游的改动

### 3.1 中文（CJK）预览

CUI 内建字体只有拉丁字形；WASM 预览读不到 Windows 系统字体，中文会全部空白。解决方案：

- `CUI/web/host/web_host.c` 新增导出 `inst_add_font_fallback`，将宿主传入的字体字节用 `cui_font_load_memory` 加载，并对 `BODY / MEDIUM / DISPLAY / MONO` 调用 `cui_font_add_fallback`。
- `media/cjk.ttf` 是 OFL 授权的 Noto Sans SC 静态子集（GB2312 常用字 + ASCII + 全角标点 + 示例文案，约 2.4 MB）；许可证见 `media/OFL-NotoSansSC.txt`。**未打包微软雅黑**。
- `media/designer.html` 通过 `data-font` 指向字体，`media/designer.js` 的 `loadCjkFont()` 把字节经 `web_alloc` 传入 WASM。
- 生成的 `.ui.c` 在原生 Windows 程序下由本地 CUI 的 `cui_ctx_desc.load_system_cjk` 加载系统字体，不需要改 `codegen.js`。

**已知限制**：缩小预览到 Fit（如 55%）时 CUI 会按缩小后的字号重新光栅化字形，密集汉字笔画会偏糊；这是小字号栅格化的固有表现，100% 缩放或原生窗口显示正常。

### 3.2 主题一致性

- `media/designer.css` 将 VS Code 的 `--vscode-dropdown-*`、`--vscode-checkbox-*`、`--vscode-scrollbarSlider-*`、`--vscode-button-*HoverBackground` 映射到设计器控件。
- VS Code 把 `vscode-dark` 类挂在 `<body>`，Chromium 的原生弹窗/滚动条却读 `<html>` 的 `color-scheme`，故用 `html:has(body.vscode-dark)` 同步到根元素；并给 5 个滚动容器补了 `scrollbar-color` 和 `::-webkit-scrollbar` 规则。
- `select option` / `option:checked`、`button:disabled` 均有显式配色，避免白底浅灰字。

### 3.3 本地 CUI dev 对接与健壮性

- `scripts/cui.js` 默认使用同级 `../CUI`，`CUI_DIR` 可覆盖；`scripts/build.mjs` 的 `.cui-source` 标记含 CUI `git HEAD`，切分支/提交会自动触发完整重编。
- `media/codegen.js` 的 `cui_graph_edge` 使用指定初始化器，兼容本地 CUI 新增的 `weight` 字段。
- `extension.js` 为 `writeCode` / `applyEdit` / `globalState.update` 补异常屏障，`cui.designer.new` 的 `stat` 只忽略文件不存在错误。
- `CUI/web/site/js/runtime.js` 的 `js_draw_emoji` 在无 DOM 的 Node 环境不再抛 `ReferenceError`。

## 4. 分阶段优化记录

| 阶段 | 内容 | 提交 |
|---|---|---|
| 0 | 基线：本地 CUI dev 接入、CJK 回退、主题下拉/滚动条/复选框联动、异常屏障、Linux/Windows 工具链自动探测 | 见 `git log` |
| 1 | 工具链自动探测（`scripts/toolchain.js`）、npm 脚本、本指南 | 进行中 |
| 2 | 可重复的 CJK 字体子集构建脚本 | 待开始 |
| 3 | webview 端模块化拆分与结构优化 | 待开始 |
| 4 | 面向中文 CUI 设计场景的功能增强与最终回归验证 | 待开始 |

## 5. CUI dev 新增属性时的同步流程

`build/cuidesigner/cui-api.json` 由 `CUI/tools/export_api.py` 生成，插件以 1:1 校验保持 JS/C/Schema 同步。以后在 `CUI` 的 `dev` 分支新增属性后：

1. `npm run build:clean` —— 重新导出 `cui-api.json`、重编 WASM；
2. `npm test` —— 若 `test/parity.test.js` 报差异，按新属性同步 `media/components.js`、`schemas/cui.schema.json`、`native/designer.c`、`media/codegen.js`；
3. 若新增字体/渲染相关 API，同步检查 `CUI/web/host/web_host.c` 与 `media/designer.js`；
4. `npm run package -- --out ...` 并覆盖安装。

> 本仓库按 `AGENTS.md` 的保守策略：**不自动 `git push`**；优化阶段的本地提交由执行者按阶段完成。
