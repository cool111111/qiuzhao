#!/usr/bin/env node
/**
 * qiuzhao · Playwright 运行器（可选加速路径）
 * ---------------------------------------------------------------------------
 * 这是 autofill-core.js 的**可选**外壳，不是必需品。
 * 不想装 Node/Playwright 的话，走 F12 控制台粘贴同样能用，见 references/autofill-script.md。
 *
 * 用法：
 *   node scripts/run-with-playwright.js \
 *        --data ./my-materials/autofill_data.json \
 *        --profile ./scripts/profiles/bytedance-campus.json \
 *        --url https://jobs.bytedance.com/campus/resume/edit
 *
 * 可选参数：
 *   --probe          只探测不写入（看看能命中多少字段）
 *   --append         追加模式：账号里已有的条目一段不碰，新经历加在后面；
 *                    已经填了内容的框也不覆盖。账号里已经填了一半时用这个。
 *   --shots <dir>    填完后分段截图到该目录
 *   --profile-dir    浏览器持久化目录（默认 ./.browser-profile，已在 .gitignore）
 *   --keep-open      填完后保持浏览器和进程打开（默认完成后自动关闭并退出）
 *   --report <file>  报告输出路径（默认 $QIUZHAO_HOME/autofill-report.json）
 *
 * 首次运行会打开一个空白浏览器，**请自己在里面登录**。登录态存在
 * --profile-dir 里，之后不用重复登录。
 *
 * 安全：本文件不会点击任何「保存/提交」按钮，也不读取你系统 Chrome 的
 * 配置和 cookie —— 它用的是一个独立的空 profile 目录。
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return (!v || v.startsWith('--')) ? true : v;
}

// The job-collection docs use this script as a small dispatcher:
//   node scripts/run-with-playwright.js scripts/recon-jobs.js --url ...
// Those scripts own their browser lifecycle, so dispatch them as a child
// process instead of trying to apply the resume-form arguments below.
const positional = process.argv.slice(2);
const childScript = positional[0] && !positional[0].startsWith('--') ? positional[0] : null;
if (childScript) {
  const child = spawn(process.execPath, [path.resolve(childScript), ...positional.slice(1)], {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code, signal) => process.exit(code == null ? 1 : code));
  child.on('error', (err) => { console.error('无法启动脚本：' + err.message); process.exit(1); });
} else {

(async () => {
  const dataPath = arg('data');
  const profPath = arg('profile');
  const url = arg('url');
  const probeOnly = arg('probe', false);
  const append = !!arg('append', false);
  const shotsDir = arg('shots', null);
  const keepOpen = !!arg('keep-open', false);
  const userDir = path.resolve(arg('profile-dir', './.browser-profile'));

  if (!profPath || !url || (!dataPath && !probeOnly)) {
    console.error('缺参数。示例：\n  node scripts/run-with-playwright.js --data ./my-materials/autofill_data.json --profile ./scripts/profiles/bytedance-campus.json --url <简历编辑页URL>');
    process.exit(1);
  }

  const profile = JSON.parse(fs.readFileSync(profPath, 'utf8'));
  const data = dataPath ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : {};
  const CORE = fs.readFileSync(path.join(__dirname, 'autofill-core.js'), 'utf8');

  const ctx = await chromium.launchPersistentContext(userDir, {
    headless: false,
    viewport: { width: 1280, height: 900 },
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  // 等页面真正就绪。不要用 waitForSelector —— SPA 里 arco 这类无语义类名
  // 很容易匹配不到而超时。轮询一个结构断言更稳。
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await page.evaluate(() => document.querySelectorAll('input, textarea').length >= 20)
      .catch(() => false);
    if (ready) break;
    if (i === 3) console.log('页面还没就绪 —— 如果需要登录，请在打开的浏览器窗口里登录，脚本会等你。');
    await page.waitForTimeout(1000);
  }
  if (!ready) { console.error('等待页面就绪超时（60s）'); process.exit(2); }

  // 预滚一遍，触发长表的懒加载
  await page.evaluate(async () => {
    const sc = [document.scrollingElement, ...document.querySelectorAll('*')]
      .filter(e => e && e.scrollHeight > e.clientHeight + 200)
      .sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || document.scrollingElement;
    for (let y = 0; y < sc.scrollHeight; y += 600) {
      sc.scrollTop = y; await new Promise(r => setTimeout(r, 50));
    }
    sc.scrollTop = 0; await new Promise(r => setTimeout(r, 300));
  });

  await page.addScriptTag({ content: CORE });

  if (probeOnly) {
    const out = await page.evaluate((p) => window.JHB.probe(p), profile);
    console.log(JSON.stringify(out, null, 2));
    console.log(`\n可见控件 ${out.可见控件总数}，profile 命中 ${out.命中数}`);
    if (keepOpen) {
      console.log('\n浏览器保持打开。确认完直接关窗口即可（未做任何写入）。');
      await new Promise(() => {});
    }
    await ctx.close();
    console.log('\n探测完成，浏览器已关闭（未做任何写入）。');
    process.exit(0);
  }

  const t0 = Date.now();
  if (append) console.log('追加模式：账号里已有的条目不动，新经历加在后面；已有内容的框不覆盖。');
  const res = await page.evaluate(
    async ([d, p, o]) => await window.JHB.run(d, p, o),
    [data, profile, { append }]
  );

  console.log('\n================= 结果 =================');
  console.log(`填表耗时：${res.耗时秒} 秒（页面就绪 → 回读校验完成）`);
  console.log(`字段 ${res.总数}，一致 ${res.一致}，不一致 ${res.不一致}`);
  if (res.条目.length) console.log('条目:', JSON.stringify(res.条目));
  if (res.跳过 && res.跳过.length) {
    console.log(`主动跳过 ${res.跳过.length} 处（未写入）：`);
    for (const s of res.跳过) console.log(`  ·[${s.区块}] ${s.字段} #${s.第几段} —— ${s.原因}${s.当前值 ? ` 当前值="${s.当前值}"` : ''}`);
  }
  console.log('========================================');
  for (const v of res.verify) {
    if (!v.一致) console.log(`  ❌ [${v.区块}] ${v.字段} #${v.第几段} 期望="${v.期望}" 实际="${v.实际}"`);
  }
  for (const f of res.失败定位) console.log(`  ⚠️  定位失败 [${f.section}] ${f.caption} #${f.index + 1}：${f.why}`);

  const reportPath = path.resolve(arg('report', path.join(process.env.QIUZHAO_HOME || process.cwd(), 'autofill-report.json')));
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(res, null, 2));
  console.log('\n明细已写入 ' + reportPath);

  if (shotsDir) {
    fs.mkdirSync(shotsDir, { recursive: true });
    const H = await page.evaluate(() => { window.__sc = window.JHB.scroller(); return window.__sc.scrollHeight; });
    let n = 0;
    for (let y = 0; y < H && n < 20; n++, y += 760) {
      await page.evaluate((yy) => { window.__sc.scrollTop = yy; }, y);
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(shotsDir, `shot-${String(n).padStart(2, '0')}.png`) });
    }
    await page.evaluate(() => { window.__sc.scrollTop = 0; });
    console.log(`滚动容器高 ${H}px，分段截图 ${n} 张 → ${shotsDir}/`);
  }

  console.log('\n本脚本未点击「保存」或「提交」，未上传附件，未填写证件号。');
  if (keepOpen) {
    console.log('浏览器窗口保持打开，请自行滚动确认。确认完直接关掉窗口即可（不会保存任何内容）。');
    console.log(`总用时 ${((Date.now() - t0) / 1000).toFixed(1)}s。按 Ctrl+C 结束脚本。`);
    await new Promise(() => {});
  } else {
    await ctx.close();
    console.log(`总用时 ${((Date.now() - t0) / 1000).toFixed(1)}s。浏览器已关闭，未保存任何内容。`);
  }
})().catch((e) => { console.error('FAILED:', e.stack); process.exit(2); });
}
