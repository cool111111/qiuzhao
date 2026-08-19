#!/usr/bin/env node
/**
 * 规则粗筛（第二层）：把硬门槛命中的岗位在 AI 看之前就砍掉。
 *
 * 硬门槛是一票否决，不参与打分、也不稀释分数——命中就是不投，不存在"其他方面很好所以拉回来"。
 * 门槛写在 scripts/scoring-rules.json 的 hardFilters 里，按你自己的情况改。
 *
 * 缺数据不算命中：届别没标注的岗位会保留并标记，交给 AI 看 JD 正文判断。宁可多评一个，不猜。
 *
 * 用法：
 *   node scripts/prefilter-jobs.js --jobs ./jobs-all.json --out ./jobs-kept.json
 *   node scripts/prefilter-jobs.js --jobs ./jobs-all.json --out ./jobs-kept.json --rules ./my-rules.json
 */
const fs = require('fs');
const path = require('path');
const { loadRules } = require('./scoring');

function arg(n, d) {
  const i = process.argv.indexOf('--' + n);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return (!v || v.startsWith('--')) ? true : v;
}

const JOBS = arg('jobs');
const OUT = arg('out');
const RULES_FILE = arg('rules');

if (!JOBS || JOBS === true || !OUT || OUT === true) {
  console.error('用法：--jobs <collect-jobs 的输出.json> --out <粗筛后.json> [--rules scripts/scoring-rules.json]');
  process.exit(1);
}

const rules = loadRules(RULES_FILE === true ? undefined : RULES_FILE);
const hf = rules.hardFilters || {};

const raw = JSON.parse(fs.readFileSync(path.resolve(JOBS), 'utf8'));
const jobs = Array.isArray(raw) ? raw : (raw['岗位'] || []);
if (!jobs.length) { console.error('没读到岗位数据：' + JOBS); process.exit(1); }

const kept = [], dropped = [];
let 届别未标注 = 0;

for (const j of jobs) {
  const reasons = [];

  // 届别：标注了且对不上 → 淘汰；没标注 → 保留并计数，不猜
  if (hf.cohort) {
    const c = String(j['届别'] || '').trim();
    if (!c) 届别未标注++;
    else if (c !== hf.cohort) reasons.push(`届别 ${c} ≠ ${hf.cohort}`);
  }

  // 城市：优先白名单（includeCities），没配才用黑名单（excludeCities）
  const loc = String(j['城市'] || j['工作地'] || j['地点'] || '');
  if (Array.isArray(hf.includeCities) && hf.includeCities.length) {
    const hit = hf.includeCities.filter(city => loc.includes(city));
    if (!hit.length) reasons.push(`城市 ${loc} 不含白名单 ${hf.includeCities.join('/')}`);
  } else if (Array.isArray(hf.excludeCities) && hf.excludeCities.length) {
    const hit = hf.excludeCities.filter(city => loc.includes(city));
    if (hit.length) reasons.push(`城市 ${loc} 命中排除项 ${hit.join('/')}`);
  }

  if (reasons.length) dropped.push({ 岗位ID: j['岗位ID'] || '', 标题: j[Object.keys(j)[0]] || '', 原因: reasons.join('；') });
  else kept.push(j);
}

fs.writeFileSync(OUT, JSON.stringify({
  来源: JOBS,
  规则: RULES_FILE && RULES_FILE !== true ? RULES_FILE : 'scripts/scoring-rules.json',
  硬门槛: hf,
  输入岗位数: jobs.length,
  保留: kept.length,
  淘汰: dropped.length,
  届别未标注保留数: 届别未标注,
  淘汰明细: dropped,
  岗位: kept,
}, null, 2));

console.log('=== 规则粗筛 ===');
console.log('硬门槛      :', JSON.stringify({ 届别: hf.cohort, 排除城市: hf.excludeCities }));
console.log(`输入 ${jobs.length} → 保留 ${kept.length}，淘汰 ${dropped.length}`);
if (届别未标注) console.log(`其中 ${届别未标注} 个岗位没标注届别，已保留，交给 AI 看 JD 判断`);
console.log('\n--- 淘汰原因分布 ---');
const tally = {};
for (const d of dropped) {
  const k = d.原因.split('；')[0].replace(/\s\S+$/, '').slice(0, 12);
  tally[k] = (tally[k] || 0) + 1;
}
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) console.log('  ' + k + ' → ' + v + ' 个');
console.log('\n保留的岗位 →', OUT, '（下一步交给 AI 逐个读 JD 打分）');
