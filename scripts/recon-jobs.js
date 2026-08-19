#!/usr/bin/env node
/**
 * 岗位列表页侦查（严格只读）
 *
 * 用来在正式抓之前先看清楚一个招聘站：
 *   ① 一共多少岗位  ② 能按什么维度筛  ③ 列表项自带哪些字段
 *   ④ JD 正文是不是必须点进详情页才有  ⑤ 分页还是无限滚动
 * 输出直接对应 scripts/job-sites/*.json 里要填的字段。
 *
 * 红线：不点击任何元素、不填任何输入框、不投递、不保存。只 goto + 滚动 + 读 DOM。
 *      手机号和邮箱在落盘前打码。
 *
 * 用法：
 *   node scripts/run-with-playwright.js scripts/recon-jobs.js \
 *     --url https://example.com/campus/position \
 *     --profile-dir ~/.qiuzhao/chrome-profile \
 *     --out ./recon.json
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

function arg(n, d) {
  const i = process.argv.indexOf('--' + n);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return (!v || v.startsWith('--')) ? true : v;
}

const URL = arg('url');
const USERDIR = arg('profile-dir');
const WORK_DIR = path.resolve(process.env.QIUZHAO_HOME || process.cwd());
const OUT = arg('out', path.join(WORK_DIR, 'jobs-recon.json'));

if (!URL || URL === true || !USERDIR || USERDIR === true) {
  console.error('用法：--url <岗位列表页> --profile-dir <浏览器 profile 目录> [--out recon.json]');
  console.error('这个脚本只读页面，不点击、不投递。');
  process.exit(1);
}

(async () => {
  const ctx = await chromium.launchPersistentContext(path.resolve(USERDIR), {
    headless: false,
    viewport: { width: 1440, height: 900 },
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(URL, { waitUntil: 'domcontentloaded' }).catch(e => console.log('goto:', e.message));
  await page.waitForTimeout(4000);

  // 触发懒加载：滚到底再滚回顶（只滚动，不点击）
  await page.evaluate(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 8; i++) { window.scrollBy(0, 1200); await sleep(220); }
    window.scrollTo(0, 0); await sleep(600);
  });
  await page.waitForTimeout(1500);

  const info = await page.evaluate(() => {
    const MASK = s => String(s || '')
      .replace(/1[3-9]\d{9}/g, '1**********')
      .replace(/[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+/g, '**@**');

    const vis = el => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const txt = el => (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');

    // ── ① 岗位链接：href 里带 position/job/detail 的可见链接 ──
    const links = [...document.querySelectorAll('a[href]')].filter(vis);
    const jobLinks = links.filter(a => /position|job(?!s\.)|\/detail/i.test(a.getAttribute('href') || ''));

    // 按 href 模式归类，看哪种是"岗位详情"
    const byPattern = {};
    for (const a of jobLinks) {
      const h = a.getAttribute('href') || '';
      const pat = h.replace(/[A-Za-z0-9_-]{8,}/g, '{ID}').replace(/\d{3,}/g, '{N}').split('?')[0];
      (byPattern[pat] = byPattern[pat] || []).push({ href: h, text: txt(a).slice(0, 60) });
    }
    const patterns = Object.entries(byPattern)
      .map(([pat, arr]) => ({ 模式: pat, 数量: arr.length, 样例: arr.slice(0, 3) }))
      .sort((a, b) => b.数量 - a.数量);

    // ── ② 「共 N 个职位」这类总数文案 → 对应站点档案的 totalRegex ──
    const totals = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const t = (n.nodeValue || '').trim();
      if (!t || t.length > 40) continue;
      if (/(共|全部|合计|total)?\s*\d{1,6}\s*(个|条|项|个职位|个岗位|results?|jobs?|positions?)/i.test(t)
          || /\d{1,6}\s*个(职位|岗位|结果)/.test(t)
          || /(?:开启新的工作|职位|岗位|工作)[：:\s]*[（(]\s*\d{1,6}\s*[）)]/.test(t)
          || /[（(]\s*\d{1,6}\s*[）)]/.test(t)) {
        const el = n.parentElement;
        if (el && vis(el)) totals.push(t);
      }
    }

    // ── ③ 筛选器：select、带筛选语义的可点区域 ──
    const selects = [...document.querySelectorAll('select')].filter(vis).map(s => ({
      name: s.name || '', 选项数: s.options.length,
      前几个: [...s.options].slice(0, 6).map(o => o.text.trim())
    }));
    const FILTER_WORD = /职位类别|职能|职位类型|城市|地点|工作地|学历|届|专业|类别|筛选|全部|部门|事业部|招聘类型/;
    const filterish = [...document.querySelectorAll('div,span,button,label')]
      .filter(vis).filter(e => {
        const t = txt(e);
        return t && t.length <= 12 && FILTER_WORD.test(t) && e.children.length <= 2;
      })
      .map(e => ({ 文本: txt(e), 标签: e.tagName, x: Math.round(e.getBoundingClientRect().left), y: Math.round(e.getBoundingClientRect().top + window.scrollY) }))
      .slice(0, 40);

    // ── ④ 搜索框 ──
    const inputs = [...document.querySelectorAll('input')].filter(vis).map(i => ({
      type: i.type, placeholder: i.placeholder || '', readOnly: i.readOnly, disabled: i.disabled
    }));

    // ── ⑤ 列表项结构：取岗位链接最近的卡片祖先，看里面有几段文本 ──
    //     文本段数远大于 10 通常意味着列表页自带 JD 正文——那是成本的分水岭
    let cardSample = null;
    if (jobLinks.length) {
      const a = jobLinks[Math.min(2, jobLinks.length - 1)];
      let card = a;
      for (let i = 0; i < 5 && card.parentElement; i++) {
        card = card.parentElement;
        if (card.getBoundingClientRect().height > 60) break;
      }
      const segs = [];
      const w2 = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      let m;
      while ((m = w2.nextNode())) {
        const t = (m.nodeValue || '').trim();
        if (t) segs.push(t.slice(0, 60));
      }
      cardSample = {
        卡片高: Math.round(card.getBoundingClientRect().height),
        文本段数: segs.length,
        文本: segs.slice(0, 14)
      };
    }

    // ── ⑥ 分页 vs 无限滚动 → 对应站点档案的 pager ──
    const pagerHints = [...document.querySelectorAll('a,button,li,span')]
      .filter(vis)
      .map(e => txt(e))
      .filter(t => t && t.length <= 8 && /^(下一页|上一页|next|prev|\d{1,3}|末页|尾页|更多|加载更多)$/i.test(t));

    return {
      URL: location.href,
      标题: document.title,
      正文字符数: document.body.innerText.length,
      滚动高: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
      iframe数: document.querySelectorAll('iframe').length,
      可见链接总数: links.length,
      疑似岗位链接数: jobLinks.length,
      链接模式: patterns.slice(0, 6),
      总数文案: [...new Set(totals)].slice(0, 10),
      原生select: selects,
      疑似筛选控件: filterish,
      输入框: inputs.slice(0, 10),
      卡片样例: cardSample,
      分页线索: [...new Set(pagerHints)].slice(0, 20),
      页面片段: MASK(document.body.innerText.slice(0, 1200))
    };
  });

  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(path.resolve(OUT), JSON.stringify(info, null, 2));
  console.log('=== 岗位列表页侦查（只读，未点击任何元素）===');
  console.log('URL        :', info.URL);
  console.log('标题       :', info.标题);
  console.log('滚动高     :', info.滚动高, 'px   iframe:', info.iframe数);
  console.log('疑似岗位链接:', info.疑似岗位链接数, '/ 可见链接', info.可见链接总数);
  console.log('总数文案   :', JSON.stringify(info.总数文案), '→ 站点档案 totalRegex');
  console.log('分页线索   :', JSON.stringify(info.分页线索), '→ 站点档案 pager');
  console.log('原生select :', info.原生select.length);
  console.log('\n--- 链接模式（挑数量最多那条写进 jobLinkSelector）---');
  for (const p of info.链接模式) console.log(' ', p.数量 + '个 ', p.模式, '| 例:', (p.样例[0] || {}).text || '');
  console.log('\n--- 卡片样例（前几段文本的顺序 → cardFields）---');
  console.log(JSON.stringify(info.卡片样例, null, 2));
  console.log('\n--- 疑似筛选控件（前 20，是 collect-jobs.js --filters 的候选值）---');
  for (const f of info.疑似筛选控件.slice(0, 20)) console.log('  ', f.文本, '@y=' + f.y);
  console.log('\n明细 →', OUT);

  await ctx.close();
})();
