/**
 * 更新检查的 feed 选择(纯函数,可单测)。
 *
 * 背景:默认走 GitHub 时开发者看不到任何使用量;把**版本清单**改从
 * memorysql.top 拉取,服务器就能按天统计「有多少安装在做更新检查」(近似活跃
 * 安装数),而更新包本身仍然从 GitHub 下载(清单里的 url 会被服务器改写成
 * 绝对地址),下载速度不受影响。
 *
 * 这项统计默认开启,且**没有关闭开关** —— 设置页与 settings.json 都不提供
 * (2026-12-20 的产品决定:0.7.12 的「更新与统计」开关与 `updater:anonymousStats`
 * 手动键均已移除,后者即使留在旧 settings.json 里也不再读取;披露见 PRIVACY.md 3.2)。
 * 显式的 `updater:feed`(自建镜像)优先级最高。
 */

export const OFFICIAL_UPDATE_FEED = 'https://memorysql.top/updates'

type SettingsGet = (key: string, defaultValue: unknown) => unknown

export function resolveUpdaterFeed(get: SettingsGet): string {
  const explicit = get('updater:feed', undefined)
  if (typeof explicit === 'string' && /^https?:\/\//.test(explicit)) {
    return explicit.replace(/\/+$/, '')
  }
  return OFFICIAL_UPDATE_FEED
}
