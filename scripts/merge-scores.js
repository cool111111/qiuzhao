#!/usr/bin/env node
/**
 * 合并多个并行 worker 的打分结果，并做尺度一致性体检。
 *
 * 为什么需要体检：多个 worker 互相看不见，尺度会各自漂。实测某次 4 worker 并行打 205 个岗位，
 * 分数全挤在 88–93 这个 6 分带里，盲测审计发现平均高估 15.6 分——而排序正是并行打分的唯一目的，
 * 分数一挤成一坨，排序就是假的。这个脚本负责在写进看板之前把这种情况喊出来。
 *
 * 它做两件事：
 *   1. 合并 → scores.jsonl（scores-to-csv.js 直接吃的格式）
 *   2. 体检 → 结构性错误直接 exit 1；尺度可疑只警告，因为那需要人看盲测审计才能定论
 *
 * 用法：
 *   node scripts/merge-scores.js --in scoring-batches/scored-*.json --out ./scores.jsonl
 *   node scripts/merge-scores.js --in scoring-batches/ --out ./scores.jsonl
 *   node scripts/merge-scores.js --in a.json b.json --out ./scores.jsonl --jobs ./jobs-all.json
 *
 * 参数：
 *   --in     必需。多个 JSON/JSONL 文件，或一个目录（自动扫 *.json / *.jsonl）
 *   --out    必需。输出 scores.jsonl
 *   --jobs   可选。collect-jobs 的输出，给了就顺手检查 id 能不能 join 上
 *   --rules  可选。默认 scripts/scoring-rules.json
 *   --strict 可选。把尺度警告也当成失败（exit 1）
 */
const fs = require('fs');
const path = require('path');
const { loadRules, maxScore, levelOf, prioOf } = require('./scoring');

function argAll(n) {
  const i = process.argv.indexOf('--' + n);
  if (i < 0) return [];
  const out = [];
  for (let k = i + 1; k < process.argv.length; k++) {
    if (process.argv[k].startsWith('--')) break;
    out.push(process.argv[k]);
  }
  return out;
}
const arg = (n, d) => (argAll(n)[0] !== undefined ? argAll(n)[0] : d);
const has = n => process.argv.includes('--' + n);

const IN = argAll('in');
const OUT = arg('out');
const JOBS = arg('jobs');
const STRICT = has('strict');

if (!IN.length || !OUT) {
  console.error('用法：--in <各 worker 的结果.json...|目录> --out ./scores.jsonl [--jobs ./jobs-all.json] [--strict]');
  process.exit(1);
}

const rules = loadRules(arg('rules'));
const DIMS = rules.dimensions;              // [{key:'职责',max:50}, ...]
const FULL = maxScore(rules);

/* ---------- 1. 收集输入文件 ---------- */
const files = [];
for (const p of IN) {
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) { console.error('文件不存在：' + p); process.exit(1); }
  if (fs.statSync(abs).isDirectory()) {
    // 目录里往往混着岗位池、审计样本、标尺、合并产物 —— 只有 worker 的打分结果该被吃进来。
    // 宁可少扫一个让用户显式点名，也不要把 jobs-all.json 当成打分结果、报出一堆「没有总分」。
    const SKIP = /^(anchor|audit|rubric|jobs|recon|scores|tier|prefiltered)/i;
    const picked = [];
    const skipped = [];
    for (const f of fs.readdirSync(abs).sort()) {
      if (!/\.(json|jsonl)$/i.test(f)) continue;
      (SKIP.test(f) ? skipped : picked).push(f);
    }
    if (skipped.length) console.error(`（${path.basename(abs)}/ 里跳过了 ${skipped.length} 个非打分结果：${skipped.join(', ')}。要评它们请显式写文件名。）`);
    for (const f of picked) files.push(path.join(abs, f));
  } else files.push(abs);
}
if (!files.length) { console.error('--in 没找到任何 .json / .jsonl'); process.exit(1); }

/* ---------- 2. 读取，按来源文件分组（分组是关键：能定位到是哪个 worker 飘了）---------- */
const batches = [];  // { name, rows:[] }
const inputRepairs = [];
for (const f of files) {
  const txt = fs.readFileSync(f, 'utf8').trim();
  if (!txt) continue;
  let rows;
  if (f.endsWith('.jsonl')) {
    rows = txt.split('\n').filter(Boolean).map((l, i) => {
      try { return JSON.parse(l); } catch (originalError) {
        // 模型偶尔会留下不改变语义的机械错误：数值字段名后的冒号或闭合引号错位，
        // 或完整对象的闭合 } 后多出 Unicode replacement char。只修这些白名单形式；
        // 修完仍不能严格 JSON.parse 就继续按致命错误处理。
        let fixed = l.trim();
        const lastBrace = fixed.lastIndexOf('}');
        if (lastBrace >= 0 && /^[\s\uFFFD]*$/.test(fixed.slice(lastBrace + 1))) {
          fixed = fixed.slice(0, lastBrace + 1);
        }
        fixed = fixed.replace(/"(分|职责|领域|任职)"\s*(-?\d+(?:\.\d+)?)(?=\s*[,}])/g, '"$1":$2');
        fixed = fixed.replace(/"(分|职责|领域|任职)(-?\d+(?:\.\d+)?)(?=\s*[,}])/g, '"$1":$2');
        fixed = fixed.replace(/"(分|职责|领域|任职):(-?\d+(?:\.\d+)?)(?=\s*[,}])/g, '"$1":$2');
        if (fixed !== l.trim()) {
          try {
            const repaired = JSON.parse(fixed);
            inputRepairs.push(`${path.basename(f)} 第 ${i + 1} 行：已保守修复数值字段标点/结尾替换字符；数值和文本未改`);
            return repaired;
          } catch (_) { /* fall through to the original hard failure */ }
        }
        console.error(`${path.basename(f)} 第 ${i + 1} 行不是合法 JSON：${originalError.message}`);
        process.exit(1);
      }
    });
  } else {
    let j;
    try { j = JSON.parse(txt); } catch (e) { console.error(path.basename(f) + ' 不是合法 JSON：' + e.message); process.exit(1); }
    rows = Array.isArray(j) ? j : (j['岗位'] || j.items || j.scores || []);
    if (!Array.isArray(rows)) { console.error(path.basename(f) + ' 里找不到数组'); process.exit(1); }
  }
  if (rows.length) batches.push({ name: path.basename(f), rows });
}
if (!batches.length) { console.error('所有输入文件都是空的'); process.exit(1); }

/* ---------- 3. 字段归一：worker 可能写「职责得分」也可能写「职责」---------- */
const pick = (r, ...names) => { for (const n of names) if (r[n] !== undefined && r[n] !== '') return r[n]; return undefined; };
const dimOf = (r, key) => Number(pick(r, key + '得分', key, key + '分')) || 0;

const fatal = [];
const warn = [...inputRepairs];
const merged = [];
const seen = new Map();   // 岗位ID -> 首次出现的批次名

for (const b of batches) {
  for (const r of b.rows) {
    const id = String(pick(r, '岗位ID', 'id', 'ID') || '').trim();
    const title = String(pick(r, '标题', 'title') || '').trim();
    if (!id) { fatal.push(`${b.name}：有一条缺岗位ID（标题「${title || '空'}」）`); continue; }

    if (seen.has(id)) {
      // 同一个岗位被两个 worker 都评了 —— 说明分批时切错了，必须人工看
      fatal.push(`岗位ID 重复：${id} 同时出现在 ${seen.get(id)} 和 ${b.name}（分批重叠，两份分数不知道该信哪个）`);
      continue;
    }
    seen.set(id, b.name);

    const parts = {};
    for (const d of DIMS) parts[d.key] = dimOf(r, d.key);
    const sum = DIMS.reduce((s, d) => s + parts[d.key], 0);
    // 兼容模型偶尔把中文总分写成「分数」；其余字段仍按严格维度校验。
    const total = Number(pick(r, '总分', '分', '分数', 'match_score', 'score'));

    if (!Number.isFinite(total)) { fatal.push(`${id}：没有总分`); continue; }
    if (sum !== total) {
      fatal.push(`${id}：三维加总 ${sum} ≠ 总分 ${total}（${DIMS.map(d => d.key + parts[d.key]).join(' ')}）`);
      continue;
    }
    for (const d of DIMS) {
      if (parts[d.key] > d.max) { fatal.push(`${id}：${d.key} ${parts[d.key]} 超过满分 ${d.max}`); }
      if (parts[d.key] < 0) { fatal.push(`${id}：${d.key} 是负数`); }
    }
    if (total > FULL) fatal.push(`${id}：总分 ${total} 超过满分 ${FULL}`);

    const basis = String(pick(r, 'match_basis', '依据') || '').trim();
    if (!basis) fatal.push(`${id}：match_basis 空着——这个分没有可追溯性，不许进看板`);
    else if (basis.length < 30) warn.push(`${id}：match_basis 只有 ${basis.length} 字，大概率没指回 JD 原文具体某条`);

    merged.push({
      _批次: b.name,
      id,
      标题: title,
      城市: String(pick(r, '城市', 'city') || ''),
      分: total,
      ...Object.fromEntries(DIMS.map(d => [d.key, parts[d.key]])),
      依据: basis,
      gaps: String(pick(r, 'gaps', '缺口') || ''),
      推荐方向: String(pick(r, '推荐方向') || ''),
      真实职能: String(pick(r, '真实职能') || ''),
      任职维度反推依据: String(pick(r, '任职维度反推依据') || ''),
    });
  }
}

/* ---------- 4. 尺度体检 ---------- */
// 一条都没通过时，分布统计毫无意义（会打出「最低 undefined」）。直接报错走人。
if (!merged.length) {
  console.error(`读入 ${batches.reduce((s, b) => s + b.rows.length, 0)} 条，通过校验 0 条。\n`);
  console.error(`❌ 结构性错误 ${fatal.length} 条，不产出文件：`);
  for (const f of fatal.slice(0, 10)) console.error('   - ' + f);
  if (fatal.length > 10) console.error(`   …… 还有 ${fatal.length - 10} 条，同类问题先修一个再重跑。`);
  console.error('\n输入文件很可能不是 worker 的打分结果（比如指到了岗位池 jobs-*.json）。');
  process.exit(1);
}

const scores = merged.map(m => m.分).sort((a, b) => a - b);
const q = p => scores.length ? scores[Math.min(scores.length - 1, Math.floor(p * (scores.length - 1)))] : 0;
const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const GLOBAL_MEAN = mean(scores);

const p10 = q(0.10), p90 = q(0.90);
const spread = p90 - p10;

// 体检 A：分数带宽。挤成一坨 = 没在区分 = 排序失效
const SPREAD_MIN = 12;
if (scores.length >= 20 && spread < SPREAD_MIN) {
  warn.push(`【尺度可疑】P10–P90 只有 ${spread} 分（${p10}–${p90}），低于 ${SPREAD_MIN}。` +
    `分数挤成一坨说明没在区分岗位，排序会失效——先做盲测审计：node scripts/audit-scores.js --sample`);
}

// 体检 B：批次间均值差。能直接指名道姓是哪个 worker 尺度飘了
const BATCH_GAP_MAX = 5;
const batchStats = batches.map(b => {
  const s = merged.filter(m => m._批次 === b.name).map(m => m.分);
  return { name: b.name, n: s.length, mean: mean(s) };
}).filter(x => x.n);
if (batchStats.length >= 2) {
  const hi = batchStats.reduce((a, b) => (b.mean > a.mean ? b : a));
  const lo = batchStats.reduce((a, b) => (b.mean < a.mean ? b : a));
  const gap = hi.mean - lo.mean;
  if (gap > BATCH_GAP_MAX) {
    warn.push(`【尺度可疑】批次均值差 ${gap.toFixed(1)} 分：${hi.name} 均值 ${hi.mean.toFixed(1)}，` +
      `${lo.name} 均值 ${lo.mean.toFixed(1)}。同一批岗位随机分给不同 worker，均值不该差这么多——` +
      `偏高那个批次要重点抽查。`);
  }
}

// 体检 C：高分比例。校招不可能三成岗位都是强匹配
const topBand = rules.bands[0];
const topN = scores.filter(s => s >= topBand.min).length;
const topPct = scores.length ? topN / scores.length : 0;
if (scores.length >= 20 && topPct > 0.25) {
  warn.push(`【尺度可疑】${topN}/${scores.length}（${(topPct * 100).toFixed(0)}%）达到「${topBand.level}」（≥${topBand.min}分）。` +
    `这个比例过高，通常意味着整体偏松。`);
}

// 体检 D：满分/顶格扎堆
const maxed = DIMS.map(d => ({ key: d.key, n: merged.filter(m => m[d.key] === d.max).length }))
  .filter(x => x.n > merged.length * 0.15 && merged.length >= 20);
for (const x of maxed) warn.push(`【尺度可疑】${x.n}/${merged.length} 个岗位的「${x.key}」给了满分 ${DIMS.find(d => d.key === x.key).max}，满分不该这么常见。`);

// 体检 E：join 检查
let joinMiss = 0;
if (JOBS) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(JOBS), 'utf8'));
  const jobs = Array.isArray(raw) ? raw : (raw['岗位'] || []);
  const ids = new Set(jobs.map(j => String(j['岗位ID'])));
  const missing = merged.filter(m => !ids.has(m.id));
  joinMiss = missing.length;
  if (joinMiss) fatal.push(`有 ${joinMiss} 条的岗位ID 在 ${path.basename(JOBS)} 里找不到，join 会全断。前几个：` +
    missing.slice(0, 5).map(m => m.id).join(', '));
  const unscored = jobs.filter(j => !seen.has(String(j['岗位ID']))).length;
  if (unscored) warn.push(`还有 ${unscored} 个岗位没被任何 worker 评到（漏批次了？）。`);
}

/* ---------- 5. 报告 ---------- */
console.log('输入批次：');
for (const b of batchStats) console.log(`  ${b.name.padEnd(28)} ${String(b.n).padStart(4)} 个   均值 ${b.mean.toFixed(1)}`);
const readIn = batches.reduce((s, b) => s + b.rows.length, 0);
console.log(`读入 ${readIn} 条，通过校验 ${merged.length} 条` +
  (readIn !== merged.length ? `，${readIn - merged.length} 条被判致命错误（见下）` : ''));
console.log();
console.log(`分数分布：最低 ${scores[0]} | P10 ${p10} | 中位 ${q(0.5)} | P90 ${p90} | 最高 ${scores[scores.length - 1]} | 均值 ${GLOBAL_MEAN.toFixed(1)}`);
const dist = rules.bands.map(b => {
  const n = merged.filter(m => levelOf(rules, m.分) === b.level && prioOf(rules, m.分) === b.priority).length;
  return `${b.level}/${b.priority} ${n}`;
}).join(' | ');
console.log('分档：' + dist);
console.log();

if (warn.length) {
  console.log('⚠️  警告 ' + warn.length + ' 条：');
  for (const w of warn) console.log('   - ' + w);
  console.log();
}
if (fatal.length) {
  console.error('❌ 结构性错误 ' + fatal.length + ' 条，不产出文件：');
  for (const f of fatal.slice(0, 40)) console.error('   - ' + f);
  if (fatal.length > 40) console.error(`   …还有 ${fatal.length - 40} 条`);
  process.exit(1);
}

fs.writeFileSync(path.resolve(OUT), merged.map(m => {
  const { _批次, ...rest } = m;
  return JSON.stringify(rest);
}).join('\n') + '\n', 'utf8');

console.log(`✅ 已写入 ${path.relative(process.cwd(), path.resolve(OUT))}（${merged.length} 行）`);

if (warn.length) {
  console.log();
  console.log('下一步：警告不阻塞，但尺度类警告必须先做盲测审计再写进看板——');
  console.log(`  node scripts/audit-scores.js --sample --scores ${path.relative(process.cwd(), path.resolve(OUT))} --jobs <jobs-all.json> --out ./audit-sample.json`);
  if (STRICT) { console.error('（--strict：把警告当失败）'); process.exit(1); }
}
