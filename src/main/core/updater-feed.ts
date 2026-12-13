/**
 * 更新检查的 feed 选择(纯函数,可单测)。
 *
 * 背景:默认走 GitHub 时开发者看不到任何使用量;把**版本清单**改从
 * memorysql.top 拉取,服务器就能按天统计「有多少安装在做更新检查」(近似活跃
 * 安装数),而更新包本身仍然从 GitHub 下载(清单里的 url 会被服务器改写成
 * 绝对地址),下载速度不受影响。
 *
 * 用户可以在设置里关掉这个匿名统计:关掉后 feed 返回 null,electron-updater
 * 走打包时写入的 GitHub provider;显式的 `updater:feed`(自建镜像)优先级最高。
 */

export const OFFICIAL_UPDATE_FEED = 'https://memorysql.top/updates'

type SettingsGet = (key: string, defaultValue: unknown) => unknown

export function resolveUpdaterFeed(get: SettingsGet): string | null {
  const explicit = get('updater:feed', undefined)
  if (typeof explicit === 'string' && /^https?:\/\//.test(explicit)) {
    return explicit.replace(/\/+$/, '')
  }
  // 默认开启:只发送「有人在检查更新」这件事(版本清单请求),不含任何本机数据
  const anonymous = get('updater:anonymousStats', true)
  return anonymous === false ? null : OFFICIAL_UPDATE_FEED
}
