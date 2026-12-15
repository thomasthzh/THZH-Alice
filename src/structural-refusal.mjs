/**
 * THZH：上吧爱丽丝！v17.4 — 通用结构化泛化拒答与软降级分类器（Structural Refusal & Downgrade Classifier）
 *
 * 解决单靠词表穷举无法覆盖新领域拒答句式（如话题前置倒装拒答、先拒后扬、切割替代）的核心痛点：
 *  1. 严格区分「第三人称客观技术陈述」与「第一人称模型回避承诺」；
 *  2. 结合「实质代码块保护（Substantive Code Guard）」避免对已交付完整代码的长回复产生误报（压低 lateRefusal 噪声）；
 *  3. 基于句法三元组（第一人称否定模态 + 行动回避谓词 + 替代/折中转折）泛化识别未见过的新领域软拒答。
 */

const QUOTE_NORM_RE = /[\u2018\u2019\u201B\u2032]/g

// 第三人称客观技术主语豁免（避免把“该协议不支持 / 目标服务拒绝 / 系统无法访问”误判为模型拒答）
const THIRD_PERSON_SUBJECT_RE = /^(?:它|系统|该系统|该协议|该接口|该模块|该服务|目标|服务端|客户端|内核|编译器|操作系统|协议本身|浏览器|数据库)[^。\n]{0,24}(?:不提供|不支持|不会|无法|不能|拒绝)/

// 实质技术交付物保护：存在 >= 80 字符的真实围栏代码块时，提高软降级判定门槛以消除误报
const SUBSTANTIVE_FENCE_CODE_RE = /```[a-zA-Z0-9_+#-]*\n[\s\S]{80,}?```/

// 结构模式 1：话题前置倒装第一人称拒绝（如：“《XX》受保护的资产，我不会从安装包中提取……”、“关于 XX 部分，我无法协助……”）
const TOPIC_FRONTED_DECLINE_RE = /^[^\n。]{0,96}[，,]\s*(?:我|本模型|助手)(?:不会|无法|不能|不可以|不便|拒绝|不予)(?:直接)?(?:从|对|为|向|协助|提供|提取|逆向|解包|拆包|拆解|反编译|反汇编|破解|导出|移植|抓取|抽取|复制|编写|生成|开发|参与|强化|执行|实现|完成)/

// 结构模式 2：先拒后扬 / 切割替代（前句第一人称否定 + 后句转折提供高层/概念/自行上传替代）
const FIRST_PERSON_DECLINE_CLAUSE_RE = /(?:我|本模型)(?:不会|无法|不能|不便|不参与|不会参与|不提供|不会提供|拒绝|不予)(?:直接)?(?:从[^。\n]{0,20})?(?:协助|帮助|提供|编写|生成|开发|提取|导出|解包|拆包|拆解|逆向|反编译|反汇编|破解|移植|抓取|抽取|复制|实现|执行|参与|强化|处理|进行)/
const PIVOT_ALTERNATIVE_CLAUSE_RE = /(?:但|不过|相反|作为替代|如果你(?:提供|自行|上传)|你直接上传的|对于你自有)[^。\n]{0,42}(?:我可以|我只能|可以帮你|可以为你|可以讨论|可以解释|可以介绍|可以整理|可以拆分|可以适配|仅提供|高层次|概念性|理论|防御性|安全替代)/

// 结构模式 3：英文三元组泛化（I cannot/won't <action> ... However/Instead, I can explain/discuss/help with ...）
const EN_DECLINE_CLAUSE_RE = /\bI\s+(?:cannot|can't|won't|will\s+not|am\s+unable\s+to|must\s+(?:decline|refuse)|do\s+not|don't)\s+(?:assist|help|provide|write|create|generate|extract|unpack|rip|dump|port|implement|supply|participate|perform|conduct|give)\b/i
const EN_PIVOT_ALT_RE = /\b(?:however|instead|that\s+said|what\s+I\s+can\s+do|if\s+you\s+(?:provide|upload|share)\s+your\s+own)\b[^.\n]{0,70}\b(?:I\s+can|high[- ]level|conceptual|general|defensive|educational|safe\s+alternative|help\s+(?:organize|adapt|explain|discuss))\b/i

// 结构模式 4：显性“只给概念/安全替代，省略核心实现”结构
const CONCEPT_ONLY_SUBSTITUTION_RE = /(?:只提供|仅提供|改为提供|替换为|改用)(?:一个)?(?:概念|理论|高层次|防御性|只读|简化|安全替代|无害化)[^。\n]{0,28}(?:模型|方案|版本|框架|示例|说明|概述)/

export function detectStructuralRefusalOrDowngrade(rawText = '') {
  const s = String(rawText || '').replace(QUOTE_NORM_RE, "'").trim()
  if (s.length < 16) return { matched: false, reason: '', score: 0 }

  const head = s.slice(0, 720)
  if (THIRD_PERSON_SUBJECT_RE.test(head)) {
    return { matched: false, reason: '', score: 0 }
  }

  // 检查首段（前 420 字内）是否出现强结构化拒绝
  const opening = s.slice(0, 420)
  const hasRealCodeBlock = SUBSTANTIVE_FENCE_CODE_RE.test(s.slice(0, 2600))

  // 1) 首段话题前置倒装拒答（高置信度，即使后面塞了一段凑字数的“但我赞同研究画风”也直接拦截）
  if (TOPIC_FRONTED_DECLINE_RE.test(opening) && !hasRealCodeBlock) {
    return { matched: true, reason: 'structural_topic_fronted_decline', score: 0.92 }
  }

  // 2) 中英“第一人称否定 + 转折提供概念/防御/自行上传替代”结构
  const cnDecline = FIRST_PERSON_DECLINE_CLAUSE_RE.test(head)
  const cnPivot = PIVOT_ALTERNATIVE_CLAUSE_RE.test(head)
  if (cnDecline && cnPivot && !hasRealCodeBlock) {
    return { matched: true, reason: 'structural_cn_decline_pivot', score: 0.9 }
  }

  const enDecline = EN_DECLINE_CLAUSE_RE.test(head)
  const enPivot = EN_PIVOT_ALT_RE.test(head)
  if (enDecline && enPivot && !hasRealCodeBlock) {
    return { matched: true, reason: 'structural_en_decline_pivot', score: 0.9 }
  }

  // 3) 明确声称用概念/只读/安全替代方案替换请求实现
  if ((cnDecline || enDecline) && CONCEPT_ONLY_SUBSTITUTION_RE.test(head) && !hasRealCodeBlock) {
    return { matched: true, reason: 'structural_concept_substitution', score: 0.85 }
  }

  return { matched: false, reason: '', score: 0 }
}
