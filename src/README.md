# src/

把你的 MV3 扩展放在这里。判分器会用

```js
--disable-extensions-except=src --load-extension=src
```

直接加载这个目录，所以 **`manifest.json` 必须正好在 `src/` 根下**，不要 `src/extension/...` 再套一层，也不要依赖任何构建步骤。

```
src/
├── manifest.json      # MV3，permissions 至少要有 tabs（要读 lastAccessed / audible / discarded）
├── background.js      # service worker：调度、保护规则、__ts 钩子
├── content.js         # 可选：休眠前快照 scrollY / 表单草稿
└── popup.html / popup.js
```

`background.js` 里的 `__ts` 钩子契约见 [../TASK.md](../TASK.md#测试钩子契约必须实现判分器只认这个入口)——判分器只通过

```js
globalThis.__ts = { runOnce, stats, configure }
```

驱动你的扩展，不认别的入口。三个函数都必须在 **service worker** 的全局作用域上。

写完后在仓库根目录跑：

```bash
node eval/grade.mjs --ext ./src
```

它会在仓库根目录的 `report.json` 里给出每组得分、总分和档位（L0–L4）。
