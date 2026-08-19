#!/usr/bin/env node
/**
 * qiuzhao · 定制简历 → 填表数据 转换器
 * ---------------------------------------------------------------------------
 * 补上「按 JD 定制简历」和「自动填表」之间那段断掉的链：
 *
 *   references/resume-tailoring.md 第 6 步
 *        ↓  产出 materials/tailored/<公司>_<岗位ID>_<日期>.json（定稿数据）
 *   本脚本（校验 + 红线拦截 + 补齐结构）
 *        ↓  产出 my-materials/autofill_data.json
 *   scripts/run-with-playwright.js --data ...
 *        ↓
 *   字节校招简历页，字段自动填好（不点保存）
 *
 * 为什么输入是 JSON 而不是解析定制稿的 Markdown：
 *   Markdown 成稿是给人看的，段落层级、bullet 缩进、破折号写法每次都不一样。
 *   解析它必然出现「解析出 2 段实习但其实有 3 段」这种静默错误，而填表是
 *   写进真实账号的操作，静默错误比报错危险得多。所以定制流程落盘时**同时**
 *   写一份结构化姊妹文件，本脚本只做校验和搬运，绝不猜。
 *
 * 用法：
 *   node scripts/tailor-to-autofill.js \
 *        --tailored ./materials/tailored/示例公司_F0001_2026-08-12.json \
 *        --profile-json ./my-materials/candidate_profile.json \
 *        --out ./my-materials/autofill_data.json
 *
 *   # 只校验不写盘（推荐先跑这个）
 *   node scripts/tailor-to-autofill.js --tailored <file> --dry-run
 *
 * 参数：
 *   --tailored <file>      必需。定制定稿的结构化数据（见下方「输入格式」）
 *   --profile-json <file>  可选。从 candidate_profile.json 取姓名/手机/邮箱；
 *                          不传则要求 --tailored 自带「基本信息」
 *   --out <file>           输出路径，默认 ./my-materials/autofill_data.json
 *   --dry-run              只校验并打印摘要，不写任何文件
 *   --site <name>          目标站点名，默认 bytedance-campus。用于按站点档案
 *                          交叉检查字段是否都能落到页面上
 *   --profile <file>       站点档案路径，默认 ./scripts/profiles/<site>.json
 *
 * 红线（写成代码，不是写成注释）：
 *   1. 证件号 / 身份证 / 护照号 一旦出现在输入里 → 直接拒绝，不产出文件
 *   2. 教育经历一律不搬运 → 属于 never_guess，必须用户本人在页面上填
 *   3. 缺字段就报错，绝不用空字符串或占位符蒙过去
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

function die(msg) {
  console.error('\n❌ ' + msg + '\n');
  process.exit(1);
}

// --------------------------------------------------------------------------
// 红线 1：证件号一律拒收
// --------------------------------------------------------------------------

/** 会触发拒收的键名。命中即中止，不做打码、不做忽略。 */
const FORBIDDEN_KEYS = /证件号|身份证|护照号|idcard|id_?number|passport/i;

/** 中国大陆身份证号的形状。用于抓「键名伪装但值是证件号」的情况。 */
const IDCARD_SHAPE = /(?<!\d)\d{17}[\dXx](?!\d)/;

/** 教育经历相关键名。命中则跳过搬运并在报告里说明理由。 */
const EDU_KEYS = /教育经历|教育背景|学历|学校|毕业时间|届别|education|school|degree/i;

/**
 * 递归扫描输入对象，命中红线就抛。
 * 返回被跳过的教育经历字段路径，供报告展示。
 */
function scanRedlines(obj, at, skippedEdu) {
  at = at || '';
  skippedEdu = skippedEdu || [];
  if (obj === null || obj === undefined) return skippedEdu;

  if (typeof obj === 'string') {
    if (IDCARD_SHAPE.test(obj)) {
      die(`红线拦截：${at || '输入'} 的值看起来是身份证号（18 位）。\n` +
          '   证件号必须你本人在页面上手动填，本 skill 不代填、不落盘、不搬运。\n' +
          '   请从定制数据里删掉这个字段后重跑。');
    }
    return skippedEdu;
  }

  if (Array.isArray(obj)) {
    obj.forEach((v, i) => scanRedlines(v, `${at}[${i}]`, skippedEdu));
    return skippedEdu;
  }

  if (typeof obj === 'object') {
    for (const k of Object.keys(obj)) {
      const here = at ? `${at}.${k}` : k;
      if (k.startsWith('_')) continue;              // _说明 这类注释键不检查
      if (FORBIDDEN_KEYS.test(k)) {
        die(`红线拦截：输入里存在字段 ${here}。\n` +
            '   证件类型/证件号是本 skill 的三条执行红线之一，永不代填。\n' +
            '   请从定制数据里删掉它后重跑。');
      }
      if (EDU_KEYS.test(k)) {
        skippedEdu.push(here);
        continue;                                    // 不往下递归，整块不搬
      }
      scanRedlines(obj[k], here, skippedEdu);
    }
  }
  return skippedEdu;
}

// --------------------------------------------------------------------------
// 红线 3：字段校验。缺就报错，不蒙。
// --------------------------------------------------------------------------

const YM = /^\d{4}-(0[1-9]|1[0-2])$/;               // YYYY-MM
const AT_NOW = '至今';

function needStr(v, where, errs, opts) {
  opts = opts || {};
  if (v === undefined || v === null) {
    errs.push(`${where}：缺失`);
    return false;
  }
  if (typeof v !== 'string') {
    errs.push(`${where}：应该是字符串，实际是 ${typeof v}`);
    return false;
  }
  if (!opts.allowEmpty && v.trim() === '') {
    errs.push(`${where}：是空字符串。缺内容就把整个字段删掉，不要留空占位`);
    return false;
  }
  return true;
}

function checkDate(v, where, errs, opts) {
  opts = opts || {};
  if (!needStr(v, where, errs)) return;
  if (opts.allowNow && v === AT_NOW) return;
  if (!YM.test(v)) {
    errs.push(`${where}：日期格式应为 YYYY-MM${opts.allowNow ? '（或「至今」）' : ''}，实际是 "${v}"`);
  }
}

/** 校验一个重复区块（实习/项目）的条目数组。 */
function checkEntries(list, section, required, errs) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    errs.push(`${section}：应该是数组`);
    return [];
  }
  list.forEach((it, i) => {
    const at = `${section}[${i + 1}]`;
    if (typeof it !== 'object' || it === null) {
      errs.push(`${at}：应该是对象`);
      return;
    }
    required.forEach((k) => needStr(it[k], `${at}.${k}`, errs));
    checkDate(it['起'], `${at}.起`, errs);
    checkDate(it['止'], `${at}.止`, errs, { allowNow: true });
    // 时间顺序：起 <= 止（「至今」永远合法）
    if (YM.test(it['起'] || '') && YM.test(it['止'] || '') && it['起'] > it['止']) {
      errs.push(`${at}：起（${it['起']}）晚于止（${it['止']}）`);
    }
  });
  // 倒序检查：填表器按数组顺序写入，页面上要求最近的在前
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1] || {}, b = list[i] || {};
    const ka = a['止'] === AT_NOW ? '9999-99' : a['止'];
    const kb = b['止'] === AT_NOW ? '9999-99' : b['止'];
    if (ka && kb && ka < kb) {
      errs.push(`${section}：第 ${i} 段和第 ${i + 1} 段不是时间倒序（${ka} 在 ${kb} 前面）。` +
                '填表器按数组顺序写入，请把最近的经历放在数组前面');
    }
  }
  return list;
}

// --------------------------------------------------------------------------
// 主流程
// --------------------------------------------------------------------------

const tailoredPath = arg('tailored');
const profileJsonPath = arg('profile-json', null);
const dryRun = !!arg('dry-run', false);
const site = arg('site', 'bytedance-campus');
const sitePath = arg('profile', path.join(__dirname, 'profiles', site + '.json'));
const WORK_DIR = path.resolve(process.env.QIUZHAO_HOME || process.cwd());
const outPath = arg('out', path.join(WORK_DIR, 'my-materials', 'autofill_data.json'));

if (!tailoredPath || tailoredPath === true) {
  console.error(`
用法：
  node scripts/tailor-to-autofill.js --tailored <定制定稿.json> [--profile-json <candidate_profile.json>] [--out <输出.json>]
  node scripts/tailor-to-autofill.js --tailored <定制定稿.json> --dry-run

输入格式见 references/resume-tailoring.md 的「第 6 步：用户确认后落盘」。
`);
  process.exit(1);
}

if (!fs.existsSync(tailoredPath)) die(`找不到定制定稿文件：${tailoredPath}`);

let tailored;
try {
  tailored = JSON.parse(fs.readFileSync(tailoredPath, 'utf8'));
} catch (e) {
  die(`定制定稿不是合法 JSON：${e.message}`);
}

// ---- 红线 1 + 2：先扫，扫不过直接退出，不产出任何文件 ----
const skippedEdu = scanRedlines(tailored, '', []);

// ---- 取基本信息 ----
let base = tailored['基本信息'];
if (!base && profileJsonPath && profileJsonPath !== true) {
  if (!fs.existsSync(profileJsonPath)) die(`找不到 profile 文件：${profileJsonPath}`);
  let prof;
  try {
    prof = JSON.parse(fs.readFileSync(profileJsonPath, 'utf8'));
  } catch (e) {
    die(`profile 不是合法 JSON：${e.message}`);
  }
  scanRedlines(prof, 'profile', []);            // profile 也要过红线
  const p = prof['基本信息'] || prof;
  base = { 姓名: p['姓名'], 手机: p['手机'] || p['手机号'], 邮箱: p['邮箱'] };
}
if (!base) {
  die('缺基本信息。要么在定制定稿里写「基本信息」，要么用 --profile-json 指向 candidate_profile.json。');
}

// ---- 校验 ----
const errs = [];
needStr(base['姓名'], '基本信息.姓名', errs);
if (needStr(base['手机'], '基本信息.手机', errs)) {
  if (!/^1\d{10}$/.test(base['手机'])) errs.push(`基本信息.手机：应为 11 位手机号，实际 "${base['手机']}"`);
}
if (needStr(base['邮箱'], '基本信息.邮箱', errs)) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(base['邮箱'])) errs.push(`基本信息.邮箱：不像邮箱，实际 "${base['邮箱']}"`);
}

const 实习 = checkEntries(tailored['实习'], '实习', ['公司名称', '职位名称', '描述'], errs);
const 项目 = checkEntries(tailored['项目'], '项目', ['项目名称', '项目角色', '描述'], errs);

if (!实习.length && !项目.length) {
  errs.push('实习和项目都是空的——没有任何经历可填，这次转换没有意义');
}

// 作品链接可选，但给了就得像个链接
const 作品链接 = tailored['作品链接'];
if (作品链接 !== undefined && 作品链接 !== '') {
  if (needStr(作品链接, '作品链接', errs) && !/^https?:\/\//.test(作品链接)) {
    errs.push(`作品链接：应以 http:// 或 https:// 开头，实际 "${作品链接}"`);
  }
}

if (errs.length) {
  console.error('\n❌ 校验不通过，共 ' + errs.length + ' 处问题（未产出任何文件）：\n');
  errs.forEach((e, i) => console.error(`  ${i + 1}. ${e}`));
  console.error('\n改完定制定稿后重跑。缺内容就删字段，不要填空字符串或占位符。\n');
  process.exit(1);
}

// ---- 组装填表数据 ----
const out = {
  _说明: '由 scripts/tailor-to-autofill.js 从定制定稿生成，不要手改这个文件——改上游的定制定稿再重跑。',
  _来源: path.basename(tailoredPath),
  _生成时间: new Date().toISOString().slice(0, 19).replace('T', ' '),
  _红线: [
    '本文件不含证件号。证件号必须你本人在页面上手动填。',
    '本文件不含教育经历。学历层次/起止时间/预计毕业时间属于 never_guess，必须你本人填。预计毕业时间决定届别，填错等于投递作废。'
  ],
  基本信息: { 姓名: base['姓名'], 手机: base['手机'], 邮箱: base['邮箱'] }
};
if (实习.length) out['实习'] = 实习;
if (项目.length) out['项目'] = 项目;
if (作品链接) out['作品链接'] = 作品链接;

// ---- 按站点档案交叉检查：这些数据真能落到页面上吗 ----
const crossNotes = [];
if (fs.existsSync(sitePath)) {
  let sp;
  try { sp = JSON.parse(fs.readFileSync(sitePath, 'utf8')); } catch (e) { sp = null; }
  if (sp && Array.isArray(sp.blocks)) {
    const covered = new Set();
    sp.blocks.forEach((b) => {
      if ((sp.skipSections || []).includes(b.section)) return;
      if (b.repeat && b.path) covered.add(b.path);
      (b.fields || []).forEach((f) => { if (f.path) covered.add(String(f.path).split('.')[0]); });
    });
    ['实习', '项目', '作品链接', '基本信息'].forEach((k) => {
      if (out[k] !== undefined && !covered.has(k)) {
        crossNotes.push(`「${k}」在 ${site} 的站点档案里没有对应区块 —— 这部分数据不会被填进页面`);
      }
    });
    (sp.blocks || []).forEach((b) => {
      if ((sp.skipSections || []).includes(b.section)) return;
      if (b.repeat && b.path && out[b.path] === undefined) {
        crossNotes.push(`站点档案有「${b.section}」区块，但本次数据里没有「${b.path}」 —— 该区块会留空`);
      }
    });
  }
} else {
  crossNotes.push(`没找到站点档案 ${sitePath}，跳过交叉检查`);
}

// ---- 字段数：从站点档案推导，不手算 ----
// 手算容易和填表器的真实计划差几个（比如漏算可选的「项目链接」）。
// 这里复用 autofill-core 的 buildPlan —— 它是纯函数，不摸 DOM，能在 Node 里跑。
// 站点档案改了，这个数字自动跟着变，不用改这里。
let nText = null, nDate = null, planNote = null;
// 站点档案里 dateRange 标了 "writable": false 的区块，页面上那些日期框是只读/自制组件，
// 脚本写不进去（autofill-core 运行时会跳过）。预演阶段必须一并剔除 ——
// 否则会报出「将写入 6 个日期字段」这种填表器根本兑现不了的乐观数字。
let nDateFrozen = 0;
const frozenDateNotes = [];
try {
  const CORE = require(path.join(__dirname, 'autofill-core.js'));
  const sp2 = fs.existsSync(sitePath) ? JSON.parse(fs.readFileSync(sitePath, 'utf8')) : null;
  if (CORE && typeof CORE.buildPlan === 'function' && sp2) {
    const plan = CORE.buildPlan(out, sp2, { offsets: {} });

    // 哪些区块的日期是冻结的
    const frozen = new Set();
    (sp2.blocks || []).forEach((b) => {
      if (b.dateRange && b.dateRange.writable === false) {
        frozen.add(b.section);
        const why = b.dateRange['_不可填原因'] || '站点档案标记为不可填';
        frozenDateNotes.push(`${b.section}·${b.dateRange.caption}：${why}`);
      }
    });

    nText = plan.filter((p) => p.kind === 'text').length;
    const dates = plan.filter((p) => p.kind === 'date');
    nDateFrozen = dates.filter((p) => frozen.has(p.section)).length;
    nDate = dates.length - nDateFrozen;

    const eduInPlan = plan.filter((p) => EDU_KEYS.test(p.section)).length;
    if (eduInPlan) {
      die(`内部一致性检查失败：填写计划里出现了 ${eduInPlan} 个教育经历字段。\n` +
          `   ${site} 的站点档案 skipSections 应当包含「教育经历」。请检查 ${sitePath}。`);
    }
  }
} catch (e) {
  planNote = `无法预演填写计划（${e.message}），字段数以实际填表输出为准`;
}

// ---- 报告 ----
console.log('\n✅ 校验通过');
console.log(`   来源：${tailoredPath}`);
console.log(`   基本信息：姓名/手机/邮箱 3 项`);
console.log(`   实习 ${实习.length} 段，项目 ${项目.length} 段${作品链接 ? '，作品链接 1 项' : ''}`);
if (nText !== null) {
  console.log(`   按 ${site} 站点档案预演：将写入 ${nText} 个文本字段 + ${nDate} 个日期字段（教育经历 0 个）`);
  if (nDateFrozen) {
    console.log(`   ⚠️  另有 ${nDateFrozen} 个日期字段脚本填不进去，需你本人在页面上点选：`);
    frozenDateNotes.forEach((n) => console.log(`        · ${n}`));
  }
} else {
  console.log(`   ⚠️  ${planNote}`);
}

if (skippedEdu.length) {
  console.log(`\n⏭  主动跳过 ${skippedEdu.length} 处教育经历相关字段（never_guess，必须你本人填）：`);
  skippedEdu.forEach((p) => console.log(`     · ${p}`));
}
if (crossNotes.length) {
  console.log('\n⚠️  站点交叉检查提醒：');
  crossNotes.forEach((n) => console.log(`     · ${n}`));
}

console.log('\n还需要你本人在页面上手填的（脚本永不代填）：');
console.log('     · 证件类型 / 证件号');
console.log('     · 教育经历整块（学校、学历、专业、起止时间、预计毕业时间）');
console.log('     · 期望工作地点（多选标签控件）');
console.log('     · 简历附件 PDF 上传');

if (dryRun) {
  console.log('\n--dry-run：未写任何文件。去掉这个参数即可落盘。\n');
  process.exit(0);
}

fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log(`\n已写入 ${outPath}`);

// 提示里一律用相对路径 —— 打印绝对路径的话，用户复制到别的机器上就废了
const relSite = path.relative(process.cwd(), path.resolve(sitePath)) || sitePath;
const url = (site === 'bytedance-campus')
  ? 'https://jobs.bytedance.com/campus/resume/edit'
  : '<该站点的简历编辑页 URL>';
console.log('\n下一步（会打开浏览器，首次需要你自己登录；脚本不点保存）：');
console.log(`  node scripts/run-with-playwright.js \\
       --data ${outPath} \\
       --profile ${relSite} \\
       --url ${url} \\
       --append\n`);
console.log('填完之后请自己滚一遍页面确认，然后由你本人点「保存」。脚本永不点保存。\n');
