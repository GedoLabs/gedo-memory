// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给外面的 AI 的话里，住址怎么遮。
 *
 * 共用脱敏器（persona/redactor.mjs）认住址只看字尾：两到六个汉字加「省市区县镇乡街道路号楼室单元」就遮，
 * 「周末去超市买猫粮」「十二月三号去体检」也中。这里多问一句：那一截里的每个字尾，是不是都属于一个平常词。
 * 都是才放过；有一个说不清，那一截照旧遮。所以共用规则遮得住的真地名，这里一个字都不少遮
 *（test/place-mask.test.mjs 拿几千个真地名逐字比）。
 *
 * 平常词不能见着就放：「成都市」里有「都市」，「桐庐县城」里有「县城」，「鼓楼上班」里有「楼上」。
 * 每个词都要看前面站的是什么、后面是不是接着一个地名；拿不准就不放。加词、加字之前先跑那份测试。
 *
 * 顺带补上共用规则漏掉的门牌：「3 栋 2 单元」「长安街 8 号」「221 Baker Street」。
 *
 * 分身对外、训练数据照旧走共用那份，一个字不松。只有这一份：旧树转出它。
 */
import { redact } from '../persona/redactor.mjs';

const words = (s) => s.trim().split(/\s+/);
const anyOf = (s) => `(?:${words(s).join('|')})`;
const endsIn = (s) => new RegExp(`${anyOf(s)}$`);

/** 共用规则认的那一截（不带后面的数字）。 */
const PLACE_RE = /[一-龥]{2,6}(?:省|市|区|县|镇|乡|街道|路|号|楼|室|单元)/g;
/** 「道」不是路的：味道、频道、茶道、道理。 */
const ROAD = '(?<![知味频通难报轨跑隧管渠河地柔拳花茶一说人车赤霸赛行剑书弓手气])道(?![路理歉具德教士长])';
/** 地名的字尾：共用规则认的那些，加上街、巷、村、园这类——它们不归共用规则管，和平常词挨着的时候照旧连着遮。 */
const TAIL_RE = new RegExp(`[省市区县镇乡路号楼室街巷村屯庄苑园墅坊厦寓]|(?<=单)元|(?<=新)城(?!市)|(?<=[台海港])湾|(?<=胡)同|(?<=广)场|${ROAD}`, 'g');

// ---- 平常词的前面能站什么 ----

/** 没有地名拿这些字收尾，它们后面的词就是平常话。加字之前先想有没有这么一条路：虎跑路、火把路、叶挺路、轻骑路。 */
const SURE = '(?:(?<!自)在|(?<!火)把|(?<!虎)跑|[的了着到去个些我你您他她它咱谁俩这哪每某各另很最较又只没别跟给看听说讲聊做找换租搬住买逛过绕穿走爬坐嫌怕吗吧呢啊呀]|[我你他她它咱]们)';
const SURE_RE = new RegExp(`${SURE}$`);
/** 这些字也有地名拿来收尾（求是、太和、怀来、先进）：它前面又是平常话、或者它就在开头，才算平常话。 */
const MOVE = /[有和回等进出来爱想那从靠沿让由像是就离往用及更以也且不已再而但或与对被还比]$/;
/** 大城市、老小区。那大、个旧是地名。 */
const KINDS = '新老旧大小好同全本多几';
const KIND = new RegExp(`(?<!那(?=大)|个(?=旧))[${KINDS}]$`);
/** 平常话的结尾：SURE 那些字，加上说时间、说人、说方位、说动作的常用说法。 */
const PLAIN = new RegExp(`(?:${SURE}|${anyOf(`
  人们 同学们 朋友们 [一这那哪几每某两][家种片间次] [这上下每]个月 小时
  今天 昨天 明天 后天 前天 每天 那天 当天 整天 白天 半天 早上 上午 中午 下午 傍晚 晚上 夜里 半夜 凌晨 周末 周[一二三四五六日天] 星期[一二三四五六日天] 上周 下周 本周 每周 今年 去年 明年 前年 每年
  最近 现在 以前 以后 之前 之后 后来 平时 时候 同时 年底 月底 饭后 暑假 寒假 假期 春节 过年 中秋 其实 其中 其他 其它
  大家 自己 我家 你家 他家 她家 朋友 同事 老板 客户 爸妈 妈妈 爸爸 爷爷 奶奶 外婆 外公 姥姥 孩子 儿子 女儿 老公 老婆 哥哥 姐姐 弟弟 妹妹 邻居 房东 室友
  附近 周边 旁边 隔壁 对面 门口 外面 里面 上面 下面 前面 后面 边上 沿途 远处 当地 本地 外地 各地
  喜欢 讨厌 离开 参观 介绍 研究 了解 熟悉 适应 面对 针对 讨论 选择 打算 准备 开始 继续 觉得 因为 如果 例如 成为 作为 关于 对于 位于 处于 由于 没有 只有 还有 所有 想念 怀念 告别 负责 经常 偶尔 整个 许多 很多 不少 任何 什么 哪些 多少 关心 关注 前往
  想从 想回 想进 要从 要回 都是 就是 还是 只是 总是 要是 可是 但是 全是 真是 算是 到处是 尤其是 特别是
`)})$`);

// ---- 平常词 ----

const SOME = '[一二两三四五六七八九十几这那哪每某整半多另]';
const ONE = '[一两几这那哪每某整另]';
const HERE = '公司 单位 学校 宿舍 小区 超市 商场 酒店 饭店 宾馆 餐厅 医院 家里 朋友家 办公室 工作室 会议室 教室 咖啡馆 便利店 健身房';
const ON_THE_WAY = '上班 下班 上学 放学 回家 通勤 出差 旅行 自驾 返程 回程 开车 骑车 坐车 骑行 徒步 跑步 散步 打车 楼下 十字 丁字 三岔';
/** 省名数得清：前面不是它们，「省钱」就是省钱。 */
const PROVINCE_END = '北西宁林江苏徽建东南川州肃海湾寧蘇東灣肅略亚克';
/**
 * [这组词, 前后能站什么]。缺省：上面 PLAIN 那些、MOVE、KIND，或者就在一截话的开头。另外：
 *   any   前面是什么都行
 *   free  前面还能站这些，它们再前面不管：「一线城市」本来就不是哪个地方的名字
 *   also  前面还能站这些，但它们再前面也得是平常话：「经济开发区」行，「宁波经济开发区」不行
 *   not   前面不能站这些字，站了就正好是真地名：新乡、和县、聊城市、个旧市、大顺路
 *   bare  只认 SURE，给一个字的用
 *   then  后面紧跟着这些就不算：「牛市」行，「牛市口」不行
 *   just  只认 also，给「山路」这种前面加个字就是路名的（沿山路、靠山路）
 */
const GROUPS = [
  ['超市 股市 上市 冰镇 故乡 误区 禁区 灾区 疫区 时区 赛区 考区 学区房 区块链 评论区 留言区 弹幕区 休息区 吸烟区 等候区 用餐区 零食区 生鲜区 自习区 儿童区 新手区 舒适区 安全区 工作区 无烟区 禁烟区 停车区 收银区 熟食区 走路 赶路 认路 迷路 绕路 跑路 半路 链路 红楼梦 单元测试 单元格 广场舞 条条大路 走投无路 缺省', { any: true, not: '虎' }],
  ['省钱 省心 省事 省力 省时 省得 省下 省着 省了 省出 省点 省略 省电 省油 省水 省吃俭用 节省 反省 能省就省 能省则省 不能省 省錢 省電', { any: true, not: PROVINCE_END }],
  ['全省 外省 跨省 省内 省外 省里 省会 省份'],
  ['城市 都市', { not: '聊', free: `${SOME}座 一线 二线 三线 四线 沿海 滨海 海滨 海边 沿江 内陆 陌生 现代 北方 南方 东部 西部 旅游 历史 文化 工业 主要 重要 普通 热门 不同 同一 国外 海外 国内 外国 欧洲 亚洲 中国 美国 日本 宜居 大型 回` }],
  ['市场 菜市场 市集 车市 熊市 楼市 市值 市价 市場 菜市場', { not: '旧', free: '比 海外 国外 国内 全球 就业 劳动力 资本 股票 证券 房产 房地产 消费 目标 细分 下沉 北美 欧洲 亚洲 东南亚 中国 美国 日本 产品 互联网 株式', also: '国际 海鲜 水产 农贸 花卉 跳蚤 二手 二手车 人才 旅游 软件 批发 建材 家具 电子 整体 公司' }],
  ['夜市 早市 集市 花市 牛市', { not: '旧', then: '口 桥 街 大街 巷 胡同', free: '比 海外 国外 国内 全球 资本 股票 欧洲 亚洲 东南亚 中国 美国 日本', also: '国际 海鲜 水产 花卉 跳蚤 二手' }],   // 牛市口、花市大街是地名
  ['市区 市中心 市民 市面 市里 市内 市外 市民广场 门市部 全市 本市', { not: '新旧大小', also: '城市 回' }],
  ['小区', { free: '高档 高端 封闭 封闭式 老旧 普通 同一个 回' }],
  ['社区', { free: '开发者 开源 网络 线上 线下 产品 技术 设计师 设计 读书 国外 海外 回' }],
  ['园区 校区 景区 街区 片区 郊区 山区 特区 专区 牧区 湾区 库区 远郊区 近郊区 住宅区 居民区 商业区 工业区 开发区 办公区 生活区 别墅区 富人区 服务区 产业园区 工业园区 科技园区 软件园区 创意园区 创业园区 全区', { also: '贫困 偏远 城市 经济 高速 回' }],
  ['厂区 城区 主城区', { not: KINDS }],
  ['地区', { also: '北方 南方 东部 西部 中部 沿海 内陆 贫困 偏远 农村 城市 不同 同一 国家 亚太 华东 华南 华北 华中 西南 西北 东北 江浙 长三角 珠三角 中东 欧美 热带 寒冷 干旱 高原' }],
  ['区别 区分 区域 区间', { not: '新老小', free: '本质 明显 主要 最大 怎么 如何 性别 价格 时间 核心 重点 办公 活动' }],
  ['县城 县里 县上 县内 全县', { not: '新和', free: `${SOME}座` }],
  ['小镇', { free: `${SOME}座`, also: '海边 北方 南方 沿海 边境 山里' }],
  ['镇上 镇里 镇子 全镇 城镇 乡镇 古镇', { not: '新老大旧和', free: `${SOME}座` }],
  ['镇定 镇静', { free: '更 保持 故作 强装 异常 十分 非常 比较 努力 要 得 能' }],
  ['家乡 老乡 同乡 他乡 异乡 回乡 返乡 还乡 水乡 城乡 下乡 梦乡 思乡', { not: KINDS, free: '知青 热爱 进入 回' }],
  ['乡下 乡村 乡愁 乡亲 乡土 乡音 乡间', { not: '新老同本全大', free: '城市 美丽 传统' }],
  ['路上 路边 路口 路过 路人 路灯 路况 路段 路面 路牌 路标 路子', { not: KINDS, free: ON_THE_WAY, also: `${SOME}条` }],
  ['路线 路線 路程 路途 路费 路由 路由器 路痴 路演 路径', { free: `${ON_THE_WAY} 旅游 学习 训练 成长 技术 产品 职业 投资 最佳 固定 公交 地铁`, also: `${SOME}条` }],
  ['马路 馬路', { not: `走跑那${KINDS}`, also: `${SOME}条 有条 修` }],
  ['公路 铁路 高速公路 高速路 鐵路', { not: `那${KINDS}`, also: `${SOME}条 有条 ${SOME}段 [一这那]部 海边 盘山 乡间 修` }],
  ['小路 大路 弯路 岔路 夜路', { not: `那${KINDS}`, also: `${SOME}条 有条 ${SOME}段 乡间` }],
  ['山路 水路', { just: true, also: `${SOME}条 有条 ${SOME}段 的 在 走 爬 盘` }],
  ['道路', { not: '大', free: '城市 人生 职业 艺术 创业 成长', also: `${SOME}条 高速` }],
  ['思路', { not: '多', free: '写作 写书 解题 产品 设计 投资 创作 项目 工作 经营 整体 基本 主要 整理 理清 梳理 打开 清晰 商业 创业 技术 研究 论文 运营 解决 条', also: '理 捋' }],
  ['出路 退路 活路 套路 销路 线路 电路 带路 问路 上路 線路', { free: '条 各种 唯一 网络 电话 家里 公交 地铁 旅游 集成 帮忙 开车 正式', also: '修 靠 留 找' }],
  ['门路 后路 来路 陆路 通路 進路 経路 航路 販路 岐路 旅路 家路', { not: KINDS, free: '条 比', also: '留 找' }],
  ['顺路', { not: `和${KINDS}`, free: '下班 上班 回家 正好 刚好' }],
  ['街道', { free: '热闹 安静 繁华', also: `${SOME}条` }],
  ['楼下 楼上 楼里 楼外 楼顶 楼道 楼层 楼梯 楼房 楼盘 楼主 上楼 下楼 爬楼 阁楼 茶楼 酒楼', { also: HERE }],
  ['大楼 高楼 写字楼 办公楼 教学楼 宿舍楼 居民楼 住院楼 门诊楼 实验楼', { free: `${ONE}[栋幢座]`, also: '公司 单位 学校 医院 大学 中学 小学' }],
  ['路', { bare: true, also: `${SOME}[条段]` }],
  ['一路', { bare: true, also: '喜欢' }],
  ['楼', { bare: true, also: `${ONE}[栋幢层] 隔壁 对面 旁边 前面 后面` }],
  ['单元', { bare: true, free: '教学 学习 业务 基本 最小 功能 处理 计算' }],
  ['省', { not: PROVINCE_END, free: '能 会 想 可以 多 真 太' }],
  ['市 区 县 镇 乡 街 村 巷 园', { bare: true }],
  ['逛街 上街 街上 街边 街头 步行街 大街 村里 村子 村口 村民 农村 山村 村庄 公园 校园 花园 幼儿园 动物园 植物园 游乐园 园子 台湾 海湾 公寓 别墅 庄园 街坊 作坊 胡同 广场', { free: '回' }],
];

/** 每个字尾 → 哪些平常词里有它、是词里的第几个字。长的词排前面。 */
const INDEX = new Map();
const everyday = [];
for (const [list, rule = {}] of GROUPS) {
  const before = { ...rule, not: rule.not || '', then: rule.then && new RegExp(`^${anyOf(rule.then)}`), free: rule.free && endsIn(rule.free), also: rule.also && endsIn(rule.also) };
  for (const word of words(list)) {
    if (word.length > 1) everyday.push(word);
    for (const m of word.matchAll(TAIL_RE)) INDEX.set(m[0], [...(INDEX.get(m[0]) || []), { word, at: m.index, before }]);
  }
}
for (const list of INDEX.values()) list.sort((a, b) => b.word.length - a.word.length);
const EVERYDAY = new RegExp(`(?:${everyday.sort((a, b) => b.length - a.length).join('|')})$`);

/** left＝一个词前面的那几个字（最多八个）；空的＝它就在一截话的开头。 */
const plainEnd = (left) => !left || PLAIN.test(left) || EVERYDAY.test(left);
function plain(left) {
  if (!left || PLAIN.test(left)) return true;
  const rest = left.slice(0, -1);
  if (MOVE.test(left)) return plainEnd(rest);                                                   // 公司和小区
  return KIND.test(left) && (plainEnd(rest) || (/[从回想进有像]$/.test(rest) && plainEnd(rest.slice(0, -1))));   // 在大城市、搬回小城市
}
function ordinaryBefore(left, { any, free, also, not, bare, just }) {
  if (!left) return true;
  if (not.includes(left.at(-1))) return false;
  if (any || free?.test(left)) return true;
  const more = also?.exec(left);
  if (more && plain(left.slice(0, more.index))) return true;
  if (just) return false;
  return bare ? SURE_RE.test(left) : plain(left);
}

// ---- 几号 ----

const NUM = '〇零一二三四五六七八九十百千两廿卅';
const DAY = '(?:(?:二十|三十|十|廿|卅)?[一二三四五六七八九]|二十|三十|十|廿|卅)';
const WEEKDAY = '周[一二三四五六日天]|星期[一二三四五六日天]|今天|明天|后天|昨天';
/** 「号」「室」前面是数字、天干、房楼栋这类，就是门牌；别的（账号、信号、办公室、教室）是平常词。 */
const DOOR_BEFORE = new RegExp(`(?:[${NUM}甲乙丙丁戊己庚辛壬癸房楼栋幢户层院区街巷弄村组屋铺室元]|门牌)$`);
const MONTH_DAY = new RegExp(`(?:^|[一二三四五六七八九十正腊冬这那上下每本当次隔个])月(?:底|初)?${DAY}$`);
const IS_DAY = new RegExp(`(?:今天|明天|后天|昨天|前天|那天|当天|生日|就|才|正好|刚好)是${DAY}$`);
/** 我二十号、周三五号：谁、哪天说在前头，后面接一个动作就算日子。 */
const WHOSE_DAY = new RegExp(`(?:[这等约我你您他她]|[我你他她]们|等到|号到|${WEEKDAY})${DAY}$`);
const SOME_DAY = new RegExp(`(?:^|[从到了])${DAY}$`);
const FIRST_DAY = new RegExp(`^${DAY}$`);
const TIME_AFTER = /^(?:那天|当天|早|上午|中午|下午|晚|凌晨|之前|之后|以前|以后|以内|左右|开始|截止|为止|结束|到期|到(?=[一二三四五六七八九十]+号)|发工资|出发|出差|请假|体检|搬家|开学|考试|见面|放假|的(?:航班|机票|车票|票|火车|高铁|飞机|会|课|考试|比赛|演出|面试|活动|行程|约|早|上午|中午|下午|晚))/;
const ACT_AFTER = /^[都才就再要去来回交还给跟和约见飞结有是](?!字)/;
const THING_AFTER = /^(?:会议室|教室|选手|方案)/;
const LINE = new RegExp(`(?:^|[^${NUM}])${DAY}$`);
/** 课本的第三单元，不是楼里的。 */
const LESSON = new RegExp(`第[${NUM}]{1,3}单$`);
const LESSON_AFTER = /^(?:的?(?:单词|课文|内容|作业|练习|语法|重点|知识|题)|[考测背学讲复练])/;
/** 「号」是不是平常的号：账号、信号；日子（十二月三号、我二十号的航班）；十号线、三号会议室。before＝这一截汉字前面的字。 */
function ordinaryNumber(left, right, before) {
  const nearPlace = () => before.replace(/[号室]/g, '').search(TAIL_RE) >= 0;                    // 「文三路，十二号就是我家」
  const digits = !left && before.match(/([0-9０-９]+)\s?$/);
  if (digits) {                                                                                // 9 点在 3 号会议室、5 号去办公室
    if (digits[1].length > 2 || Number(digits[1]) > 31 || nearPlace()) return false;
    return THING_AFTER.test(right) || TIME_AFTER.test(right) || ACT_AFTER.test(right);
  }
  if (!DOOR_BEFORE.test(left)) return true;
  if (THING_AFTER.test(right) || /^线/.test(right)) return LINE.test(left);
  if (/^[楼院栋幢弄门铺馆仓]/.test(right)) return false;
  if (MONTH_DAY.test(left)) return true;
  if (IS_DAY.test(left)) return /^[了吧吗呢]?$/.test(right);
  if (WHOSE_DAY.test(left)) return TIME_AFTER.test(right) || ACT_AFTER.test(right);
  if (nearPlace()) return false;
  return (SOME_DAY.test(left) && TIME_AFTER.test(right)) || (FIRST_DAY.test(left) && ACT_AFTER.test(right));
}

// ---- 后面是不是接着一个地名 ----

/** 平常词后面五个字之内还有说不清的字尾，就得隔着这样的字；不然「城市花园小区」「市场东路」会露出半个名字。 */
const RIGHT = /^(?:[的了在到去是里外内边旁附对离跟与或都也很太没不比等我你他她这有就才还再被把给让走]|门口|门前|楼下|周边|中间|后面|前面|上面|下面|一楼)/;
/** 名字自己以字尾开头的：镇江、市北、路桥、乡宁、街道口。「在镇」「的路」后面是它们就不是平常话。 */
const NAME_START = /^(?:镇[江海远平安康雄宁巴坪原赉沅川北南西东龙隆]|市[北南桥坪]|市中(?!心)|路[南北桥环氹]|乡[宁城]|楼[兰观塔德桥]|楼外楼|室韦|街道口)/;
const COUNT = '(?:分钟|小时|个|天|次|点|年|月|日|周|岁|人|位|名|块|元|万|千|公里|千米|米|折|%|％|号线|度|张|本|件|遍|倍|条|只|家|页|章|集|届|期|平|字|词|题|分|课)';
const COUNTED = new RegExp(`^${COUNT}`);

/** 一截连着的汉字里：spans＝说得清的字尾落在哪个平常词上 [起, 止)；open＝说不清的字尾在第几个字。从后往前看，前面的要用到后面的结果。 */
function read(run, before, after) {
  const open = [];
  const spans = [];
  const [, gap, digits, more] = after.match(/^(\s?)([0-9０-９]+)\s?(.{0,2})/) || [];
  const fits = (tail, to) => {
    const next = open.findLast((p) => p >= to);
    if (next === to || (next - to <= 5 && !RIGHT.test(run.slice(to, to + 2)))) return false;
    // 紧跟着数字的（办公室1201、单号 8837）照旧遮，「走路30分钟」不算；六位以上的数字另有规则遮
    return !(to === run.length && digits && digits.length < 6 && !COUNTED.test(more) && (!gap || '室楼号元区'.includes(tail)));
  };
  const lead = (to) => run.slice(Math.max(0, to - 8), to);
  for (const { 0: tail, index: at } of [...run.matchAll(TAIL_RE)].reverse()) {
    const named = NAME_START.test(run.slice(at, at + 3));
    const hit = INDEX.get(tail)?.find(({ word, at: k, before: rule }) => at >= k && run.startsWith(word, at - k)
      && !(named && k === 0 && (word.length === 1 || word === '街道')) && !rule.then?.test(run.slice(at - k + word.length)) && ordinaryBefore(lead(at - k), rule) && fits(tail, at - k + word.length));
    const left = lead(at);
    if (hit) spans.push([at - hit.at, at - hit.at + hit.word.length]);
    else if (fits(tail, at + 1) && ((tail === '号' && ordinaryNumber(left, run.slice(at + 1, at + 9), before))
      || (tail === '室' && left && !named && !DOOR_BEFORE.test(left))
      || (tail === '元' && LESSON.test(left) && LESSON_AFTER.test(run.slice(at + 1, at + 4))))) spans.push([at, at + 1]);
    else open.push(at);
  }
  return { open, spans };
}

// ---- 门牌 ----

const N = '[0-9０-９]';
const GAP = '[ \\t]{0,3}';
const HOUSE = '(?:号楼|號樓|号院|栋|棟|幢|座|弄|单元)';
const ROOM = `(?:${HOUSE}|号室|号|號|室|层|楼)`;
const NOT_CLASS = `(?!${GAP}(?:测|考|作业|练习|复习|的?(?:单词|课文|题)))`;
/** 3 栋 2 单元 501 室、12 弄 3 号、2 单元 501。 */
const CHAIN = `${N}{1,5}${GAP}${HOUSE}(?:${GAP}[-－—,，]?${GAP}(?:${N}{1,5}${GAP}${ROOM}|${N}{3,4}(?!${N}|${GAP}${COUNT})))+${NOT_CLASS}`;
/** 8 号 302 室。「12 月 3 号 2 单元」不算。 */
const PAIR = `(?<!月${GAP}${N}{0,2})${N}{1,5}${GAP}[号號]${GAP}${N}{1,5}${GAP}(?:号楼|栋|幢|单元|室)${NOT_CLASS}`;
/** 单独一个也认得出来的：5 号楼、12 弄、1201 室。「3 室 2 厅」不算。 */
const SINGLE = `${N}{1,4}${GAP}(?:号楼|號樓|号院|弄(?![好完坏丢错清懂脏])|丁目|番地|号室)|${N}{3,4}${GAP}室`;
/** 「3 栋」要看前面：阳光苑 3 栋、住在 3 栋。「一共 3 栋」「3 栋楼」是在数。 */
const BLOCK = `(?<=(?:[区苑园庄村城府墅邸湾庭里坊寓厦郡院轩阁居在住到进回去是])${GAP})${N}{1,3}${GAP}[栋棟幢](?!${GAP}(?:楼|房|别墅|建筑|大楼|小楼))`;
/** 长安街 8 号、弥敦道 100 号。 */
const STREET = `(?:街|巷|弄|胡同|坊|${ROAD})${GAP}${N}{1,5}${GAP}[号號](?!线)`;
const DOOR_RE = new RegExp(`([一-龥]{0,10})(${GAP})(?:(${STREET})|(?<![0-9０-９.,，])(?:${CHAIN}|${PAIR}|${SINGLE}|${BLOCK}))`, 'g');
/** 已经遮了住址，后面跟着的门牌一起遮：[ADDRESS] 138 号、[ADDRESS] 3-2-501、[ADDRESS]西新宿2-8-1。 */
const TRAILING = new RegExp(`\\[ADDRESS\\](?:[号號][楼院]?(?![码线召称]))?(?:${GAP}第?${GAP}(?:${N}{1,5}${GAP}(?:${ROOM}|丁目|番地|番)(?!线)|${N}{1,4}(?:[-－—‐]${N}{1,4}){1,3}(?!${N}|${GAP}${COUNT})))*`, 'g');
const TRAILING_JA = new RegExp(`\\[ADDRESS\\][一-龥ぁ-んァ-ヶー]{1,8}${N}{1,3}(?:[-－‐]${N}{1,4}){2,3}`, 'g');
const BETWEEN = new RegExp(`\\[ADDRESS\\]${GAP}${N}{1,5}${GAP}(?=\\[ADDRESS\\])`, 'g');
/** 名字从这些字后面开始：「住进阳光苑 3 栋」留着「住进」。 */
const NAME_STOP = /^.*[在住到进去于的了和从搬是回来他她我你们个家里也又就都还先再叫约见找]/;
const NOUN = endsIn(`${HERE} 地址`);

/** 221 Baker Street。后面这几种本身也是平常词（drive、way、place），名字和它都大写才算。 */
const EN_STREET = /\b(\d{1,5})(\s{1,3})((?:[a-z][\w'’-]{0,20}\s{1,3}){1,3})(street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln|drive|dr|way|place|pl|court|ct|crescent|cres)\b\.?/gi;
const EN_PLAIN = new Set('hour hours hr hrs minute minutes min mins second seconds day days night nights week weeks month months year years mile miles mi km kms kilometer kilometers kilometre kilometres meter meters metre metres block blocks lane way am pm more less other different new old long short big small time times people of the a an and or to on in at with from for by my your his her our their visit see saw call met'.split(' '));
const EN_UNIT = /#\d{2}-\d{2,4}\b/g;   // 新加坡的单元号
function enStreet(whole, number, _gap, names, kind, at, text) {
  const list = words(names);
  const capital = (w) => /^[A-Z]/.test(w);
  if (list.some((w) => EN_PLAIN.has(w.toLowerCase())) || /^\s+(?:trip|test|race)s?\b/i.test(text.slice(at + whole.length, at + whole.length + 12))) return whole;
  if (/^(?:19|20)\d\d$/.test(number) && /\b(?:in|since|by|until|during|after|before)\s+$/i.test(text.slice(Math.max(0, at - 8), at))) return whole;   // in 2019 Wall Street
  if (list.every(capital) && capital(kind)) return '[ADDRESS]';
  return list.length === 1 && /^(?:street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln)$/i.test(kind) ? '[ADDRESS]' : whole;
}

/** 以平常词收尾、那个词前面也是平常话：「周末逛街」是，「中关村大街」「阳光花园」不是。 */
const everydayEnd = (s) => {
  const word = s.match(EVERYDAY)?.[0];
  return !!word && plainEnd(s.slice(0, -word.length));
};
function maskDoors(text) {
  return text.replace(DOOR_RE, (whole, name, gap, street) => {
    const keep = name.match(NAME_STOP)?.[0] ?? '';
    if (street) return name === keep || everydayEnd((name + street[0]).slice(keep.length)) ? whole : `${keep}[ADDRESS]`;
    return NOUN.test(name) || everydayEnd(name) ? `${name}${gap}[ADDRESS]` : `${keep}${name === keep ? gap : ''}[ADDRESS]`;
  }).replace(EN_STREET, enStreet).replace(EN_UNIT, '[ADDRESS]')
    .replace(BETWEEN, '').replace(TRAILING_JA, '[ADDRESS]').replace(TRAILING, '[ADDRESS]');
}

// ---- 合起来 ----

/** 平常词先换成私用区的一个字，过完共用规则再换回来。原文里本来就有这种字的，直接按共用规则走。 */
const HELD = /[\ue000-\uf8ff]/g;
const HELD_MAX = 0x1900;

/**
 * 同 redact()，只有住址这一条不一样。
 * @param {string} text
 * @returns {{ text: string, changed: boolean, blocked: boolean }}
 */
export function redactOutside(text) {
  if (!text || typeof text !== 'string' || text.search(HELD) >= 0) return redact(text);
  const held = [];
  const guarded = text.replace(/[一-龥]+/g, (run, at) => {
    const hits = [...run.matchAll(PLACE_RE)];
    if (!hits.length) return run;
    const { open, spans } = read(run, text.slice(Math.max(0, at - 12), at), text.slice(at + run.length, at + run.length + 12));
    const hitAt = new Int32Array(run.length).fill(-1);
    hits.forEach((m, i) => hitAt.fill(i, m.index, m.index + m[0].length));
    const masked = new Set(open.map((p) => hitAt[p]));
    let out = '';
    let pos = 0;
    for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
      // 要遮的那一截从平常词中间起头的（市｜场在文三路），词照样留全；词的开头就在要遮的那一截里的，不留
      if (b <= pos || held.length >= HELD_MAX || (hitAt[a] >= 0 && masked.has(hitAt[a])) || !hitAt.subarray(a, b).some((i) => i >= 0)) continue;
      const from = Math.max(a, pos);
      out += run.slice(pos, from) + String.fromCharCode(0xe000 + held.push(run.slice(from, b)) - 1);
      pos = b;
    }
    return out + run.slice(pos);
  });
  const shared = redact(guarded);
  if (shared.blocked) return redact(text);   // 提到密码、密钥的，整条由调用方拦下
  const out = maskDoors(shared.text).replace(HELD, (c) => held[c.charCodeAt(0) - 0xe000]);
  return { text: out, changed: out !== text, blocked: false };
}
