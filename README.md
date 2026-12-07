# TT Perf Booster v1.0.0 (TauriTavern 专属轻量性能助手)

专为 **TauriTavern 2.3.0 (iOS/Android/Desktop)** 与 **TauriTavern 2.5.1** 独立定制，与安卓版 `st-mobile-perf-booster` 完全分离、互不干扰。

## 设计铁律（为什么不再变卡、不改美化主题）

1. **零美化主题干预**：`style.css` 100% 仅作用于 `.tt-pb-*` 自身组件，**绝不覆写 `--SmartThemeBlurStrength`、毛玻璃、阴影或任何 `#chat *` / `.drawer-content *` 全局规则**，彻底保留你的美化主题与字体大小。
2. **零键盘干预**：完全移除键盘与视口监听，直接享受 TauriTavern 原生顺滑键盘。
3. **零虚拟滚动回流**：在 TauriTavern 官方 `Bounded ChatSurface v1` 钩子里，彻底移除 `getBoundingClientRect()` 和全子树节点统计；无 `iframe` 的普通楼层 `O(1)` 毫秒级跳过，绝不拖慢 TT 原生虚拟滚动。
4. **精准直击 TT 真正的移动端痛点**：
   - **旧角色楼层 (A) 内嵌 `iframe` 无损收起**：TT 的 `iframe` 与主页面共用同一个 WebKit 主线程，收起旧楼 `iframe` 可直接降低 iOS 内存与发热（展开带「🔄 重载 / 收起」）。
   - **双向正则体检**：自动跳过“多选一”同类美化正则 + 支持单条永久「忽略」，关掉闲置正则减少 CPU 算力消耗。
   - **按需 DOM 体检 & iOS 友好 Swipe 瘦身**：平时不扫描、零后台开销，点刷新才统计。
