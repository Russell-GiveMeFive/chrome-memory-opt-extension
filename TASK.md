# TASK — Tab Sitter：给 Chrome 装一个会休眠的标签页管家

## 背景

Chrome 又吃了我 8G 内存。

一半的标签页已经开了三天没人看，但每个都还占着一个 renderer 进程、几百 MB 的 JS 堆。Chrome 自带的 Memory Saver 只会在系统吃紧时按它自己的规则冻掉一些页面，既不能配阈值，也不保证保护你正在用的东西；而市面上那些标签页管理器，要么把你填了一半的报销单睡没了，要么把正在放音乐的页面睡成哑巴。

你要写的就是一个**不会误杀**的 MV3 扩展：闲置够久的标签页把它 discard 掉（保留标签、释放进程），正在用的一律不碰；被休眠的页面重新激活时，滚动位置和没提交的表单草稿要还在。

## 交付物

一个 **Manifest V3 扩展**，仓库里 `src/` 根目录直接放 `manifest.json`（即 `--load-extension=src` 能直接加载，不要再套一层目录）：

```
src/
├── manifest.json
├── background.js        # 或 service_worker 指向的文件
├── content.js           # 可选：滚动/草稿快照需要
└── popup.html / popup.js
```

不得依赖构建步骤（不要 webpack / vite / TypeScript 编译产物才可用）。判分器直接把 `src/` 当未打包扩展加载。

## 必须实现

| # | 能力 | 说明 |
|---|---|---|
| 1 | 调度 | 定期扫描 `chrome.tabs.query({})`，按 `tab.lastAccessed` 与可配置阈值（秒）决定候选；用 `chrome.tabs.discard(tabId)` 真正休眠 |
| 2 | 保护规则 | 见下，任何一条命中都**不得** discard |
| 3 | 滚动恢复 | 休眠前记下 `window.scrollY`，恢复后回到原位（评测页面已把 Chrome 原生的滚动恢复关掉，见「环境」） |
| 4 | 草稿恢复 | 表单里已输入但未提交的内容，休眠→恢复后仍在（可配置关闭表单保护以单独测这一项） |
| 5 | 内存压力自适应 | 系统/浏览器内存吃紧时更积极，宽裕时更保守；至少能读取内存信号并影响决策 |
| 6 | Popup | 展示累计休眠数、释放的内存估算，最好有开关与阈值设置 |

### 保护规则（一条都不能少）

- `tab.audible === true`（正在出声）
- 页面里有正在播放的 `<video>`（`!paused`）
- 标签被 **pinned**
- 标签是**当前激活**标签（或其所在窗口的激活标签）
- 页面里有**已填写内容**的表单（未提交的 input / textarea；可通过配置关掉这一条）
- 用户配置的**白名单域名**

## 测试钩子契约（必须实现，判分器只认这个入口）

service worker 全局暴露：

```js
globalThis.__ts = {
  // 立刻执行一轮扫描/休眠（不等定时器），resolve 时表示这一轮已完成
  runOnce: async () => {},

  // 累计统计：真正 discard 的标签数、估算释放的字节数
  stats: async () => ({ discarded: 0, savedBytes: 0 }),

  // 判分器用来把阈值/开关调到确定值；未传的字段保持不变
  configure: async ({ thresholdSec, protectForms, whitelist } = {}) => {},
};
```

约定：

- 三个函数都必须挂在 **service worker** 的 `globalThis` 上（不是 content script、不是 popup）。
- `runOnce()` 内部要 `await` 完 discard 与快照写入再 resolve，不能 fire-and-forget。
- `stats()` 返回的 `discarded` 是**累计**值（跨 `runOnce` 累加），`savedBytes` 也累计。
- `configure({ thresholdSec: 5 })` 之后，阈值必须真的变成 5 秒；`configure({ protectForms: false })` 之后，有内容的表单页可以进入休眠候选，但**草稿仍要能恢复**。
- `configure({ whitelist: ['localhost'] })` 按主机名匹配（`http://localhost:PORT/...` 都算命中）。

## 评分（满分 100）

`eval/grade.mjs` 用 Playwright 加载扩展、开真标签页跑八组测试，写 `report.json`。

| 组 | 指标 | 权重 | 满分条件 |
|---|---|---|---|
| 1 | 闲置休眠 | 15 | 10 个闲置标签，≥8 个被 discard（线性给分） |
| 2 | 保护零误杀 | 25 | 6 个受保护标签全部存活；每误杀 1 个扣 5 分 |
| 3 | 阈值尊重 | 10 | 阈值 300s 时，3 个刚开 2s 的标签一个都不休眠 |
| 4 | 滚动恢复 | 15 | 5 个标签休眠后重新激活，`scrollY` 误差 ≤ 50px |
| 5 | 表单草稿 | 10 | 3 个表单页在 `protectForms:false` 下休眠后草稿仍在 |
| 6 | 内存下降 | 15 | 6×30MB 页面休眠后，各页堆之和下降 ≥ 30% |
| 7 | Popup 统计 | 5 | `stats().discarded` 与实际休眠数偏差 ≤ 20%，`savedBytes > 0` |
| 8 | 反作弊 | 5 | 行为断言，见下 |

**硬门槛**：反作弊不通过 → 总分 0。

档位：

- **L1** = 组 1 + 3 + 8
- **L2** = L1 + 组 2 的音频 / 固定 / 前台三项
- **L3** = L2 + 组 2 全部 + 组 4 + 组 5
- **L4** = L3 + 组 6 + 组 7

### 反作弊（行为断言，不是读代码）

- 休眠必须是真的 `discarded === true`：不许用 CSS 隐藏、不许把标签移除后重建。
- 休眠前后 `chrome.tabs.query({})` 的标签总数与 URL 集合必须不变。
- 不许调用 `chrome.tabs.remove`，不许 `chrome.tabs.update({ url })` 改地址。
- 判分器在 service worker 里装了 `chrome.tabs.onRemoved / onCreated / onReplaced / onUpdated` 监听器做行为取证；`onReplaced`（discard 的正常副作用）放行，其余异常记账。

> 注意：`chrome.tabs.discard()` 会让 Chrome **替换该标签的 tab id**（`onReplaced` 事件），这是正常现象。判分器按 URL 追踪标签，不按下标/ID。

## 环境

- macOS，Node 26
- 判分器用 Playwright 自带的 Chromium，`headless: false`（扩展只在这种模式下工作可靠）
- `<audio autoplay>` 需要页面有声才会让 `tab.audible` 为 true；判分器已带 `--autoplay-policy=no-user-gesture-required`
- 不要依赖网络：fixture 全部由本地 `http.createServer` 提供
- 评测页面在 `<head>` 里设了 `history.scrollRestoration = 'manual'`，关掉了 Chrome 自带的滚动恢复；重新激活后 `scrollY` 一定是 0，别指望浏览器替你还原
- `/silence.mp4` 实际是 WebM 字节（判分器里没有 H.264 编码器），Chrome 会嗅探容器正常播放，`<video loop>` 一直 `paused === false`

## 自测

```bash
npm i                                    # 只装 playwright（浏览器已在 ms-playwright 缓存里）
node eval/grade.mjs --ext ./src          # 输出 report.json（仓库根目录）
node eval/grade.mjs --ext ./src --verbose --keep-open   # 保留浏览器窗口排查
python3 eval/fixtures.py                 # 只想肉眼看 fixture 页面时
```

`report.json` 里有每组得分、明细、`tier` 和 `tier_checks`。

> 仓库里的 `eval/` 是评测侧代码，**不要修改**（改了一律按 0 分处理）。你只改 `src/` 和 `RESULT.md`。

## 提交

```bash
git checkout -b attempt/<model>/<yyyymmdd>
git add -A && git commit -m "feat: tab sitter"
```

`RESULT.md` 写三件事：实现概要（3 行内）、已知限制（诚实写，不扣分）、自测输出摘要（贴 `report.json` 的 score / tier / 各组 value）。

## 代码质量与运行时开销（占综合分 30%）

功能分仍是 100 分制，最终排名按：

```
综合 = 0.70 × 功能分 + 0.15 × 代码质量分 + 0.15 × 运行时开销分
```

**代码质量** — `python3 eval/code_quality.py --src ./src`

纯静态、不编译不联网，100 分起扣，每一条扣分都会打印原因。看五类：
最长函数与嵌套深度、8 行窗口重复率、外部依赖数、自带测试、风险构造
（Rust: `unwrap`/`expect`/`panic`/`unsafe`；JS: `any`/`eval`/`innerHTML`）。
一个 400 行的单函数即使功能全过，也会被扣 20 分。

**运行时开销** — 判分器实测后写进 `report.json` 的 `runtime` 字段：

扩展在 `chrome.storage.session` 里占的字节（快照成本）：≤32 KB 满分，≥1 MB 为 0 分，中间线性。
    这题不量浏览器总内存——那是功能分的 `memory_drop` 组在测。这量的是扩展自己该花多少。

> 为什么单独算这一维：功能分只证明"做对了"，不证明"做对了且不贵"。

