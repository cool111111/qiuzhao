/*!
 * qiuzhao · autofill-core
 * ---------------------------------------------------------------------------
 * 通用中文简历表单填写执行器。**纯浏览器内 JS，零依赖。**
 *
 * 两种用法（同一份代码）：
 *   A. 零安装：在目标页面按 F12 → Console → 粘贴本文件 → 再粘贴数据和 profile
 *   B. 自动化：被 scripts/run-with-playwright.js 注入
 *
 * ── 安全红线（代码级硬保证，不是注释）─────────────────────────────────
 *   ① 本文件唯一会调用 .click() 的地方是 addEntry()，且点击前强制通过两道
 *      闸门 —— 文案过 FORBIDDEN（保存/提交/删除类点不动），图标语义名过
 *      ICON_DANGER（无文字的 ✕/删除图标点不动）。命中任一条都抛错。
 *   ② 不读 cookie、不碰 localStorage、不发任何网络请求。
 *   ③ 不上传文件、不填证件号（证件号不在任何 profile 的字段表里）。
 *   ④ profile.skipSections 里的区块整块跳过（如教育经历的 never_guess 字段）。
 *   ⑤ run(data, profile, { append: true }) 追加模式下，账号里已有的条目和
 *      已经填了内容的输入框一律不覆盖。
 *
 *   自证：grep -n "\.click()" scripts/autofill-core.js  → 只有一处
 *
 * ── 定位策略 ──────────────────────────────────────────────────────────
 *   区块切分 + 字段标题锚定。不认 id / class / DOM 层级，因此换公司大概率
 *   不用改本文件，只需要新写一份 profile JSON。
 *   实测：字节校招简历页 59 个可见控件，命中 48 个（81%），定位冲突 0。
 */
(function (global) {
  'use strict';

  /** 永不点击的按钮文案。addEntry 的唯一点击路径受此约束。 */
  var FORBIDDEN = /保存|提交|submit|save|删除|移除|delete|remove|清空|重置/i;

  /**
   * 图标按钮没有文字，上面那条文案闸门对它完全失明。
   *
   * 网易实测：加一段实习的按钮是个纯 ⊕ 图标（零文本），而它左边 34px
   * 就是删掉这整段经历的 ✕。点错一次就是把用户真实写好的经历删了。
   *
   * 唯一能表达"这个图标是干什么的"的是**图标语义名**（antd 的
   * anticon-plus-circle、arco 的 icon-plus、data-icon="plus"、aria-label）。
   * 认它不等于认样式类名 —— 样式类名是哈希，图标名是各家 UI 库共用的词根。
   */
  var ICON_ADD = /plus|add(?![a-z])/i;
  var ICON_DANGER = /minus|close|delete|remove|trash|clear|cancel|cross/i;

  /** 默认区块名词典：通用中文简历表单常见的一级标题。profile 可覆盖。 */
  var DEFAULT_SECTIONS = [
    '基本信息', '教育经历', '实习经历', '工作经历', '项目经历',
    '作品', '竞赛', '证书', '语言能力', '自我评价', '社交账号'
  ];

  // ── 底层工具 ──────────────────────────────────────────────────────────

  function vis(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    var s = global.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && (r.width > 0 || r.height > 0);
  }

  function xall(expr, root) {
    var snap = document.evaluate(expr, root || document, null, 7, null);
    var out = [];
    for (var i = 0; i < snap.snapshotLength; i++) out.push(snap.snapshotItem(i));
    return out;
  }

  /** 绝对 y（含滚动量）。同时兼容 window 滚动和内层容器滚动。 */
  function absY(el) {
    return el.getBoundingClientRect().top + (global.scrollY || 0);
  }

  function byText(text) {
    return xall('//*[normalize-space(text())=' + JSON.stringify(text) + ']').filter(vis);
  }

  /**
   * 页面上所有「自带短文本」的可见元素，附字号。给区块标题识别用。
   * 只取元素**直属**的文本节点，避免把整个容器的后代文字算进来。
   */
  function textNodes(maxLen) {
    var lim = maxLen || 24;
    return xall('//*[normalize-space(text())!=""]').filter(vis).map(function (e) {
      var t = '';
      for (var i = 0; i < e.childNodes.length; i++) {
        if (e.childNodes[i].nodeType === 3) t += e.childNodes[i].nodeValue;
      }
      t = t.trim();
      if (!t || t.length > lim) return null;
      return { el: e, t: t, y: absY(e), tag: e.tagName,
               fs: parseFloat(getComputedStyle(e).fontSize) || 14 };
    }).filter(Boolean);
  }

  /**
   * 子序列匹配：`项目经历` 能命中 `4. 项目/活动经历`。
   * 网易的区块标题带序号前缀、（必填）后缀、还在中间插斜杠，
   * 精确匹配和 contains 都吃不到，只有按字符顺序匹配才认得出。
   */
  function subseq(needle, hay) {
    var i = 0;
    for (var j = 0; j < hay.length && i < needle.length; j++) {
      if (hay[j] === needle[i]) i++;
    }
    return i === needle.length;
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  /**
   * 找到真正承载长表单的滚动容器。
   * 实测：字节简历页内容在内层容器里（scrollHeight 8506px），
   * document.body.scrollHeight 只有一屏，fullPage 截图因此失效。
   */
  function scroller() {
    var all = [document.scrollingElement];
    var nodes = document.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].scrollHeight > nodes[i].clientHeight + 200) all.push(nodes[i]);
    }
    all = all.filter(Boolean).sort(function (a, b) { return b.scrollHeight - a.scrollHeight; });
    return all[0] || document.scrollingElement;
  }

  // ── 区块切分 ──────────────────────────────────────────────────────────

  /**
   * 把页面按一级标题切成若干 y 区间。
   *
   * 判据全是**相对**的，不写死任何绝对像素/字号 —— 换站点、换视口都不用调：
   *  1. 标题文字是词典名的**子序列**（网易写成「4. 项目/活动经历」，精确匹配和
   *     contains 都吃不到，只有按字符顺序匹配认得出）；
   *  2. 排除 `<a>` / `<label>` / `<button>` —— 实测网易左侧导航是 `<a>`、
   *     字段标题是 `<label>`，区块标题是 `<div>`。这一条最省事；
   *  3. 横坐标在**表单主列左侧**（主列左边界取可见控件 x 的下四分位），且
   *     **所有区块标题共处一列**（取最左列 ±80px）—— 实测字节标题 x=124、
   *     主列 x=568，而「将你的作品拖拽至此处」x=557 同样是 20px 粗体，
   *     只有列对齐这条判据摘得掉它；
   *  4. **只保留字号最大的那一档** —— 网易区块标题 18px / 字段标题 14px，
   *     「荣誉奖项」这种字段标题正好撞词典，靠字号才摘得掉；
   *  5. **剔除紧密排列的导航条**（连续 ≥3 个、相邻间距 < 80px）作为兜底。
   *     网易侧栏 7 项间距 30px；字节真实区块最小间距 130px，不会误伤。
   */
  function sections(names) {
    var want = names || DEFAULT_SECTIONS;

    // 表单主列左边界 = 可见输入控件 x 的下四分位
    var xs = [];
    var ins = document.querySelectorAll('input, textarea');
    for (var k = 0; k < ins.length; k++) {
      if (vis(ins[k])) xs.push(ins[k].getBoundingClientRect().left);
    }
    xs.sort(function (a, b) { return a - b; });
    var colLeft = xs.length ? xs[Math.floor(xs.length * 0.25)] : 200;

    var SKIP_TAGS = { A: 1, LABEL: 1, BUTTON: 1, OPTION: 1, INPUT: 1, TEXTAREA: 1 };
    var pool = textNodes(24).filter(function (o) {
      if (SKIP_TAGS[o.tag]) return false;
      return o.el.getBoundingClientRect().left < colLeft;
    });

    var cands = [];
    want.forEach(function (n) {
      pool.forEach(function (o) {
        if (o.t.length <= n.length + 12 && subseq(n, o.t)) {
          cands.push({ name: n, y: o.y, fs: o.fs, x: o.el.getBoundingClientRect().left });
        }
      });
    });
    if (!cands.length) return [];

    // 只保留字号最大的一档
    var maxFs = 0;
    cands.forEach(function (c) { if (c.fs > maxFs) maxFs = c.fs; });
    cands = cands.filter(function (c) { return c.fs >= maxFs - 0.5; });

    // 区块标题都在同一列 —— 取最左列，容差 80px。
    // 实测字节：真标题 x=124，而「将你的作品拖拽至此处」x=557 也是 20px 粗体，
    // 只有这条列对齐判据摘得掉它。
    var minX = Infinity;
    cands.forEach(function (c) { if (c.x < minX) minX = c.x; });
    cands = cands.filter(function (c) { return c.x <= minX + 80; });
    cands.sort(function (a, b) { return a.y - b.y; });

    // 导航条兜底剔除：一段连续候选，相邻间距全 < 80px 且长度 >= 3
    var drop = {};
    var i = 0;
    while (i < cands.length) {
      var j = i;
      while (j + 1 < cands.length && cands[j + 1].y - cands[j].y < 80) j++;
      if (j - i + 1 >= 3) { for (var k2 = i; k2 <= j; k2++) drop[k2] = 1; }
      i = j + 1;
    }
    var kept = cands.filter(function (c, idx) { return !drop[idx]; });
    if (!kept.length) kept = cands;   // 全被判成导航就退回原样，别把自己饿死

    // 一个元素可能同时命中多个词典名（「3. 工作/实习经历」既是工作经历也是实习
    // 经历），按 y 去重，词典里靠前的名字胜出；同名多处则取最靠上的一处。
    var seenY = {}, seenName = {}, found = [];
    kept.forEach(function (c) {
      var key = Math.round(c.y);
      if (key in seenY || c.name in seenName) return;
      seenY[key] = 1; seenName[c.name] = 1;
      found.push(c);
    });
    found.sort(function (a, b) { return a.y - b.y; });
    return found.map(function (s, i2) {
      return { name: s.name, y: s.y, end: i2 + 1 < found.length ? found[i2 + 1].y : Infinity };
    });
  }

  /**
   * 在指定区块的 y 区间内，按字段标题找锚点，按 y 升序返回。
   * 第 k 个锚点 = 该区块第 k 段经历的这个字段。
   *
   * 「只在区块内找」不是优化，是正确性要求：实测「描述」这个标题全页出现
   * 6 次（实习×3 + 项目×2 + 一个无关空区块），不切分会把内容填错地方。
   */
  function anchors(sectionName, caption, names) {
    var s = sections(names).filter(function (x) { return x.name === sectionName; })[0];
    if (!s) return [];
    return byText(caption)
      .filter(function (e) { var y = absY(e); return y >= s.y && y < s.end; })
      .sort(function (a, b) { return absY(a) - absY(b); });
  }

  /**
   * 和锚点长得一样的所有字段标题（同标签名 + 同字号），按 DOM 顺序返回。
   * 用来判断「一个控件归谁管」——锚点自己一定在列表里。
   *
   * 只留长度 ≥ 2 的文本：日期区间中间那个 `-` / `至` 也可能是同款元素，
   * 一旦把它当成标题，「起止时间」的第二个框就会被误判成不归锚点管。
   */
  function titlesLike(anchor) {
    var fs = parseFloat(getComputedStyle(anchor).fontSize) || 14;
    var out = textNodes(24).filter(function (n) {
      return n.tag === anchor.tagName && Math.abs(n.fs - fs) < 0.5 && n.t.length >= 2;
    }).map(function (n) { return n.el; });
    if (out.indexOf(anchor) < 0) out.push(anchor);
    return out.sort(function (a, b) {
      return (a.compareDocumentPosition(b) & 4) ? -1 : 1;   // 4 = FOLLOWING
    });
  }

  /**
   * 锚点之后最近的 n 个可见输入控件，且**必须仍归这个锚点管**。
   *
   * 加这道闸门的原因（网易实测）：`工作性质`/`公司名称`/`公司类型` 的值是
   * `<div>` 渲染的自定义下拉，背后根本没有原生 input。老实现只会顺着 DOM
   * 往后数，于是 `公司名称` 抓到了下一个字段「所在部门」的空框——**填进
   * 别的框比填不进去危险得多**，所以这里宁可判未命中。
   *
   * 判据是 DOM 顺序、不是几何：候选控件往前数最近的同款字段标题必须就是
   * 锚点本身。标题把控件包起来（`<label>标题<input></label>`）也算。
   */
  function controls(anchor, n) {
    var cands = xall('following::*[self::input or self::textarea]', anchor).filter(vis);
    if (!cands.length) return [];
    var titles = titlesLike(anchor);
    var out = [];
    for (var i = 0; i < cands.length && out.length < n; i++) {
      var c = cands[i], owner = null;
      for (var j = 0; j < titles.length; j++) {
        // 4 = FOLLOWING（c 在 titles[j] 之后）；16 = CONTAINED_BY（c 在其内部）
        if (titles[j] !== c && (titles[j].compareDocumentPosition(c) & 20)) owner = titles[j];
        else break;
      }
      if (owner !== anchor) break;      // 越界到下一个字段了，停
      out.push(c);
    }
    return out;
  }

  /** 某区块内某字段标题出现几次 = 该区块有几段条目。 */
  function count(sectionName, caption, names) {
    return anchors(sectionName, caption, names).length;
  }

  // ── 写值 ──────────────────────────────────────────────────────────────

  /**
   * 用原生 value setter 写值并派发事件。
   * 直接 el.value = x 对 React/Vue 受控组件无效（框架 state 不会更新，
   * 下次重渲染就打回去），必须绕过框架劫持过的属性描述符。
   *
   * 实测这条路对日期字段同样有效：写 '2026-07' 甚至 '至今' 都被接受，
   * 完全不需要打开日期选择器弹层。
   */
  function setValue(el, value) {
    var proto = el.tagName === 'TEXTAREA' ? global.HTMLTextAreaElement.prototype
      : global.HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ── 加条目（唯一的点击路径）────────────────────────────────────────────

  /**
   * 收集一个元素上所有能表达"这是什么图标"的语义 token（含其后代）。
   * 用 getAttribute('class') 而不是 .className —— SVG 元素的 className
   * 是 SVGAnimatedString 对象，取出来是 "[object SVGAnimatedString]"。
   */
  function iconTokens(el) {
    var out = [];
    function grab(e) {
      if (!e || !e.getAttribute) return;
      var c = e.getAttribute('class'); if (c) out.push(c);
      ['data-icon', 'aria-label', 'title', 'name'].forEach(function (a) {
        var v = e.getAttribute(a); if (v) out.push(v);
      });
    }
    grab(el);
    Array.prototype.forEach.call(el.querySelectorAll('*'), grab);
    return out.join(' ');
  }

  /**
   * 在某区块末尾加一条条目。两种形态都支持：
   *
   *   带文字 —— 字节的「添加」、网易实践区的「添加大赛经历」
   *   纯图标 —— 网易实习/项目区末段右上角的 ⊕（零文本）
   *
   * 区分同名的区块级/条目级按钮，判据只用相对关系和高度，**不用 rect.x 阈值**
   *（换视口宽度会漂：实测条目级 x 从 37 变 556、区块级从 577 变 1096）。
   *
   * 两道闸门都必须过：文案不得命中 FORBIDDEN，图标语义名不得命中 ICON_DANGER。
   */
  function addEntry(sectionName, opts) {
    var o = opts || {};
    var s = sections(o.sectionNames).filter(function (x) { return x.name === sectionName; })[0];
    if (!s) throw new Error('找不到区块：' + sectionName);

    function inSection(c) { return c.y > s.y + 50 && c.y < s.end && c.h < 40; }
    function pack(e) {
      var r = e.getBoundingClientRect();
      return { el: e, y: absY(e), x: Math.round(r.left), h: Math.round(r.height),
               w: Math.round(r.width), text: (e.textContent || '').trim() };
    }

    // 形态一：文案里带「添加」
    var label = o.addLabel || '添加';
    var cands = xall('//*[contains(text(),' + JSON.stringify(label) + ')]')
      .filter(vis).map(pack).filter(inSection);

    // 形态二：零文本的 ⊕ 图标
    if (!cands.length) {
      var icons = Array.prototype.filter.call(document.querySelectorAll('*'), function (e) {
        if (e.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;  // 只点 HTML 元素
        if ((e.textContent || '').trim() !== '') return false;                 // 图标按钮必须零文本
        if (!vis(e)) return false;
        var r = e.getBoundingClientRect();
        if (r.height > 40 || r.width > 80 || r.height < 8) return false;
        var tk = iconTokens(e);
        return ICON_ADD.test(tk) && !ICON_DANGER.test(tk);   // ← 删除类图标在这里被挡掉
      }).map(pack).filter(inSection);
      // 同一个 ⊕ 会匹配到 <i>/<svg>/<path> 好几层，只留最外层那个
      cands = icons.filter(function (a) {
        return !icons.some(function (b) {
          return b.el !== a.el && b.el.contains(a.el);
        });
      });
    }

    if (!cands.length) throw new Error('区块「' + sectionName + '」内找不到条目级「' + label + '」按钮或 ⊕ 图标');

    // 最后一段末尾那个才是"再加一段"
    cands.sort(function (a, b) { return a.y - b.y; });
    var target = cands[cands.length - 1];

    // ── 红线闸门：文案 + 图标语义名，任一命中黑名单一律拒绝点击 ──
    if (FORBIDDEN.test(target.text)) {
      throw new Error('拒绝点击（命中文案黑名单）："' + target.text + '"');
    }
    var tokens = iconTokens(target.el);
    if (ICON_DANGER.test(tokens)) {
      throw new Error('拒绝点击（命中图标黑名单）：' + tokens.slice(0, 80));
    }

    // 想先看它准备点哪个再决定：addEntry(区块, { dryRun: true })
    if (o.dryRun) {
      return { 将点击: target.text || '(无文字图标)', y: Math.round(target.y),
               x: target.x, 尺寸: target.w + 'x' + target.h,
               标签: target.el.tagName, 图标名: tokens.slice(0, 80), 已点击: false };
    }

    target.el.scrollIntoView({ block: 'center' });
    target.el.click();   // ← 本文件唯一的 .click()
    return { text: target.text || '(图标)', y: Math.round(target.y) };
  }

  /** 把某区块的条目数补到 want 段，返回实际到达的段数。 */
  async function ensureEntries(sectionName, countBy, want, opts) {
    var o = opts || {};
    for (var guard = 0; guard < (o.maxClicks || 12); guard++) {
      var now = count(sectionName, countBy, o.sectionNames);
      if (now >= want) return now;
      addEntry(sectionName, o);
      await sleep(o.settle || 300);
      // 条目数断言才是可靠判据。
      // 不要用 inspect 的 totalElements 差分 —— 实测 85→83 不升反降，条目却确实加出来了。
      if (count(sectionName, countBy, o.sectionNames) <= now) {
        throw new Error('点了「添加」但 ' + sectionName + ' 条目数没涨（仍为 ' + now + '）');
      }
    }
    return count(sectionName, countBy, o.sectionNames);
  }

  // ── 从 profile + data 生成填写计划 ────────────────────────────────────

  function dig(obj, path) {
    return String(path).split('.').reduce(function (o, k) {
      return (o === null || o === undefined) ? undefined : o[k];
    }, obj);
  }

  /**
   * profile 描述"页面长什么样"，data 是用户的简历内容。
   * 换公司 = 换 profile，不改代码；换人 = 换 data，不改 profile。
   */
  function buildPlan(data, profile, opts) {
    var plan = [];
    var names = profile.sectionNames;
    // offsets：某区块"账号里已有几段"。追加模式下新数据从第 base+1 段开始写，
    // 已有的那几段一个字都不碰。
    var offsets = (opts && opts.offsets) || {};

    (profile.blocks || []).forEach(function (b) {
      if ((profile.skipSections || []).indexOf(b.section) >= 0) return;

      var items = b.repeat ? (dig(data, b.path) || []) : [null];
      var base = b.repeat ? (offsets[b.section] || 0) : 0;

      items.forEach(function (item, i) {
        var idx = base + i;
        (b.fields || []).forEach(function (f) {
          var v = b.repeat ? (item ? item[f.key] : undefined) : dig(data, f.path);
          if (v === undefined || v === null || v === '') return;
          plan.push({
            kind: 'text', section: b.section, caption: f.caption,
            index: idx, slot: f.slot || 0, value: String(v), sectionNames: names
          });
        });

        if (b.dateRange && item) {
          var dr = b.dateRange;
          // 先填「止」再填「起」：反过来会触发"开始不能晚于结束"的实时校验
          if (item[dr.to]) plan.push({ kind: 'date', section: b.section, caption: dr.caption,
            index: idx, slot: 1, value: String(item[dr.to]), sectionNames: names });
          if (item[dr.from]) plan.push({ kind: 'date', section: b.section, caption: dr.caption,
            index: idx, slot: 0, value: String(item[dr.from]), sectionNames: names });
        }
      });
    });

    return plan;
  }

  // ── 执行 + 回读校验 ───────────────────────────────────────────────────

  function locate(it) {
    var a = anchors(it.section, it.caption, it.sectionNames)[it.index];
    if (!a) return null;
    return controls(a, it.slot + 1)[it.slot] || null;
  }

  function fill(plan, opts) {
    var keep = !!(opts && opts.keepExisting);
    return plan.map(function (it) {
      var el = locate(it);
      if (!el) return Object.assign({}, it, { ok: false, why: '找不到锚点或控件' });
      // 只读/禁用的框写不进去，也不该硬写。网易的日期是 antd 日历选择器，
      // input 带 readonly（placeholder 就写着"点击选择"），必须用户自己点。
      // 不拦的话会静默失败：DOM 上看着写进去了，一次重渲染就被打回空。
      if (el.readOnly || el.disabled) {
        return Object.assign({}, it, { ok: false, skipped: true,
          why: el.disabled ? '控件被禁用' : '只读控件（多半是日历/下拉选择器），需自己点选',
          原值: String(el.value || '').slice(0, 30) });
      }
      // 不覆盖模式：框里已经有内容就原样留着。用于账号里已填了一半的情况 ——
      // 宁可少填一格，也不把用户自己写的东西冲掉。
      if (keep && String(el.value || '').trim() !== '') {
        return Object.assign({}, it, { ok: false, skipped: true, why: '已有内容，保留原值', 原值: String(el.value).slice(0, 30) });
      }
      setValue(el, it.value);
      return Object.assign({}, it, { ok: true, tag: el.tagName.toLowerCase() });
    });
  }

  /**
   * 回读校验。必须在触发过一次重渲染之后调用 —— 直接读 DOM value 只能证明
   * DOM 变了，证明不了框架 state 跟上了。run() 已经处理了这件事。
   */
  function verify(plan) {
    return plan.map(function (it) {
      var el = locate(it);
      return {
        区块: it.section, 字段: it.caption + (it.kind === 'date' ? (it.slot ? '-止' : '-起') : ''),
        第几段: it.index + 1,
        一致: !!el && el.value === it.value,
        期望: it.value.slice(0, 25),
        实际: el ? el.value.slice(0, 25) : '(未找到)'
      };
    });
  }

  /** 强制重渲染：失焦 + 滚到底再滚回来。 */
  async function settle(ms) {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    var sc = scroller();
    var top = sc.scrollTop;
    sc.scrollTop = sc.scrollHeight;
    await sleep(ms || 800);
    sc.scrollTop = 0;
    await sleep(400);
    sc.scrollTop = top;
    await sleep(200);
  }

  /**
   * 一把梭：加条目 → 填文本 → 填日期 → 重渲染 → 回读校验。
   *
   * opts.append = true 时进入**追加模式**（推荐给"账号里已经填了一半"的人）：
   *   - 重复区块：先数出账号已有几段，新数据从下一段开始写，已有的段一个字不碰
   *   - 非重复字段：框里已有内容就跳过，不覆盖
   * 默认 false，保持原来的覆盖行为。
   *
   * 返回 { 耗时秒, 总数, 一致, 不一致, 保留原值, verify, plan }
   */
  async function run(data, profile, opts) {
    var o = opts || {};
    var t0 = Date.now();

    // 1. 先把所有重复区块的条目数补够（这一步会让之前拿到的元素引用失效，
    //    所以必须在填写之前一次性做完）
    var added = [];
    var offsets = {};
    for (var i = 0; i < (profile.blocks || []).length; i++) {
      var b = profile.blocks[i];
      if (!b.repeat || !b.countBy) continue;
      if ((profile.skipSections || []).indexOf(b.section) >= 0) continue;
      var n = (dig(data, b.path) || []).length;
      if (!n) continue;
      // 追加模式下，"已有几段"必须在加条目之前数
      var base = o.append ? count(b.section, b.countBy, profile.sectionNames) : 0;
      offsets[b.section] = base;
      var got = await ensureEntries(b.section, b.countBy, base + n, { sectionNames: profile.sectionNames });
      added.push({ 区块: b.section, 原有: base, 需要: base + n, 实际: got });
    }

    // 2. 生成计划并填写（此时 DOM 结构已稳定）
    var plan = buildPlan(data, profile, { offsets: offsets });
    var fo = { keepExisting: !!o.append };
    var textPlan = plan.filter(function (p) { return p.kind === 'text'; });
    var datePlan = plan.filter(function (p) { return p.kind === 'date'; });
    var results = fill(textPlan, fo).concat(fill(datePlan, fo));

    // 主动跳过的（不覆盖模式）不算失败，也不进回读校验
    var skipped = results.filter(function (r) { return r.skipped; });
    function same(a, x) {
      return a.section === x.section && a.caption === x.caption &&
             a.index === x.index && a.slot === x.slot && a.kind === x.kind;
    }
    var vplan = plan.filter(function (p) {
      return !skipped.some(function (s) { return same(s, p); });
    });

    // 3. 重渲染后回读
    await settle();
    var v = verify(vplan);
    var ok = v.filter(function (x) { return x.一致; }).length;

    return {
      耗时秒: Number(((Date.now() - t0) / 1000).toFixed(2)),
      条目: added,
      总数: v.length, 一致: ok, 不一致: v.length - ok,
      跳过: skipped.map(function (s) {
        return { 区块: s.section,
                 字段: s.caption + (s.kind === 'date' ? (s.slot ? '-止' : '-起') : ''),
                 第几段: s.index + 1, 原因: s.why, 当前值: s.原值 };
      }),
      失败定位: results.filter(function (r) { return !r.ok && !r.skipped; }),
      verify: v,
      plan: plan
    };
  }

  /** 只探测不写入：看看这份 profile 在当前页面能命中多少字段。 */
  function probe(profile) {
    var out = { 区块: sections(profile && profile.sectionNames), 字段: [] };
    (profile.blocks || []).forEach(function (b) {
      (b.fields || []).forEach(function (f) {
        var as = anchors(b.section, f.caption, profile.sectionNames);
        as.forEach(function (a, i) {
          var el = controls(a, (f.slot || 0) + 1)[f.slot || 0];
          out.字段.push({
            区块: b.section, 字段: f.caption, 第几段: i + 1,
            命中: !!el, 当前值: el ? String(el.value).slice(0, 30) : null
          });
        });
      });
    });
    out.可见控件总数 = Array.prototype.filter.call(
      document.querySelectorAll('input, textarea'), vis).length;
    out.命中数 = out.字段.filter(function (x) { return x.命中; }).length;
    return out;
  }

  global.qiuzhao = {
    version: '1.1.0',
    FORBIDDEN: FORBIDDEN,
    ICON_ADD: ICON_ADD,
    ICON_DANGER: ICON_DANGER,
    DEFAULT_SECTIONS: DEFAULT_SECTIONS,
    // 底层
    vis: vis, xall: xall, absY: absY, byText: byText, textNodes: textNodes, subseq: subseq, scroller: scroller, sleep: sleep,
    // 定位
    sections: sections, anchors: anchors, titlesLike: titlesLike, controls: controls, count: count, locate: locate,
    // 写入
    setValue: setValue, iconTokens: iconTokens, addEntry: addEntry, ensureEntries: ensureEntries,
    // 编排
    buildPlan: buildPlan, fill: fill, verify: verify, settle: settle, run: run, probe: probe
  };
  global.JHB = global.qiuzhao;

  if (typeof module !== 'undefined' && module.exports) module.exports = global.qiuzhao;
})(typeof window !== 'undefined' ? window : this);
