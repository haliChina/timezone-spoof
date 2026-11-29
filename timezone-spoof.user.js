// ==UserScript==
// @name         TZ Spoof - 时区伪装
// @namespace    https://github.com/haliChina/tz-spoof
// @version      1.2.1
// @description  把页面读到的时区改成指定时区（默认 America/Los_Angeles），并把浏览器语言伪装成 en-US；Worker 补丁让 Worker 里也读到同一时区；带悬浮管理面板（可拖动）、快捷菜单与分域名开关。用于让浏览器指纹与代理出口 IP 所在地一致。
// @author       haliChina
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @license      MIT
// ==/UserScript==
/*
  TZ Spoof 1.2.1 - 可检测性收敛（三处）：
    1) Date/Intl 被覆盖方法的 toString 原生化补齐（原版只 mask 了 3 个，
       Date.prototype.getTime.toString() 等 20+ 个方法会直接暴露补丁源码）
    2) 移除全局 Blob 包裹（原实现把内容含 Worker/timeZone/postMessage 关键字的
       blob 一律粘上伪装前缀——NetDebug 导出的 JSON 就这样被污染过；claude.ai
       文本类下载同理）。blob: worker 改走 makeAsyncWorker 异步队列
       （fetch blob 源码 → 包伪装 → 重建），Worker 覆盖率不变
    3) navigator 语言的 getter toString 原生化（[native code] 样式）
    4) 审后补：Date.parse 也 mask（GLM 漏了这个静态方法，Date.parse.toString() 仍会暴露源码；Date.now/UTC 是原生直赋，不用 mask）
  TZ Spoof 1.2.0 - 时区 + 语言伪装（1.2.0 新增：Worker 补丁，思路借 GF 脚本 parsa fakhar v1.3，修掉它的坑：不用同步 XHR、跨域回落原生、Service Worker 不碰、module 类型不打补丁、Blob 判断放宽；面板加 Worker 开关，默认开；语言伪装改取 navigator 实例原型，Worker 里是 WorkerNavigator.prototype；1.1.2：纯 UI 改版；1.1.1 修：– 改为最小化，不再删悬浮按钮；新版首次运行自动恢复被旧版藏起来的按钮）
  ------------------------------------------------------------------
  改什么：
    - 时区：页面读到的 Date、getTimezoneOffset、Intl.DateTimeFormat、
      toString / toLocaleString 等全套本地时间接口，改成指定 IANA
      时区（默认 America/Los_Angeles），夏令时自动处理。
    - 语言：navigator.language / navigator.languages 改成 en-US，
      Intl 各构造器的默认 locale 改成 en-US（检测站的“浏览器语言”
      与“Intl 区域设置”两项就是读这两个）。

  管理方式：
    - 右下角悬浮按钮：显示当前伪装时区，点一下开/关管理面板，
      按住拖动可移动位置（鼠标与触屏都支持，轻点是开关、拖动是移动）。
    - 管理面板：预设时区一键切、自定义 IANA 时区、全局启用/停用、
      语言伪装开关、本域名停用；面板标题栏也可拖动。
    - 面板标题栏的 – 是最小化，只收起面板，悬浮按钮还在；
      Alt+T 开关面板，也能找回被菜单隐藏的悬浮按钮。
    - 油猴菜单命令：快速切时区、启用/停用、语言伪装开/关、显示面板。
    - 快捷键 Alt+T：显示/隐藏管理面板。
    - 改动后自动刷新页面生效（时区必须在页面脚本运行前注入）。

  修不了的（别指望这个脚本）：
    - WebRTC 泄露真实 IP：脚本改不了 UDP 走的路。修法是代理开
      TUN 模式（让 UDP 也进隧道），或 Firefox 里关 WebRTC
     （about:config → media.peerconnection.enabled=false）。
    - Accept-Language 请求头：油猴改不了请求头，服务端照样能
      看到 zh-CN；本脚本只改页面 JS 能读到的语言。
    - 机房 IP 本身：IP 是数据中心 / VPN 标记，改指纹洗不掉，
      只能换住宅 IP。
    - Service Worker 里读到的时区：浏览器不允许从 blob: 注册
      SW，脚本没法往 SW 里注代码，所以 SW 不覆盖；GF 那种改写
      注册的做法会让注册直接失败，本脚本不碰它。
    - 跨域 http(s) worker 与 module worker：前者 fetch 会被
      CORS 拦，只能回落原生不打补丁；后者包进 blob 会断相对
      import，直接走原生；同源 http(s) worker 返回的是转发代理
      （消息先排队、脚本拉回来再补发），instanceof Worker 为 false。
*/

(function () {
  'use strict';

  /* ============ 原生引用（注入前捕获，面板显示真实值用） ============ */
  var NativeDate = Date;
  var NativeDTF = Intl.DateTimeFormat;
  var NativeLang = '';
  var NativeLangs = [];
  try { NativeLang = (typeof navigator !== 'undefined' && navigator.language) || ''; } catch (e) {}
  try { NativeLangs = (typeof navigator !== 'undefined' && navigator.languages) ? Array.prototype.slice.call(navigator.languages) : []; } catch (e) {}

  /* ================= 配置 ================= */

  var PRESETS = [
    { label: '洛杉矶', zone: 'America/Los_Angeles' },
    { label: '纽约',   zone: 'America/New_York' },
    { label: '伦敦',   zone: 'Europe/London' },
    { label: '巴黎',   zone: 'Europe/Paris' },
    { label: '东京',   zone: 'Asia/Tokyo' },
    { label: '上海',   zone: 'Asia/Shanghai' },
    { label: 'UTC',    zone: 'UTC' }
  ];
  var DEFAULT_ZONE = 'America/Los_Angeles';

  function getEnabled() { try { return GM_getValue('tzspoof.enabled', true); } catch (e) { return true; } }
  function getZone() { try { return GM_getValue('tzspoof.zone', DEFAULT_ZONE) || DEFAULT_ZONE; } catch (e) { return DEFAULT_ZONE; } }
  function getLangEnabled() { try { return GM_getValue('tzspoof.langEnabled', true); } catch (e) { return true; } }
  function getDisabledHosts() { try { return JSON.parse(GM_getValue('tzspoof.disabledHosts', '[]') || '[]'); } catch (e) { return []; } }
  function setDisabledHosts(list) { try { GM_setValue('tzspoof.disabledHosts', JSON.stringify(list)); } catch (e) {} }
  function getShowBadge() { try { return GM_getValue('tzspoof.showBadge', true); } catch (e) { return true; } }
  function getWorkerPatch() { try { return GM_getValue('tzspoof.workerPatch', true); } catch (e) { return true; } }

  function validZone(z) {
    try { new NativeDTF('en-US', { timeZone: z }); return true; } catch (e) { return false; }
  }

  /* 沙盒侧用的偏移计算（仅用于面板显示） */
  function tzOffsetMinutes(time, tz) {
    if (isNaN(time)) return 0;
    try {
      var list = new NativeDTF('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
      }).formatToParts(new NativeDate(time));
      var p = {};
      for (var i = 0; i < list.length; i++) p[list[i].type] = list[i].value;
      var asUTC = NativeDate.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
      return Math.round((asUTC - time) / 60000);
    } catch (e) { return 0; }
  }
  function offsetLabel(zone) {
    var off = tzOffsetMinutes(NativeDate.now(), zone);
    var sign = off < 0 ? '-' : '+';
    var a = Math.abs(off);
    var h = Math.floor(a / 60), m = a % 60;
    return 'UTC' + sign + (h < 10 ? '0' : '') + h + (m ? ':' + (m < 10 ? '0' : '') + m : '');
  }
  function zoneShort(zone) {
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].zone === zone) return PRESETS[i].label;
    var parts = String(zone).split('/');
    return parts[parts.length - 1].replace(/_/g, ' ');
  }

  /* ================= 时区 + 语言伪装核心（页面上下文执行，自包含） ================= */

  function spoofMain(win, config) {
    'use strict';
    if (!config || !config.enabled || !config.timeZone) return;
    var TZ = config.timeZone;
    var RealDate = win.Date;
    if (!RealDate || RealDate.__tzSpoofed) return;
    if (!win.Intl || !win.Intl.DateTimeFormat) return;
    var RealDTF = win.Intl.DateTimeFormat;

    /* 指定时刻在目标时区的偏移（分钟，东正西负，含夏令时） */
    var tzFmt = new RealDTF('en-US', {
      timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    function tzOffsetMinutes(time, tz) {
      if (isNaN(time)) return 0;
      try {
        var fmt = (tz === TZ) ? tzFmt : new RealDTF('en-US', {
          timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
          day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
        });
        var list = fmt.formatToParts(new RealDate(time));
        var p = {};
        for (var i = 0; i < list.length; i++) p[list[i].type] = list[i].value;
        var asUTC = RealDate.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
        return Math.round((asUTC - time) / 60000);
      } catch (e) { return 0; }
    }
    function sysOffsetMinutes(time) {
      if (isNaN(time)) return 0;
      return -new RealDate(time).getTimezoneOffset();
    }
    /* 把真实时刻平移到“系统本地读数 = 目标时区墙钟”的内部时刻 */
    function shiftFor(time) {
      if (isNaN(time)) return time;
      var delta = tzOffsetMinutes(time, TZ) - sysOffsetMinutes(time);
      var t2 = time + delta * 60000;
      delta = tzOffsetMinutes(time, TZ) - sysOffsetMinutes(t2);
      return time + delta * 60000;
    }
    /* 把目标时区墙钟反推回 UTC 时刻（含夏令时交界二次修正） */
    function utcFromWall(y, mo, d, h, mi, s, ms) {
      var guess = RealDate.UTC(y, mo, d, h, mi, s, ms || 0);
      if (isNaN(guess)) return NaN;
      var off = tzOffsetMinutes(guess, TZ);
      var utc = guess - off * 60000;
      var off2 = tzOffsetMinutes(utc, TZ);
      if (off2 !== off) utc = guess - off2 * 60000;
      return utc;
    }

    var dtfCache = {};
    function partsInTZ(time, opts) {
      var key = JSON.stringify(opts);
      var fmt = dtfCache[key];
      if (!fmt) {
        var o = { timeZone: TZ, hourCycle: 'h23' };
        for (var k in opts) o[k] = opts[k];
        fmt = new RealDTF('en-US', o);
        dtfCache[key] = fmt;
      }
      var list = fmt.formatToParts(new RealDate(time));
      var p = {};
      for (var i = 0; i < list.length; i++) p[list[i].type] = list[i].value;
      return p;
    }
    function pad(n, l) { n = String(n); while (n.length < (l || 2)) n = '0' + n; return n; }
    function offsetString(offMin) {
      var sign = offMin < 0 ? '-' : '+';
      var a = Math.abs(offMin);
      return sign + pad(Math.floor(a / 60)) + pad(a % 60);
    }
    function tzName(time, style) {
      var p = partsInTZ(time, { hour: '2-digit', minute: '2-digit', timeZoneName: style || 'long' });
      return p.timeZoneName || ('GMT' + offsetString(tzOffsetMinutes(time, TZ)));
    }
    function dateToString(real) {
      if (isNaN(real)) return 'Invalid Date';
      var p = partsInTZ(real, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'long' });
      return p.weekday + ' ' + p.month + ' ' + p.day + ' ' + p.year + ' ' + p.hour + ':' + p.minute + ':' + p.second + ' GMT' + offsetString(tzOffsetMinutes(real, TZ)) + ' (' + tzName(real, 'long') + ')';
    }
    function dateToDateString(real) {
      if (isNaN(real)) return 'Invalid Date';
      var p = partsInTZ(real, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
      return p.weekday + ' ' + p.month + ' ' + p.day + ' ' + p.year;
    }
    function timeToString(real) {
      if (isNaN(real)) return 'Invalid Date';
      var p = partsInTZ(real, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return p.hour + ':' + p.minute + ':' + p.second + ' GMT' + offsetString(tzOffsetMinutes(real, TZ)) + ' (' + tzName(real, 'long') + ')';
    }

    function parseString(s) {
      var native = RealDate.parse(s);
      if (isNaN(native)) return native;
      var t = String(s).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return native; /* 日期串按 UTC */
      if (/[zZ]$|GMT|UTC|[+-]\d{2}:?\d{2}\s*$/.test(t)) return native; /* 自带时区 */
      var d = new RealDate(native); /* 无时区串：按目标时区墙钟重解释 */
      return utcFromWall(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
    }

    function SpoofDate() {
      if (!(this instanceof SpoofDate)) return dateToString(RealDate.now());
      var args = arguments;
      var real;
      if (args.length === 0) {
        real = RealDate.now();
      } else if (args.length === 1) {
        var a = args[0];
        if (a instanceof RealDate) real = a.getTime();
        else if (typeof a === 'string') real = parseString(a);
        else real = Number(a);
      } else {
        real = utcFromWall(
          Number(args[0]), Number(args[1]),
          args.length > 2 ? Number(args[2]) : 1,
          args.length > 3 ? Number(args[3]) : 0,
          args.length > 4 ? Number(args[4]) : 0,
          args.length > 5 ? Number(args[5]) : 0,
          args.length > 6 ? Number(args[6]) : 0
        );
      }
      var inst = new RealDate(shiftFor(real));
      Object.setPrototypeOf(inst, SpoofDate.prototype);
      Object.defineProperty(inst, '_real', { value: real, writable: true, configurable: true });
      return inst;
    }

    Object.setPrototypeOf(SpoofDate, RealDate);
    SpoofDate.prototype = Object.create(RealDate.prototype);
    SpoofDate.prototype.constructor = SpoofDate;

    function realOf(t) { return new RealDate(t); }

    SpoofDate.prototype.getTime = function () { return this._real; };
    SpoofDate.prototype.valueOf = SpoofDate.prototype.getTime;
    SpoofDate.prototype.getTimezoneOffset = function () {
      if (isNaN(this._real)) return NaN;
      return -tzOffsetMinutes(this._real, TZ);
    };

    var UTC_GETTERS = ['getUTCFullYear', 'getUTCMonth', 'getUTCDate', 'getUTCDay', 'getUTCHours', 'getUTCMinutes', 'getUTCSeconds', 'getUTCMilliseconds'];
    UTC_GETTERS.forEach(function (name) {
      SpoofDate.prototype[name] = function () { return realOf(this._real)[name](); };
    });
    var UTC_SETTERS = ['setUTCFullYear', 'setUTCMonth', 'setUTCDate', 'setUTCHours', 'setUTCMinutes', 'setUTCSeconds', 'setUTCMilliseconds'];
    UTC_SETTERS.forEach(function (name) {
      SpoofDate.prototype[name] = function () {
        var d = realOf(this._real);
        var r = d[name].apply(d, arguments);
        this._real = d.getTime();
        RealDate.prototype.setTime.call(this, shiftFor(this._real));
        return r;
      };
    });
    var LOCAL_SETTERS = ['setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds'];
    LOCAL_SETTERS.forEach(function (name) {
      SpoofDate.prototype[name] = function () {
        var r = RealDate.prototype[name].apply(this, arguments);
        var d = new RealDate(r);
        this._real = utcFromWall(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
        return this._real;
      };
    });

    SpoofDate.prototype.toString = function () { return dateToString(this._real); };
    SpoofDate.prototype.toDateString = function () { return dateToDateString(this._real); };
    SpoofDate.prototype.toTimeString = function () { return timeToString(this._real); };
    SpoofDate.prototype.toUTCString = function () { return realOf(this._real).toUTCString(); };
    SpoofDate.prototype.toGMTString = SpoofDate.prototype.toUTCString;
    SpoofDate.prototype.toISOString = function () { return realOf(this._real).toISOString(); };
    SpoofDate.prototype.toJSON = function () { return realOf(this._real).toJSON(); };
    function localeMethod(real, method, locales, options) {
      var opts = {};
      if (options) for (var k in options) opts[k] = options[k];
      if (opts.timeZone === undefined) opts.timeZone = TZ;
      return RealDate.prototype[method].call(realOf(real), locales, opts);
    }
    SpoofDate.prototype.toLocaleString = function (l, o) { return localeMethod(this._real, 'toLocaleString', l, o); };
    SpoofDate.prototype.toLocaleDateString = function (l, o) { return localeMethod(this._real, 'toLocaleDateString', l, o); };
    SpoofDate.prototype.toLocaleTimeString = function (l, o) { return localeMethod(this._real, 'toLocaleTimeString', l, o); };

    SpoofDate.now = RealDate.now;
    SpoofDate.UTC = RealDate.UTC;
    SpoofDate.parse = function (s) { return parseString(String(s)); };
    try { Object.defineProperty(SpoofDate, 'length', { value: 7 }); } catch (e) {}
    try { Object.defineProperty(SpoofDate, 'name', { value: 'Date' }); } catch (e) {}
    try { Object.defineProperty(SpoofDate, '__tzSpoofed', { value: true }); } catch (e) {}
    try { Object.defineProperty(SpoofDate, '__tzZone', { value: TZ }); } catch (e) {}

    /* 让改写后的方法 toString 看起来仍像原生 */
    function mask(fn, orig) {
      try { Object.defineProperty(fn, 'toString', { value: function () { return orig.toString(); }, configurable: true }); } catch (e) {}
    }
    mask(SpoofDate, RealDate);
    mask(SpoofDate.prototype.getTimezoneOffset, RealDate.prototype.getTimezoneOffset);
    mask(SpoofDate.prototype.toString, RealDate.prototype.toString);
    mask(SpoofDate.parse, RealDate.parse); /* 补：GLM 漏了静态方法 parse（Date.parse.toString() 仍会暴露源码） */
    /* v1.2.1：其余被覆盖方法全部补齐原生签名（原版只有上面 3 个 mask） */
    var DATE_METHODS = ['getTime', 'valueOf', 'toDateString', 'toTimeString', 'toUTCString', 'toGMTString', 'toISOString', 'toJSON', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'];
    DATE_METHODS.forEach(function (name) {
      if (typeof SpoofDate.prototype[name] === 'function') mask(SpoofDate.prototype[name], RealDate.prototype[name]);
    });
    UTC_GETTERS.concat(UTC_SETTERS).concat(LOCAL_SETTERS).forEach(function (name) {
      if (typeof SpoofDate.prototype[name] === 'function') mask(SpoofDate.prototype[name], RealDate.prototype[name]);
    });

    /* Intl 默认时区也跟过去；开语言伪装时默认 locale 也改成 en-US */
    function SpoofDTF(locales, options) {
      if (locales === undefined && config.lang) locales = 'en-US';
      var opts = {};
      if (options) for (var k in options) opts[k] = options[k];
      if (opts.timeZone === undefined) opts.timeZone = TZ;
      return new RealDTF(locales, opts);
    }
    Object.setPrototypeOf(SpoofDTF, RealDTF);
    SpoofDTF.prototype = RealDTF.prototype;
    SpoofDTF.supportedLocalesOf = RealDTF.supportedLocalesOf;
    try { Object.defineProperty(SpoofDTF, 'name', { value: 'DateTimeFormat' }); } catch (e) {}
    mask(SpoofDTF, RealDTF);

    win.Intl.DateTimeFormat = SpoofDTF;
    win.Date = SpoofDate;

    /* 语言伪装：navigator + 其余 Intl 构造器的默认 locale */
    if (config.lang) {
      try {
        /* 优先取 navigator 实例的原型：页面里是 Navigator.prototype，
           Worker 里是 WorkerNavigator.prototype（win.Navigator 指向的
           构造器原型在 Worker 里不管用） */
        var NavProto = null;
        try { NavProto = win.navigator ? Object.getPrototypeOf(win.navigator) : null; } catch (e0) {}
        if (!NavProto) NavProto = win.Navigator && win.Navigator.prototype;
        if (NavProto) {
          var langGet = function () { return 'en-US'; };
          var langsGet = function () { return ['en-US', 'en']; };
          try { Object.defineProperty(langGet, 'toString', { value: function () { return 'function language() { [native code] }'; }, configurable: true }); } catch (e) {}
          try { Object.defineProperty(langsGet, 'toString', { value: function () { return 'function languages() { [native code] }'; }, configurable: true }); } catch (e) {}
          Object.defineProperty(NavProto, 'language', { get: langGet, configurable: true });
          Object.defineProperty(NavProto, 'languages', { get: langsGet, configurable: true });
        }
      } catch (e) {}
      try {
        var wrapCtor = function (RealCtor) {
          function C(locales, options) {
            if (locales === undefined) locales = 'en-US';
            return new RealCtor(locales, options);
          }
          Object.setPrototypeOf(C, RealCtor);
          C.prototype = RealCtor.prototype;
          C.supportedLocalesOf = RealCtor.supportedLocalesOf;
          try { Object.defineProperty(C, 'name', { value: RealCtor.name }); } catch (e) {}
          try { Object.defineProperty(C, 'toString', { value: function () { return RealCtor.toString(); }, configurable: true }); } catch (e) {}
          return C;
        };
        if (win.Intl.NumberFormat) win.Intl.NumberFormat = wrapCtor(win.Intl.NumberFormat);
        if (win.Intl.Collator) win.Intl.Collator = wrapCtor(win.Intl.Collator);
        if (win.Intl.PluralRules) win.Intl.PluralRules = wrapCtor(win.Intl.PluralRules);
        if (win.Intl.RelativeTimeFormat) win.Intl.RelativeTimeFormat = wrapCtor(win.Intl.RelativeTimeFormat);
        if (win.Intl.ListFormat) win.Intl.ListFormat = wrapCtor(win.Intl.ListFormat);
      } catch (e) {}
    }
  }

  /* ================= Worker 补丁（页面上下文执行，自包含） ================= */
  /* 思路借 GF 脚本（parsa fakhar v1.3），但修掉它的坑：
     - 不用同步 XHR：http(s) worker 用 fetch 异步拉源码，返回转发代理，
       postMessage 先排队、脚本拉回来建好真 worker 再补发；拉失败回落原生。
     - 跨域 worker 不硬拉：fetch 跨域被 CORS 拦就回落原生，不报错不卡页面。
     - Service Worker 不碰：浏览器不允许 blob: 注册 SW，改写只会让注册失败。
     - module 类型 worker 直接走原生（包进 blob 会断相对 import）。
     - Blob 判断放宽：除类型外，内容含时区/Worker 相关关键字也打补丁。
     - SharedWorker 只覆盖 blob:/data:，http(s) 的直接走原生
       （它的消息走 .port，转发代理成本太高）。 */
  function patchWorkers(win, config, installerSrc) {
    'use strict';
    if (!win || !config || !config.workerPatch || !installerSrc) return;
    try {
      var MARKER = '/*__TZ_SPOOF_WORKER__*/\n';
      var SPOOF_CALL = '(' + installerSrc + ')(self,' + JSON.stringify(config) + ');';
      var NativeBlob = win.Blob;
      var NativeWorker = win.Worker;
      var NativeSharedWorker = (typeof win.SharedWorker === 'function') ? win.SharedWorker : null;
      var NativeFetch = win.fetch;
      var NativeURL = win.URL;
      var NativeAtob = win.atob;

      function wrapSource(src) {
        var s = String(src == null ? '' : src);
        if (s.indexOf(MARKER) === 0) return s;
        return MARKER + SPOOF_CALL + '\n' + s;
      }

      function looksLikeJS(parts, type) {
        var t = String(type || '').toLowerCase();
        if (t.indexOf('javascript') !== -1 || t.indexOf('ecmascript') !== -1) return true;
        var text = '';
        for (var i = 0; i < (parts || []).length; i++) {
          if (typeof parts[i] === 'string') text += parts[i];
        }
        if (!text) return false;
        return /Intl|DateTimeFormat|getTimezoneOffset|toLocaleString|toLocaleDateString|toLocaleTimeString|timeZone|postMessage|importScripts|Worker|SharedWorker|serviceWorker|navigator\.language/i.test(text);
      }

      function decodeDataUrl(dataUrl) {
        var comma = dataUrl.indexOf(',');
        if (comma === -1) throw new Error('bad data url');
        var meta = dataUrl.slice(5, comma);
        var body = dataUrl.slice(comma + 1);
        if (meta.indexOf(';base64') !== -1) {
          if (!NativeAtob) throw new Error('no atob');
          return NativeAtob(body);
        }
        return decodeURIComponent(body);
      }

      function blobUrlFor(src) {
        var blob = new NativeBlob([wrapSource(src)], { type: 'application/javascript' });
        return NativeURL.createObjectURL(blob);
      }

      /* 同源 http(s) worker：异步拉源码，返回转发代理 */
      function makeAsyncWorker(NativeCtor, url, options) {
        var queue = [];
        var listeners = [];
        var props = {};
        var real = null;
        var dead = false;
        function attach(w) {
          var i, k;
          for (i = 0; i < listeners.length; i++) {
            try { w.addEventListener(listeners[i].type, listeners[i].fn, listeners[i].opts); } catch (e) {}
          }
          for (k in props) { try { w[k] = props[k]; } catch (e) {} }
          for (i = 0; i < queue.length; i++) {
            try { w.postMessage(queue[i][0], queue[i][1]); } catch (e) {}
          }
          queue.length = 0;
        }
        var proxy = {};
        proxy.postMessage = function (msg, transfer) {
          if (real) { real.postMessage(msg, transfer); return; }
          if (!dead) queue.push([msg, transfer]);
        };
        proxy.terminate = function () {
          if (real) { real.terminate(); return; }
          dead = true; queue.length = 0;
        };
        proxy.addEventListener = function (type, fn, opts) {
          listeners.push({ type: type, fn: fn, opts: opts });
          if (real) { try { real.addEventListener(type, fn, opts); } catch (e) {} }
        };
        proxy.removeEventListener = function (type, fn, opts) {
          for (var i = listeners.length - 1; i >= 0; i--) {
            if (listeners[i].type === type && listeners[i].fn === fn) listeners.splice(i, 1);
          }
          if (real) { try { real.removeEventListener(type, fn, opts); } catch (e) {} }
        };
        ['onmessage', 'onerror', 'onmessageerror'].forEach(function (k) {
          Object.defineProperty(proxy, k, {
            configurable: true,
            get: function () { return props[k] || null; },
            set: function (v) { props[k] = v; if (real) { try { real[k] = v; } catch (e) {} } }
          });
        });
        function finish(worker) { real = worker; attach(worker); }
        try {
          NativeFetch(url, { credentials: 'same-origin' }).then(function (r) {
            if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
            return r.text();
          }).then(function (src) {
            if (dead) return;
            finish(new NativeCtor(blobUrlFor(src), options));
          }).catch(function () {
            if (dead) return;
            try { finish(new NativeCtor(url, options)); } catch (e) {}
          });
        } catch (e) {
          try { finish(new NativeCtor(url, options)); } catch (err) {}
        }
        return proxy;
      }

      function makePatchedWorkerCtor(NativeCtor, label, allowAsync) {
        function Patched(scriptURL, options) {
          if (!new.target) throw new TypeError("Failed to construct '" + label + "': Please use the 'new' operator, this constructor cannot be called as a function.");
          var url = String(scriptURL);
          try {
            if (url.indexOf('blob:') === 0) return makeAsyncWorker(NativeCtor, url, options);
            if (url.indexOf('data:') === 0) return new NativeCtor(blobUrlFor(decodeDataUrl(url)), options);
            if (options && options.type === 'module') return new NativeCtor(scriptURL, options);
            if (!allowAsync || !NativeFetch || !NativeURL) return new NativeCtor(scriptURL, options);
            return makeAsyncWorker(NativeCtor, url, options);
          } catch (e) {
            return new NativeCtor(scriptURL, options);
          }
        }
        Patched.prototype = NativeCtor.prototype;
        Object.setPrototypeOf(Patched, NativeCtor);
        try { Object.defineProperty(Patched, '__tzSpoofed', { value: true }); } catch (e) {}
        return Patched;
      }

      if (NativeWorker && !NativeWorker.__tzSpoofed) {
        try { win.Worker = makePatchedWorkerCtor(NativeWorker, 'Worker', true); } catch (e) {}
      }
      if (NativeSharedWorker && !NativeSharedWorker.__tzSpoofed) {
        try { win.SharedWorker = makePatchedWorkerCtor(NativeSharedWorker, 'SharedWorker', false); } catch (e) {}
      }

      /* v1.2.1：全局 Blob 包裹已移除——它会把内容含 Worker/timeZone/postMessage
         关键字的 blob 一律粘上伪装前缀（NetDebug 导出 JSON 被污染的根源）。
         blob: worker 改由 makeAsyncWorker 异步处理，Worker 覆盖率不变。 */
    } catch (e) {}
  }

  /* ================= 注入 ================= */

  function isActiveFor(host) {
    if (!getEnabled()) return false;
    return getDisabledHosts().indexOf(host) === -1;
  }

  function inject() {
    var host = '';
    try { host = location.hostname || ''; } catch (e) {}
    if (!isActiveFor(host)) return;
    var zone = getZone();
    if (!validZone(zone)) return;
    var config = { enabled: true, timeZone: zone, lang: getLangEnabled(), workerPatch: getWorkerPatch() };
    /* 主路：unsafeWindow 直接改写页面全局 */
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
        spoofMain(unsafeWindow, config);
        patchWorkers(unsafeWindow, config, spoofMain.toString());
      }
    } catch (e) {}
    /* 备路：向页面插一段脚本执行（若主路未生效；脚本自带防重复标记） */
    try {
      var code = '(' + spoofMain.toString() + ')(window,' + JSON.stringify(config) + ');'
        + '(' + patchWorkers.toString() + ')(window,' + JSON.stringify(config) + ',' + JSON.stringify(spoofMain.toString()) + ');';
      var s = document.createElement('script');
      s.textContent = code;
      var root = document.documentElement;
      if (root) {
        root.appendChild(s);
        if (s.parentNode) s.parentNode.removeChild(s);
      }
    } catch (e) {}
  }

  /* ================= 快捷管理 ================= */

  function isTop() { try { return window.top === window; } catch (e) { return false; } }

  function setZone(zone, reload) {
    if (!validZone(zone)) { alert('时区无效：' + zone + '（请用 IANA 名称，如 America/New_York）'); return; }
    try { GM_setValue('tzspoof.zone', zone); } catch (e) {}
    if (reload !== false) location.reload();
  }
  function toggleEnabled() {
    try { GM_setValue('tzspoof.enabled', !getEnabled()); } catch (e) {}
    location.reload();
  }
  function toggleLang() {
    try { GM_setValue('tzspoof.langEnabled', !getLangEnabled()); } catch (e) {}
    location.reload();
  }
  function toggleWorkerPatch() {
    try { GM_setValue('tzspoof.workerPatch', !getWorkerPatch()); } catch (e) {}
    location.reload();
  }
  function toggleHost() {
    var host = location.hostname || '';
    var list = getDisabledHosts();
    var i = list.indexOf(host);
    if (i === -1) list.push(host); else list.splice(i, 1);
    setDisabledHosts(list);
    location.reload();
  }

  var panelHost = null;
  var panelShadow = null;
  var clockTimer = null;

  /* 拖动：鼠标与触屏通用；轻点算点击，拖过 6px 算移动 */
  function makeDraggable(handle, onTap) {
    var dragging = false, moved = false;
    var startX = 0, startY = 0, baseLeft = 0, baseTop = 0, pid = null;
    function posOf(e) {
      if (e.touches && e.touches[0]) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
      if (e.changedTouches && e.changedTouches[0]) return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
      return { x: e.clientX, y: e.clientY };
    }
    function fixPosition() {
      var r = { left: 0, top: 0 };
      try {
        if (panelHost.getBoundingClientRect) r = panelHost.getBoundingClientRect();
        else { r.left = panelHost.offsetLeft; r.top = panelHost.offsetTop; }
      } catch (e) { r.left = panelHost.offsetLeft || 0; r.top = panelHost.offsetTop || 0; }
      panelHost.style.left = r.left + 'px';
      panelHost.style.top = r.top + 'px';
      panelHost.style.right = 'auto';
      panelHost.style.bottom = 'auto';
      return r;
    }
    function down(e) {
      if (!panelHost) return;
      var p = posOf(e);
      startX = p.x; startY = p.y; moved = false;
      var r = fixPosition();
      baseLeft = r.left; baseTop = r.top;
      dragging = true;
      if (e.pointerId !== undefined) {
        pid = e.pointerId;
        try { handle.setPointerCapture(pid); } catch (err) {}
      }
      if (e.preventDefault) e.preventDefault();
    }
    function move(e) {
      if (!dragging || !panelHost) return;
      var p = posOf(e);
      var dx = p.x - startX, dy = p.y - startY;
      if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
      if (moved) {
        panelHost.style.left = (baseLeft + dx) + 'px';
        panelHost.style.top = (baseTop + dy) + 'px';
      }
      if (e.preventDefault) e.preventDefault();
    }
    function up() {
      if (!dragging) return;
      dragging = false;
      if (pid !== null) { try { handle.releasePointerCapture(pid); } catch (err) {} pid = null; }
      if (moved && panelHost) {
        try { GM_setValue('tzspoof.pos', JSON.stringify({ left: panelHost.offsetLeft, top: panelHost.offsetTop })); } catch (err) {}
      } else if (onTap) onTap();
    }
    if (typeof window.PointerEvent !== 'undefined') {
      handle.addEventListener('pointerdown', down);
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    } else {
      handle.addEventListener('mousedown', down);
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
      handle.addEventListener('touchstart', down, { passive: false });
      document.addEventListener('touchmove', move, { passive: false });
      document.addEventListener('touchend', up);
      document.addEventListener('touchcancel', up);
    }
  }

  function refreshPanelText() {
    if (!panelShadow) return;
    var q = function (s) { return panelShadow.querySelector(s); };
    var zone = getZone();
    var host = location.hostname || '';
    var active = isActiveFor(host);
    var cur = q('#cur-zone'); if (cur) cur.textContent = zone + '（' + offsetLabel(zone) + '）' + (active ? ' · 已启用' : ' · 已停用');
    var real = q('#real-tz');
    if (real) {
      var rz = '未知';
      try { rz = NativeDTF().resolvedOptions().timeZone || rz; } catch (e) {}
      real.textContent = rz + '（' + offsetLabel(rz) + '）';
    }
    var rl = q('#real-lang');
    if (rl) rl.textContent = NativeLang ? (NativeLang + (NativeLangs.length ? ' [' + NativeLangs.join(', ') + ']' : '')) : '未知';
    var badge = q('#badge-text'); if (badge) badge.textContent = offsetLabel(zone) + ' · ' + zoneShort(zone);
    var dot = q('#badge-dot'); if (dot) dot.style.background = active ? '#22c55e' : '#ef4444';
    var tglE = q('#tgl-enabled'); if (tglE) tglE.checked = getEnabled();
    var tglL = q('#tgl-lang'); if (tglL) tglL.checked = getLangEnabled();
    var tglW = q('#tgl-worker'); if (tglW) tglW.checked = getWorkerPatch();
    var tglH = q('#tgl-host'); if (tglH) tglH.checked = !active;
    var presets = q('#presets');
    if (presets) {
      var btns = presets.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var on = btns[i].getAttribute('data-zone') === zone;
        btns[i].style.background = on ? '#3b82f6' : '#2c2c2f';
        btns[i].style.borderColor = on ? '#3b82f6' : '#3a3a3d';
      }
    }
  }

  function tickClock() {
    if (!panelShadow) return;
    var c = panelShadow.querySelector('#clock');
    if (!c) return;
    var zone = getZone();
    try {
      c.textContent = new NativeDTF('zh-CN', {
        timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
      }).format(new NativeDate()) + '  ' + offsetLabel(zone);
    } catch (e) { c.textContent = ''; }
  }

  function showPanel(show) {
    if (!panelShadow) return;
    var p = panelShadow.querySelector('#panel');
    if (p) p.style.display = show ? 'block' : 'none';
    if (show) { tickClock(); if (!clockTimer) clockTimer = setInterval(tickClock, 1000); }
    else if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  }
  function togglePanel() {
    if (!panelShadow) return;
    var p = panelShadow.querySelector('#panel');
    showPanel(!p || p.style.display !== 'block');
  }

  function setupPanel() {
    if (!isTop() || panelHost) return;
    try {
      if (!document.body) return;
      if (document.getElementById('tzspoof-host')) return;
      var host = document.createElement('div');
      host.id = 'tzspoof-host';
      host.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;';
      var pos = null;
      try { pos = JSON.parse(GM_getValue('tzspoof.pos', 'null') || 'null'); } catch (e) {}
      if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
        var vw = 0, vh = 0;
        try { vw = window.innerWidth || 0; vh = window.innerHeight || 0; } catch (e) {}
        var L = pos.left, T = pos.top;
        if (vw) L = Math.max(0, Math.min(L, vw - 90));
        if (vh) T = Math.max(0, Math.min(T, vh - 60));
        host.style.left = L + 'px'; host.style.top = T + 'px';
        host.style.right = 'auto'; host.style.bottom = 'auto';
      }
      if (!getShowBadge()) host.style.display = 'none';
      var shadow = host.attachShadow({ mode: 'open' });
      /* 全部样式写内联，不用 shadow 里的 style 元素
         （部分移动端浏览器的 shadow style 不生效，写了也白写） */
      shadow.innerHTML =
        '<button id="badge" style="cursor:pointer;background:#1b1b1d;color:#f2f2f2;border:1px solid #4a4a4f;border-radius:10px;padding:9px 12px;font-size:13px;line-height:1.2;box-shadow:0 2px 12px rgba(0,0,0,.4);touch-action:none;user-select:none;-webkit-user-select:none;" title="点击打开管理，拖动可移动">' +
          '<span id="badge-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;margin-right:7px;vertical-align:1px;"></span>' +
          '<span id="badge-text"></span>' +
        '</button>' +
        '<div id="panel" style="display:none;width:300px;max-width:calc(100vw - 24px);background:#1b1b1d;color:#f2f2f2;border:1px solid #3a3a3d;border-radius:14px;overflow:hidden;box-shadow:0 10px 32px rgba(0,0,0,.5);margin-top:8px;">' +
          '<div id="head" style="display:flex;justify-content:space-between;align-items:center;padding:11px 14px;background:#262628;cursor:move;font-size:14px;font-weight:600;user-select:none;-webkit-user-select:none;touch-action:none;">' +
            '<span>时区伪装</span>' +
            '<span style="display:flex;align-items:center;">' +
              '<button id="hide-all" style="background:none;border:none;color:#9d9da3;cursor:pointer;font-size:16px;line-height:1;padding:4px 8px;" title="最小化面板">–</button>' +
              '<button id="close" style="background:none;border:none;color:#9d9da3;cursor:pointer;font-size:16px;line-height:1;padding:4px 8px;" title="关闭面板">×</button>' +
            '</span>' +
          '</div>' +
          '<div style="padding:14px;font-size:13px;line-height:1.5;">' +
            '<div style="margin-bottom:8px;"><span style="color:#9d9da3;">当前伪装：</span><span id="cur-zone"></span></div>' +
            '<div style="margin-bottom:8px;"><span style="color:#9d9da3;">伪装时间：</span><span id="clock" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:15px;"></span></div>' +
            '<div style="margin-bottom:8px;"><span style="color:#9d9da3;">真实时区：</span><span id="real-tz"></span></div>' +
            '<div style="margin-bottom:12px;"><span style="color:#9d9da3;">真实语言：</span><span id="real-lang"></span></div>' +
            '<div style="border-top:1px solid #2e2e30;margin-bottom:12px;"></div>' +
            '<div style="color:#9d9da3;font-size:11px;letter-spacing:1px;margin-bottom:8px;">预设时区</div>' +
            '<div id="presets" style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px;"></div>' +
            '<div style="display:flex;gap:8px;margin-bottom:12px;"><input id="custom" type="text" placeholder="自定义 IANA，如 Australia/Sydney" style="flex:1;min-width:0;background:#101012;color:#f2f2f2;border:1px solid #3a3a3d;border-radius:8px;padding:9px 10px;font-size:13px;outline:none;"><button id="apply-custom" style="background:#3b82f6;color:#fff;border:none;border-radius:8px;padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer;flex:none;">应用</button></div>' +
            '<div style="border-top:1px solid #2e2e30;margin-bottom:4px;"></div>' +
            '<div><label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;cursor:pointer;"><span>全局启用伪装</span><input id="tgl-enabled" type="checkbox" style="width:17px;height:17px;accent-color:#3b82f6;margin:0;flex:none;"></label></div>' +
            '<div><label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;cursor:pointer;"><span>语言伪装（en-US）</span><input id="tgl-lang" type="checkbox" style="width:17px;height:17px;accent-color:#3b82f6;margin:0;flex:none;"></label></div>' +
            '<div><label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;cursor:pointer;"><span>Worker 补丁</span><input id="tgl-worker" type="checkbox" style="width:17px;height:17px;accent-color:#3b82f6;margin:0;flex:none;"></label></div>' +
            '<div style="margin-bottom:12px;"><label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;cursor:pointer;"><span>本域名停用</span><input id="tgl-host" type="checkbox" style="width:17px;height:17px;accent-color:#3b82f6;margin:0;flex:none;"></label></div>' +
            '<div style="color:#9d9da3;font-size:12px;line-height:1.55;">修改后自动刷新页面生效。仅修改页面读到的时区与语言，不改系统时间；Worker 补丁让 Worker 里读到的时区也一致。</div>' +
          '</div>' +
        '</div>';
      document.body.appendChild(host);
      panelHost = host;
      panelShadow = shadow;

      var q = function (s) { return shadow.querySelector(s); };
      var presetsEl = q('#presets');
      PRESETS.forEach(function (p) {
        var b = document.createElement('button');
        b.textContent = p.label;
        b.setAttribute('data-zone', p.zone);
        b.title = p.zone + '（' + offsetLabel(p.zone) + '）';
        b.style.cssText = 'background:#2c2c2f;color:#f2f2f2;border:1px solid #3a3a3d;border-radius:8px;padding:9px 0;font-size:13px;cursor:pointer;';
        b.addEventListener('click', function () { setZone(p.zone); });
        presetsEl.appendChild(b);
      });

      makeDraggable(q('#badge'), togglePanel);
      makeDraggable(q('#head'), null);
      q('#close').addEventListener('click', function () { showPanel(false); });
      q('#hide-all').addEventListener('click', function () { showPanel(false); });
      q('#apply-custom').addEventListener('click', function () {
        var v = q('#custom').value.trim();
        if (v) setZone(v);
      });
      q('#custom').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { var v = q('#custom').value.trim(); if (v) setZone(v); }
      });
      q('#tgl-enabled').addEventListener('change', toggleEnabled);
      q('#tgl-lang').addEventListener('change', toggleLang);
      q('#tgl-worker').addEventListener('change', toggleWorkerPatch);
      q('#tgl-host').addEventListener('change', toggleHost);

      refreshPanelText();
      tickClock();
    } catch (e) {}
  }

  function registerMenu() {
    try {
      GM_registerMenuCommand('TZ 伪装：启用/停用（当前' + (getEnabled() ? '开' : '关') + '）', toggleEnabled);
      GM_registerMenuCommand('TZ 伪装：语言伪装开/关（当前' + (getLangEnabled() ? '开' : '关') + '）', toggleLang);
      GM_registerMenuCommand('TZ 伪装：Worker 补丁开/关（当前' + (getWorkerPatch() ? '开' : '关') + '）', toggleWorkerPatch);
      GM_registerMenuCommand('TZ 伪装：本域名停用/启用（当前' + (isActiveFor(location.hostname || '') ? '启用' : '停用') + '）', toggleHost);
      GM_registerMenuCommand('TZ 伪装：显示/隐藏管理面板', togglePanel);
      PRESETS.forEach(function (p) {
        GM_registerMenuCommand('TZ 切换：' + p.label + '（' + offsetLabel(p.zone) + '）', function () { setZone(p.zone); });
      });
      GM_registerMenuCommand('TZ 伪装：隐藏悬浮按钮', function () {
        try { GM_setValue('tzspoof.showBadge', false); } catch (e) {}
        location.reload();
      });
      GM_registerMenuCommand('TZ 伪装：显示悬浮按钮', function () {
        try { GM_setValue('tzspoof.showBadge', true); } catch (e) {}
        location.reload();
      });
    } catch (e) {}
  }

  /* ================= 启动 ================= */

  /* 1.1.1 迁移：旧版的“–”会把悬浮按钮整个删掉且无处找回，
     属于误触陷阱；新版第一次运行时一次性把它恢复回来。
     uiVersion 故意仍留 1.1.1：1.2.0 没动悬浮按钮逻辑，不触发
     第二次强制恢复，之前手动藏起按钮的用户不受影响 */
  try {
    if (GM_getValue('tzspoof.uiVersion', '') !== '1.1.1') {
      GM_setValue('tzspoof.showBadge', true);
      GM_setValue('tzspoof.uiVersion', '1.1.1');
    }
  } catch (e) {}

  inject();
  if (isTop()) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', setupPanel);
    } else {
      setupPanel();
    }
    registerMenu();
    try {
      window.addEventListener('keydown', function (e) {
        if (e.altKey && (e.key === 't' || e.key === 'T')) {
          if (!panelHost) {
            try { GM_setValue('tzspoof.showBadge', true); } catch (err) {}
            setupPanel();
          }
          if (panelHost && panelHost.style.display === 'none') {
            try { GM_setValue('tzspoof.showBadge', true); } catch (err) {}
            panelHost.style.display = '';
          }
          togglePanel();
          e.preventDefault();
        }
      });
    } catch (e) {}
  }
})();
