#!/usr/bin/env node
/**
 * 岗位收集：点网站自带的筛选器 → 翻页 → 抓列表页上的岗位（只读浏览，不投递）
 *
 * 这是三层筛选里的第一层。网站筛选器几十秒就能把上千个岗位砍到几百个，
 * 这活儿不该让 AI 逐个岗位干。
 *
 * 点击范围严格限定在「筛选项」和「页码」两类小控件上：
 *   ① 文本必须精确等于给定的筛选项名（不是包含）
 *   ② 尺寸必须是小控件（宽 <260、高 <60），排除误点整块区域
 *   ③ 必须过 FORBIDDEN 闸门：投递/申请/提交/保存/收藏/删除 一律拒绝点击
 * 三条都过了才点。永远不点「保存」「提交」。
 *
 * 用法：
 *   node scripts/run-with-playwright.js scripts/collect-jobs.js \
 *     --site scripts/job-sites/bytedance-campus.json \
 *     --profile-dir ~/.qiuzhao/chrome-profile \
 *     --filters "产品,2027届,校园招聘" \
 *     --keyword "AI" \
 *     --pages all \
 *     --out ./jobs-all.json
 *
 * --filters 里的名字要和页面上筛选项的文字一模一样，用 recon-jobs.js 的输出对照。
 * --pages 可以是数字（先抓 2 页试水）或 all（抓到总数为止）。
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

const SITE_FILE = arg('site');
const USERDIR = arg('profile-dir');
const WORK_DIR = path.resolve(process.env.QIUZHAO_HOME || process.cwd());
const OUT = arg('out', path.join(WORK_DIR, 'jobs-all.json'));
const PAGES_ARG = String(arg('pages', '2'));
const FILTERS = String(arg('filters', '')).split(',').map(s => s.trim()).filter(Boolean);
const KEYWORD = String(arg('keyword', '') || '').trim();
const MAX_PAGES_HARD = 200;   // 兜底，防止翻页判断出错时无限转
const EVAL_TIMEOUT_MS = 3500;
const ALLOW_INCOMPLETE = !!arg('allow-incomplete', false);

// 页面被站点脚本卡住时，任何一次 evaluate 都不能把整条流水线拖到十几分钟。
async function evalWithTimeout(page, fn, arg, ms = EVAL_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      page.evaluate(fn, arg),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`page.evaluate timeout ${ms}ms`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

if (!SITE_FILE || SITE_FILE === true) {
  console.error('用法：--site scripts/job-sites/<站点>.json [--profile-dir <profile 目录>] [--filters "A,B"] [--keyword "关键词"] [--pages all] [--allow-incomplete] [--out jobs-all.json]');
  process.exit(1);
}

const site = JSON.parse(fs.readFileSync(path.resolve(SITE_FILE), 'utf8'));
for (const k of (site.api ? ['listUrl', 'api'] : ['listUrl', 'jobLinkSelector', 'cardFields'])) {
  if (!site[k]) { console.error(`站点档案缺字段：${k}`); process.exit(1); }
}
if (!site.api && (!USERDIR || USERDIR === true)) {
  console.error('这个站点需要浏览器 profile：请传 --profile-dir <目录>');
  process.exit(1);
}

const T0 = Date.now();
const el = () => ((Date.now() - T0) / 1000).toFixed(2) + 's';
const log = (...a) => console.log(' ', el().padStart(7), ...a);

const getPath = (obj, dotted) => String(dotted || '').split('.').filter(Boolean)
  .reduce((v, k) => (v == null ? undefined : v[k]), obj);

/**
 * 公开只读 JSON 接口采集。只支持站点档案声明的 GET/POST；不携带账号 cookie，
 * 不调用 apply/save/collect 等写接口。这样像快手这种“列表 API 已含完整 JD、页面卡片却没链接”
 * 的站点无需逐个点详情页，也不会被 SPA 异步刷新拖慢。
 */
async function collectFromPublicApi() {
  const api = site.api;
  const method = String(api.method || 'POST').toUpperCase();
  if (!['GET', 'POST'].includes(method)) throw new Error('公开 API 模式只允许 GET/POST');
  if (api.readOnly !== true) throw new Error('拒绝调用：站点档案必须显式声明 api.readOnly=true');
  if (!/\/api\/v\d+\/open\//.test(api.url || '')) {
    throw new Error('拒绝调用：api.url 不是显式 open 只读接口');
  }
  if (/apply|submit|save|collect|delete|remove|upload|resume/i.test(JSON.stringify({ url: api.url, body: api.body || {} }))) {
    throw new Error('拒绝调用：公开 API 档案命中写操作关键词闸门');
  }
  if (FILTERS.length) {
    throw new Error('公开 API 站点不支持 --filters 点页面控件；请用 --keyword 或在站点档案 body 中声明筛选参数');
  }

  const pageSize = Number(api.pageSize || 100);
  const wantAll = PAGES_ARG === 'all';
  const requestedPages = parseInt(PAGES_ARG, 10);
  const maxPages = wantAll ? MAX_PAGES_HARD : (Number.isFinite(requestedPages) && requestedPages > 0 ? requestedPages : 2);
  const jobs = [], seen = new Set(), pageTimes = [];
  let total = null, stopReason = '';

  for (let p = 1; p <= maxPages; p++) {
    const started = Date.now();
    const payload = Object.assign({}, api.body || {});
    payload[api.pageNumField || 'pageNum'] = p;
    payload[api.pageSizeField || 'pageSize'] = pageSize;
    if (KEYWORD) payload[api.keywordField || 'name'] = KEYWORD;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(api.timeoutMs || 10000));
    let response;
    try {
      const url = new URL(api.url);
      if (method === 'GET') Object.entries(payload).forEach(([k, v]) => url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v)));
      response = await fetch(url, {
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
        body: method === 'POST' ? JSON.stringify(payload) : undefined,
        signal: controller.signal,
      });
    } finally { clearTimeout(timer); }
    if (!response.ok) throw new Error(`公开 API HTTP ${response.status}`);
    const json = await response.json();
    if (api.successCodePath && getPath(json, api.successCodePath) !== api.successCode) {
      throw new Error(`公开 API 返回失败：${JSON.stringify(json).slice(0, 500)}`);
    }
    const list = getPath(json, api.listPath);
    if (!Array.isArray(list)) throw new Error(`api.listPath 没读到数组：${api.listPath}`);
    total = Number(getPath(json, api.totalPath));
    if (!Number.isFinite(total)) total = null;

    let added = 0;
    for (const item of list) {
      const row = {};
      for (const [outKey, sourcePath] of Object.entries(api.fieldMap || {})) {
        const value = getPath(item, sourcePath);
        row[outKey] = value == null ? '' : String(value);
      }
      const id = row.岗位ID;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const locationItems = getPath(item, api.locationListPath) || [];
      row.城市 = Array.isArray(locationItems)
        ? locationItems.map(x => getPath(x, api.locationNamePath)).filter(Boolean).join('、')
        : '';
      row.届别 = api.cohort || row.届别 || '';
      row.招聘项目 = api.recruitProgram || row.招聘项目 || '';
      row.链接 = String(api.linkTemplate || '').replace('{id}', encodeURIComponent(id));
      const desc = String(getPath(item, api.descriptionPath) || '').trim();
      const demand = String(getPath(item, api.demandPath) || '').trim();
      row.JD = [desc && '职位描述\n' + desc, demand && '任职要求\n' + demand].filter(Boolean).join('\n');
      row.JD字数 = row.JD.length;
      jobs.push(row); added++;
    }
    pageTimes.push(((Date.now() - started) / 1000).toFixed(2));
    log(`API 第${p}页 返回 ${list.length} 个（新增${added}） 累计 ${jobs.length}`);
    if (!list.length || (total !== null && jobs.length >= total)) { stopReason = '已达接口总数'; break; }
  }

  const out = {
    站点: site.name || path.basename(SITE_FILE), 公司: site.company || '', 列表页: site.listUrl,
    抓取时间: new Date().toISOString(), 采集模式: '公开只读 API', 关键词: KEYWORD,
    筛选后总数: total, 抓取页数: pageTimes.length, 每页耗时秒: pageTimes,
    抓到岗位数: jobs.length, 无岗位ID: jobs.filter(j => !j.岗位ID).length,
    无JD正文: jobs.filter(j => !j.JD).length,
    平均每岗JD字数: jobs.length ? Math.round(jobs.reduce((s, j) => s + j.JD字数, 0) / jobs.length) : 0,
    完整: !wantAll || total === null || jobs.length >= total,
    不完整原因: wantAll && total !== null && jobs.length < total ? (stopReason || '达到页数上限') : '',
    岗位: jobs,
  };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(path.resolve(OUT), JSON.stringify(out, null, 2));
  console.log('\n================= 结果 =================');
  console.log('筛选后总数（接口返回）:', total === null ? '未知' : total);
  console.log('实际抓到               :', jobs.length, '个');
  console.log('抓取', pageTimes.length, '页，每页耗时(秒):', pageTimes.join(' / '));
  console.log('无岗位ID:', out.无岗位ID, ' 无JD正文:', out.无JD正文, ' 平均每岗JD字数:', out.平均每岗JD字数);
  console.log('明细 →', OUT);
  console.log('使用公开只读接口；未登录、未投递、未申请、未保存、未收藏任何内容。');
  if (wantAll && total !== null && jobs.length < total && !ALLOW_INCOMPLETE) process.exitCode = 3;
}

if (site.api) {
  collectFromPublicApi().catch(e => { console.error('公开 API 采集失败：' + e.message); process.exitCode = 1; });
  return;
}

(async () => {
  const ctx = await chromium.launchPersistentContext(path.resolve(USERDIR), {
    headless: false, viewport: { width: 1440, height: 900 },
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(site.listUrl, { waitUntil: 'domcontentloaded' }).catch(e => log('goto:', e.message));
  await page.waitForTimeout(3500);
  log('页面就绪 →', site.listUrl);

  // ── 注入工具：闸门 + 精确文本点击 + 卡片解析（站点差异全部来自 site 档案）──
  await page.evaluate(cfg => {
    window.__JB = {
      cfg,
      FORBIDDEN: /投递|申请|提交|保存|submit|apply|save|收藏|删除/i,
      vis(e) {
        const r = e.getBoundingClientRect(), s = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      },
      txt(e) { return (e.innerText || e.textContent || '').trim().replace(/\s+/g, ' '); },

      // 只点「文本精确等于 name 的小控件」，且必须过闸门
      clickFilter(name) {
        const cands = [...document.querySelectorAll('div,span,button,label,li,a')]
          .filter(e => this.vis(e))
          .filter(e => this.txt(e) === name)
          .filter(e => { const r = e.getBoundingClientRect(); return r.width < 260 && r.height < 60; })
          .filter(e => e.children.length <= 1);
        if (!cands.length) return { ok: false, why: '找不到筛选项「' + name + '」' };
        // 取最内层（面积最小）
        cands.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
        const t = cands[0];
        if (this.FORBIDDEN.test(this.txt(t))) return { ok: false, why: '命中禁点闸门，拒绝点击' };
        t.scrollIntoView({ block: 'center' });
        t.click();
        return { ok: true, 文本: this.txt(t), 标签: t.tagName, 候选数: cands.length };
      },

      // 抓不到就返回 null。分母不许由脚本自己编
      total() {
        if (!this.cfg.totalRegex) return null;
        const m = document.body.innerText.match(new RegExp(this.cfg.totalRegex));
        return m ? parseInt(m[1], 10) : null;
      },

      // 每个岗位链接 → 向上找「只含这一个岗位链接」的最大祖先 = 卡片
      cards() {
        const sel = this.cfg.jobLinkSelector;
        const links = [...document.querySelectorAll(sel)].filter(e => this.vis(e));
        const out = [];
        for (const a of links) {
          let card = a, prev = a;
          while (card.parentElement) {
            const p = card.parentElement;
            if (p.querySelectorAll(sel).length > 1) break;
            prev = card; card = p;
          }
          card = card.querySelectorAll(sel).length > 1 ? prev : card;

          const segs = [];
          const w = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
          let n; while ((n = w.nextNode())) { const t = (n.nodeValue || '').trim(); if (t) segs.push(t); }
          if (!segs.length) continue;

          const all = segs.join('\n');
          const idm = this.cfg.jobIdRegex ? all.match(new RegExp(this.cfg.jobIdRegex, 'i')) : null;
          const 届 = this.cfg.cohortRegex ? (all.match(new RegExp(this.cfg.cohortRegex)) || [])[0] || '' : '';

          // 卡片前几段纯文本按 cardFields 声明的顺序对号入座
          const row = {};
          this.cfg.cardFields.forEach((f, i) => { row[f] = segs[i] || ''; });

          const jdStart = this.cfg.jdStartRegex
            ? segs.findIndex(s => new RegExp(this.cfg.jdStartRegex).test(s))
            : -1;
          const jd = (jdStart >= 0 ? segs.slice(jdStart).join('\n') : all);

          out.push(Object.assign(row, {
            链接: a.getAttribute('href') || '',
            届别: 届,
            岗位ID: idm ? idm[1] : '',
            JD字数: jd.length,
            JD: jd.slice(0, 4000),
          }));
        }
        return out;
      },

      // 翻页：点数字页码，同样过闸门
      goPage(nStr) {
        this.pageWanted = nStr;
        const cands = [...document.querySelectorAll('li,a,button,div,span')]
          .filter(e => this.vis(e))
          .filter(e => this.txt(e) === nStr)
          .filter(e => { const r = e.getBoundingClientRect(); return r.width < 80 && r.height < 60; });
        if (!cands.length) return { ok: false, why: '找不到页码 ' + nStr };
        const t = cands[cands.length - 1];
        if (this.FORBIDDEN.test(this.txt(t))) return { ok: false, why: '闸门拒绝' };
        t.scrollIntoView({ block: 'center' }); t.click();
        return { ok: true };
      }
    };
  }, site);

  // ── 依次点筛选项 ──
  const tFilter = Date.now();
  const applied = [];
  for (const f of FILTERS) {
    const r = await page.evaluate(name => window.__JB.clickFilter(name), f);
    log('筛选「' + f + '」→', JSON.stringify(r));
    applied.push({ 筛选项: f, 结果: r });
    await page.waitForTimeout(1800);
  }
  const filterSec = ((Date.now() - tFilter) / 1000).toFixed(2);
  const failed = applied.filter(a => !a.结果.ok);
  if (failed.length) {
    log('⚠️ 有筛选项没点上：' + failed.map(a => a.筛选项).join('、') + '——下面的总数是没筛干净的总数');
  }

  await page.waitForTimeout(2000);
  let total = null;
  try {
    const bodyText = await page.locator('body').innerText({ timeout: 3500 });
    const re = site.totalRegex ? new RegExp(site.totalRegex) : null;
    const m = re && bodyText.match(re);
    total = m ? parseInt(m[1], 10) : null;
  } catch (e) {
    log('⚠️ 总数读取超时，按未知处理：', e.message);
  }
  log('筛选后岗位总数 =', total === null ? '（页面上没找到总数文案，站点档案 totalRegex 没配或没匹配上）' : total);

  // ── 逐页抓，按岗位 ID 去重 ──
  const wantAll = PAGES_ARG === 'all';
  const requestedPages = parseInt(PAGES_ARG, 10);
  const maxPages = wantAll ? MAX_PAGES_HARD : (Number.isFinite(requestedPages) && requestedPages > 0 ? requestedPages : 2);
  const pageTimes = [];
  const seen = new Set();
  let jobs = [];
  let dup = 0;
  let stopReason = '';

  for (let p = 1; p <= maxPages; p++) {
    const t = Date.now();
    if (p > 1) {
      if (site.pager !== 'pageNumber') { stopReason = '站点档案 pager 不是 pageNumber'; log(stopReason + '，只抓当前页'); break; }
      // 记住当前页首个岗位，点击后必须确认 active 页码和首个岗位都变了。
      const before = await evalWithTimeout(page, sel => {
        const a = document.querySelector(sel);
        return a ? (a.getAttribute('href') || '') : '';
      }, site.jobLinkSelector).catch(() => '');
      let clicked = false;
      try {
        const pager = page.locator(`li[title="${String(p).replace(/"/g, '')}"]`).first();
        if (await pager.count()) { await pager.click({ timeout: 3500 }); clicked = true; }
      } catch (e) { log('页码控件直接点击失败，尝试安全回退：', e.message); }
      if (!clicked) {
        const r = await evalWithTimeout(page, n => window.__JB.goPage(n), String(p)).catch(e => ({ ok: false, why: e.message }));
        if (!r.ok) { stopReason = '翻页停在第' + (p - 1) + '页：' + r.why; log(stopReason); break; }
      }
      let changed = false;
      try {
        await page.waitForFunction(([sel, oldHref]) => {
          const a = document.querySelector(sel);
          return !!a && !!a.getAttribute('href') && a.getAttribute('href') !== oldHref;
        }, [site.jobLinkSelector, before], { timeout: 7000 });
        changed = true;
      } catch (e) { log('等待第' + p + '页列表更新超时：', e.message); }
      if (!changed) { stopReason = '翻页第' + p + '页未检测到岗位列表变化'; log(stopReason + '，停止（避免重复抓第一页）'); break; }
    } else {
      await page.evaluate(async () => {
        const s = ms => new Promise(r => setTimeout(r, ms));
        for (let i = 0; i < 6; i++) { window.scrollBy(0, 1000); await s(180); }
        window.scrollTo(0, 0); await s(400);
      });
    }
    pageTimes.push(((Date.now() - t) / 1000).toFixed(2));

    const cs = await evalWithTimeout(page, () => window.__JB.cards()).catch(e => {
      stopReason = '第' + p + '页抓取超时';
      log('⚠️ ' + stopReason + '，停止：', e.message); return [];
    });
    let added = 0;
    for (const c of cs) {
      const key = c.岗位ID || c.链接;
      if (!key || seen.has(key)) { dup++; continue; }
      seen.add(key); jobs.push(c); added++;
    }
    log('第' + p + '页 抓到', cs.length, '个（新增' + added + '） 累计', jobs.length);

    if (added === 0 && p > 1) { stopReason = '这一页没有新岗位'; log(stopReason + '，停止翻页'); break; }
    if (wantAll && total && jobs.length >= total) { stopReason = '已达筛选后总数'; log(stopReason + '，停止翻页'); break; }
  }

  const totalJdChars = jobs.reduce((s, j) => s + (j.JD字数 || 0), 0);
  const noJd = jobs.filter(j => !j.JD || !String(j.JD).trim()).length;
  const noId = jobs.filter(j => !j.岗位ID).length;

  const out = {
    站点: site.name || path.basename(SITE_FILE),
    公司: site.company || '',
    列表页: site.listUrl,
    抓取时间: new Date().toISOString(),
    筛选项: applied,
    筛选耗时秒: filterSec,
    筛选后总数: total,
    抓取页数: pageTimes.length,
    每页耗时秒: pageTimes,
    抓到岗位数: jobs.length,
    跳过重复: dup,
    无岗位ID: noId,
    无JD正文: noJd,
    平均每岗JD字数: jobs.length ? Math.round(totalJdChars / jobs.length) : 0,
    完整: !wantAll || !total || jobs.length >= total,
    不完整原因: wantAll && total && jobs.length < total ? (stopReason || '达到页数上限或页面未继续返回岗位') : '',
    岗位: jobs,
  };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(path.resolve(OUT), JSON.stringify(out, null, 2));

  console.log('\n================= 结果 =================');
  console.log('筛选后总数（页面自己报的）:', total === null ? '未知' : total);
  console.log('实际抓到               :', jobs.length, '个（去重跳过 ' + dup + '）');
  if (total && jobs.length !== total) {
    console.log('⚠️ 抓到的数量和页面报的总数对不上——先弄清楚差在哪，别直接拿去评分');
  }
  if (wantAll && total && jobs.length < total) {
    console.log('❌ --pages all 未达到页面总数；默认拒绝把不完整结果交给评分。需要先修站点分页，或明确加 --allow-incomplete。');
  }
  console.log('抓取', pageTimes.length, '页，每页耗时(秒):', pageTimes.join(' / '));
  console.log('无岗位ID:', noId, ' 无JD正文:', noJd, ' 平均每岗JD字数:', out.平均每岗JD字数);
  console.log('\n--- 前 3 个岗位 ---');
  for (const j of jobs.slice(0, 3)) {
    console.log(`\n[${j.岗位ID || '无ID'}] ${j[site.cardFields[0]] || ''}`);
    console.log('  ' + site.cardFields.slice(1).map(f => j[f]).filter(Boolean).join(' | ') + ' | 届别:' + (j.届别 || '未标注'));
    console.log(`  JD ${j.JD字数} 字：${String(j.JD).slice(0, 90).replace(/\n/g, ' ')}...`);
  }
  console.log('\n明细 →', OUT);
  console.log('未投递、未申请、未保存任何内容。');
  await ctx.close();
  if (wantAll && total && jobs.length < total && !ALLOW_INCOMPLETE) process.exit(3);
})();
