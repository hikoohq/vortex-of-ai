# Hikoo 2.0 公共组件互动样张（Gallery）

开发期专用，不进 `dist/`，也不在 `package.json#files` 里。

```bash
# 在 vortex-of-ai 根目录
pnpm --filter @hikoo-core/ai-weaver-ui gallery        # → http://127.0.0.1:5178/
pnpm --filter @hikoo-core/ai-weaver-ui gallery:build  # 一次性构建到 gallery/build（已 gitignore）
```

- 顶部调试条：日间/夜间、中文/English、嵌入主应用/独立窗口、1440/900/390、正常/减少动效。
- 样机是一个真实宽度的 iframe，媒体查询与 `useViewportTier` 都按所选宽度工作。
- 直接打开样机页面可复现截图状态，例如：
  `/?frame=1&theme=night&width=390&tab=gateway&view=list&flip=gw-10`
  （参数：`theme` `lang=en` `surface=embedded` `motion=reduced` `tab` `view=split|list|detail` `select` `flip` `filters`）
