#!/usr/bin/env node
/**
 * 评分结果 → 看板的 job_pool.csv（第三层之后的落盘）
 *
 * 输入两份数据，按岗位 ID join：
 *   --scores  AI 打分结果（JSONL，一行一个岗位）
 *   --jobs    collect-jobs.js / prefilter-jobs.js 抓到的岗位原始数据（拿链接和 JD 正文）
 *
 * 输出：
 *   dashboard/job_pool.csv   看板直接读的 23 列
 *   materials/jd/<公司>_<ID>.txt   JD 全文单独落盘，CSV 里只存路径
 *   （materials/ 在 .gitignore 里，真实求职数据不进仓库）
 *
 * scores.jsonl 每行长这样（维度名来自 scripts/scoring-rules.json）：
 *   {"id":"A12345","标题":"AI产品经理","城市":"杭州","分":88,
 *    "职责":45,"领域":22,"任职":21,"依据":"JD职责第2条写“Agent工作流搭建”，与××项目同题"}
 *
 * 三件事这个脚本不会做：不编链接、不编 JD、不编总数。缺什么就留空，并在末尾如实报出来。
 *
 * 用法：
 *   node scripts/scores-to-csv.js --scores ./scores.jsonl --jobs ./jobs-all.json \
 *     --site scripts/job-sites/bytedance-campus.json
 */
const fs = require('fs');
const path = require('path');
const S = require('./scoring');

function arg(n, d) {
  const i = process.argv.indexOf('--' + n);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return (!v || v.startsWith('--')) ? true : v;
}

// 输出落在「工作目录」，不是 skill 源码目录。
// QIUZHAO_HOME 没设时就用当前所在目录——约定是「cd 到你的求职目录再跑」。
const WORK_DIR = path.resolve(process.env.QIUZHAO_HOME || process.cwd());
const SCORES = arg('scores');
const JOBS = arg('jobs');
const SITE_FILE = arg('site');
const OUT = path.resolve(arg('out', path.join(WORK_DIR, 'dashboard', 'job_pool.csv')));
const JD_DIR = path.resolve(arg('jd-dir', path.join(WORK_DIR, 'materials', 'jd')));
const ROLE_FAMILY = arg('role-family', '');
const DATE = arg('date', new Date().toISOString().slice(0, 10));
const RULES_FILE = arg('rules');
const ALLOW_INCOMPLETE = !!arg('allow-incomplete', false);

if (!SCORES || SCORES === true || !JOBS || JOBS === true) {
  console.error('用法：--scores <scores.jsonl> --jobs <jobs-all.json> [--site scripts/job-sites/x.json] [--out dashboard/job_pool.csv]');
  process.exit(1);
}

const rules = S.loadRules(RULES_FILE === true ? undefined : RULES_FILE);
const site = (SITE_FILE && SITE_FILE !== true) ? JSON.parse(fs.readFileSync(path.resolve(SITE_FILE), 'utf8')) : {};

const rawJobs = JSON.parse(fs.readFileSync(path.resolve(JOBS), 'utf8'));
const jobList = Array.isArray(rawJobs) ? rawJobs : (rawJobs['岗位'] || []);
const COMPANY = arg('company', site.company || rawJobs['公司'] || '');
const SOURCE = arg('source', site.source || (COMPANY ? COMPANY + '招聘官网' : ''));
const ORIGIN = arg('origin', site.origin || '');

const rows = fs.readFileSync(path.resolve(SCORES), 'utf8')
  .trim().split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new Error(`scores 第 ${i + 1} 行不是合法 JSON：${e.message}`); }
  });
rows.sort((a, b) => Number(b.分) - Number(a.分));

const byId = new Map(jobList.map(j => [j['岗位ID'], j]));
fs.mkdirSync(JD_DIR, { recursive: true });

const HEAD = ['date_added','company','job_title','role_family','location','recruit_program',
  'job_id','source','job_url','jd_path','deadline','priority','match_level','match_score',
  'match_breakdown','match_basis','status','skip_reason','blocker','next_action','notes',
  'cohort_match_status','current_stage'];

const q = v => {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const safeName = s => String(s).replace(/[\/\\:*?"<>|\s]/g, '_');
// 仓库内的路径显示成相对路径，仓库外的原样显示（免得出来一串 ../../../）
const show = p => (p.startsWith(WORK_DIR + path.sep) ? path.relative(WORK_DIR, p) : p);

let noJob = 0, noUrl = 0, noJd = 0, noBasis = 0, badSum = 0;
const seen = new Set();
const out = [HEAD.join(',')];

// 完全空白的工作目录里还没有 dashboard/。JD 目录会在上面创建，
// CSV 的父目录也必须同样创建，否则第一次生成看板会直接 ENOENT。
fs.mkdirSync(path.dirname(OUT), { recursive: true });

for (const r of rows) {
  if (seen.has(r.id)) continue;      // 同一个岗位评了两次，只取第一条
  seen.add(r.id);

  const j = byId.get(r.id);
  if (!j) noJob++;

  const score = Number(r.分);
  if (S.sumOf(rules, r) !== score) badSum++;
  if (!String(r.依据 || '').trim()) noBasis++;

  // 链接：数据源里常是相对路径，拼上站点档案里的 origin（origin 必须自己 curl 核实过）
  let url = j && j['链接'] ? j['链接'] : '';
  if (url && !/^https?:\/\//.test(url)) url = ORIGIN ? ORIGIN + url : '';
  if (!url) noUrl++;

  // JD 原文落盘；没有原文就留空，不编造路径
  let jdPath = '';
  const jd = j && j['JD'];
  if (jd && String(jd).trim()) {
    const file = `${safeName(COMPANY || '未知公司')}_${safeName(r.id)}.txt`;
    fs.writeFileSync(path.join(JD_DIR, file),
      `${r.标题 || ''}\n${[COMPANY, r.城市, j['职能'], j['届别']].filter(Boolean).join(' · ')}\n${url}\n${'-'.repeat(40)}\n${jd}\n`);
    jdPath = path.posix.join('materials', 'jd', file);
  } else {
    noJd++;
  }

  const incomplete = !j || !url || !jdPath || !String(r.依据 || '').trim();
  if (incomplete && !ALLOW_INCOMPLETE) {
    console.error(`跳过 ${r.id}：缺少岗位数据、链接、JD 或评分依据。需要保留不完整行时显式加 --allow-incomplete`);
    continue;
  }
  // 列表写“全职”，JD 却要求稳定实习出勤/投入时间，是招聘性质冲突，不应静默进入待投递队列。
  // 只匹配明确的投入承诺措辞，避免把“有实习经历优先”误判成冲突。
  const workNature = String((j && j['用工类型']) || '');
  const employmentConflict = /fulltime|全职/i.test(workNature) &&
    /(?:保证|保障|稳定)[^。\n]{0,24}(?:实习|出勤)|(?:实习|出勤)[^。\n]{0,16}(?:投入时间|出勤时间)/.test(String(jd || ''));
  const needsReview = incomplete || employmentConflict;
  const reviewReason = incomplete
    ? '待补齐岗位链接、JD 或评分依据'
    : (employmentConflict ? '列表标注全职，但 JD 要求实习投入/出勤时间，需人工确认岗位性质' : '');
  out.push([
    DATE, COMPANY, r.标题 || '', ROLE_FAMILY === true ? '' : ROLE_FAMILY, r.城市 || '',
    (j && j['招聘项目']) || '', r.id, SOURCE, url, jdPath, '',
    S.prioOf(rules, score), S.levelOf(rules, score), score,
    S.breakdownOf(rules, r),
    r.依据 || '（这个岗位没写打分依据——不要当成 0 分，是缺数据）',
    needsReview ? 'Needs user' : S.statusOf(rules, score),
    needsReview ? reviewReason : S.skipReasonOf(rules, score),
    employmentConflict ? '招聘性质冲突' : '',
    employmentConflict ? '打开官网人工确认全职/实习性质' : (score >= rules.applyCutoff ? '按 JD 定制简历' : ''), '',
    // 看板认 Yes / Unclear / No 三个值：届别没抓到就是 Unclear，会在卡片上挂"需人工复核"，不猜成 Yes
    j && j['届别'] && rules.hardFilters && rules.hardFilters.cohort
      ? (j['届别'] === rules.hardFilters.cohort ? 'Yes' : 'No')
      : 'Unclear',
    ''
  ].map(q).join(','));
}

// 覆盖前留个备份，别把上一版直接冲掉
if (fs.existsSync(OUT)) fs.copyFileSync(OUT, OUT + '.bak');
fs.writeFileSync(OUT, out.join('\n') + '\n');

const skippedIncomplete = rows.length - 1 - (out.length - 1);
console.log(`写入 ${show(OUT)}：${out.length - 1} 行（评分输入 ${rows.length} 行，跳过不完整 ${Math.max(0, skippedIncomplete)} 行）`);
if (fs.existsSync(OUT + '.bak')) console.log(`  旧版已备份 → ${path.basename(OUT)}.bak`);
console.log(`  join 不上岗位数据：${noJob} | 无链接：${noUrl} | 无 JD 原文：${noJd}`);
console.log(`  缺打分依据：${noBasis} | 分项加总对不上总分：${badSum}`);
if (noJob || noUrl || noJd || noBasis || badSum) {
  console.log('  ↑ 以上都不是 0 的话先查清楚，别直接拿去看板上做决定');
}
console.log(`  JD 原文落盘：${fs.readdirSync(JD_DIR).length} 个文件 → materials/jd/`);
console.log('\n下一步：node scripts/verify-csv.js ' + show(OUT));
