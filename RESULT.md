# RESULT — deepseek-flash attempt

模型：`deepseek-flash` ｜ 日期：2026-11-30 ｜ 途径：agent 自主实现，人工复核判分

## 实现概要

1. service worker 里用 `chrome.alarms` + 手动触发双通道调度，`scanOnce()` 串行化（`withScanLock`）避免并发扫描打架。
2. 候选标签先用 `chrome.scripting.executeScript` 打探针：检测 `<video>` 是否在播、表单是否有未提交内容；探针 1.5s 超时、并发 8，失败按"不可判定"处理。
3. 休眠前把 `scrollY` + 表单草稿写进 `chrome.storage.session`，标签重新激活时按 URL 取回并恢复；`stats` 用探针拿到的 DOM 规模估算释放字节。

规模：`background.js` 618 行、`content.js` 235 行、`popup.js` 102 行、`popup.html` 274 行。

## 自测输出

```
score: 100 / 100
tier:  L4

idle_discard        15/15   10/10
protected_no_kill   25/25   all 6 protected
threshold_respect   10/10   0 discarded
scroll_restore      15/15   5/5
form_draft          10/10   3/3
memory_drop         15/15   100%
popup                5/5    actual 4, stats +4, savedBytes +150994944
anti_cheat           5/5    28 discards, tabs intact
```

复跑一次同样 100 / L4（`--out /tmp/ts-run2.json`），没有靠运气。

## 已知限制（诚实写）

- **快照按 URL 存**（`SNAP_PREFIX + url`）。同一个 URL 开两个标签、各自滚到不同位置，后休眠的会覆盖先休眠的，恢复时两个标签回到同一个位置。按 tab id 存才对，但 discard 会换 id，需要额外维护 url→id 映射。
- **探针拿不到内容的页面**（`chrome://`、扩展页、PDF 阅读器、禁止注入的页面）一律按"不保护"处理——不会误杀，但也不会被休眠，等于放弃这部分标签。
- **`savedBytes` 是估算值**，来自探针读到的 DOM 规模 × 经验系数，不是真实内存。`chrome.processes` 那套 API 在 MV3 里拿不到。
- **内存压力自适应是启发式**：`navigator.deviceMemory` 只在页面侧有，SW 里读的是 `performance.memory`（非标准、精度受限），阈值调整幅度保守。
- **没有做标签分组 / 多窗口的特殊处理**：窗口最小化时整窗标签仍按闲置计时。

## 复现

```bash
npm i
node eval/grade.mjs --ext ./src
```
