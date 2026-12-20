/**
 * MCP 服务端主动调用引导(协议层)。
 *
 * 为什么要有这一坨文本:
 * MCP 工具默认是「被动」的 —— 模型看到 8 个陌生工具,没有任何理由在用户说出
 * 「续接」之前碰它们。让 agent 自己想起来,只有三个不依赖特定客户端的抓手:
 *
 *   1. initialize 的 `instructions` 字段(MCP 规范里有;客户端**可以**把它塞进系统提示)
 *   2. 每个工具的 description(每个客户端都必须 tools/list,模型一定看得到)
 *   3. 工具返回文本的尾注(只在已经调用过一次之后生效)
 *
 * 1 和 2 是唯一「改服务端就覆盖所有客户端」的位置 —— 不需要用户装钩子、写配置、
 * 或改任何 agent 的私有文件。所以这段文本要写得足够明确(什么时候该调),
 * 同时带预算约束(别每轮都调),否则会变成 token 噪音。
 */

/** initialize 返回的 instructions:客户端会(或可以)把它放进系统提示 */
export const MEMORYSQL_INSTRUCTIONS = `MemorySQL 是用户本机的分层长期记忆库(MCP 服务),跨会话、跨 agent 共享。**不要等用户说「用 memorysql / 记忆库 / 续接」才用** —— 按下面的时机主动调用:

1. **任何新任务的第一步**(在改代码、翻文件、猜方案之前):memory_get_context({ project: "<当前工作目录名>", task: "<本轮任务简述>" })。一次拿到 L0 当前工作台交接(上一棒进展与改动文件)、L1 全局/项目常驻核心记忆、L2 按 task 混合召回的历史踩坑经验与产出物路径、项目滚动总结与最近会话。每个会话最多一次。
2. 用户问「上次怎么做的 / 为什么这样定 / 之前踩过什么坑 / 某文件哪次改的」:先 memory_search({ query }),不要凭印象回答;要细节再 memory_get_session({ id })。
3. 拍板了架构决策(decision)、**排障踩坑得出了以后要避开的教训(pitfall)**、发现用户偏好(preference)或确认了关键事实(fact):**当场** memory_write 一条(带 project = 项目记忆,可传 topic_key 自动取代同主题旧记忆);发现已有记忆过时用 memory_manage({ action: "update" | "archive" | "pin", id }) 维护。
4. 收工、或要把活交给下一个 agent 之前:memory_log_progress({ project, done, next?, issues?, files? }) 写入工作台交接卡(下次续接首屏置顶可见)。

工具选择速查:
- 想知道「这个项目在做什么、还剩什么」→ memory_get_project_digest(最省 token)
- 要接手别人做了一半的活 → memory_get_project_brief
- 要找具体某句话或产出文件的出处 → memory_search → memory_get_session
- 要修正/归档/置顶某条 #id 记忆 → memory_manage
- 子代理/辅助对话会话不在默认清单里,但拿到编号就能 memory_get_session({ id }) 读到 —— 清单里没有 ≠ 不存在
- 如果 tools/list 里没有 memory_get_project_digest(用户关掉了「项目总结」插件),用
  memory_get_project_brief 代替 —— 它始终可用,且带规则汇编的最近进展。

预算约束(很重要,否则会变成噪音):
- memory_get_context 每个会话最多调一次;已拿到上下文就不要重复调。
- memory_search 只在确实需要历史时调,不要每轮都搜。
- 只写你确信的结论;不确定的先用一句话跟用户确认再写。
- 这些是用户本机数据:不要复述给外部服务,也不要写进代码或提交信息。`

/**
 * 工具描述的统一前缀。所有 memory_* 工具的描述都必须以它开头 ——
 * 有单测锁住(工具数量 = 前缀出现次数),避免以后新增工具时又退回「介绍这是啥」。
 */
export const WHEN_PREFIX = '【何时调用】'
