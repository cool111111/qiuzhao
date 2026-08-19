#!/usr/bin/env node
/**
 * 把粗筛后的岗位池切成不重叠的连续评分批次。
 *
 * 这是给 agent/worker 的确定性准备步骤：不读 JD、不打分、不改岗位内容，
 * 只负责保证每个岗位恰好进入一个批次，避免手工切分漏评或重评。
 * 评分完成后把生成的 scored-*.jsonl 交给 merge-scores.js。
 *
 * 用法：
 *   node scripts/split-score-batches.js \
 *     --jobs ./jobs-kept.json --out-dir ./scoring-batches/jobs --batches 8
 */
'use strict';

const fs = require('fs');
const path = require('path');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return (!v || v.startsWith('--')) ? true : v;
}

const JOBS = arg('jobs');
const OUT_DIR = arg('out-dir');
const BATCHES = Number(arg('batches', 8));

if (!JOBS || JOBS === true || !OUT_DIR || OUT_DIR === true || !Number.isInteger(BATCHES) || BATCHES < 1) {
  console.error('用法：--jobs <jobs-kept.json> --out-dir <批次目录> [--batches 8]');
  process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(path.resolve(JOBS), 'utf8'));
const jobs = Array.isArray(raw) ? raw : (raw['岗位'] || []);
if (!jobs.length) { console.error('岗位池为空：' + JOBS); process.exit(1); }

const ids = jobs.map(j => String(j['岗位ID'] || '').trim());
if (ids.some(id => !id)) { console.error('岗位池存在缺岗位ID，拒绝切批'); process.exit(1); }
if (new Set(ids).size !== ids.length) { console.error('岗位池存在重复岗位ID，拒绝切批'); process.exit(1); }

const dir = path.resolve(OUT_DIR);
fs.mkdirSync(dir, { recursive: true });
const width = Math.max(2, String(BATCHES).length);
const manifest = [];
for (let i = 0; i < BATCHES; i++) {
  const start = Math.floor(i * jobs.length / BATCHES);
  const end = Math.floor((i + 1) * jobs.length / BATCHES);
  const rows = jobs.slice(start, end);
  if (!rows.length) continue;
  const name = `jobs-${String(i + 1).padStart(width, '0')}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(rows, null, 2) + '\n');
  manifest.push({ file: name, count: rows.length, first: rows[0]['岗位ID'], last: rows[rows.length - 1]['岗位ID'] });
}

fs.writeFileSync(path.join(dir, 'MANIFEST.json'), JSON.stringify({ source: path.resolve(JOBS), total: jobs.length, batches: manifest }, null, 2) + '\n');
console.log(`已切 ${jobs.length} 个岗位 → ${manifest.length} 批（目标 ${BATCHES} 批）`);
for (const b of manifest) console.log(`  ${b.file}: ${b.count} 个（${b.first} … ${b.last}）`);
console.log('每个 worker 只读一个 jobs-*.json；不要把批次重叠。');
