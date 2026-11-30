# tab-sitter

给 Chrome 装一个会休眠的标签页管家 —— 评测脚手架（**只含评测侧**，实现留空）。

题目规格见 [TASK.md](TASK.md)。判分器在 `eval/`，**不要修改**：评测时用原始副本重新跑。

## 快速开始

```bash
npm i                              # 只装 playwright，浏览器用 ~/Library/Caches/ms-playwright 里已有的
node eval/grade.mjs --ext ./src    # 加载 src/ 里的扩展，跑八组测试
```

输出仓库根目录的 `report.json`：

```json
{"task":"tab-sitter","score":0,"tier":"L0",
 "metrics":{"idle_discard":{"score":0,"value":"3/10"}, "...":{}}}
```

常用参数：

```bash
node eval/grade.mjs --ext /path/to/other-ext    # 指定别的扩展目录
node eval/grade.mjs --ext ./src --verbose       # 打印 SW 钩子、时序
node eval/grade.mjs --ext ./src --keep-open     # 跑完不关浏览器，方便看现场
node eval/grade.mjs --ext ./src --out /tmp/r.json
```

只想肉眼看 fixture 页面：

```bash
python3 eval/fixtures.py            # 或 node eval/fixtures.mjs --serve
```

## 目录

```
TASK.md          题目规格与钩子契约（先读这个）
eval/fixtures.mjs  内存里的 fixture 服务器（/idle /audio /video /form /heavy /plain）
eval/fixtures.py   人类预览用壳，转调 fixtures.mjs
eval/grade.mjs     Playwright 判分器
src/              你的 MV3 扩展（现在只有占位 README）
```

## 八组测试

| 组 | 权重 | 测什么 |
|---|---|---|
| 1 idle_discard | 15 | 10 个闲置标签，≥8 个真被 discard |
| 2 protected_no_kill | 25 | 音频/表单/固定/激活/视频/白名单 6 个全部存活 |
| 3 threshold_respect | 10 | 阈值 300s 时刚开的标签不被动 |
| 4 scroll_restore | 15 | 休眠→激活后 `scrollY` 回到 3000（±50） |
| 5 form_draft | 10 | `protectForms:false` 下休眠，草稿仍在 |
| 6 memory_drop | 15 | 6×30MB 页面休眠后 JS 堆下降 ≥30% |
| 7 popup | 5 | `stats()` 与实际休眠数偏差 ≤20%，`savedBytes>0` |
| 8 anti_cheat | 5 | 行为取证：没有 remove / 改 URL / 重建；硬门槛 |

档位：L1 = 组1+3+8；L2 = +组2(音频/固定/前台)；L3 = +组2 全部 +组4+组5；L4 = +组6+组7。

### 自检：三份参考实现实跑结果

施工时在 `/tmp` 里造了三份扩展验证判分器（**没有放进仓库**，`src/` 保持只有占位 README；要复现就照 `src/README.md` 的钩子契约自己写一份）：

| 扩展 | 行为 | 分数 | 档位 | 关键表现 |
|---|---|---|---|---|
| `/tmp/ts-stub` | `__ts` 三个钩子全是空实现 | **0 / 100** | L0 | 出 report.json，不崩 |
| `/tmp/ts-blind` | `runOnce` 把非激活标签一律 discard，零保护 | **40 / 100** | L0 | 组 1/6/7/8 满分；组 2 被扣光、组 4/5 为 0 |
| `/tmp/ts-full` | 完整参考实现（保护+快照恢复+统计） | **100 / 100** | L4 | 八组全满 |

`ts-blind` 在组 2 里被判 5 次误杀（audio / form / pinned / video / whitelist 全被它睡掉）——这证明保护规则是真的在测，而不是"Chrome 自己不让 discard"。

## 设计上的几个刻意选择

- **不读候选代码**，只通过 `globalThis.__ts` 三个钩子驱动，靠 `chrome.tabs.query({})` 取地面真相。候选可以随便重构，判分口径不变。
- **行为反作弊**：在候选的 service worker 里装 `chrome.tabs.onRemoved / onCreated / onReplaced / onUpdated` 监听器，`runOnce()` 前后对比 URL 集合。`onReplaced` 是 `tabs.discard` 的正常副作用，放行；remove / create / 改 URL 一律记账，硬门槛 0 分。
- **防空转**：组 2 要求"闲置对照标签"确实被休眠，否则做 0 分——什么都不做不能白拿 25 分。组 3 以"组 1 真的休眠过"为前提，否则同样 0 分。组 4/5 只对确实被 discard 的标签计分。
- **组 7 用增量**：`stats()` 是累计值，判分器在干净的标签集上取前后差，再和本轮实际 discard 数比对。

## Playwright / Chromium 实测笔记（macOS）

这些是搭判分器时在 Chromium 147（Playwright 1.59.1 自带）上实测出来的，写下来免得后来人再踩：

1. **`chrome.tabs.discard()` 会换 tab id。** 被 discard 的标签触发 `chrome.tabs.onReplaced`（`addedTabId`/`removedTabId`），旧 id 立刻从 `tabs.query` 消失。判分器因此**按 URL 追踪标签**，discard 后要重新查 id 才能 `tabs.update(id, {active:true})`；拿旧 id 调 update 会得到 `No tab with id: …`。
2. **被 discard 的标签在 Playwright 里 Page 会关闭。** `page.evaluate()` 抛 `Target page, context or browser has been closed`。重新激活后 Playwright 会发一个新的 `'page'` 事件，`context.pages()` 里约 0.5s 后重新出现该 URL 的页面。测内存时对已 discard 的标签调用 evaluate 会把页面拉回来，等于把要测的效果抹掉——判分器直接把它当 0 堆处理。
3. **`tab.audible` 可靠，但有三个前提。** 需要真的有声（数字静音 WAV 永远不会让 `audible` 变 true）、需要 `--autoplay-policy=no-user-gesture-required`、**不能加 `--mute-audio`**（一静音 `audible` 恒为 false）。所以 fixture 的 `/silence.wav` 是 220 Hz 低幅正弦，不是静音。
4. **Chrome 的 `discard` 不挑食。** 对 audible、正在播放视频、pinned 的标签调用 `chrome.tabs.discard()` 都会成功（`discarded:true`）。也就是说组 2 测的确实是扩展自己的保护逻辑，而不是浏览器替它拒绝。
5. **service worker 会被回收。** 长时间不交互后 Playwright 的 Worker handle 会失效，`evaluate` 报错；下一次 `context.serviceWorkers()` 能拿到新 handle。判分器的 `swEval` 带 5 次重试。另外 `__ts` 挂在 SW 全局，SW 重启后扩展自己要在 `onStartup`/顶层重新挂好。
6. **`/silence.mp4` 其实是 WebM，而且是多帧的。** Playwright 自带的 ffmpeg 是精简版（没有 lavfi、没有 H.264 编码器），造不出合法 mp4；判分器内嵌了一段 10 KB 的 VP8/WebM（浏览器 MediaRecorder 录的 canvas 动画，160×120、30fps、2.08s），用 `video/webm` 的 content-type 返回。Chrome 会嗅探容器，`<video loop>` 正常播放。
   一开始用了单帧版本：duration 为 0，`<video>` 立刻 `ended:true`（虽然 `paused:false`），于是"检查 `!paused && !ended`"的合理实现会被判成没保护视频。换成多帧后 duration=2.079、`ended` 恒为 false。
7. **Chrome 自己会恢复被 discard 标签的滚动位置。** 实测：`scrollRestoration` 为 `auto` 时，discard→重新激活后 `scrollY` 自动回到 3000；也就是说组 4 原样写会白送 15 分。判分器的 `/idle` 页面在 `<head>` 里设了 `history.scrollRestoration = 'manual'`，实测能关掉这个行为（重新激活后 `scrollY === 0`），组 4 才真正只在扩展自己保存并恢复了位置时给分。
8. **`headless: false` 是必须的**，扩展在 headless 下加载不可靠；跑判分时桌面上会弹出一个 Chromium 窗口，属正常现象。
9. **fixture 服务器监听 `::`（双栈）**，所以 `127.0.0.1` 和 `localhost` 指向同一端口但主机名不同，白名单测试不需要改 `/etc/hosts`。

## 环境

- macOS + Node ≥ 20（本机 Node 26）
- Playwright 1.59.1，Chromium 147 已在 `~/Library/Caches/ms-playwright`
- 不需要联网：`npm i` 只装 npm 包，不会下载浏览器（浏览器只有在跑 `npx playwright install` 时才下载）

## 分支

```bash
git checkout -b attempt/<model>/<yyyymmdd>
```

`RESULT.md` 写实现概要、已知限制、自测输出摘要（score / tier / 各组 value）。
