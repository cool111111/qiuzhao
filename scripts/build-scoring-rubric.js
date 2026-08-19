#!/usr/bin/env node
/**
 * 用候选人事实 + 8–10 个已评分锚点，确定性生成并行评分 RUBRIC.md。
 *
 * 模型只负责判断锚点分数和依据，不负责重复撰写几百行规则。这样既保留
 * 真实模型判断，又避免标尺生成慢、输出字段漂移（例如把 gaps 写成数组）。
 *
 * 用法：
 *   node scripts/build-scoring-rubric.js \
 *     --profile candidate_profile.json --experience experience_bank.md \
 *     --jobs scoring-batches/anchor-jobs.json \
 *     --scores scoring-batches/anchor-scores.jsonl \
 *     --out scoring-batches/RUBRIC.md
 */
const fs = require('fs');
const path = require('path');
const S = require('./scoring');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0 || !process.argv[i + 1] || process.argv[i + 1].startsWith('--')) return '';
  return process.argv[i + 1];
}

const PROFILE = arg('profile');
const EXPERIENCE = arg('experience');
const JOBS = arg('jobs');
const SCORES = arg('scores');
const OUT = arg('out');
const rules = S.loadRules(arg('rules') || undefined);

if (!PROFILE || !EXPERIENCE || !JOBS || !SCORES || !OUT) {
  console.error('用法：--profile <candidate_profile.json> --experience <experience_bank.md> --jobs <anchor-jobs.json> --scores <anchor-scores.jsonl> --out <RUBRIC.md>');
  process.exit(1);
}

const readJSON = file => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
const profileRaw = readJSON(PROFILE);
const jobsRaw = readJSON(JOBS);
const jobs = Array.isArray(jobsRaw) ? jobsRaw : (jobsRaw.岗位 || jobsRaw.jobs || []);
if (jobs.length < 8 || jobs.length > 10) {
  console.error(`锚点岗位必须是 8–10 个，实际 ${jobs.length}`);
  process.exit(1);
}

const redactProfile = value => {
  if (Array.isArray(value)) return value.map(redactProfile);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/姓名|手机|电话|邮箱|身份证|证件|住址|详细地址|联系方式/i.test(k)) continue;
    out[k] = redactProfile(v);
  }
  return out;
};
const sanitizeText = text => String(text)
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[邮箱已移除]')
  .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号已移除]')
  .replace(/(?<!\d)\d{17}[0-9Xx](?!\d)/g, '[证件号已移除]');

const profile = JSON.stringify(redactProfile(profileRaw), null, 2);
const experience = sanitizeText(fs.readFileSync(path.resolve(EXPERIENCE), 'utf8').trim());
const lines = fs.readFileSync(path.resolve(SCORES), 'utf8').trim().split('\n').filter(Boolean);
const scores = lines.map((line, i) => {
  try { return JSON.parse(line); }
  catch (e) { console.error(`锚点分数第 ${i + 1} 行不是合法 JSON：${e.message}`); process.exit(1); }
});

const pick = (r, ...keys) => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== '') return r[k];
  return undefined;
};
const byJob = new Map(jobs.map(j => [String(j.岗位ID || j.id || ''), j]));
const seen = new Set();
const anchors = [];
const fatal = [];

for (const r of scores) {
  const id = String(pick(r, 'id', '岗位ID', 'ID') || '').trim();
  const job = byJob.get(id);
  if (!id || !job) { fatal.push(`${id || '空ID'}：不在锚点岗位池里`); continue; }
  if (seen.has(id)) { fatal.push(`${id}：锚点分数重复`); continue; }
  seen.add(id);
  const dims = Object.fromEntries(rules.dimensions.map(d => [d.key, Number(pick(r, d.key, d.key + '得分', d.key + '分'))]));
  const total = Number(pick(r, '分', '总分', '分数', 'score'));
  const sum = rules.dimensions.reduce((n, d) => n + dims[d.key], 0);
  const basis = String(pick(r, '依据', 'match_basis') || '').trim();
  const rawGaps = pick(r, 'gaps', '缺口');
  const gaps = Array.isArray(rawGaps) ? rawGaps.join('；') : String(rawGaps || '').trim();
  if (!Number.isInteger(total)) fatal.push(`${id}：总分必须是整数`);
  if (sum !== total) fatal.push(`${id}：三维加总 ${sum} ≠ 总分 ${total}`);
  for (const d of rules.dimensions) {
    if (!Number.isInteger(dims[d.key]) || dims[d.key] < 0 || dims[d.key] > d.max) fatal.push(`${id}：${d.key}=${dims[d.key]} 越界或不是整数`);
  }
  if (basis.length < 30) fatal.push(`${id}：依据少于 30 字，无法作为锚点`);
  if (!gaps) fatal.push(`${id}：gaps 为空`);
  anchors.push({ id, job, dims, total, basis, gaps });
}
for (const id of byJob.keys()) if (!seen.has(id)) fatal.push(`${id}：没有锚点评分`);
if (fatal.length) {
  console.error('锚点校验失败，不生成 RUBRIC.md：');
  for (const x of fatal) console.error('  - ' + x);
  process.exit(1);
}

const totals = anchors.map(a => a.total);
const warnings = [];
if (Math.max(...totals) - Math.min(...totals) < 20) warnings.push('锚点最高与最低相差不足 20 分，尺度可能锚不住。');
if (totals.filter(x => x < 70).length < 2) warnings.push('70 分以下锚点不足 2 个。');
if (!totals.some(x => x >= 75)) warnings.push('没有 75 分以上锚点。');

const dimsText = rules.dimensions.map(d => `${d.key}${d.max}`).join('、');
const bandsText = rules.bands.map(b => `≥${b.min} ${b.level}/${b.priority}`).join('；');
const anchorText = anchors.map((a, i) => {
  const split = rules.dimensions.map(d => `${d.key}${a.dims[d.key]}/${d.max}`).join(' + ');
  return `### ${i + 1}. 【${a.total} = ${split}】${a.job.标题}（${a.id}）\n\n` +
    `- 城市：${a.job.城市 || ''}\n` +
    `- 依据：${a.basis}\n` +
    `- 短板：${a.gaps}`;
}).join('\n\n');

const rubric = `# 匹配度评分标尺（并行评分专用）

> 本文件由候选人事实和模型严格评分的锚点确定性生成。并行 worker 必须读取全文。
> **如果同类岗位算得明显高于锚点，那是评分有误，不是岗位天然更好。**

## 候选人事实（唯一事实来源，不得增补或推断）

### 基本档案（已移除姓名和联系方式）

\`\`\`json
${profile}
\`\`\`

### 经历与明确边界

${experience}

## 统一尺度

- 总分 100：${dimsText}；三维整数之和必须等于总分。
- 职责 45+：至少三条核心职责与同一段量化经历逐字级同构；40–44：1–2 条核心职责直接同构；35–39：多条可迁移但缺直接结果；28–34：只有单点对应；<28：主线错位。
- 领域 20–25：直接重合；15–19：相邻且有明确缺口；10–14：只有边缘交集；<10：领域错位。
- 任职通常不超过 18/25；给到 19+ 必须逐条解释候选人的明确短板为何不构成门槛。JD 没有任职段时从职责反推。
- 分档：${bandsText}。
- 标题不可信，以 JD 正文为准；国际化、支付、电商交易、广告、算法、云架构等零经验死限必须同时反映在领域与任职分。
- \`依据\` 必须引用 JD 的具体职责序号/关键动作，并同时写匹配证据和扣分边界。

## 固定锚点（${anchors.length} 个）

${anchorText}

## 反高估检查

1. 不得把 LLM 应用评测外推为模型训练、微调、Agent 平台或算法研发。
2. 不得把 SQL 宽表/看板外推为大规模数仓治理或数据平台架构。
3. 不得把小样本激活实验外推为商业化、补贴、投放或交易增长。
4. 职责 ≥40 必须点出直接同构职责和量化结果；任职 >18 必须解释全部硬短板。
5. 同标题但技术门槛不同的岗位必须拉开；整批不得挤在一个 10 分带里。

## 严格输出格式

只输出 JSONL，一岗一行，不要代码围栏、数组或解释。每个对象字段严格为：

\`{"id":"岗位ID原样","标题":"原样","城市":"原样","分":0,"职责":0,"领域":0,"任职":0,"依据":"单个字符串","gaps":"单个字符串"}\`

- 每个输入岗位恰好一次；ID、标题、城市原样。
- \`依据\` 与 \`gaps\` 必须是单个字符串，不得输出数组。
- 三维必须为整数、在各自范围内，且加总严格等于 \`分\`。
- 不得编造候选人事实；JD 太短时必须在依据里标注低置信度。
`;

fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
fs.writeFileSync(path.resolve(OUT), rubric);
console.log(`✅ 已生成 ${path.resolve(OUT)}：${anchors.length} 个锚点，${rubric.split('\n').length} 行`);
if (warnings.length) {
  console.error('⚠️  锚点覆盖警告：');
  for (const x of warnings) console.error('   - ' + x);
}
