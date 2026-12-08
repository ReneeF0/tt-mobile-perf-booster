# TT Perf Booster v1.4.1 (TauriTavern 专属轻量性能助手)

专为 **TauriTavern 2.3.0 (iOS/Android/Desktop)** 与 **TauriTavern 2.5.1** 独立定制，零美化主题修改、零字号改动、零后台停歌干扰。

## v1.4.1 紧急修复

1. **彻底修复开启拓展后滑动世界书卡死**：
   - 移除了此前叠加在 `.drawer-content.openDrawer` 与 `#WorldInfo` / `#world_popup_entries_list` 内外双层容器上的 `will-change: scroll-position`、`-webkit-overflow-scrolling: touch`、`overscroll-behavior-y: contain` 与 `touch-action: manipulation`；
   - 解决 iOS WKWebView 在超长复杂表单（世界书）上因双重合成滚动层与嵌套手势锁导致的滑动假死问题。
2. **保留安全有效的抽屉与长列表优化**：
   - 仅保留 `animation: none !important` 解除 TT 原生 `hide-scroll` 锁滚动动画（打开抽屉即刻可滑）；
   - 保留预设条目、角色列表、背景图库等纯扁平长列表的 `contain: layout style` 行级隔离，以及旧楼收起、双向正则体检、正则测速与隐藏分支清理。
