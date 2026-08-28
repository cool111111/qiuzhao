'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('demo stays isolated and contains only labelled synthetic records', t => {
  const root = path.resolve(__dirname, '..');
  const before = fs.readFileSync(path.join(root, 'dashboard/job_pool.example.csv'), 'utf8');
  const output = execFileSync(process.execPath, [path.join(root, 'scripts/demo-dashboard.js'), '--prepare-only'], { encoding: 'utf8' });
  const workspace = output.match(/演示工作目录：(.+)/)[1];
  assert.equal(path.dirname(workspace), os.tmpdir());
  assert.ok(path.basename(workspace).startsWith('qiuzhao-demo-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const jobs = fs.readFileSync(path.join(workspace, 'dashboard/job_pool.csv'), 'utf8').trim().split(/\r?\n/);
  assert.equal(jobs.length, 9);
  assert.ok(jobs.slice(1).every(line => line.includes('虚构')));
  assert.ok(jobs.slice(1).every(line => line.includes('DEMO-')));
  const followUps = fs.readFileSync(path.join(workspace, 'dashboard/follow_up.csv'), 'utf8').trim().split(/\r?\n/);
  assert.equal(followUps.length, 3);
  assert.ok(followUps.slice(1).every(line => line.includes('演示')));
  assert.equal(fs.readFileSync(path.join(root, 'dashboard/job_pool.example.csv'), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(workspace, 'resume.md')));
});
