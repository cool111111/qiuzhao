/**
 * 打分规则的单一真相源。
 *
 * scores-to-csv.js 用它把分数翻译成看板的 match_level / priority / status，
 * verify-csv.js 用同一套规则反过来校验 CSV 自洽——两边不会各写一份阈值然后悄悄跑偏。
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_RULES = path.join(__dirname, 'scoring-rules.json');

function loadRules(file) {
  const p = file || DEFAULT_RULES;
  const r = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!Array.isArray(r.dimensions) || !r.dimensions.length) throw new Error(p + ' 缺少 dimensions');
  if (!Array.isArray(r.bands) || !r.bands.length) throw new Error(p + ' 缺少 bands');
  // bands 必须从高到低，否则 bandOf 会取错档
  r.bands = r.bands.slice().sort((a, b) => b.min - a.min);
  if (typeof r.applyCutoff !== 'number') throw new Error(p + ' 缺少 applyCutoff');
  return r;
}

function bandOf(rules, score) {
  const s = Number(score);
  if (!Number.isFinite(s)) return null;
  return rules.bands.find(b => s >= b.min) || rules.bands[rules.bands.length - 1];
}

const levelOf = (rules, s) => (bandOf(rules, s) || {}).level || '';
const prioOf = (rules, s) => (bandOf(rules, s) || {}).priority || '';
const statusOf = (rules, s) => (Number(s) >= rules.applyCutoff ? 'Pending' : 'Skipped');
const skipReasonOf = (rules, s) =>
  Number(s) >= rules.applyCutoff ? '' : `匹配度 ${s} 分，低于 ${rules.applyCutoff} 的投递线`;

/** 三维分 → "职责45/50 领域22/25 任职21/25" */
function breakdownOf(rules, row) {
  return rules.dimensions.map(d => `${d.key}${Number(row[d.key]) || 0}/${d.max}`).join(' ');
}

/** 反解 breakdown 字符串，校验用；解析不出来返回 null（不猜） */
function parseBreakdown(rules, str) {
  const out = {};
  for (const d of rules.dimensions) {
    const m = String(str || '').match(new RegExp(d.key + '(\\d+)\\/' + d.max));
    if (!m) return null;
    out[d.key] = Number(m[1]);
  }
  return out;
}

const maxScore = rules => rules.dimensions.reduce((s, d) => s + d.max, 0);

/** 各维度分之和；用来断言 breakdown 和 match_score 对得上 */
const sumOf = (rules, row) => rules.dimensions.reduce((s, d) => s + (Number(row[d.key]) || 0), 0);

module.exports = {
  DEFAULT_RULES, loadRules, bandOf, levelOf, prioOf, statusOf,
  skipReasonOf, breakdownOf, parseBreakdown, maxScore, sumOf,
};
