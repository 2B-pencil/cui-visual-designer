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

**已知限制**：缩小预览到 Fit（如 55%）时 CUI 会按缩小后的字号重新光栅化字形，密集汉字笔画会偏糊；工具栏的 `Crisp / Smooth` 可切换渲染策略（`Crisp` 默认，按缩放尺寸栅格化更锐利；`Smooth` 至少按 1× 超采样后由浏览器降采样更柔和），100% 缩放或原生窗口显示正常。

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
| 0 + 1 | 基线（本地 CUI dev 接入、CJK 回退、主题联动、异常屏障）+ 工具链自动探测 `scripts/toolchain.js`、npm 脚本、本指南 | `4178e21` |
| 2 | 可重复的 CJK 字体子集构建脚本（`npm run font`），支持自定义补字与镜像回退 | 见 `git log` |
| 3 | webview 端按职责拆分为 6 个 ES 模块，保持 `window.cuiDesigner` 兼容 API 与全部回归测试 | 见 `git log` |
| 4 | CJK 状态徽标、缩放记忆、Try it 的 Esc 退出、NaN 输入与切换文档的防抖屏障 | 见 `git log` |
| 5 | 设计面板细节优化（见 4.3）：命中高亮、快捷键一致、状态栏全文、单/双列、窄视口、属性过滤、高对比度、Crisp/Smooth | 见 `git log` |
| 6 | Try it 改为弹出式模态预览，并明确预览只报告事件、不执行 `main.c` 回调 | 见 `git log` |

### 4.1 字体子集扩展（阶段 2）

```bash
npm run font                                     # 下载 OFL Noto Sans SC 到 D:\builder\cuidesigner\fonts\ 并重建 media/cjk.ttf
npm run font -- --source D:/path/to/OFL-Font.ttf # 指定本地 OFL 字体
npm run font -- --extra my-terms.txt             # 追加自造词/生僻字（也可直接放到 media/cjk-extra.txt）
```

字符集固定包含 ASCII、GB2312 全部汉字、全角标点、常用符号、`samples/*.cui.json` 与 `../cui-designer-demo/demo.cui.json` 中的全部字符。下载优先走 jsDelivr，失败自动回退 GitHub；完整字体只缓存在 `BUILD_DIR/fonts/`，不进 VSIX。**请勿使用系统自带微软雅黑作为分发字体**（许可不允许再分发）。

### 4.2 webview 模块结构（阶段 3）

原先 1000 行的 `media/designer.js` 拆为按职责划分的模块，通过 `media/ctx.js` 的共享状态与 `ctx.hooks` 回调解耦，避免模块间循环依赖：

| 文件 | 职责 |
|---|---|
| `media/ctx.js` | 共享 `ctx` 状态、`$`/`el`/`esc`/`status`/`withStrings`、按键与主题常量、尺寸边界 |
| `media/model.js` | 文档索引、节点增删复制、变更广播 `changed()`、加载 `load()` |
| `media/preview.js` | WASM 模块/实例生命周期、CJK 字体加载、缩放与渲染、几何与命中测试、覆盖层 |
| `media/panels.js` | 组件面板、大纲、属性检查器、C 代码显示与复制 |
| `media/interaction.js` | 拖拽、设计/测试模式输入、快捷键、工具栏与代码标签 |
| `media/designer.js` | 入口：装配 `ctx.hooks`、启动 `main()`、暴露 `window.cuiDesigner` 测试 API |

以后给 CUI 加新属性时，通常只需改 `model.js` / `panels.js` / `preview.js` 之一，不必在千行文件里定位。

### 4.3 设计面板细节优化（阶段 5–6）

Try it 为**可拖动的浮动小窗**（`#try-dialog`）：仅显示设计界面本身（1:1 真实尺寸，不缩放），带一条极简可拖标题栏（最新事件摘要 + `Close`），无遮罩、不暗化设计器；拖动标题栏可移动窗口，位置记忆到 `prefs.tryWin`。进入时把同一个 `#sizer / #frame / canvas` 移入弹窗，退出时移回设计画布，因此不创建第二个 WASM 实例、不重复加载 CJK 字体；可通过 `Close`、`D` 或 `Esc` 关闭。

**事件语义**：WASM 预览不执行 `main.c` 中的事件回调（例如 `demo_on_increment`）。点击带 `on_click` 的组件时，标题栏与状态栏显示 `would call demo_on_increment(ui, s) in the compiled app`，不会修改 `demo_ui` 状态；真正的回调与计数由编译后的原生程序执行。

| 项目 | 行为 | 相关文件 |
|---|---|---|
| 大纲搜索命中高亮 | `.tree-row.match` 用 `--focus` 左侧竖条 + 浅底突出命中项，非命中祖先降透明度 | `media/designer.css` |
| 模式快捷键一致 | `T` 进入 Try it，`D`（预览未接管文字输入时）或 `Esc` 返回 Design；状态栏提示同步 | `media/interaction.js`、`media/preview.js`、`media/designer.html` |
| 状态栏可读全文 | 允许折行（最多两行）并设 `title` 悬停查看完整提示/事件说明 | `media/ctx.js`、`media/designer.css` |
| 长名称不丢信息 | 组件面板可切单列/双列（`2 cols` 按钮），大纲行补 `title` 显示完整标签 | `media/panels.js`、`media/designer.css` |
| 窄视口保护 | `#app` 最小宽 740px，窄于该宽度时整体横向滚动而非把左右面板压到 0；工具栏紧凑化 | `media/designer.css` |
| 属性过滤 | 属性面板顶部搜索框，按属性名或标签过滤当前节点字段 | `media/panels.js`、`media/designer.html` |
| 高对比度边框 | `--vscode-contrastBorder` 映射到按钮/输入框/组件卡片的 outline | `media/designer.css` |
| 清晰度切换 | 工具栏 `Crisp / Smooth` 选择 Fit 缩小时的栅格化策略，记忆到 `prefs` | `media/preview.js`、`media/interaction.js`、`media/ctx.js` |

## 5. CUI dev 新增属性时的同步流程

`D:\builder\cuidesigner\cui-api.json` 由 `CUI/tools/export_api.py` 生成，插件以 1:1 校验保持 JS/C/Schema 同步。以后在 `CUI` 的 `dev` 分支新增属性后：

1. `npm run build:clean` —— 重新导出 `cui-api.json`、重编 WASM；
2. `npm test` —— 若 `test/parity.test.js` 报差异，按新属性同步 `media/components.js`、`schemas/cui.schema.json`、`native/designer.c`、`media/codegen.js`；
3. 若新增字体/渲染相关 API，同步检查 `CUI/web/host/web_host.c` 与 `media/designer.js`；
4. `npm run package -- --out ...` 并覆盖安装。

> 本仓库按 `AGENTS.md` 的保守策略：**不自动 `git push`**；优化阶段的本地提交由执行者按阶段完成。
