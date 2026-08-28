<div align="center">

# qiuzhao

### 国内校招求职 Agent Skill

[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=nodedotjs&logoColor=white)
![Local first](https://img.shields.io/badge/Data-Local--first-2563eb)

从岗位采集、筛选与评分，到简历定制、表单预填和本地看板。

**不编造经历，不绕验证码，不在未经确认时提交申请。**

</div>

## 先看效果

![qiuzhao 本地看板：投递状态、匹配度与未来七天日程，全部为虚构演示数据](docs/images/dashboard-demo.png)

*实际看板截图；公司、岗位、评分和日程均为虚构演示数据，不代表真实投递或求职结果。*

### 不用交简历，先试一次

只需 Git 和 Node.js 18+。下面的演示不需要 Agent、招聘网站登录或 `npm install`：

```bash
git clone https://github.com/cool111111/qiuzhao.git
cd qiuzhao
node scripts/demo-dashboard.js
```

打开 [本地演示 http://localhost:8421](http://localhost:8421/)，可以查看 8 个示例岗位、筛选匹配度、展开评分依据和查看日程。
数据写入系统临时目录，不读取或覆盖你的求职工作区；终端按 `Ctrl+C` 停止服务。
这一步只演示看板，不会采集岗位、生成简历或提交申请。

[查看完整工作流 ↓](#快速开始) · [反馈问题](https://github.com/cool111111/qiuzhao/issues/new?template=bug_report.md) · [提出需求](https://github.com/cool111111/qiuzhao/issues/new?template=feature_request.md)

## 能做什么

- 批量采集招聘站岗位，按届别、城市和方向筛选
- 逐份读取 JD，统一评分并给出可追溯的推荐理由
- 针对具体 JD 选择经历、改写简历并标出能力缺口
- 预填校招表单，在最终提交前停下等待确认
- 用本地看板管理投递、面试、截止日期和跟进记录

## 支持状态

| 能力 | 字节跳动校招 | 快手校招 |
|---|---|---|
| 采集、筛选、评分、看板 | 已实测 | 已实测 |
| 按 JD 定制简历 | 已支持 | 已支持 |
| 表单预填 | 已实测，提交前停住 | 尚未适配 |
| 最终提交 | 必须由用户明确确认 | 必须由用户明确确认 |

快手公开只读接口实测可在数秒内采集完整岗位池。字节大规模冷启动受页面和模型响应速度影响，不承诺每次都在五分钟内完成。

## 快速开始

### 1. 克隆

```bash
git clone https://github.com/cool111111/qiuzhao.git
cd qiuzhao
```

需要 Node.js 18 或更高版本；脚本本身不需要 `npm install`。

如果你拿到的是 ZIP 包：将压缩包解压为 `qiuzhao/` 文件夹，并把它放到
MiniMax Code 的 skills 目录（例如 `~/.minimax/skills/qiuzhao`）；Windows 可放在
`%USERPROFILE%\\.minimax\\skills\\qiuzhao`。解压后保持 `SKILL.md` 位于文件夹第一层，
不要把 ZIP 本身或外层重复目录名当作 Skill 路径。

### 2. 准备独立工作目录

不要把真实简历和运行结果放进 Skill 仓库。另建一个目录，例如：

```text
求职工作区/
├── resume.md
└── materials/
```

然后在该目录开启 Agent 会话，并告诉它 Skill 的位置：

```text
请使用 /path/to/qiuzhao/SKILL.md，根据 resume.md 初始化求职工作流。
我的目标是 2027 届、北京/上海、AI 产品与策略方向。
```

Agent 会生成候选人档案、经历库、投递规则和本地看板数据。缺少的事实会向你确认，不会自行补写。

### 3. 筛选岗位

可以把招聘列表页或选好的 JD 交给 Agent：

```text
请用 qiuzhao 筛选这个招聘站的校招岗位，完成采集、硬门槛筛选、评分、推荐和看板生成。不要提交申请。
```

快手公开岗位也可直接采集：

```bash
node scripts/collect-jobs.js \
  --site scripts/job-sites/kuaishou-campus.json \
  --keyword AI --pages all --out ./jobs-kuaishou-ai.json
```

### 4. 打开看板

```bash
QIUZHAO_HOME=/path/to/求职工作区 ./dashboard/start-dashboard.sh
```

Windows 可双击 `dashboard/start-dashboard.bat`。看板默认运行在 `http://localhost:8420`，所有 CSV 数据都保留在本地。

### 5. 定制简历或预填表单

```text
请根据这个 JD 定制简历。每条改写都要能追溯到我的真实经历，并列出无法满足的要求。
```

表单预填需要 Agent 具备浏览器操作能力，并由你提前完成登录与验证码。任何最终提交都必须再次明确确认。

## 文件说明

| 路径 | 用途 |
|---|---|
| `SKILL.md` | Skill 入口、工作流和评分规则 |
| `references/` | 采集、简历、填表与安全细则 |
| `scripts/` | 岗位采集、筛选、评分与校验脚本 |
| `templates/` | 空白候选人、简历和规则模板 |
| `dashboard/` | 零依赖本地看板 |

## 隐私与安全

- 仓库只包含源码、空模板、示例 CSV 和公开站点配置
- 真实简历、联系方式、JD、评分、投递记录、浏览器配置与截图均应留在独立工作目录
- `materials/`、真实看板 CSV、浏览器 profile 和常见运行产物已被 `.gitignore` 排除
- 模板中的 `13800000000`、`zhangsan@example.com`、`示例公司` 均为虚构占位符
- 不绕过验证码、反爬或限投规则；不把收藏误记为已投递；不自动最终提交

## 平台说明

- macOS：已完成主要流程实测
- Windows：提供 `.bat` 启动器，Node 脚本使用跨平台路径；完整浏览器端到端流程仍建议在本机验证
- 中国大陆网络：快手公开接口和字节招聘页面已验证；登录态、验证码及公司网络策略仍由用户处理

## License

MIT © 2026 **COOL（顾着造）**。

这是一个独立维护的仓库，不是其他仓库的 fork。既有工作的必要版权署名保留在 [LICENSE](LICENSE) 中。

---

<div align="center">

**Build useful things. Keep them honest.**

</div>
