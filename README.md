# TT Perf Booster v1.6.3 (TauriTavern 专属轻量性能助手)

## v1.6.3 终极溯源升级

1. **优先加载 (`loading_order: 1`) + 开机级 `setInterval` 登记器**：
   - 平时零性能开销，仅在点击「3秒发热与空转体检」时统计所有第三方拓展注册的常驻 `setInterval` 在 3 秒内的触发次数与耗时。
2. **新增 Tauri Rust 后端调用 (`__TAURI_INTERNALS__.invoke`) 与耗时 `rAF` 监测**：
   - 3 秒体检同步抓出是否有后端 IPC 高频轮询或耗时帧回调；
   - 若所有前端定时器、rAF 与 IPC 均为空但依然每 250ms 出现 ~95ms 长帧，则直接实锤为 TT 2.5.1 底层/原生层回归问题。
