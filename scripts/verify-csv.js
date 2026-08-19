#!/usr/bin/env node
/**
 * 校验 job_pool.csv 能不能被看板正确读出来。
 *
 * 关键点：不自己写一份 CSV 解析器，而是**把 dashboard.html 里那份 parseCSV 抠出来直接用**。
 * 校验用的解析器必须和被测系统是同一个，否则「我这边解析得挺好」毫无意义
 * （awk -F',' 会把带引号的逗号字段切碎，看着还挺像那么回事）。
 *
 * 断言的阈值全部来自 scripts/scoring-rules.json，和 scores-to-csv.js 同一个真相源。
 *
 * 用法：
 *   node scripts/verify-csv.js dashboard/job_pool.csv
 *   node scripts/verify-csv.js dashboard/job_pool.csv --id-prefix A
 *
 * 有任何一条断言不过，退出码为 1。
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

// dashboard.html 是 skill 源码，从 skill 目录取；被校验的 CSV 在用户的工作目录里。
const SKILL_DIR = path.resolve(__dirname, '..');
const WORK_DIR = path.resolve(process.env.QIUZHAO_HOME || process.cwd());
const CSV = process.argv[2];
const DASH = path.resolve(arg('dashboard', path.join(SKILL_DIR, 'dashboard', 'dashboard.html')));
const ID_PREFIX = arg('id-prefix');
const RULES_FILE = arg('rules');

if (!CSV || CSV.startsWith('--')) {
  console.error('用法：node scripts/verify-csv.js <csv 路径> [--id-prefix A] [--dashboard dashboard/dashboard.html]');
  process.exit(1);
}

const rules = S.loadRules(RULES_FILE === true ? undefined : RULES_FILE);

// ── 从看板里抠出它自己的 parseCSV ──
const html = fs.readFileSync(DASH, 'utf8');
const at = html.indexOf('function parseCSV(text)');
if (at < 0) { console.error('在 ' + DASH + ' 里找不到 parseCSV——看板改过了，这个校验脚本要跟着改'); process.exit(1); }
const src = html.slice(at);
const body = src.slice(0, src.indexOf('\n  }\n') + 4);
const parseCSV = new Function(body + '; return parseCSV;')();

const rows = parseCSV(fs.readFileSync(path.resolve(CSV), 'utf8'));
const tally = k => rows.reduce((m, r) => (m[r[k] || '(空)'] = (m[r[k] || '(空)'] || 0) + 1, m), {});

const HEAD_COUNT = 23;
const KNOWN_STATUS = ['Submitted', 'Offer', 'Rejected', 'Pending', 'Needs user'];
const LEVELS = [...new Set(rules.bands.map(b => b.level))];

const _abs = path.resolve(CSV);
console.log('校验文件：' + (_abs.startsWith(WORK_DIR + path.sep) ? path.relative(WORK_DIR, _abs) : _abs));
console.log('解析器  ：dashboard.html 里的 parseCSV（和看板同一份）');
console.log('总行数（不含表头）：' + rows.length);
if (!rows.length) { console.log('空表，没什么可校验的'); process.exit(0); }

const fails = [];
const check = (name, ok, detail) => {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail ? '：' + detail : ''));
  if (!ok) fails.push(name);
};

const badCols = rows.filter(r => Object.keys(r).length !== HEAD_COUNT);
const badId = rows.filter(r => !r.job_id || (ID_PREFIX && ID_PREFIX !== true && !r.job_id.startsWith(ID_PREFIX)));

console.log('\n--- 结构 ---');
check(`每行 ${HEAD_COUNT} 列`, badCols.length === 0, badCols.length + ' 行异常');
check('job_id 都在' + (ID_PREFIX && ID_PREFIX !== true ? `（前缀 ${ID_PREFIX}）` : ''), badId.length === 0, badId.length + ' 行异常');
check('job_id 唯一', new Set(rows.map(r => r.job_id)).size === rows.length);

console.log('\n--- 分布 ---');
for (const k of ['match_level', 'status', 'priority', 'cohort_match_status']) {
  console.log('  ' + k + ' → ' + JSON.stringify(tally(k)));
}

console.log('\n--- 看板契约 ---');
check('match_level 全在分档表里 ' + JSON.stringify(LEVELS),
  rows.every(r => LEVELS.includes(r.match_level)));
check('renderPending 会取到（Pending/Needs user）', true,
  rows.filter(r => r.status === 'Pending' || r.status === 'Needs user').length + ' 行');
check('落进「已跳过/待复核」的行数', true,
  rows.filter(r => !KNOWN_STATUS.includes(r.status)).length + ' 行');
check('cohort_match_status 只用 Yes/Unclear/No',
  rows.every(r => ['Yes', 'Unclear', 'No'].includes(r.cohort_match_status)));
check('isCycleOpen(Yes) 命中', true,
  rows.filter(r => r.cohort_match_status === 'Yes').length + '/' + rows.length);

console.log('\n--- 分数自洽（阈值来自 scoring-rules.json）---');
const sc = r => Number(r.match_score);
check('match_level 与 match_score 一致', rows.every(r => r.match_level === S.levelOf(rules, sc(r))));
check('priority 与 match_score 一致', rows.every(r => r.priority === S.prioOf(rules, sc(r))));
check('status 与 match_score 一致；Needs user 必须有待复核原因', rows.every(r =>
  r.status === S.statusOf(rules, sc(r)) ||
  (r.status === 'Needs user' && String(r.skip_reason || r.blocker || '').trim().length > 0)
));
check(`match_breakdown 各维加总 == match_score（满分 ${S.maxScore(rules)}）`, rows.every(r => {
  const b = S.parseBreakdown(rules, r.match_breakdown);
  return b && Object.values(b).reduce((a, v) => a + v, 0) === sc(r);
}));
check('match_score 在 0..' + S.maxScore(rules) + ' 之间',
  rows.every(r => Number.isFinite(sc(r)) && sc(r) >= 0 && sc(r) <= S.maxScore(rules)));

console.log('\n--- 可追溯性（这条不能松）---');
check('match_basis 非空', rows.every(r => String(r.match_basis || '').trim().length > 0));

console.log('\n--- 链接与 JD（只看有没有，不判断内容对不对）---');
console.log('  有 job_url：' + rows.filter(r => r.job_url).length + '/' + rows.length);
console.log('  有 jd_path：' + rows.filter(r => r.jd_path).length + '/' + rows.length +
  '（没有 jd_path 的岗位在看板上不会出现「按 JD 定制简历」按钮）');

console.log('\n' + (fails.length ? '✗ 不通过：' + fails.join('、') : '✓ 全部通过'));
process.exit(fails.length ? 1 : 0);
