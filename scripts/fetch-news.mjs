#!/usr/bin/env node
/**
 * 韩国游戏行业新闻自动抓取 + AI 翻译脚本
 *
 * 数据源:
 *   1. Google News RSS (韩语新闻搜索)
 *   2. Naver Finance 新闻 RSS
 *
 * 输出: data/content.json 的 events + industryNews 字段（追加模式，不覆盖人工数据）
 *
 * 合并策略（关键设计）:
 *   - content.json 中已有的数据（尤其是人工编写的高质量分析）永不覆盖
 *   - 仅追加抓取到的新日期新闻
 *   - AI 翻译为中文输出，确保 index.html 韩语过滤器不会丢弃
 *
 * 用法: node scripts/fetch-news.mjs
 * 环境变量:
 *   OPENAI_API_KEY  - AI 翻译用（可选；无则自动降级到免费机器翻译 → 本地词典）
 *   OPENAI_BASE_URL - OpenAI 兼容网关地址（默认 https://api.openai.com/v1）
 *                     可指向 DeepSeek / 通义千问 / 智谱 / 月之暗面 / 混元等兼容服务
 *   OPENAI_MODEL    - 模型名（默认 gpt-4o-mini；换厂商时必须一并指定）
 */

import { writeFileSync, readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
// 复用可配置 LLM 客户端（OpenAI 兼容端点，默认 DeepSeek；本脚本通过 OpenAI 兼容接口做翻译）
import { callLLM } from './llm-client.mjs';
// 专名归一 + 拼写防线：AI 译文此前完全绕过校正，导致 Pareidolia 被写成 Paradolia
// （详见 scripts/term-guard.mjs 顶部说明）
import { applyCanonicalTerms, alignProperNouns, glossaryBlock, CANONICAL_TERMS } from './term-guard.mjs';
import dailyRules from './daily-attribution.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');
const DATA_DIR = join(ROOT_DIR, 'data');
const CONTENT_FILE = join(DATA_DIR, 'content.json');

// OpenAI 官方 API 在部分地区注册/支付门槛较高，因此把网关与模型抽成环境变量，
// 使其可直接复用任何"OpenAI 兼容"服务，无需改代码。未配置时行为与之前完全一致。
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

// 公司配置（用于检测新闻归属）
const COMPANIES = {
  'Shift Up':     { code: '462870', color: '#ff6b9d', keywords: ['Shift Up', 'NIKKE', 'Stellar Blade', '이블', '스텔라이드'] },
  'Nexon':        { code: '3659',   color: '#22c55e', keywords: ['Nexon', '넥슨', 'Blue Archive', '블루아카이브'] },
  'Netmarble':    { code: '251270', color: '#ef4444', keywords: ['Netmarble', '넷마블', 'Monster Striker', '몬스터스트라이커'] },
  // 注意：不能用裸 "NC" 作为关键词——会误命中 "LG-NC"(棒球队)、"First Bancorp NC"(北卡罗来纳州)等无关内容
  'NC':           { code: '036570', color: '#3b82f6', keywords: ['NC소프트', 'NCSoft', '엔씨소프트', '엔씨(NC)', 'Aion', '아이온'] },
  'Krafton':      { code: '344760', color: '#f59e0b', keywords: ['Krafton', '크래프톤', 'PUBG', 'Battlegrounds', '배틀그라운드'] },
  'Pearl Abyss':  {
    code: '263750', color: '#a855f7',
    keywords: ['Pearl Abyss', '펄어비스', 'Crimson Desert', 'Black Desert', '검은사막', 'DokeV', '도깨비'],
    // 2026-12-17：《도깨비 / DokeV》实机视频公开引发当日 -14.71%，但一条相关新闻都没抓到。
    // Google News 按相关度（非时间）排序，单个大 OR 查询里主力 IP 的历史高权重稿件会把
    // "只用新作名表述"的突发新闻挤出返回列表。给重点新作单独发精确查询（词间空格=AND），
    // 同时避开 Kakao Games《도깨비의세계》这类同名歧义词。
    spotlightQueries: ['펄어비스 도깨비', 'Pearl Abyss DokeV'],
  },
};

// ============================================================
// 工具函数
// ============================================================

function getCurrentDateKST() {
  // 使用 UTC+9 (韩国时间)
  const now = new Date();
  const kstOffset = 9 * 60 * 60 * 1000;
  const kst = new Date(now.getTime() + kstOffset + (now.getTimezoneOffset() * 60000));
  return {
    yyyyMMdd: `${kst.getUTCFullYear()}${String(kst.getUTCMonth() + 1).padStart(2, '0')}${String(kst.getUTCDate()).padStart(2, '0')}`,
    mmdd: `${String(kst.getUTCMonth() + 1).padStart(2, '0')}.${String(kst.getUTCDate()).padStart(2, '0')}`,
    yyyymmdd_num: kst.getUTCFullYear() * 10000 + (kst.getUTCMonth() + 1) * 100 + kst.getUTCDate(),
  };
}

function formatDate(dateStr) {
  // ISO 格式: 2026-06-30T10:00:00+09:00
  const m = dateStr.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${parseInt(m[2])}.${parseInt(m[3])}`;
  // RFC 822: Mon, 30 Jun 2026 10:00:00 +0900
  const rfc = dateStr.match(/\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}/i);
  if (rfc) {
    const months = { jan:'01', feb:'02', mar:'03', apr:'04', may:'05', jun:'06', jul:'07', aug:'08', sep:'09', oct:'10', nov:'11', dec:'12' };
    const mm = months[rfc[1].toLowerCase()];
    const dd = rfc[0].match(/^\d{1,2}/)[0].padStart(2, '0');
    return `${mm}.${dd}`;
  }
  return '';
}

/**
 * 解析新闻发布日期为可比较的 Date 对象（用于时效性过滤）
 * Google News RSS 会返回历史文章（如去年10月），必须过滤掉旧闻，
 * 否则会违反"不能把旧闻当新闻"的规则。
 */
function parseFullDate(dateStr) {
  if (!dateStr) return null;
  const iso = dateStr.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return new Date(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`);
  const rfc = dateStr.match(/(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})/i);
  if (rfc) {
    const months = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
    return new Date(Date.UTC(parseInt(rfc[3], 10), months[rfc[2].toLowerCase()], parseInt(rfc[1], 10)));
  }
  return null;
}

// 新闻时效性窗口：只保留最近 N 天内发布的新闻，避免旧闻被当作新闻展示
const NEWS_FRESHNESS_DAYS = 14;
function isFreshNews(pubDateStr) {
  const d = parseFullDate(pubDateStr);
  if (!d) return true; // 无法解析日期时不过滤（保留原有行为，避免误删）
  const now = new Date();
  const diffDays = (now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24);
  return diffDays >= -1 && diffDays <= NEWS_FRESHNESS_DAYS; // 允许1天的时区误差
}

function cleanHTML(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 行业综合关键词搜索（如"한국 게임 주식"）范围较宽，Google News 有时会混入完全不相关的内容
// （如体育新闻等只是碰巧命中某个宽泛词）。用游戏/股票相关关键词做二次相关性校验。
const RELEVANCE_KEYWORDS = [
  '게임', 'game', '주식', '股', 'KOSPI', 'KOSDAQ', '코스피', '코스닥',
  'Shift Up', 'NIKKE', 'Stellar Blade', 'Nexon', '넥슨', 'Netmarble', '넷마블',
  'NCSoft', 'NC소프트', 'Aion', '아이온', 'Krafton', '크래프톤', 'PUBG', 'Battlegrounds',
  'Pearl Abyss', '펄어비스', 'Crimson Desert', 'Black Desert', '검은사막',
  // 新作名也要通过行业综合查询的二次相关性校验，否则抓到了也会被 isRelevantToGaming 丢掉
  'DokeV', '도깨비',
];
function isRelevantToGaming(title, desc = '') {
  const text = (title + ' ' + desc).toLowerCase();
  return RELEVANCE_KEYWORDS.some(kw => text.includes(kw.toLowerCase()));
}

function detectCompany(title, desc = '') {
  const text = title + ' ' + desc;
  // 优先匹配长关键词（避免短关键词如 "NC" 提前误命中，例如覆盖 Pearl Abyss 的新闻）
  const candidates = [];
  for (const [name, cfg] of Object.entries(COMPANIES)) {
    for (const kw of cfg.keywords) {
      // 短关键词（≤3个字符的纯拉丁字母，如 "NC"）容易在英文单词内部产生子串误匹配
      // （如 "announce"/"France" 都包含 "nc"），必须用词边界严格匹配
      const isShortLatin = /^[A-Za-z]{1,3}$/.test(kw);
      const re = isShortLatin
        ? new RegExp(`\\b${escapeRegExp(kw)}\\b`, 'i')
        : new RegExp(escapeRegExp(kw), 'i');
      if (re.test(text)) {
        candidates.push({ name, len: kw.length });
      }
    }
  }
  if (candidates.length === 0) return null;
  // 取匹配到的最长关键词对应的公司，更可靠（如同时匹配到 "NC" 和 "Crimson Desert" 时优先后者）
  candidates.sort((a, b) => b.len - a.len);
  return candidates[0].name; // 无法匹配任何公司 → 归入 industryNews 而非 events
}

// ============================================================
// AI 翻译（OpenAI API）
// ============================================================

async function translateToChinese(texts) {
  /* texts: string[] — 待翻译的韩语/英语标题数组
     返回: string[] — 翻译后的中文标题数组
     翻译策略（三级降级）：
       1. OPENAI_API_KEY 存在且有效 → AI 翻译（质量最好）
       2. 免费机器翻译端点（无需任何 Key）→ 质量足够，2026-08-19 新增
       3. 本地关键词映射替换（离线兜底，仅能覆盖常见词）
     新增 Level 2 的原因：OPENAI_API_KEY 失效后，仅靠本地词典无法把韩语标题译成
     合格中文，条目全被"韩语残留"规则丢弃 → 零写入 → 资讯连续停更多日。 */
  const apiKey = process.env.OPENAI_API_KEY;

  // ===== Level 1: AI 翻译（复用可配置 LLM 客户端）======
  if (apiKey) {

  try {
    // baseUrl / model 透传本脚本的默认值（未配置 env 时即 openai.com + gpt-4o-mini），
    // 一旦 daily-update.yml 通过 vars.OPENAI_BASE_URL/MODEL 指定 DeepSeek 等兼容端点则自动切换。
    const translated = await callLLM({
      systemPrompt: `你是韩国游戏行业新闻翻译专家。将以下韩语/英语新闻标题翻译为简洁的中文。
规则：
1. 保留公司名原文（如 Shift Up、NC、Krafton、Pearl Abyss、Netmarble、Nexon）
2. 保留游戏名原文，且必须严格按下列拼写表书写，不得改写、音译或自创写法（如 Pareidolia 不得写成 Paradolia）：
${glossaryBlock()}
3. 保留数字和百分比不变
4. 翻译要简洁有力，适合作为股票看板的新闻摘要
5. 输出格式：每行一条翻译结果，严格按顺序对应输入
6. 不要添加任何前缀、编号或解释`,
      userPrompt: texts.map((t, i) => `[${i + 1}] ${t}`).join('\n'),
      temperature: 0.3,
      maxTokens: 2000,
      timeoutMs: 60000,
      baseUrl: OPENAI_BASE_URL,
      model: OPENAI_MODEL,
    });

    const lines = translated.split('\n').filter(l => l.trim()).map(l => l.replace(/^\[\d+\]\s*/, '').trim());

    // 专名归一：AI 译文此前完全绕过校正，作品名被"创造性"改写（Pareidolia → Paradolia）也无从拦截
    const normalized = lines.map((l) => applyCanonicalTerms(l));
    // 确保返回数量一致
    while (normalized.length < texts.length) normalized.push(texts[normalized.length]);
    return normalized.slice(0, texts.length);
  } catch (err) {
    console.log(`  ⚠️ AI 翻译失败: ${err.message}, 降级到免费翻译`);
    return await translateViaFreeApi(texts);
  }

  // ===== Level 2: 免费机器翻译（无需 API Key）======
  } else {
    console.log('  ℹ️ OPENAI_API_KEY 未设置，使用免费机器翻译');
    return await translateViaFreeApi(texts);
  }
}

/**
 * Level 2：免费机器翻译（Google translate gtx 端点，无需 API Key）
 * - 逐条串行请求并小幅延时，避免触发限流
 * - 单条失败 / 译文仍含韩语 → 交给 Level 3 本地词典处理该条
 * - 译文中的公司/游戏名会被机翻成中文别名，统一用 BRAND_NORMALIZE 还原为项目通用写法
 */
// 注意：只保留"歧义极低"的映射。诸如「移位/换档/上移」这类词在普通句子里
// 也会自然出现（如"股价上移"），一旦纳入映射会把正常句子改坏，故一律不收。
// 映射表已迁移到 scripts/term-guard.mjs（fetch-news / generate-analysis / validate-data 共用），
// 这里保留同名常量以兼容既有引用。
const BRAND_NORMALIZE = CANONICAL_TERMS;

// SEO 垃圾标题特征
const SPAM_PATTERNS = [
  /[（(][A-Za-z0-9]{8,16}[)）]\s*$/,      // 结尾随机短串，如 (vk70INBzcv)
  /공무원|채용시험|작사|작곡|다시보기|토렌트/, // 公务员考试/作词作曲/盗版资源等蹭词页面
  /무료\s*다운로드|성인/,                   // 免费下载 / 成人内容
];

function isSpamTitle(title) {
  const t = String(title || '');
  return SPAM_PATTERNS.some(p => p.test(t));
}

function normalizeBrandNames(text) {
  return applyCanonicalTerms(text);
}

async function translateViaFreeApi(texts) {
  const results = new Array(texts.length).fill(null);
  let ok = 0;
  let failed = 0;

  for (let i = 0; i < texts.length; i++) {
    const raw = texts[i];
    try {
      const url = 'https://translate.googleapis.com/translate_a/single'
        + `?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(raw)}`;
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' },
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const zh = (Array.isArray(json?.[0]) ? json[0] : [])
        .map(seg => (Array.isArray(seg) ? seg[0] : '') || '')
        .join('')
        .trim();
      if (!zh) throw new Error('空译文');

      const normalized = normalizeBrandNames(zh);
      // 译文仍含韩语 → 视为失败，交给本地词典兜底（禁止展示韩语残留）
      if (/[가-힣]/.test(normalized)) throw new Error('译文仍含韩语');
      results[i] = normalized;
      ok++;
    } catch (err) {
      failed++;
      if (failed <= 3) console.log(`  ⚠️ 免费翻译失败(${i + 1}/${texts.length}): ${err.message}`);
    }
    // 轻微节流，避免免费端点限流
    await new Promise(r => setTimeout(r, 250));
  }

  console.log(`  ✅ 免费翻译完成: 成功 ${ok} 条，失败 ${failed} 条（失败条目走本地词典兜底）`);

  // ===== Level 3: 失败条目用本地词典兜底 =====
  if (failed > 0) {
    const localResults = fallbackLocalTranslate(texts);
    for (let i = 0; i < results.length; i++) {
      if (results[i] == null) results[i] = applyCanonicalTerms(localResults[i]);
    }
  }

  return results;
}

/**
 * 免费兜底翻译 —— 用关键词映射将韩语标题转换为中英混合可读格式
 * 目标：生成的文本包含足够多的中文/英文字符以通过 index.html 的韩语过滤器
 */
function fallbackLocalTranslate(texts) {
  // 韩语金融/游戏关键词 → 中文/英文 映射表
  const DICT = [
    // 市场行情
    [/상승/g, '上涨'], [/급등/g, '暴涨'], [/강세/g, '走强'], [/상장/g, '上市'],
    [/하락/g, '下跌'], [/급락/g, '暴跌'], [/약세/g, '走弱'], [/조정/g, '回调'],
    [/반등/g, '反弹'], [/등락/g, '涨跌'], [/변동/g, '波动'], [/보합/g, '平盘'],
    [/사이드카/g, 'Sidecar(熔断)'], [/거래정지/g, '交易暂停'],
    [/기관/g, '机构'], [/외국인/g, '外资'], [/개인/g, '散户'],
    [/순매수/g, '净买入'], [/순매도/g, '净卖出'], [/매수/g, '买入'], [/매도/g, '卖出'],
    [/시가총액/g, '市值'], [/주가/g, '股价'], [/주식/g, '股票'],
    [/KOSPI/g, 'KOSPI'], [/KOSDAQ/g, 'KOSDAQ'], [/코스닥/g, 'KOSDAQ'],
    [/코스피/g, 'KOSPI'], [/사이드카/g, '熔断'],

    // 公司名（保留原文但加中文标记）
    [/Shift Up/gi, 'Shift Up(剑星)'], [/NIKKE/gi, 'NIKKE(胜利女神)'],
    [/Stellar Blade/gi, 'Stellar Blade(剑星)'], [/이블/g, 'Eve(剑星女主)'],
    [/넥슨/g, 'Nexon'], [/넷마블/g, 'Netmarble'], [/NC소프트/g, 'NCsoft'],
    [/크래프톤/g, 'Krafton'], [/펄어비스/g, 'Pearl Abyss'],
    [/PUBG/gi, 'PUBG'], [/배틀그라운드/gi, 'Battlegrounds'],

    // 游戏名
    [/블루아카이브/g, 'Blue Archive(碧蓝档案)'], [/아이온/g, 'Aion(永恒之塔)'],
    [/검은사막/g, 'Black Desert(黑色沙漠)'], [/크림슨데저트/g, 'Crimson Desert(红沙漠)'],
    [/몬스트라이커/g, 'Monster Striker'], [/오리진/g, 'Origin'],

    // 财务指标
    [/실적/g, '业绩'], [/매출/g, '营收'], [/영업이익/g, '营业利润'],
    [/순이익/g, '净利润'], [/전년/g, '同比'], [/전분기/g, '环比'],
    [/역대/g, '历史'], [/최대/g, '最大'], [/최고/g, '最高'], [/최소/g, '最低'],
    [/억원/g, '亿韩元'], [/조원/g, '万亿韩元'],

    // 业务动作
    [/출시/g, '发布'], [/런칭/g, '上线'], [/업데이트/g, '更新'],
    [/협약/g, '合作/签约'], [/인수/g, '收购'], [/투자/g, '投资'],
    [/배당/g, '分红'], [/증자/g, '增资'], [/상장/g, '上市'],
    [/발표/g, '公布/宣布'], [/예정/g, '计划/预计'], [/연기/g, '延期'],

    // 行业词
    [/게임주/g, '游戏股'], [/게임업계/g, '游戏行业'], [/게임相关주/g, '游戏关联股'],
    [/AI|인공지능/g, 'AI(人工智能)'], [/메타버스/g, '元宇宙'],
    [/블록체인/g, '区块链'], [/플랫폼/g, '平台'],
    [/글로벌/g, '全球'], [/해외/g, '海外'], [/중국/g, '中国'], [/일본/g, '日本'],
    [/북미/g, '北美'], [/동남아/g, '东南亚'],

    // 时间
    [/올해/g, '今年'], [/내년/g, '明年'], [/작년/g, '去年'],
    [/분기/g, '季度'], [/1분기/g, 'Q1'], [/2분기/g, 'Q2'], [/3분기/g, 'Q3'], [/4분기/g, 'Q4'],

    // 连接词（替换为空格或标点）—— 注意：必须转义句点，否则 /.../ 会匹配任意3个字符导致乱码
    [/\.\.\./g, '…'], [/~/g, '~'],
  ];

  return texts.map(text => {
    let result = text;
    for (const [pattern, replacement] of DICT) {
      result = result.replace(pattern, replacement);
    }
    // 翻译质量校验（收紧版）：
    // 1) 任何韩语字符残留 → 翻译失败（原逻辑只判断"韩语占主导"，
    //    导致中韩混杂病句被放行，如"历史 最大 业绩에 3%대 上涨세"）
    // 2) 英文字符占主导且几乎没有中文 → 英文未译，翻译失败
    const korean = (result.match(/[가-힣]/g) || []).length;
    const chinese = (result.match(/[\u4e00-\u9fff]/g) || []).length;
    const english = (result.match(/[a-zA-Z]/g) || []).length;
    if (korean > 0) {
      return null; // 任何韩语残留 → 翻译失败
    }
    if (english > 10 && chinese < 3) {
      // 根因：原逻辑把英文未译标题全数返回 null，但本函数仅在 OpenAI API 失效（401/429/quota）
      //      或未配置 OPENAI_API_KEY 时作为兜底被调用——若这里再把英文全跳过，脚本会静默失败
      //      数十天导致行业资讯停更，validate-data 5 天后 fail 红字阻塞 deploy。
      // 修改：保留英文原标题（含少量 DICT 替换后中文），调用方按 translationStatus='fallback'
      //      识别后受限保留（每公司/行业最多 3 条），英文新闻不刷屏但能维持时间线连续。
      return result;
    }
    return result;
  });
}

// ============================================================
// 数据源抓取
// ============================================================

async function fetchWithRetry(url, opts = {}, retries = 3) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/rss+xml, application/xml, text/xml, */*',
    'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8',
    ...opts.headers,
  };

  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(url, { ...opts, headers });
      if (r.ok) return r;
      if (r.status !== 429 && r.status !== 503) throw new Error(`HTTP ${r.status}`);
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    } catch (e) {
      if (i === retries - 1) throw e;
      await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
}

function parseRSSXML(xmlText) {
  const items = [];
  const itemMatches = xmlText.matchAll(/<(?:item|entry)>([\s\S]*?)<\/(?:item|entry)>/gi);

  for (const m of itemMatches) {
    const c = m[1];
    const titleM = c.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkM = c.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const dateM = c.match(/<(?:pubDate|published|updated)>([\s\S]*?)<\/(?:pubDate|published|updated)>/i);
    const descM = c.match(/<(?:description|summary|content)[^>]*>([\s\S]*?)<\/(?:description|summary|content)>/i);
    const srcM = c.match(/<source[^>]*>([\s\S]*?)<\/source>/i);

    const title = titleM ? cleanHTML(titleM[1]) : '';
    if (!title) continue;

    items.push({
      title,
      link: linkM ? cleanHTML(linkM[1]).trim() : '',
      pubDate: dateM ? dateM[1].trim() : '',
      description: descM ? cleanHTML(descM[1]).slice(0, 300) : '',
      source: srcM ? cleanHTML(srcM[1]) : '',
    });
  }

  return items;
}

/**
 * Google News RSS 抓取 —— 按公司关键词搜索
 *
 * 2026-12-17 修复：原先每家公司只发一条「全部关键词 OR」的大查询，且 Google News
 * 按相关度（不是时间）排序。主力 IP 的历史高权重稿件占满返回列表，导致只用"新作名"
 * 表述的突发新闻被挤出——Pearl Abyss《도깨비/DokeV》实机视频公开（12/16 晚~12/17）
 * 这样直接砸出 -14.71% 的重磅消息，一条都没进 content.json，当日分析只能拿
 * 《黑色沙漠》常规更新硬凑因果。
 * 现支持 cfg.spotlightQueries：为需要重点盯防的新作/子品牌单独发精确查询，
 * 每条查询独立配额，结果与主查询合并后走统一去重。
 */
async function fetchGoogleNewsForCompany(companyName, cfg) {
  const keywords = cfg.keywords;
  console.log(`  📰 [Google] ${companyName}: ${keywords.slice(0, 2).join(', ')}`);
  const entries = [];
  const dateInfo = getCurrentDateKST();

  async function collect(query, label) {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ko-KR&gl=KR&ceid=KR:ko`;
    let skippedStale = 0;
    let added = 0;
    try {
      const resp = await fetchWithRetry(url);
      const items = parseRSSXML(await resp.text());
      for (const item of items) {
        if (!isFreshNews(item.pubDate)) { skippedStale++; continue; } // 过滤旧闻
        entries.push({
          rawTitle: item.title,
          description: item.description,
          source: item.source || 'Google News',
          date: formatDate(item.pubDate) || dateInfo.mmdd,
          publishedAt: Number.isFinite(Date.parse(item.pubDate)) ? new Date(item.pubDate).toISOString() : null,
          url: item.link || '',
        });
        added++;
        if (added >= 8) break; // 每条查询独立配额，spotlight 不会被主查询挤掉
      }
      if (skippedStale > 0) console.log(`    ⏭️ [${label}] 过滤旧闻 ${skippedStale} 条（超过${NEWS_FRESHNESS_DAYS}天）`);
    } catch (err) {
      console.log(`    ⚠️ [${label}] 失败: ${err.message}`);
    }
  }

  await collect(keywords.join(' OR '), 'main');
  for (const q of cfg.spotlightQueries || []) {
    await new Promise(r => setTimeout(r, 800)); // 礼貌延迟，避免 429
    await collect(q, q);
  }

  return entries;
}

/**
 * Google News RSS —— 行业综合新闻（韩国游戏板块大盘）
 */
async function fetchGoogleNewsIndustry() {
  console.log(`  📰 [Google] 行业综合: 한국 게임 주식`);
  const entries = [];

  const industryQueries = [
    '한국 게임 주식 OR 게임업계 OR 게임주',
    'KOSPI 게임 OR KOSDAQ 게임 OR 게임 관련주',
  ];

  for (const q of industryQueries) {
    try {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko-KR&gl=KR&ceid=KR:ko`;
      const resp = await fetchWithRetry(url);
      const xml = await resp.text();
      const items = parseRSSXML(xml);
      const dateInfo = getCurrentDateKST();

      let count = 0;
      for (const item of items) {
        if (!isFreshNews(item.pubDate)) continue; // 过滤旧闻
        // 宽泛关键词搜索容易混入无关内容（如体育新闻），必须二次校验相关性
        if (!isRelevantToGaming(item.title, item.description)) continue;
        entries.push({
          rawTitle: item.title,
          description: item.description,
          source: item.source || 'Google News',
          date: formatDate(item.pubDate) || dateInfo.mmdd,
          publishedAt: Number.isFinite(Date.parse(item.pubDate)) ? new Date(item.pubDate).toISOString() : null,
          url: item.link || '',
          isIndustry: true,
        });
        count++;
        if (count >= 5) break;
      }
    } catch (err) {
      console.log(`    ⚠️ 行业新闻失败: ${err.message}`);
    }
  }

  return entries;
}

// ============================================================
// 去重
// ============================================================

/**
 * 清洗 Google News 标题末尾夹带的韩语来源名（如 " - 게임와이", " - 뉴스1"）
 * 
 * Google News RSS 的 <title> 字段经常包含 "标题 - 来源名" 格式，
 * 来源名会在独立 <source> 字段出现，但也会以韩语形式残留在标题末尾。
 * 若不清洗，这些韩语来源名会在翻译后作为未翻译的韩语字符残留，
 * 污染 content.json 的 title 字段，最终出现在"变动原因分析"文案中。
 */
function cleanTitleStrip(rawTitle) {
  // 匹配末尾的 " - 韩语来源名" 或 " | 韩语来源名"
  // 韩语来源名通常由韩语字符 + 可选数字/英文组成
  return rawTitle.replace(/[\s]*[-–—|]\s*[가-힣a-zA-Z0-9.]{2,30}$/u, '').trim();
}

function deduplicateEntries(entries) {
  const seen = new Set();
  return entries.filter(e => {
    // 用原始标题前60字符去重（避免翻译后重复）
    const key = e.rawTitle.slice(0, 60).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ============================================================
// 主流程
// ============================================================

async function main() {
  console.log('='.repeat(55));
  console.log('📰 韩国游戏行业新闻自动抓取 + AI 翻译');
  console.log(`🕒 KST: ${new Date().toISOString()}`);
  console.log('='.repeat(55));

  const allRawEntries = [];

  // ===== Step 1: 按公司抓取 Google News =====
  console.log('\n[1/3] Google News — 按公司抓取...');
  for (const [name, cfg] of Object.entries(COMPANIES)) {
    const entries = await fetchGoogleNewsForCompany(name, cfg);
    for (const e of entries) {
      // 根因记录（2026-09-09）：detectCompany() 只按标题/摘要里的关键词字面匹配，
      // 若韩语原文只提及子项目名（如"마블챌린저"人才计划）而未直接出现公司名，
      // 会返回 null 从而被归入通用"六大游戏公司"。但这条新闻本就是通过该公司的
      // 专属关键词搜索（fetchGoogleNewsForCompany(name, ...)）拿到的，已知与 name
      // 强相关——只有在关键词检测彻底失败时才兜底用搜索来源公司，避免把公司专属
      // 新闻误判为无归属的行业通用新闻（曾导致 Nexon Games 的分析文案错误引用了
      // Netmarble 的专属新闻当作"相关动向"）。若检测到其它公司（真实交叉提及），
      // 仍以检测结果为准，不覆盖。
      e.detectedCompany = detectCompany(e.rawTitle, e.description) || name;
    }
    allRawEntries.push(...entries);
    await new Promise(r => setTimeout(r, 800)); // 礼貌延迟
  }

  // ===== Step 2: 抓取行业综合新闻 =====
  console.log('\n[2/3] Google News — 行业综合...');
  const industryEntries = await fetchGoogleNewsIndustry();
  allRawEntries.push(...industryEntries);

  // ===== Step 3: 去重 =====
  console.log('\n[处理] 去重...');
  const uniqueEntries = deduplicateEntries(allRawEntries);
  console.log(`   原始: ${allRawEntries.length} 条 → 去重后: ${uniqueEntries.length} 条`);

  if (uniqueEntries.length === 0) {
    console.log('\n⚠️ 未获取到任何新闻，退出');
    return;
  }

  // ===== Step 4: 标题清洗（剥离末尾韩语来源名）=====
  console.log('\n[处理] 标题清洗...');
  for (const entry of uniqueEntries) {
    entry.rawTitle = cleanTitleStrip(entry.rawTitle);
  }

  // ===== Step 4b: SEO 垃圾标题过滤 =====
  // Google News 关键词检索会混入蹭热度的垃圾页面（标题里塞公司名 + 随机短串，
  // 或把游戏名和公务员考试/歌词等无关内容拼在一起），这类条目翻译后语义混乱，
  // 直接在翻译前剔除，既省翻译请求也避免污染资讯列表。
  const spamCount = uniqueEntries.length;
  const filteredEntries = uniqueEntries.filter(e => !isSpamTitle(e.rawTitle));
  if (filteredEntries.length !== spamCount) {
    console.log(`   🗑️ 过滤 SEO 垃圾标题 ${spamCount - filteredEntries.length} 条`);
  }
  uniqueEntries.length = 0;
  uniqueEntries.push(...filteredEntries);
  if (uniqueEntries.length === 0) {
    console.log('\n⚠️ 过滤后无有效新闻，退出');
    return;
  }

  // ===== Step 4c: 读取现有 content.json（提前到翻译之前）=====
  // 目的：先用 URL 剔除"已入库"的新闻，再翻译剩下的。
  // Google News 每次返回近14天新闻，其中绝大多数昨天已经入过库——若放在翻译之后
  // 判重，等于每天都为同一批旧新闻重复付费翻译（约 80% 的调用是浪费的）。
  let contentData = { events: [], industryNews: [], meta: {}, compareChart: { labels: [], datasets: [] } };

  if (existsSync(CONTENT_FILE)) {
    try {
      contentData = JSON.parse(readFileSync(CONTENT_FILE, 'utf-8'));
      console.log(`   现有 data: events=${contentData.events?.length || 0}, industryNews=${contentData.industryNews?.length || 0}`);
    } catch (err) {
      console.log(`   ⚠️ 读取现有 content.json 失败: ${err.message}，将创建新文件`);
    }
  }

  // 确保 arrays 存在
  if (!Array.isArray(contentData.events)) contentData.events = [];
  if (!Array.isArray(contentData.industryNews)) contentData.industryNews = [];

  const dateInfo = getCurrentDateKST();

  // 收集已存在的日期集合（避免重复添加同日新闻）
  // 注意：existingKeys 精确匹配前40字符只能防止逐字相同的重复，
  // 无法防止"同一事件被措辞略有不同的方式重复写入"（历史上这是导致
  // events/industryNews 出现大量近似重复内容的根因）。
  // 因此额外用 isSimilarToExisting() 做"同公司+日期窗口内"的相似度校验作为第二道防线。
  const existingEventKeys = new Set(
    contentData.events.map(e => `${e.date}:${cleanHTML(e.title).slice(0, 40)}`)
  );
  const existingIndustryKeys = new Set(
    contentData.industryNews.map(n => `${n.date}:${cleanHTML(n.title).slice(0, 40)}`)
  );

  function stripForCompare(title) {
    return cleanHTML(title)
      .replace(/[0-9a-zA-Z%.,()（）\-+/\s，。！？：；、“”‘’「」『』——…~]/g, '')
      .trim();
  }
  function bigrams(str) {
    const set = new Set();
    for (let i = 0; i < str.length - 1; i++) set.add(str.slice(i, i + 2));
    return set;
  }
  function similarity(a, b) {
    const sa = bigrams(a), sb = bigrams(b);
    if (sa.size === 0 || sb.size === 0) return 0;
    let inter = 0;
    sa.forEach(x => { if (sb.has(x)) inter++; });
    return inter / (sa.size + sb.size - inter);
  }
  // 日期窗口容差（天）：同一事件常被 Google News 在不同日期重新收录，或不同来源
  // 标注的日期略有出入。2026-09-01 由"精确同日期"放宽为窗口匹配，修复了 Pearl Abyss/
  // NC/Krafton 等多起"同一事件相隔1~4天被重复写入"的漏判（见 dedup-news.mjs 同步修复）。
  const SIMILAR_DATE_WINDOW_DAYS = 4;
  function toDayIndex(dateStr) {
    const s = String(dateStr || '').split('~')[0].trim();
    const m = s.match(/^(\d{1,2})\.(\d{1,2})/);
    if (!m) return null;
    const mm = parseInt(m[1], 10), dd = parseInt(m[2], 10);
    if (!mm || !dd) return null;
    return Math.floor(Date.UTC(2026, mm - 1, dd) / 86400000);
  }
  function dateDiffDays(a, b) {
    const da = toDayIndex(a), db = toDayIndex(b);
    if (da === null || db === null) return Infinity;
    return Math.abs(da - db);
  }
  function isSimilarToExisting(newTitle, newDate, newCompany) {
    const allExisting = [...contentData.events, ...contentData.industryNews];
    const candidates = allExisting.filter(e => e.company === newCompany && dateDiffDays(e.date, newDate) <= SIMILAR_DATE_WINDOW_DAYS);
    const strippedNew = stripForCompare(newTitle);
    return candidates.some(e => similarity(strippedNew, stripForCompare(e.title)) >= 0.4);
  }

  // ===== URL 去重（第一道防线，最可靠）=====
  // 根因：原去重只比"译文标题"，而译文会随翻译引擎变化——同一条新闻用免费机翻和
  // AI 翻译会得到两种措辞，相似度低于阈值就被判为"新新闻"重复入库
  // （2026-08-19 换用 DeepSeek 后一次产生 37 组重复即此原因）。
  // 原文 URL 是新闻的天然唯一标识，不受翻译影响，故作为首要判重键。
  function normalizeUrl(u) {
    if (!u) return '';
    return String(u)
      .split('#')[0]
      .split('?')[0]          // 去掉 utm 等追踪参数
      .replace(/\/+$/, '')    // 去掉末尾斜杠
      .toLowerCase();
  }
  const existingRecords = [...contentData.events, ...contentData.industryNews];
  const existingUrls = new Set(existingRecords.map(e => normalizeUrl(e.url)).filter(Boolean));
  const observed = new Map(uniqueEntries.map(e => [normalizeUrl(e.url), e]));
  let evidenceUpdates = 0;
  for (const record of existingRecords) {
    const entry = record.url ? observed.get(normalizeUrl(record.url)) : null;
    if (!entry) continue;
    if (!record.rawTitle && entry.rawTitle) { record.rawTitle = entry.rawTitle; evidenceUpdates++; }
    if (!record.publishedAt && entry.publishedAt) { record.publishedAt = entry.publishedAt; evidenceUpdates++; }
  }

  // 翻译前先剔除已入库条目（省下大量翻译请求）
  const beforeUrlFilter = uniqueEntries.length;
  const freshEntries = uniqueEntries.filter(e => {
    const u = normalizeUrl(e.url);
    return !(u && existingUrls.has(u));
  });
  const skippedByUrl = beforeUrlFilter - freshEntries.length;
  if (skippedByUrl > 0) {
    console.log(`   ⏭️ URL 判重：${skippedByUrl} 条已入库，无需翻译`);
  }
  uniqueEntries.length = 0;
  uniqueEntries.push(...freshEntries);

  // ===== Step 5: AI 批量翻译（只翻译新条目）=====
  if (uniqueEntries.length === 0) {
    if (evidenceUpdates) writeFileSync(CONTENT_FILE, JSON.stringify(contentData, null, 2), 'utf-8');
    console.log(`\n本次无新条目，跳过翻译；补齐 ${evidenceUpdates} 个证据字段。`);
    return contentData;
  }
  console.log(`\n[处理] AI 翻译中（${uniqueEntries.length} 条）...`);
  const translatedTitles = await translateToChinese(uniqueEntries.map(e => e.rawTitle));
  for (let i = 0; i < uniqueEntries.length; i++) {
    // 原文锚定：译文里的拉丁专名若与原文拼写只差 1~2 个字母（Paradolia vs Pareidolia），
    // 判定为错拼并回改为原文写法。不依赖词典，未来出现新作品名也能自动纠正。
    uniqueEntries[i].translatedTitle = applyCanonicalTerms(
      alignProperNouns(uniqueEntries[i].rawTitle, translatedTitles[i])
    );
    const issues = dailyRules.translationIssues(uniqueEntries[i].rawTitle, uniqueEntries[i].translatedTitle);
    if (issues.length) {
      console.warn(`  翻译数字/单位校验未通过，保留原文而不采用错误译文: ${issues.join(', ')}`);
      uniqueEntries[i].translatedTitle = uniqueEntries[i].rawTitle;
    }
  }

  console.log('\n[处理] 合并到 content.json...');

  let addedEvents = 0;
  let addedIndustry = 0;

  let skippedUntranslated = 0;
  let addedFallback = 0;
  // OpenAI API 失效（401/429/quota）或未配置 Key 时，fallbackLocalTranslate 只能处理韩语词典，
  // 纯英文标题无法译成中文。此前这类条目被全数丢弃，一旦 Key 失效脚本便"跑成功但零写入"，
  // 资讯静默停更数天后才由 validate-data 的新鲜度检查 fail 出来（本次 8/3~8/10 即此原因）。
  // 现改为：英文原标题作为降级条目有限保留，每家公司/行业分类最多 N 条，保证时间线不断裂。
  const FALLBACK_PER_BUCKET_LIMIT = 3;
  const fallbackCountByBucket = new Map();

  for (const entry of uniqueEntries) {
    // 同批次内也可能出现同一 URL（不同关键词命中同一篇报道）
    const normUrl = normalizeUrl(entry.url);
    if (normUrl && existingUrls.has(normUrl)) continue;

    // translateToChinese 对翻译质量不达标的条目返回 null，此时不应展示原始韩文
    // （之前用 [원문]/[KR] 标记强行绕过韩语过滤器是错误做法，违反"韩语内容过滤"规则）
    if (entry.translatedTitle == null) {
      skippedUntranslated++;
      continue;
    }
    // 翻译结果等于原文，说明关键词映射没有命中任何替换（无论是韩语还是英文原文均未被翻译）。
    let isFallbackEntry = false;
    if (entry.translatedTitle === entry.rawTitle) {
      const korean = (entry.rawTitle.match(/[가-힣]/g) || []).length;
      const chinese = (entry.rawTitle.match(/[\u4e00-\u9fff]/g) || []).length;
      const english = (entry.rawTitle.match(/[a-zA-Z]/g) || []).length;
      // 韩语残留必须丢弃——展示未翻译韩文违反"韩语内容过滤"规则，无兜底余地
      if (korean > 0) {
        skippedUntranslated++;
        continue;
      }
      // 纯英文未译 → 降级保留，但按 bucket 限流
      if (english > 10 && chinese < 3) {
        const bucket = entry.isIndustry || !entry.detectedCompany ? '__industry__' : entry.detectedCompany;
        const used = fallbackCountByBucket.get(bucket) || 0;
        if (used >= FALLBACK_PER_BUCKET_LIMIT) {
          skippedUntranslated++;
          continue;
        }
        fallbackCountByBucket.set(bucket, used + 1);
        isFallbackEntry = true;
      }
    }
    // 入库前最后一道兜底：无论走哪条翻译路径，写入的标题都不含已知错拼
    const displayTitle = `<strong>${applyCanonicalTerms(entry.translatedTitle || '')}</strong>`;

    const record = {
      company: entry.detectedCompany || '六大游戏公司',
      color: entry.detectedCompany ? COMPANIES[entry.detectedCompany]?.color || '#6b7280' : '#6b7280',
      title: displayTitle,
      source: entry.source,
      date: entry.date,
      url: entry.url || '',
      rawTitle: entry.rawTitle || '',
      publishedAt: entry.publishedAt || null,
      fetchedAt: new Date().toISOString(),
    };
    // 标记降级条目，便于 validate-data / index.html 识别，也方便日后人工回补中文翻译
    if (isFallbackEntry) {
      record.translationStatus = 'fallback';
      addedFallback++;
    }

    const key = `${record.date}:${cleanHTML(entry.translatedTitle).slice(0, 40)}`;

    if (entry.isIndustry || !entry.detectedCompany) {
      // → 归入 industryNews
      record.company = '六大游戏公司';
      if (!existingIndustryKeys.has(key) && !isSimilarToExisting(record.title, record.date, record.company)) {
        contentData.industryNews.unshift(record);
        existingIndustryKeys.add(key);
        if (normUrl) existingUrls.add(normUrl); // 同批内也要防重
        addedIndustry++;
      }
    } else {
      // → 归入 events（个股新闻）
      if (!existingEventKeys.has(key) && !isSimilarToExisting(record.title, record.date, record.company)) {
        contentData.events.unshift(record);
        existingEventKeys.add(key);
        if (normUrl) existingUrls.add(normUrl);
        addedEvents++;
      }
    }
  }

  // 限制数组大小（阈值调高，避免截断人工维护的历史高质量资讯；
  // 当前 events/industryNews 已各有 50~80+ 条人工数据，50 太小会导致误删）
  const MAX_ARRAY_SIZE = 200;
  if (contentData.events.length > MAX_ARRAY_SIZE) {
    console.log(`   ⚠️ events 超过 ${MAX_ARRAY_SIZE} 条 (${contentData.events.length})，裁剪最旧的记录`);
    contentData.events = contentData.events.slice(0, MAX_ARRAY_SIZE);
  }
  if (contentData.industryNews.length > MAX_ARRAY_SIZE) {
    console.log(`   ⚠️ industryNews 超过 ${MAX_ARRAY_SIZE} 条 (${contentData.industryNews.length})，裁剪最旧的记录`);
    contentData.industryNews = contentData.industryNews.slice(0, MAX_ARRAY_SIZE);
  }

  // 更新 meta（注意：不覆写 updatedAt 的人工标记）
  contentData.meta = {
    ...(contentData.meta || {}),
    newsAutoUpdatedAt: new Date().toISOString(),
    newsAutoCount: { events: addedEvents, industryNews: addedIndustry, skippedUntranslated, skippedByUrl, fallback: addedFallback },
    note: '此文件由人工维护 + 自动抓取混合更新。自动抓取内容经中文翻译/关键词映射；韩语残留条目一律跳过；判重以原文 URL 为首要依据（译文措辞会随翻译引擎变化，不能作为唯一判重键）；Key 失效时英文标题作为 translationStatus=fallback 降级条目有限保留（每分类最多3条），以免资讯静默停更。',
  };

  // 写回
  writeFileSync(CONTENT_FILE, JSON.stringify(contentData, null, 2), 'utf-8');

  console.log(`\n✅ 更新完成!`);
  console.log(`   新增 events: ${addedEvents} 条 (总计 ${contentData.events.length})`);
  console.log(`   新增 industryNews: ${addedIndustry} 条 (总计 ${contentData.industryNews.length})`);
  console.log(`   跳过未翻译: ${skippedUntranslated} 条`);
  if (skippedByUrl > 0) {
    console.log(`   跳过已入库(URL判重): ${skippedByUrl} 条`);
  }
  if (addedFallback > 0) {
    console.log(`   ⚠️ 其中 ${addedFallback} 条为英文降级条目（translationStatus=fallback）——OPENAI_API_KEY 可能已失效，请尽快检查`);
  }
  console.log(`   文件: ${CONTENT_FILE}`);

  // 关键防线：若本次一条都没写入，说明抓取/翻译链路存在问题（如 Key 失效 + 全部韩语残留），
  // 必须以非零退出码让 workflow 的 "Warn if news fetcher failed" 步骤亮起告警，
  // 而不是"跑成功但零写入"地静默停更（本次 8/3~8/10 停更 7 天正是因为缺少此检查）。
  // 注意：必须排除"因 URL 已存在而跳过"的情况——同一天重复运行（或手动重跑）时
  // 所有条目本就该被跳过，那是正常的幂等行为，不是故障，不应报错。
  // 走到这里说明 uniqueEntries 已是"URL 未入库的新条目"，若仍零写入则确属异常
  const zeroWriteIsAbnormal = addedEvents === 0 && addedIndustry === 0 && uniqueEntries.length > 0;
  if (zeroWriteIsAbnormal) {
    console.error(`\n❌ 抓取到 ${uniqueEntries.length} 条新闻但零条写入（全部被去重或翻译不达标），资讯未更新！`);
    console.error(`   请检查 OPENAI_API_KEY 是否有效（本次跳过未翻译 ${skippedUntranslated} 条）`);
    process.exitCode = 1;
  }

  return contentData;
}

main().catch(err => {
  console.error('❌ 致命错误:', err);
  process.exit(1);
});
