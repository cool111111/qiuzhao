#!/usr/bin/env node
'use strict';

// An isolated, synthetic demo. Never reads a resume or an existing workspace.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qiuzhao-demo-'));
const dataDir = path.join(workspace, 'dashboard');
fs.mkdirSync(dataDir);

function day(offset) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function writeCSV(name, rows) {
  const header = fs.readFileSync(path.join(root, 'dashboard', name + '.example.csv'), 'utf8').split(/\r?\n/)[0].split(',');
  const quote = value => '"' + String(value ?? '').replace(/"/g, '""') + '"';
  const lines = [header, ...rows.map(row => header.map(key => row[key] ?? ''))];
  fs.writeFileSync(path.join(dataDir, name + '.csv'), lines.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n');
}

const specs = [
  ['示例公司 A', 'AI 产品经理', '上海', 'Submitted', '强匹配', 91, '职责47/50 领域23/25 任职21/25', 'P0', '一面'],
  ['示例公司 B', 'Agent 产品实习生', '北京', 'Submitted', '强匹配', 86, '职责44/50 领域22/25 任职20/25', 'P0', '笔试'],
  ['示例公司 C', '内容策略产品经理', '上海', 'Pending', '强匹配', 88, '职责45/50 领域23/25 任职20/25', 'P0', ''],
  ['示例公司 D', '用户增长产品经理', '杭州', 'Pending', '可以投', 78, '职责40/50 领域20/25 任职18/25', 'P1', ''],
  ['示例公司 E', '数据产品经理', '深圳', 'Pending', '勉强', 65, '职责32/50 领域17/25 任职16/25', 'P2', ''],
  ['示例公司 F', '社区运营', '北京', 'Rejected', '可以投', 74, '职责38/50 领域19/25 任职17/25', 'P1', '流程结束'],
  ['示例公司 G', '算法工程师', '上海', 'Skipped', '不建议', 42, '职责20/50 领域12/25 任职10/25', 'P3', ''],
  ['示例公司 H', '商业化产品经理', '广州', 'Blocked', '可以投', 72, '职责36/50 领域19/25 任职17/25', 'P1', '待核实届别'],
];
const jobs = specs.map((spec, index) => {
  const [company, job_title, location, status, match_level, match_score, match_breakdown, priority, current_stage] = spec;
  return {
    date_added: day(-3), company, job_title, role_family: '产品与运营', location,
    recruit_program: '2027 届校招 · 演示', job_id: 'DEMO-' + (index + 1), source: '虚构演示数据',
    deadline: day(14), priority, match_level, match_score, match_breakdown,
    match_basis: '演示评分：用于展示职责、领域与任职要求三个维度，不代表真实 JD 或个人能力。',
    status, skip_reason: status === 'Skipped' ? '演示：不满足岗位硬门槛' : '',
    blocker: status === 'Blocked' ? '演示：届别要求需要人工确认' : '',
    next_action: status === 'Pending' ? '阅读 JD，确认事实后定制简历' : '',
    notes: '所有公司、岗位、分数与进度均为虚构，仅供界面试用。',
    cohort_match_status: status === 'Blocked' ? 'Unclear' : 'Yes', current_stage,
  };
});
writeCSV('job_pool', jobs);
writeCSV('application_log', jobs.filter(job => job.status === 'Submitted').map(job => ({
  attempt_date: day(-1), company: job.company, job_title: job.job_title,
  job_id: job.job_id, platform: '离线演示', status: 'Submitted',
  submission_evidence: '用户自行填写的虚构演示记录，不代表真实投递。',
  notes: '演示数据',
})));
writeCSV('follow_up', jobs.filter(job => job.status === 'Submitted').map((job, index) => ({
  date: day(index + 1), time: index === 0 ? '14:00' : '10:30',
  company: job.company, job_title: job.job_title, event_type: job.current_stage + '（演示）',
  status: 'Scheduled', next_action: '体验日程展示', notes: '虚构日程',
})));

console.log('演示模式：8 个虚构岗位，无需简历、账号或联网采集。');
console.log('演示工作目录：' + workspace);
if (!process.argv.includes('--prepare-only')) {
  const child = spawn(process.execPath, [path.join(root, 'dashboard', 'server.js')], {
    cwd: workspace,
    env: { ...process.env, QIUZHAO_HOME: workspace, PORT: process.env.PORT || '8421' },
    stdio: 'inherit',
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 0; });
}
