# TT Perf Booster v1.1.0 (TauriTavern 专属轻量性能助手)

专为 **TauriTavern 2.3.0 (iOS/Android/Desktop)** 与 **TauriTavern 2.5.1** 独立定制，与安卓版 `st-mobile-perf-booster` 完全分离。

## v1.1.0 核心升级

1. **全顶栏抽屉「首滑秒响」优化**（专治“打开抽屉第一下滑动要顿一下，之后才顺滑”）：
   - 取消 TT 原生 `.drawer-content.openDrawer` 上的 `hide-scroll` 锁滚动动画，打开抽屉瞬间即可直接滑动，不再等待动画结束；
   - 仅在抽屉处于 `.openDrawer` 展开态时通过 `will-change: scroll-position` 提前预热 iOS WKWebView GPU 滚动层，关闭即释放，不占额外显存；
   - 覆盖顶栏全部 10 个抽屉及内部滚动列表（预设/API/A格式化/世界书/UI美化/背景/拓展/User人设/角色库），**绝不修改任何美化主题样式、字体大小或毛玻璃**。
2. **保留 v1.0.0 全部轻量核心能力**：旧角色楼层 `iframe` 无损收起（零回流）、双向正则体检（自动跳过同类“多选一”美化 + 手动忽略）、按需 DOM 诊断与 iOS 友好 Swipe 清理。
