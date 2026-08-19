# 看板字段说明

`dashboard/` 下的 CSV 是看板的数据源，本地网页看板 (`dashboard.html`) 直接读它们。这些文件也可以用 Excel / 飞书表格 / Notion 打开。

**这些 CSV 不用手动创建。** 你的真实岗位数据被 `.gitignore` 挡在仓库外，所以刚 clone 下来的 `dashboard/` 里只有 `*.example.csv` 模板。第一次启动 `start-dashboard.sh` 时，`server.js` 会照着模板的表头建出空的 `dashboard/*.csv`。要改表头就改 `dashboard/*.example.csv`——**那是唯一一份模板**，这个目录下只放这份说明文档。

**列名不要随便改。** `server.js` 和 `dashboard.html` 按列名取值，改名会让看板读不到数据。要加信息就加新列，或者写进 `notes`。

---

## `job_pool.csv`

职位主表，一个岗位一行，记录它当前处在什么状态。

| 列 | 说明 |
|---|---|
| `date_added` | 把这个岗位加进来的日期（不是投递日期，投递日期在 `application_log.csv`） |
| `company` | 公司名 |
| `job_title` | 岗位名，抄招聘页面的原文 |
| `role_family` | 岗位方向：产品 / 运营 / 研发 / 设计 / 市场 等 |
| `location` | 工作城市 |
| `recruit_program` | **招聘项目**，如 `2027届校园招聘` / `日常实习` / `2027届Seed大模型人才校招`。国内校招同一家公司同时开多个项目，届别和项目对不上是最常见的白投原因 |
| `job_id` | 岗位 ID，如字节的 `A182345A`。用来在同名岗位之间区分，也方便回查 |
| `source` | 从哪看到的：官网 / 内推 / 牛客 / 公众号 / 同学转发。内推和官投后续流程不一样，值得记 |
| `job_url` | 岗位链接 |
| `jd_path` | JD 原文的文件路径，如 `materials/jd/字节跳动_A182345A.txt`。**JD 全文不要写进 CSV**，会把表格撑到没法看 |
| `deadline` | 网申 / 投递截止日期，`YYYY-MM-DD`。填了看板会显示截止提醒 |
| `priority` | 优先级，自由文本。本 skill 按 `match_score` 推出 `P0` / `P1` / `P2` / `P3`（对应规则见 `SKILL.md` 的「匹配度怎么打分」） |
| `match_level` | 匹配度四档：`强匹配` / `可以投` / `勉强` / `不建议`。看板的匹配度筛选和颜色标签只读这一列 |
| `match_score` | 匹配度百分制，0–100 的整数。和 `match_level` **并存不替换**：档位用来筛，分数用来在同一档里排序和比较。**没评过分就留空，不要填 0**——看板把空值显示成"未评估"并单独统计，填 0 会让它在排序里等同于"评过且极差" |
| `match_breakdown` | 分数的三维拆解，如 `职责47/50 领域24/25 任职20/25`。三项加总必须等于 `match_score`。看板展开卡片时按各维满分归一化画成三根条 |
| `match_basis` | 这个分数的依据，**必须能指回 JD 原文的具体某一条**，如 `JD职责3字面写「社群运营Agent」↔ 个人项目同题`。留空时看板会明说"未记录评分依据 —— 这个分数无法追溯到 JD 原文" |
| `status` | `Pending`（待投）/ `Submitted`（已投）/ `Skipped`（放弃）/ `Blocked`（卡住）/ `Needs user`（等用户处理）/ `Offer` / `Rejected`。看板直接认领的只有 `Submitted` / `Pending` / `Needs user` / `Offer` / `Rejected`，其余值（含拼错和留空）一律进"已跳过 / 待复核"视图，不会凭空消失 |
| `skip_reason` | 放弃原因 |
| `blocker` | 当前卡在哪 |
| `next_action` | 下一步要做什么 |
| `notes` | 简短备注 |
| `cohort_match_status` | `Yes` / `No` / `Unclear` —— 这个岗位对你的**届别**是否确认开放。每次核对完届别都要显式写上，不要留空让看板去猜。看板"已确认开放，还没投"那一栏完全由这一列驱动 |
| `current_stage` | 已投岗位当前进展的自由文本（如 `笔试`、`二面`）。由看板日历的"加事件 / 改事件"按原文写入，不加后缀、不规范化措辞——每家公司的流程叫法都不一样。没排过日历事件之前是空的。**删掉日历事件不会把这一列改回去**，没有可靠的"上一个阶段"可回退，需要的话手动改 |

### 为什么分数要拆成三列，而不是只存一个数

`match_score` 单独一个数字是不可复核的——90 分和 88 分差在哪，过两天你自己也说不清。所以规定：分数必须同时带上怎么拆的（`match_breakdown`）和凭什么（`match_basis`），而且依据要能指回 JD 原文的某一条。

打分口径（100 = 职责 50 + 领域 25 + 任职 25，硬门槛一票否决不参与打分）写在 `SKILL.md` 的「匹配度怎么打分」。

### 为什么 `match_level` 和 `cohort_match_status` 要单独成列

这两件事早期是从 `notes` 自由文本里正则匹配出来的。自由文本随着备注变长必然误判（比如同一句话里同时出现"开放"和"未开"），而且判断错了看起来还很稳定——因为现实变了，猜出来的值不会跟着变。写成显式列以后，只有人真的去核对过、改了这一列，看板显示才会变。

---

## `application_log.csv`

投递流水，记录**每一次真实的投递尝试**，失败的也要记。

| 列 | 说明 |
|---|---|
| `attempt_date` | 实际点提交的日期 |
| `company`、`job_title`、`job_id`、`job_url` | 对应 `job_pool.csv` 的同名列 |
| `platform` | 投递系统：公司官网 / 牛客 / BOSS / 智联 等 |
| `status` | 这次尝试的结果 |
| `submission_evidence` | 什么东西证明投成功了：确认页文案、投递记录页出现该岗位、确认邮件 |
| `resume_used` | 用的哪份简历文件 |
| `answers_used` | 用了经历库里的哪几段、开放题怎么答的 |
| `confirmation_url`、`confirmation_text` | 确认页的链接和原文 |
| `notes` | 备注。**用户自己投的**要在这里写清楚，看板会据此标注"用户自行投递（未经工具核实）" |

---

## `follow_up.csv`

投递之后的时间线：笔试、面试、HR 联系、结果通知。

| 列 | 说明 |
|---|---|
| `date`、`time` | 事件日期和时间 |
| `company`、`job_title` | 对应岗位 |
| `contact`、`channel` | 联系人和渠道（邮件 / 电话 / 短信 / 微信） |
| `event_type` | 事件内容。通过看板日历添加的行，这一列是自由文本，同时会原样写进 `job_pool.csv` 的 `current_stage` |
| `deadline`、`next_action`、`status`、`notes` | 截止时间、下一步、状态、备注 |

---

## `blocker_queue.csv`

卡点队列。同一个卡点重复出现，就该升级成 `automation_rules.csv` 里的规则。

| 列 | 说明 |
|---|---|
| `date`、`company`、`job_title`、`job_id`、`job_url` | 卡在哪个岗位 |
| `blocker_category` | 验证码 / 登录态 / 下拉框 / 上传 / 材料缺失 / 手机验证 等 |
| `what_happened` | 观察到的现象 |
| `why_blocked` | 为什么停下来 |
| `can_retry` | 能不能重试 |
| `next_retry_strategy` | 下次怎么试：换选择器 / 换交互方式 / 交给用户 / 放弃 |
| `user_action_needed` | 需要用户做的**具体**动作 |
| `status` | `open` / `retry later` / `resolved` / `abandoned` |

---

## `automation_rules.csv`

从卡点里沉淀下来的规则，下次直接照着做，不要重新踩一遍。

| 列 | 说明 |
|---|---|
| `date` | 记录日期 |
| `rule_category` | `browser` / `form` / `resume` / `answer` / `safety` |
| `rule` | 规则本身 |
| `reason` | 为什么有这条规则 |
| `source_blocker_or_lesson` | 来自哪次卡点或哪次观察 |
| `status` | `active` / `testing` / `retired` |

---

## `daily_dashboard.csv`

每轮跑完的汇总，可选。

| 列 | 说明 |
|---|---|
| `date` | 日期 |
| `added_count` | 这轮新加进职位池的岗位数 |
| `submitted_count` | **只统计确认投成功的** |
| `skipped_count` | 主动放弃的 |
| `blocked_count` | 试了但没投成的 |
| `needs_user_count` | 等用户处理的 |
| `pending_count` | 排队待投的 |
| `summary` | 一句话小结 |
| `user_actions_needed` | 需要用户做的事 |

---

## 记账规则

- 一个岗位在 `job_pool.csv` 里只出现一行。
- 每一次真实投递尝试都要写进 `application_log.csv`，**失败的也要写**——失败记录是下次改进的唯一依据。
- `submitted_count` 只算拿到确认证据的投递。没看到确认页就不算投成功。
- 用户自己手动投的岗位也记进来，但要在 `notes` 里注明是用户自行投递，不要和工具核实过的投递混为一谈。
- 卡点先进 `blocker_queue.csv`；同一类卡点出现两次以上，升级成 `automation_rules.csv` 的规则。
