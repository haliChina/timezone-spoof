# TZ Spoof — 时区伪装

一个在手机浏览器上也能用的时区 + 语言伪装油猴脚本，带可视化管理面板。

## 它是干嘛的

有些网站会拿你浏览器读到的时区、语言去跟出口 IP 做交叉比对，时区和 IP 对不上就可能被风控拦住。这个脚本把页面 JavaScript 读到的时区改成你指定的 IANA 时区，并顺手把浏览器语言也改成一致的，让指纹前后自洽。

覆盖范围：

- `Date` 全套接口、`getTimezoneOffset`、`toString` / `toLocaleString`，夏令时自动处理
- `Intl` 各构造器的默认时区与默认语言环境
- `navigator.language` / `navigator.languages`
- `Date.now` / `toISOString` 等 UTC 口径不受影响，不会把时间本身改错
- **Worker 补丁**：`Worker` / `SharedWorker` / `Blob` 建的 worker 里也读到同一时区（可开关）

## 安装

1. 浏览器装好 Tampermonkey（手机浏览器同样适用）。
2. 点这个链接安装：

   <https://raw.githubusercontent.com/haliChina/timezone-spoof/main/timezone-spoof.user.js>

## 功能

- **7 个预设时区 + 自定义**：洛杉矶、纽约、伦敦、巴黎、东京、上海、UTC，也可手动填任意 IANA 时区
- **悬浮管理面板**：右下角悬浮按钮，面板可拖动，实时显示伪装后的时间
- **语言伪装**：`navigator.language` / `languages` 与 `Intl` 默认语言环境一并改成 en-US，可开关
- **Worker 补丁**：`Worker` / `SharedWorker` / `Blob` 建的 worker 里也读到同一时区；同源 http(s) worker 用 fetch 异步拉源码后打补丁，跨域与 module 类型直接走原生不打补丁，Service Worker 不覆盖
- **按域名停用**：某个站不想伪装时，单独关掉它，不影响全局
- **快捷键**：`Alt+T` 快速开关
- **改动自动刷新**：改完时区或开关后自动刷新页面生效
- **防重复注入**：同一页面只注入一次

## 版本记录

- **v1.2.1**：堵 toString 泄露——Date 被覆写的 20+ 方法、navigator 语言 getter、Intl 包装构造器、Date.parse 的 toString/name 全补原生签名；删全局 Blob 包裹，blob: worker 改走异步拉源码再包（`instanceof Worker` 为 false，页面立即 revoke blob URL 可能导致 worker 无响应）
- **v1.2.0**：新增 Worker 补丁（思路借 GreasyFork 脚本 parsa fakhar v1.3，修掉它的坑：不用同步 XHR、跨域回落原生、Service Worker 不碰、module 类型不打补丁、Blob 判断放宽）；面板加 Worker 开关，默认开；语言伪装改取 navigator 实例原型，Worker 里是 WorkerNavigator.prototype
- **v1.1.2**：纯 UI 改版——面板单色 + 单点缀色蓝，字号与点按目标放大，样式 100% 内联，`tzspoof.uiVersion` 故意仍留 1.1.1（不触发第二次强制恢复悬浮按钮）
- **v1.1.1**：修最小化按钮误触陷阱——旧版点「–」会把整个悬浮按钮删掉且无处找回，现改为只收起面板；新版首次运行自动恢复被旧版藏起来的按钮；`Alt+T` 也可找回被菜单隐藏的按钮
- **v1.1.0**：悬浮按钮与面板标题栏支持拖动（Pointer Events + 触屏）；新增语言伪装；面板样式全改内联（修移动端 shadow DOM 样式不生效）；「真实时区 / 真实语言」改用注入前捕获的原生值显示
- **v1.0.0**：基础版——时区伪装、7 个预设、悬浮面板、油猴菜单、Alt+T

## 诚实边界

这个脚本修的是浏览器指纹里时区与语言这两项，它修不了这些：

- **出口 IP 本身**：IP 是机房还是住宅、欺诈分多少，脚本改不了，只能换 IP
- **Accept-Language 请求头**：油猴改不了 HTTP 请求头，服务端仍可能看到原始语言
- **网络层拦截**：比如 Clerk 的 `action_blocked`（IP 被标记为代理 / 机房），拦的是网络，改时区救不了——时区只是让 IP 与指纹一致的下一步
- **Service Worker 里读到的时区**：浏览器不允许从 `blob:` 注册 SW，脚本没法往 SW 里注代码，所以 SW 不覆盖
- **跨域 http(s) worker 与 module worker**：前者 fetch 会被 CORS 拦，只能回落原生不打补丁；后者包进 blob 会断相对 import，直接走原生

目标是前后一致，不是把检测分数刷到 0。分数清零也不等于目标网站一定放行。
