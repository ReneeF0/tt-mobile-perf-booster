# TT Perf Booster v1.6.0 (TauriTavern 专属轻量性能助手)

专为 **TauriTavern 2.3.0 / 2.5.1 (iOS/Android/Desktop)** 独立定制，零美化主题字体改动、零后台停歌干扰、零世界书卡死。

## v1.6.0 核心升级

1. **新增「防插件空转拦截」（通用防死循环护盾，默认开启）**：
   - 无需逐个导出修改第三方脚本：在页面底层安全拦截第三方脚本/插件向 DOM 反复写入**完全相同属性值**的无效操作（覆盖 `setAttribute`、`toggleAttribute` 以及 `hidden` / `title` / `tabIndex` / `className`）；
   - 自动避开 `src`、`srcdoc`、`href`、`value`、`checked`、`selected`、`open`、`style` 等敏感属性，确保不影响图片/iframe 重载与表单交互；
   - 直接阻断类似 `Rainday` 段评标记、`select2` 顶栏属性、`现代化界面` 快捷回复按钮等引发的 `MutationObserver` 自我唤醒死循环，大幅降低闲置掉帧与机身发热。
2. **3 秒发热体检新增拦截计数**：
   - 体检结果会实时显示 3 秒内与累计拦截掉的无效空转写入次数，效果一目了然。
3. **保留全部稳定能力**：顶栏抽屉首滑优化、预设/长列表行级隔离、温和 GPU 降温、旧楼 `iframe`/纯 HTML 状态栏无损收起、双向正则体检、正则测速与隐藏分支清理。
