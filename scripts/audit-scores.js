#!/usr/bin/env node
/**
 * 并行打分的盲测审计。这是三件套里最不能省的一步。
 *
 * 为什么：并行 worker 之间互相看不见，尺度会各自漂。实测某次 4 worker 并行打 205 个岗位，
 * 抽 10 个盲测重打，10/10 全部高估，平均 +15.6 分、最大 +32 分。
 * 没有这一步，你会拿到一份看起来精确、实际排序完全失效的榜单。
 *
 * 两个模式：
 *
 *   ① --sample   分层抽样，生成盲测输入。**输出里不含任何分数字段**——
 *                主 agent 只看 JD 重新打分，看不到 worker 给了多少，否则会被锚定，
 *                审计就退化成自证循环。
 *
 *   ② --compare  拿主 agent 重打的结果和原分对比，算偏差，给结论。
 *
 * 用法：
 *   node scripts/audit-scores.js --sample \
 *     --scores ./scores.jsonl --jobs ./jobs-all.json --out ./audit-sample.json [-n 10]
 *
 *   node scripts/audit-scores.js --compare \
 *     --scores ./scores.jsonl --rescored ./audit-rescored.json
 *
 * --compare 的判定（阈值可用 --tolerance 改）：
 *   平均绝对偏差 ≤ 3，且单岗绝对偏差 ≤ 8 → 通过，可以写进看板
 *   任一质量门槛超限，或同向偏差过大      → 整批重评，exit 1
 */
const fs = require('fs');
const path = require('path');
const { loadRules, levelOf } = require('./scoring');

function arg(n, d) {
  const i = process.argv.indexOf('--' + n);
  // 文档示例使用 -n；长参数仍是首选，短参数只对抽样数量开放。
  const short = n === 'n' ? process.argv.indexOf('-n') : -1;
  const at = i >= 0 ? i : short;
  if (at < 0) return d;
  const v = process.argv[at + 1];
  return (!v || v.startsWith('--')) ? true : v;
}
const has = n => process.argv.includes('--' + n);

const MODE_SAMPLE = has('sample');
const MODE_COMPARE = has('compare');
if (MODE_SAMPLE === MODE_COMPARE) {
  console.error('必须且只能选一个模式：--sample 或 --compare');
  console.error('  抽样：--sample --scores ./scores.jsonl --jobs ./jobs-all.json --out ./audit-sample.json [-n 10]');
  console.error('  对比：--compare --scores ./scores.jsonl --rescored ./audit-rescored.json');
  process.exit(1);
}

const rules = loadRules(arg('rules'));
const DIMS = rules.dimensions;

function readScores(p) {
  const abs = path.resolve(p);
  const txt = fs.readFileSync(abs, 'utf8').trim();
  if (!txt) { console.error(p + ' 是空的'); process.exit(1); }
  if (abs.endsWith('.jsonl')) return txt.split('\n').filter(Boolean).map(l => JSON.parse(l));
  const j = JSON.parse(txt);
  return Array.isArray(j) ? j : (j['岗位'] || j.items || j.scores || []);
}
const pick = (r, ...ns) => { for (const n of ns) if (r[n] !== undefined && r[n] !== '') return r[n]; return undefined; };
const idOf = r => String(pick(r, 'id', '岗位ID', 'ID') || '').trim();
const scoreOf = r => { const v = Number(pick(r, '分', '总分', '分数', 'match_score', 'score')); return Number.isFinite(v) ? v : null; };

/* ==================== 模式 ①：分层抽样 ==================== */
if (MODE_SAMPLE) {
  const SCORES = arg('scores'), JOBS = arg('jobs'), OUT = arg('out');
  const requestedN = Number(arg('n', 10)) || 10;
  if ([SCORES, JOBS, OUT].some(x => !x || x === true)) {
    console.error('用法：--sample --scores ./scores.jsonl --jobs ./jobs-all.json --out ./audit-sample.json [-n 10]');
    process.exit(1);
  }

  const scored = readScores(SCORES).filter(r => idOf(r) && scoreOf(r) !== null);
  if (!scored.length) { console.error('没读到有效打分'); process.exit(1); }
  const N = Math.min(Math.max(1, requestedN), scored.length);

  const raw = JSON.parse(fs.readFileSync(path.resolve(JOBS), 'utf8'));
  const jobs = Array.isArray(raw) ? raw : (raw['岗位'] || []);
  const byId = new Map(jobs.map(j => [String(j['岗位ID']), j]));

  // 分层：按分档抽，保证高中低都覆盖。只抽高分段会漏掉「标题陷阱」那类错得最狠的。
  const groups = new Map();
  for (const r of scored) {
    const lv = levelOf(rules, scoreOf(r)) || '未分档';
    if (!groups.has(lv)) groups.set(lv, []);
    groups.get(lv).push(r);
  }
  // 每档至少 1 个，剩余配额按比例 + 最大余数分配，保证目标数量不会因 round 丢失。
  const layers = [...groups.entries()].sort((a, b) => scoreOf(b[1][0]) - scoreOf(a[1][0]));
  const quota = new Map(layers.map(([lv]) => [lv, 0]));
  if (N >= layers.length) for (const [lv] of layers) quota.set(lv, 1);
  else for (const [lv] of layers.slice(0, N)) quota.set(lv, 1);
  let left = N - [...quota.values()].reduce((a, b) => a + b, 0);
  const total = scored.length;
  while (left > 0) {
    const candidates = layers.filter(([lv, arr]) => quota.get(lv) < arr.length);
    if (!candidates.length) break;
    candidates.sort((a, b) => {
      const da = (a[1].length / total) * N - quota.get(a[0]);
      const db = (b[1].length / total) * N - quota.get(b[0]);
      return db - da || b[1].length - a[1].length;
    });
    quota.set(candidates[0][0], quota.get(candidates[0][0]) + 1);
    left--;
  }

  const picked = [];
  const missingJd = [];
  for (const [lv, arr] of layers) {
    // 档内按分数排序后等距取，比随机更稳定：同时覆盖档内的上沿和下沿
    const sorted = arr.slice().sort((a, b) => scoreOf(b) - scoreOf(a));
    const k = Math.min(quota.get(lv), sorted.length);
    for (let i = 0; i < k; i++) {
      const r = sorted[Math.floor(i * (sorted.length - 1) / Math.max(1, k - 1))] || sorted[i];
      if (!picked.some(p => idOf(p) === idOf(r))) picked.push(r);
    }
  }

  const out = [];
  for (const r of picked.slice(0, N)) {
    const id = idOf(r);
    const j = byId.get(id);
    if (!j) { console.error(`岗位ID ${id} 在 ${path.basename(JOBS)} 里找不到，join 断了——先修 id 再审计`); process.exit(1); }
    const jd = String(j['JD'] || '');
    if (!jd.trim()) missingJd.push(id);
    // ⚠️ 关键：这里绝对不能带上任何分数字段
    out.push({ 岗位ID: id, 标题: j['标题'] || '', 城市: j['城市'] || '', 职能: j['职能'] || '', 链接: j['链接'] || '', JD: jd });
  }

  const leaked = out.filter(o => Object.keys(o).some(k => /分|score|level|priority|basis|gaps/i.test(k)));
  if (leaked.length) { console.error('内部错误：抽样输出里泄漏了分数字段，拒绝写出'); process.exit(1); }

  fs.writeFileSync(path.resolve(OUT), JSON.stringify(out, null, 1), 'utf8');

  console.log(`抽样 ${out.length} 个（目标 ${N}），分层覆盖：`);
  for (const [lv, arr] of layers) {
    const n = out.filter(o => { const s = scored.find(r => idOf(r) === o.岗位ID); return levelOf(rules, scoreOf(s)) === lv; }).length;
    console.log(`  ${lv.padEnd(6)} 池内 ${String(arr.length).padStart(4)} 个 → 抽 ${n}`);
  }
  if (missingJd.length) console.log(`⚠️  其中 ${missingJd.length} 个没有 JD 正文（${missingJd.join(', ')}）——这几个审计不了，考虑换样本`);
  console.log();
  console.log(`✅ 已写入 ${path.relative(process.cwd(), path.resolve(OUT))}（**不含分数**，可以直接给审计者看）`);
  console.log();
  console.log('下一步：主 agent 读这个文件里的 JD，按 RUBRIC.md 严格重打一遍，存成 audit-rescored.json（格式同 worker 输出），然后：');
  console.log(`  node scripts/audit-scores.js --compare --scores ${path.relative(process.cwd(), path.resolve(SCORES))} --rescored ./audit-rescored.json`);
  process.exit(0);
}

/* ==================== 模式 ②：偏差对比 ==================== */
const SCORES = arg('scores'), RESCORED = arg('rescored');
const TOL = Number(arg('tolerance', 3)) || 3;
if ([SCORES, RESCORED].some(x => !x || x === true)) {
  console.error('用法：--compare --scores ./scores.jsonl --rescored ./audit-rescored.json [--tolerance 3]');
  process.exit(1);
}

const orig = readScores(SCORES);
const re = readScores(RESCORED);
const om = new Map(orig.map(r => [idOf(r), r]));

const rows = [];
const notFound = [];
for (const a of re) {
  const id = idOf(a);
  const o = om.get(id);
  if (!o) { notFound.push(id); continue; }
  const os = scoreOf(o), as = scoreOf(a);
  if (os === null || as === null) { notFound.push(id + '(缺分)'); continue; }
  rows.push({ id, 标题: String(pick(a, '标题') || pick(o, '标题') || '').slice(0, 26), worker: os, 审计: as, 偏差: os - as });
}
if (notFound.length) console.log(`⚠️  ${notFound.length} 条在原打分里找不到：${notFound.slice(0, 8).join(', ')}`);
if (!rows.length) { console.error('没有可比对的样本'); process.exit(1); }

rows.sort((a, b) => b.偏差 - a.偏差);
console.log('岗位ID'.padEnd(12) + 'worker'.padStart(6) + '审计'.padStart(6) + '偏差'.padStart(7) + '  标题');
for (const r of rows) {
  console.log(String(r.id).padEnd(12) + String(r.worker).padStart(6) + String(r.审计).padStart(6) +
    String(r.偏差 > 0 ? '+' + r.偏差 : r.偏差).padStart(7) + '  ' + r.标题);
}

const d = rows.map(r => r.偏差);
const avg = d.reduce((a, b) => a + b, 0) / d.length;
const absAvg = d.reduce((a, b) => a + Math.abs(b), 0) / d.length;
const maxAbs = Math.max(...d.map(x => Math.abs(x)));
const over = d.filter(x => x > 0).length, under = d.filter(x => x < 0).length;
const sameDir = Math.max(over, under) / d.length;

console.log();
console.log(`样本 ${d.length} 个 | 平均偏差 ${avg > 0 ? '+' : ''}${avg.toFixed(1)} | 平均绝对偏差 ${absAvg.toFixed(1)} | 最大 ${Math.max(...d) > 0 ? '+' : ''}${Math.max(...d)} | 最小 ${Math.min(...d)}`);
console.log(`方向：高估 ${over} / 低估 ${under} / 一致 ${d.length - over - under}   同向占比 ${(sameDir * 100).toFixed(0)}%`);

// 分维度看是哪一维在飘，比只看总分更能指导怎么修锚点
const dimDiff = DIMS.map(dm => {
  const ds = [];
  for (const a of re) {
    const o = om.get(idOf(a)); if (!o) continue;
    const ov = Number(pick(o, dm.key, dm.key + '得分')), av = Number(pick(a, dm.key, dm.key + '得分'));
    if (Number.isFinite(ov) && Number.isFinite(av)) ds.push(ov - av);
  }
  return { key: dm.key, avg: ds.length ? ds.reduce((x, y) => x + y, 0) / ds.length : null, n: ds.length };
}).filter(x => x.avg !== null);
if (dimDiff.length) {
  console.log('分维度平均偏差：' + dimDiff.map(x => `${x.key} ${x.avg > 0 ? '+' : ''}${x.avg.toFixed(1)}`).join(' | '));
  const worst = dimDiff.reduce((a, b) => (Math.abs(b.avg) > Math.abs(a.avg) ? b : a));
  if (Math.abs(worst.avg) >= 2) console.log(`   → 「${worst.key}」这一维飘得最多，修锚点时重点补这一维的判定条件。`);
}

console.log();
const sysBias = Math.abs(avg) > TOL;
const oneSided = sameDir >= 0.8 && d.length >= 5 && Math.abs(avg) > 1;
const accuracyFail = absAvg > TOL || maxAbs > 8;

if (accuracyFail || Math.abs(avg) > 8 || (oneSided && Math.abs(avg) > TOL)) {
  console.error(`❌ 审计未通过（平均偏差 ${avg.toFixed(1)}，平均绝对偏差 ${absAvg.toFixed(1)}，单岗最大绝对偏差 ${maxAbs.toFixed(1)}）。这批分数不可用于排序。`);
  if (accuracyFail) console.error(`   准确性门槛：平均绝对偏差 ≤ ${TOL}，且单岗绝对偏差 ≤ 8。正负误差不能互相抵消。`);
  console.error('   要做的事：把这批审计结果作为新锚点写回 RUBRIC.md（连同「为什么是这个分」和「短板」），');
  console.error('   在锚点里明确写出「本轮锚点最高分只有 N」，然后整批重评。');
  process.exit(1);
}
if (sysBias || oneSided) {
  console.log(`⚠️  存在系统性偏差（平均 ${avg.toFixed(1)} 分，同向 ${(sameDir * 100).toFixed(0)}%），超过容差 ${TOL}。`);
  console.log('   排序的相对关系可能还能用，但绝对分数偏了。建议把审计结果补进 RUBRIC.md 的锚点后重评。');
  process.exit(0);
}
console.log(`✅ 通过：平均绝对偏差 ${absAvg.toFixed(1)} ≤ ${TOL}，单岗最大绝对偏差 ${maxAbs.toFixed(1)} ≤ 8，尺度一致，可以写进看板。`);
