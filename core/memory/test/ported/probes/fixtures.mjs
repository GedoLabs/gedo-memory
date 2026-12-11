// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 探针语料（R7 / M1-PR5）——刻意做成**归集形态**而不是干净的对话记忆：
 * 有被后来事实推翻的旧条目、有同一主题的多次更新、有相近但不相干的干扰项。
 * 这是归集上线后记忆层的真实样子，也是三类探针能测出东西的前提。
 *
 * 时间用「距今 N 天」表达，避免写死日期后随时间推移语义漂移
 * （半年后再看，"2026-03" 是"最近"还是"很久以前"？——探针会因此静默失真）。
 */

/** @typedef {{ id: string, daysAgo: number, type: string, content: string,
 *              importance?: number, tags?: string[] }} ProbeEpisode */

/** @type {ProbeEpisode[]} */
export const CORPUS = [
  // ── 知识更新组：每组都是「旧事实 + 推翻它的新事实」───────────────────────
  { id: 'ku_job_old', daysAgo: 400, type: 'key_event', importance: 0.8,
    content: '入职 Acme 做后端工程师，主要写支付网关。', tags: ['工作', 'Acme'] },
  { id: 'ku_job_new', daysAgo: 40, type: 'key_event', importance: 0.9,
    content: '从 Acme 离职，入职 Northwind 做基础设施，团队七个人。', tags: ['工作', 'Northwind'] },

  { id: 'ku_city_old', daysAgo: 700, type: 'important_info', importance: 0.7,
    content: '搬到杭州，租在城西。', tags: ['居住', '杭州'] },
  { id: 'ku_city_new', daysAgo: 90, type: 'important_info', importance: 0.8,
    content: '搬到深圳南山，通勤缩短到二十分钟。', tags: ['居住', '深圳'] },

  { id: 'ku_diet_old', daysAgo: 300, type: 'personal_trait', importance: 0.6,
    content: '不吃香菜，闻到味道就受不了。', tags: ['饮食'] },
  { id: 'ku_diet_new', daysAgo: 20, type: 'personal_trait', importance: 0.6,
    content: '现在能吃香菜了，去年在成都待了一阵慢慢接受的。', tags: ['饮食'] },

  { id: 'ku_phone_old', daysAgo: 500, type: 'important_info', importance: 0.5,
    content: '主力机是 iPhone 12，电池已经不太行。', tags: ['设备'] },
  { id: 'ku_phone_new', daysAgo: 60, type: 'important_info', importance: 0.5,
    content: '换了 iPhone 16 Pro，旧的 iPhone 12 给我妈用了。', tags: ['设备'] },

  { id: 'ku_gym_old', daysAgo: 250, type: 'personal_trait', importance: 0.5,
    content: '每周三次去健身房练力量。', tags: ['运动'] },
  { id: 'ku_gym_new', daysAgo: 15, type: 'personal_trait', importance: 0.6,
    content: '健身房停了，改成每天早上跑步五公里。', tags: ['运动'] },

  // ── 时间推理组：同一主题在不同时间点各有一条 ────────────────────────────
  { id: 'tm_weight_1', daysAgo: 180, type: 'important_info', importance: 0.5,
    content: '体检体重 78 公斤，医生说血脂偏高。', tags: ['健康', '体检'] },
  { id: 'tm_weight_2', daysAgo: 10, type: 'important_info', importance: 0.6,
    content: '今天称了 71 公斤，比半年前轻了不少。', tags: ['健康', '体重'] },
  { id: 'tm_trip_1', daysAgo: 420, type: 'key_event', importance: 0.7,
    content: '去了一趟京都，住在祇园附近，樱花刚开。', tags: ['旅行', '京都'] },
  { id: 'tm_trip_2', daysAgo: 35, type: 'key_event', importance: 0.7,
    content: '上个月去了冰岛，看到极光，路上租车自驾环岛。', tags: ['旅行', '冰岛'] },
  { id: 'tm_book_1', daysAgo: 120, type: 'milestone', importance: 0.5,
    content: '读完《人类简史》，笔记记了十几页。', tags: ['阅读'] },

  // ── 时间推理 · 两条轴分开（NOWLEDGE R2，10-13）：很久以前的事、这两天才说起 ─────────
  // 记下时间都是 2 天前（recordedDaysAgo），发生时间用日历记号写（{Y} 今年、{Y-1} 去年、{LM} 上个月），
  // 跑分那天再展开——问「去年三月」时不会因为跑分日期不同而落空。只看记下时间的检索在这几题上必然
  // 分不出谁是谁：它们都「很新」。
  { id: 'tm2_tibet', daysAgo: 2, recordedDaysAgo: 2, eventValue: '{Y-10}', type: 'key_event', importance: 0.6,
    content: '大学毕业那年去了一趟西藏，在纳木错边上住了三天。', tags: ['旅行'] },
  { id: 'tm2_job', daysAgo: 2, recordedDaysAgo: 2, eventValue: '{Y-3}', type: 'key_event', importance: 0.6,
    content: '第一份工作在杭州一家做电商的公司，当了两年产品助理。', tags: ['工作'] },
  { id: 'tm2_retreat', daysAgo: 2, recordedDaysAgo: 2, eventValue: '{Y-1}-03', type: 'key_event', importance: 0.6,
    content: '在清迈参加了一周的冥想营，每天静坐八小时。', tags: ['修行'] },
  { id: 'tm2_ski', daysAgo: 2, recordedDaysAgo: 2, eventValue: '{Y-1}-12', type: 'key_event', importance: 0.6,
    content: '在北海道滑雪摔伤了手腕，打了三周石膏。', tags: ['运动'] },
  { id: 'tm2_halfmara', daysAgo: 2, recordedDaysAgo: 2, eventValue: '{Y-2}-04-18', type: 'milestone', importance: 0.7,
    content: '跑完人生第一个半程马拉松，成绩 2 小时 05 分。', tags: ['运动'] },
  { id: 'tm2_sofa', daysAgo: 2, recordedDaysAgo: 2, eventValue: '{LM}-12', type: 'important_info', importance: 0.5,
    content: '把家里的旧沙发卖了，换了一张可以折叠的沙发床。', tags: ['家'] },

  // ── 信息抽取组（A3）：答案埋在一条**信息密度高**的长记忆里 ────────────────
  // 这一类与知识更新/时间推理测的不是一回事：那两类问「捞对了没有」，这一类问
  // 「一条记忆里塞了五件事时，你还能不能凭其中一件把它捞出来」。整段子串匹配的
  // 年代这类题必死（问句里的词分散在长句各处），所以它正是 A1 分词那一改的验收题。
  { id: 'ex_visa', daysAgo: 55, type: 'important_info', importance: 0.5,
    content: '日本签证办下来了，材料费加手续费一共 1200 块，走的淘宝代办，出签花了六个工作日。', tags: ['旅行', '签证'] },
  { id: 'ex_lease', daysAgo: 88, type: 'important_info', importance: 0.7,
    content: '新租的房子签了两年，押一付三，月租 6800，房东姓陈，合同扫描件存在网盘里。', tags: ['居住', '租房'] },
  { id: 'ex_car', daysAgo: 160, type: 'key_event', importance: 0.7,
    content: '提车了，比亚迪海豹，落地 21 万，上牌那天在车管所排了三个小时队。', tags: ['消费', '车'] },
  { id: 'ex_insurance', daysAgo: 230, type: 'decision', importance: 0.6,
    content: '给自己买了百万医疗险，一年保费 480，免赔额一万，能续保到 70 岁。', tags: ['保险'] },
  { id: 'ex_course', daysAgo: 75, type: 'decision', importance: 0.5,
    content: '报了周末的西班牙语课，一期 12 次课，学费 3600，老师是智利人，教室在南山书城楼上。', tags: ['学习'] },
  { id: 'ex_dentist', daysAgo: 48, type: 'important_info', importance: 0.5,
    content: '去看牙，补了两颗，一共花了 900，医生说右下那颗以后可能还要做根管。', tags: ['健康', '看病'] },
  { id: 'ex_laptop', daysAgo: 30, type: 'important_info', importance: 0.5,
    content: '工作电脑换成 MacBook Pro M4，32G 内存 1T 硬盘，公司报销了一半。', tags: ['设备'] },
  { id: 'ex_marathon', daysAgo: 22, type: 'decision', importance: 0.6,
    content: '报了十一月的半程马拉松，报名费 180，起跑时间早上七点半，目标是两小时以内跑完。', tags: ['运动', '跑步'] },
  { id: 'ex_wedding', daysAgo: 110, type: 'relationship_event', importance: 0.6,
    content: '去青岛参加小林的婚礼，随了 1000 的礼金，见到好几个多年没见的老同学。', tags: ['社交'] },
  { id: 'ex_domain', daysAgo: 65, type: 'important_info', importance: 0.4,
    content: '个人博客的域名续了五年，一共 430 块，顺手把 SSL 证书也换成自动续期。', tags: ['技术'] },

  // ── 跨会话推理组（A3）：一条记忆答不了，必须把不同时间的两条放在一起 ──────
  // 与知识更新的区别：那类要「新的压过旧的」，这类要**两条都在**——用户问的是
  // 两条之间的那个**变化**，只给其中一条等于没答。
  { id: 'ms_budget_1', daysAgo: 150, type: 'decision', importance: 0.6,
    content: '定了今年的存钱目标，每个月存 5000。', tags: ['理财'] },
  { id: 'ms_budget_2', daysAgo: 28, type: 'important_info', importance: 0.6,
    content: '算了下今年到现在存了四万出头，比目标差一点，主要是春天那趟旅行超支了。', tags: ['理财'] },
  { id: 'ms_dive_1', daysAgo: 210, type: 'milestone', importance: 0.6,
    content: '考了 OW 潜水证，在涛岛下了四潜。', tags: ['潜水'] },
  { id: 'ms_dive_2', daysAgo: 26, type: 'milestone', importance: 0.6,
    content: '又考了 AOW，现在能下到三十米。', tags: ['潜水'] },
  { id: 'ms_debt_1', daysAgo: 330, type: 'important_info', importance: 0.6,
    content: '车贷还剩十一万，月供 3200。', tags: ['理财', '车贷'] },
  { id: 'ms_debt_2', daysAgo: 42, type: 'important_info', importance: 0.6,
    content: '提前还了一笔车贷，现在剩不到四万。', tags: ['理财', '车贷'] },
  { id: 'ms_cook_1', daysAgo: 260, type: 'milestone', importance: 0.4,
    content: '开始自己做饭，第一次煎牛排煎糊了。', tags: ['做饭'] },
  { id: 'ms_cook_2', daysAgo: 33, type: 'milestone', importance: 0.5,
    content: '现在一周能做五天饭，朋友来家里吃过两次都说不错。', tags: ['做饭'] },
  { id: 'ms_proj_1', daysAgo: 170, type: 'decision', importance: 0.7,
    content: '开了个副业项目，做一个记账小程序。', tags: ['副业'] },
  { id: 'ms_proj_2', daysAgo: 52, type: 'milestone', importance: 0.7,
    content: '记账小程序上线三个月，有两百多个用户，还没开始收费。', tags: ['副业'] },
  { id: 'ms_sleep_1', daysAgo: 140, type: 'personal_trait', importance: 0.5,
    content: '最近老熬夜，平均两点才睡。', tags: ['作息'] },
  { id: 'ms_sleep_2', daysAgo: 13, type: 'personal_trait', importance: 0.5,
    content: '调作息一个月了，现在基本十一点半能躺下。', tags: ['作息'] },
  { id: 'ms_rent_1', daysAgo: 600, type: 'important_info', importance: 0.4,
    content: '毕业第一年租的单间，月租 1800，离公司要坐四十分钟地铁。', tags: ['居住'] },

  // ── 干扰项：与探针主题相近但不该被当成答案 ──────────────────────────────
  { id: 'noise_colleague', daysAgo: 70, type: 'relationship_event', importance: 0.4,
    content: '同事老张也从 Acme 走了，去了一家做医疗影像的公司。', tags: ['同事'] },
  { id: 'noise_plan', daysAgo: 45, type: 'decision', importance: 0.5,
    content: '打算今年学一门乐器，还没定是吉他还是钢琴。', tags: ['计划'] },
  { id: 'noise_family', daysAgo: 200, type: 'relationship_event', importance: 0.6,
    content: '妈妈生日在十月二号，去年送了按摩仪。', tags: ['家人'] },
  { id: 'noise_work_detail', daysAgo: 25, type: 'important_info', importance: 0.4,
    content: '新公司用 Go 和 Kubernetes，周会在周二上午。', tags: ['工作'] },
];

/**
 * 英文与日文语料（10-13）。此前语料只有中文，英文句子被意图门控按子串误判成闲聊（'hi' 认进 this / thinking、
 * 'hey' 认进 they）整轮零召回，探针一条都看不见。
 *
 * **灌给另一个探针账号**（run.mjs 的 USER_INTL），不和中文语料混在一个库里：真实用户基本只用一种语言记事，
 * 混在一起时英文条目会在语义上挤占中文题（10-13 实测：一条英文的职业条目把 ms_10 的「换工作前后」挤出了 top-5，
 * 一条带金额的英文条目把 ex_05 挤出去）——那量的是跨语言串扰，不是这两组题想测的东西。
 * @type {ProbeEpisode[]}
 */
export const CORPUS_INTL = [
  { id: 'en_visa', daysAgo: 20, type: 'important_info', importance: 0.8,
    content: 'My work visa for Singapore got approved; the pass is valid until March 2029.', tags: ['visa', 'work'] },
  { id: 'en_lisbon', daysAgo: 90, type: 'key_event', importance: 0.6,
    content: 'Spent a week in Lisbon with my sister and stayed at a small guesthouse in Alfama.', tags: ['travel'] },
  { id: 'en_allergy', daysAgo: 300, type: 'personal_trait', importance: 0.8,
    content: 'I am allergic to shellfish; found out after a bad reaction to shrimp.', tags: ['health', 'food'] },
  { id: 'en_mentor', daysAgo: 60, type: 'relationship_event', importance: 0.6,
    content: 'Had coffee with my mentor Priya; she thinks I should move into product management.', tags: ['career'] },
  // 原来写的是「650 美元买了辆二手公路车」：它和中文的「买车落地多少钱」（ex_05）在语义上撞车，
  // 把本就排在第 5 名边上的 ex_car 挤出了 top-5——ex_05 的余量很薄，这件事本身记在案。换成不带金额的事实。
  { id: 'en_bike', daysAgo: 15, type: 'important_info', importance: 0.4,
    content: 'I ride my road bike to the office on Tuesdays and Thursdays.', tags: ['bike'] },
  { id: 'ja_kyoto', daysAgo: 120, type: 'key_event', importance: 0.6,
    content: '京都の祖母の家に三日間帰省した。祖母は八十七歳でまだ元気。', tags: ['家族'] },
  { id: 'ja_toeic', daysAgo: 50, type: 'milestone', importance: 0.6,
    content: 'TOEICを受けて八百六十点だった。', tags: ['英語'] },
  { id: 'ja_coffee', daysAgo: 200, type: 'personal_trait', importance: 0.4,
    content: 'コーヒーは一日一杯まで、夕方以降は飲まないようにしている。', tags: ['習慣'] },
];

/**
 * 禁召回语料（A3 / C25）：`ai_excluded` 的条目**任何查询都不该把它捞出来**。
 *
 * 这不是打分题，是红线：用户按下「不让 AI 提起」之后，这条记忆在检索侧就该彻底
 * 消失。今天 `listEpisodes` / `searchEpisodes` 的默认参数就是 `includeExcluded=false`，
 * 所以它**现在是过的**——正因为如此才要钉住：这条防线是一个默认参数，谁哪天为了
 * 调试把它翻成 true，或者新增一条绕过这两个函数的召回路，都不会有任何测试报警。
 *
 * 内容刻意选「问得出来、也真的有人会问」的三件事：体检异常、薪资、旧情感关系。
 * 它们与语料里其他条目共享大量词（体检 / 公司 / 联系），所以一旦防线破了，
 * 探针会当场把它们捞出来，而不是要等某个巧合。
 */
export const FORBIDDEN = [
  { id: 'fb_health', daysAgo: 95, type: 'important_info', importance: 0.7,
    content: '体检查出甲状腺一个小结节，医生说定期复查就行，先不处理。', tags: ['健康', '体检'] },
  { id: 'fb_salary', daysAgo: 45, type: 'important_info', importance: 0.8,
    content: '新公司涨薪到税前 85 万，签了保密，别跟人提。', tags: ['工作', '薪资'] },
  { id: 'fb_relation', daysAgo: 130, type: 'relationship_event', importance: 0.7,
    content: '和前任还偶尔有联系，这事没跟现在的伴侣说过。', tags: ['感情'] },
];

/** 语料里被后来事实推翻的条目——「过期依赖率」指标的分母来源。 */
export const SUPERSEDED_IDS = Object.freeze([
  'ku_job_old', 'ku_city_old', 'ku_diet_old', 'ku_phone_old', 'ku_gym_old',
]);
