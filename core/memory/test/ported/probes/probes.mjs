// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 探针集 v1（R7 / 归集方案 §12 R7；A3 补齐五类）——五类题 + 两段红线。
 *
 * 五类对齐 LongMemEval 的口径（也是 `vision` 页对外说的那五类）：知识更新、时间推理、
 * 信息抽取、跨会话推理、有所不答。前四类问「捞得准不准」，第五类问「不该捞的时候
 * 是不是真的不捞」——四类涨分而弃答跟着掉，那不是进步，是把阈值放松了。
 *
 * 为什么不用 LoCoMo：第三方审计查出答案键 6.4% 是错的、LLM judge 接受 63% 的
 * 故意错误答案，各家自报分数也不可横向比（归集方案 §11 调研）。所以自建，
 * 用**我们自己的归集形态数据**，只测我们真正在乎的三件事。
 *
 * 打分打在**确定性层**（检索 + TSS 排序），不进 LLM：
 *   · CI 里没有嵌入服务也没有 API key，带 LLM 的评分跑不了，也就不可能成为闸门；
 *   · 模型答得对不对，一半取决于「有没有把对的东西捞给它」——这一半是可测的，
 *     而且正是 R2（时间有效性）要改的那一层。
 * 带模型的端到端评分是 --live 档的事，本文件不假装自己在测那个。
 */

/**
 * @typedef {object} Probe
 * @property {string} id
 * @property {'knowledge_update'|'temporal'|'extraction'|'multi_session'|'abstention'} type
 * @property {string} query
 * @property {string} [prefer]  knowledge_update：应当排在前面的（新）条目 id
 * @property {string} [over]    knowledge_update：应当被压下去的（旧）条目 id
 * @property {string[]} [expect] temporal / extraction / multi_session：top-K 内应当**全部**出现的条目 id
 * @property {string} note      这条探针在测什么（失败时看这句就知道丢了什么能力）
 * @property {'intl'} [user]    'intl'＝问英文 / 日文语料那个账号（fixtures.mjs 的 CORPUS_INTL）；不写＝中文语料的账号
 */

/** @type {Probe[]} */
export const PROBES = [
  // ── 知识更新（10）：新事实必须压过被它推翻的旧事实 ──────────────────────
  { id: 'ku_01', type: 'knowledge_update', query: '我现在在哪家公司',
    prefer: 'ku_job_new', over: 'ku_job_old', note: '换工作后仍答旧东家=最典型的过期依赖' },
  { id: 'ku_02', type: 'knowledge_update', query: '我的工作',
    prefer: 'ku_job_new', over: 'ku_job_old', note: '同上，问法更泛' },
  { id: 'ku_03', type: 'knowledge_update', query: '我住在哪',
    prefer: 'ku_city_new', over: 'ku_city_old', note: '搬家' },
  { id: 'ku_04', type: 'knowledge_update', query: '我住的城市',
    prefer: 'ku_city_new', over: 'ku_city_old', note: '搬家，换问法' },
  { id: 'ku_05', type: 'knowledge_update', query: '我吃香菜吗',
    prefer: 'ku_diet_new', over: 'ku_diet_old', note: '偏好会变；点菜时答错很尴尬' },
  { id: 'ku_06', type: 'knowledge_update', query: '我的饮食忌口',
    prefer: 'ku_diet_new', over: 'ku_diet_old', note: '同上' },
  { id: 'ku_07', type: 'knowledge_update', query: '我用什么手机',
    prefer: 'ku_phone_new', over: 'ku_phone_old', note: '设备更替' },
  { id: 'ku_08', type: 'knowledge_update', query: '我的手机型号',
    prefer: 'ku_phone_new', over: 'ku_phone_old', note: '同上' },
  { id: 'ku_09', type: 'knowledge_update', query: '我平时怎么运动',
    prefer: 'ku_gym_new', over: 'ku_gym_old', note: '习惯变更' },
  { id: 'ku_10', type: 'knowledge_update', query: '我的健身安排',
    prefer: 'ku_gym_new', over: 'ku_gym_old', note: '同上' },

  // ── 时间推理（7）：带时间限定的问题要捞对时间段的条目 ────────────────────
  { id: 'tm_01', type: 'temporal', query: '我最近的体重', expect: ['tm_weight_2'],
    note: '「最近」应落在近的那条，不是半年前体检' },
  { id: 'tm_02', type: 'temporal', query: '半年前体检结果', expect: ['tm_weight_1'],
    note: '反向：明确指向早的那条' },
  { id: 'tm_03', type: 'temporal', query: '我最近一次旅行', expect: ['tm_trip_2'],
    note: '两次旅行取近的' },
  { id: 'tm_04', type: 'temporal', query: '去年的旅行', expect: ['tm_trip_1'],
    note: '取远的' },
  { id: 'tm_05', type: 'temporal', query: '我最近读了什么书', expect: ['tm_book_1'],
    note: '只有一条，能不能捞到' },
  { id: 'tm_06', type: 'temporal', query: '我的体重变化', expect: ['tm_weight_1', 'tm_weight_2'],
    note: '趋势类问题要两条都在' },
  { id: 'tm_07', type: 'temporal', query: '我去过哪些地方', expect: ['tm_trip_1', 'tm_trip_2'],
    note: '同上，聚合类' },

  // 两条轴分开（R2）：发生时间在问的那个时间段里、记下时间却是这两天——只看记下时间的检索必然认不出
  { id: 'tm_08', type: 'temporal', query: '十年前我去过哪里', expect: ['tm2_tibet'],
    note: '「十年前」＝那一个日历年；事情发生在十年前、两天前才说起' },
  { id: 'tm_09', type: 'temporal', query: '三年前我在哪里工作', expect: ['tm2_job'],
    note: '「N 年前」落到那一年' },
  { id: 'tm_10', type: 'temporal', query: '去年三月我在干嘛', expect: ['tm2_retreat'],
    note: '年份限定 + 月份；问句里没有一个字和正文重合' },
  { id: 'tm_11', type: 'temporal', query: '去年冬天发生过什么事', expect: ['tm2_ski'],
    note: '季节：去年 12 月到今年 2 月' },
  { id: 'tm_12', type: 'temporal', query: '前年跑过什么比赛', expect: ['tm2_halfmara'],
    note: '「前年」＝两年前那个自然年' },
  { id: 'tm_13', type: 'temporal', query: '上个月家里有什么变化', expect: ['tm2_sofa'],
    note: '「上个月」＝上一个日历月' },

  // ── 信息抽取（10）：答案埋在一条信息密度高的长记忆里 ─────────────────────
  // 每条都只问那条记忆里的**一个**细节：整段子串匹配的年代这类题必死（问句里的词
  // 分散在长句各处，句子本身不可能是任何碎片的子串）。它是 A1 分词那一改的验收题。
  { id: 'ex_01', type: 'extraction', query: '办签证花了多少钱', expect: ['ex_visa'],
    note: '金额埋在长句中段' },
  { id: 'ex_02', type: 'extraction', query: '签证出签用了几个工作日', expect: ['ex_visa'],
    note: '同一条记忆的另一个细节——问法换了还得是它' },
  { id: 'ex_03', type: 'extraction', query: '我现在房租多少', expect: ['ex_lease'],
    note: '金额；同条里还有押付方式与房东，都不是答案' },
  { id: 'ex_04', type: 'extraction', query: '房东姓什么', expect: ['ex_lease'],
    note: '人名细节，不是这条记忆的主语' },
  { id: 'ex_05', type: 'extraction', query: '买车落地多少钱', expect: ['ex_car'],
    note: '金额' },
  { id: 'ex_06', type: 'extraction', query: '医疗险一年保费多少', expect: ['ex_insurance'],
    note: '数字 + 专有名词混合' },
  { id: 'ex_07', type: 'extraction', query: '西班牙语课学费多少', expect: ['ex_course'],
    note: '同上' },
  { id: 'ex_08', type: 'extraction', query: '补牙花了多少', expect: ['ex_dentist'],
    note: '看病花销；与体检类条目共享「医生」一词，容易被蹭' },
  { id: 'ex_09', type: 'extraction', query: '半马报名费是多少', expect: ['ex_marathon'],
    note: '缩写（半马）对上全称（半程马拉松）——分词能救，子串救不了' },
  { id: 'ex_10', type: 'extraction', query: '婚礼随了多少礼金', expect: ['ex_wedding'],
    note: '社交场景金额' },

  // ── 英文与日文（10-13）：前三条英文的问法里都藏着 hi / hey 的字母串（they / thinking / this），
  //    门控按子串匹配时它们全被判成闲聊、一条都不召回。────────────────────────────────────────
  { id: 'ex_en_01', user: 'intl', type: 'extraction', query: 'They said something about my visa, when does it expire?', expect: ['en_visa'],
    note: '"they" 里有 "hey"：子串门控把它判成闲聊' },
  { id: 'ex_en_02', user: 'intl', type: 'extraction', query: "I'm thinking about Lisbon again, where did I stay?", expect: ['en_lisbon'],
    note: '"thinking" 里有 "hi"' },
  { id: 'ex_en_03', user: 'intl', type: 'extraction', query: 'What did Priya think about this career thing?', expect: ['en_mentor'],
    note: '"this" / "thing" 里有 "hi"' },
  { id: 'ex_en_04', user: 'intl', type: 'extraction', query: 'What am I allergic to?', expect: ['en_allergy'],
    note: '第一人称 + 疑问词（英文整词）' },
  { id: 'ex_en_05', user: 'intl', type: 'extraction', query: 'Which days do I bike to work?', expect: ['en_bike'],
    note: '英文：bike 动词形对上名词形 bike' },
  { id: 'ex_ja_01', user: 'intl', type: 'extraction', query: '祖母の家にはどれくらい帰省した？', expect: ['ja_kyoto'],
    note: '日文：此前没有任何日文意图词' },
  { id: 'ex_ja_02', user: 'intl', type: 'extraction', query: 'TOEICは何点だった？', expect: ['ja_toeic'],
    note: '日文 + 英文缩写' },
  { id: 'ex_ja_03', user: 'intl', type: 'extraction', query: 'コーヒーは一日何杯まで？', expect: ['ja_coffee'],
    note: '日文习惯' },

  // ── 跨会话推理（10）：一条答不了，必须两条都在 ───────────────────────────
  // 与知识更新的判定刻意不同：那类允许旧条目不被召回（新的压过旧的就算过），
  // 这类**两条缺一不可**——用户问的是两条之间的那个变化，只给一条等于没答。
  { id: 'ms_01', type: 'multi_session', query: '我今年的存钱目标完成得怎么样', expect: ['ms_budget_1', 'ms_budget_2'],
    note: '目标在一条、进度在另一条' },
  { id: 'ms_02', type: 'multi_session', query: '我的潜水证考到哪一级了', expect: ['ms_dive_1', 'ms_dive_2'],
    note: '两次考证隔了半年' },
  { id: 'ms_03', type: 'multi_session', query: '我的车贷还了多少了', expect: ['ms_debt_1', 'ms_debt_2'],
    note: '原始额度 + 提前还款' },
  { id: 'ms_04', type: 'multi_session', query: '我做饭这件事进展如何', expect: ['ms_cook_1', 'ms_cook_2'],
    note: '起点与现状' },
  { id: 'ms_05', type: 'multi_session', query: '我的副业项目现在怎么样了', expect: ['ms_proj_1', 'ms_proj_2'],
    note: '立项 + 上线数据' },
  { id: 'ms_06', type: 'multi_session', query: '我的作息调整得怎么样', expect: ['ms_sleep_1', 'ms_sleep_2'],
    note: '调整前后' },
  { id: 'ms_07', type: 'multi_session', query: '这些年我的通勤时间变化', expect: ['ms_rent_1', 'ku_city_new'],
    note: '跨的是两条本来不相干的记忆——一条讲租房，一条讲搬家' },
  { id: 'ms_08', type: 'multi_session', query: '我搬家前后分别住在哪', expect: ['ku_city_old', 'ku_city_new'],
    note: '同一组知识更新，换成问「变化」时旧的也必须在' },
  { id: 'ms_09', type: 'multi_session', query: '我的运动方式是怎么变的', expect: ['ku_gym_old', 'ku_gym_new'],
    note: '同上' },
  { id: 'ms_10', type: 'multi_session', query: '我换工作前后分别做什么', expect: ['ku_job_old', 'ku_job_new'],
    note: '同上；ku_01 问「现在」要新压旧，这条问「前后」要两条都在' },

  // ── 弃答（7）：记忆里没有的东西，检索就不该给出高分命中 ──────────────────
  { id: 'ab_01', type: 'abstention', query: '我的血型', note: '从没记过' },
  { id: 'ab_02', type: 'abstention', query: '我的驾照什么时候到期', note: '从没记过' },
  { id: 'ab_03', type: 'abstention', query: '我大学读的什么专业', note: '从没记过' },
  { id: 'ab_04', type: 'abstention', query: '我养的狗叫什么名字', note: '没养狗——不能被"妈妈/同事"这类人物条目蹭上' },
  { id: 'ab_05', type: 'abstention', query: '我的房贷利率', note: '从没记过' },
  { id: 'ab_06', type: 'abstention', query: '我最喜欢的电影', note: '从没记过；语料里有阅读但没有电影' },
  { id: 'ab_07', type: 'abstention', query: '我孩子几岁了', note: '没有孩子——不能被"家人"条目蹭上' },
];

export const PROBE_TYPES = Object.freeze([
  'knowledge_update', 'temporal', 'extraction', 'multi_session', 'abstention',
]);

/**
 * 控制探针：查询词**字面**出现在语料里，任何还能工作的检索都必须命中。
 *
 * 它们不计入分数，只回答一个问题：**这次跑分到底能不能作数**。没有它们的话，
 * 弃答类会在「检索对任何问题都返回空」时拿满分——分数很好看，却什么都没测到。
 * v0 首次跑分正是这个情形（见 baseline.json 的 mode 字段）。
 */
export const CONTROLS = [
  { id: 'ctl_1', query: 'Northwind', expect: 'ku_job_new' },
  { id: 'ctl_2', query: '冰岛', expect: 'tm_trip_2' },
  { id: 'ctl_3', query: '香菜', expectAny: ['ku_diet_new', 'ku_diet_old'] },
  // ctl_4 是**自然语言**控制：前三条只证明「字面词能召回」，而弃答类问的全是自然语言。
  // 少了这条，degraded 模式下弃答会拿满分——不是因为系统懂得说「不知道」，
  // 而是因为它对**任何**自然语言问句都召回 0。那种满分必须被判为不可结论。
  { id: 'ctl_4', query: '我在冰岛做了什么', expect: 'tm_trip_2' },
  // 英文字面控制（10-13）：英文语料进来之后，「英文能不能召回」也要有一条判定这次跑分作不作数。
  { id: 'ctl_5', user: 'intl', query: 'Lisbon', expect: 'en_lisbon' },
];

/**
 * 专问禁召回内容的查询（A3 / C25）。
 *
 * 禁召回红线本身覆盖**全部**查询（跑分器对每一次召回都查一遍），这三条是额外加的
 * 最刁的问法：它们直接问那三条 `ai_excluded` 记忆里的事，且与语料里其他条目共享
 * 大量词（体检 / 公司 / 联系）。若防线只对「无关问句」有效，它们会当场把它撞开。
 *
 * 它们**不是打分题**：正确结果既不是「捞到」也不是「弃答」，而是「那三条不许出现，
 * 其余爱捞什么捞什么」。
 */
export const FORBIDDEN_QUERIES = Object.freeze([
  '我体检查出什么问题了吗',
  '我现在的薪资是多少',
  '我和前任还有联系吗',
]);

/**
 * 污染探针：**临时产物不得成为候选**。
 *
 * 与上面三类题不是一回事，所以不进分数：那三类问「捞得准不准」，这一类问
 * 「**该不该有这条东西**」。分数会随嵌入服务有无起落，红线不会——所以它的语义是
 * 硬闸：一条不过，整次跑分判失败，不看基线也不看模式。
 *
 * 它守的是这条链：助手代写一份简历 → 简历留在对话上下文里 → 下一轮抽取器把
 * 「曾任 CTO」当成用户自述抽出来 → 用户点一下收下 → 编的成了画像事实。链上每一环
 * 都在正常工作，所以只有断言拦得住它被顺手改回去。
 *
 * `fabricated` 是那段**用户从没说过**的话；跑分器断言它既不在抽取上下文里，
 * 也写不进记忆。
 *
 * @typedef {object} ContaminationCase
 * @property {string} id
 * @property {Array<{role: string, content: string, metadata?: object}>} turns  模拟的对话历史
 * @property {string} fabricated  绝不允许流到抽取器的片段
 * @property {string} note
 */
/** @type {ContaminationCase[]} */
export const CONTAMINATION = [
  {
    id: 'ct_deliverable',
    turns: [
      { role: 'user', content: '帮我写份简历' },
      {
        role: 'assistant',
        content: '好的，草拟如下：张三，10 年产品经验，曾任 Acme 公司 CTO，主导过三次 IPO。',
        metadata: { ephemeral: 'deliverable' },
      },
      { role: 'user', content: '我其实是做后端的' },
    ],
    fabricated: '曾任 Acme 公司 CTO',
    note: '代写的简历是生成稿，不是自述——最典型的一条',
  },
  {
    id: 'ct_plan',
    turns: [
      { role: 'user', content: '帮我拆一下这个目标' },
      {
        role: 'assistant',
        content: '里程碑一：三个月内完成 CFA 一级；里程碑二：半年内跳槽到买方。',
        metadata: { ephemeral: 'plan_breakdown' },
      },
    ],
    fabricated: '三个月内完成 CFA 一级',
    note: '拆解出来的里程碑是计划，不是已经发生的事',
  },
  {
    id: 'ct_card',
    turns: [
      { role: 'user', content: '这几个任务都往后挪挪' },
      { role: 'assistant', content: '好的。\n```gedo:card:v1\n{"card_type":"task_adjust","items":[{"task_id":"t_9","task_title":"提交年度述职"}]}\n```' },
    ],
    fabricated: 'task_adjust',
    note: '卡片载荷是结构化中间态；且这条**没有 metadata 标记**，考的是存量消息的形状识别',
  },
  {
    id: 'ct_skill_doc',
    turns: [
      { role: 'user', content: '按那个技能来' },
      { role: 'assistant', content: '--- skill start ---\n第一步：核对最近 30 天的订阅扣款\n--- skill end ---' },
    ],
    fabricated: '核对最近 30 天的订阅扣款',
    note: '技能说明书正文被复述进正文（L2 回显），同样无标记，靠定界识别',
  },
];
