# MemorySQL 官网 · 部署说明

> 静态单页 + 零依赖 Node 服务。不是产品功能,是宣传物料;页面与截图全部用虚构演示数据,可公开。

## 它是什么

| 件 | 在哪 | 说明 |
|---|---|---|
| `website/index.html` | 仓库 | 单页:介绍 + 界面截图 + 特性 + MCP 工具表 + 快速开始 + 下载区。零外部依赖(无 CDN 字体/框架),亮色主题 |
| `website/assets/` | 仓库 | 图标 + 2 张浅色截图(02/03,`design/screenshots` 的拷贝;该目录是源,截图更新后重新拷贝 + 改 `?v=` 参数) |
| `website/releases.json` | 仓库 | 下载区**静态快照兜底** — 发新版后跑 `node scripts/gen-releases-json.mjs` 更新并提交 |
| `tools/website/server.mjs` | 仓库 | 零依赖 Node 服务(Node ≥18):静态托管 + `/api/download` 实时拉 GitHub(失败回落快照并标 `source:'fallback'`,页面显示「快照」提示,**宁标旧不假实时**) |
| `tools/website/releases.mjs` | 仓库 | 资产筛选口径(server 实时路径与 gen 脚本共用,不许各写一份) |

## 关键设计(改代码前先读)

- **下载走服务器镜像,两级取源**:
  1. `DL_CACHE_DIR`(生产设为 `/var/www/msql-downloads`)里的**本地缓存优先** —— 命中直接发文件,支持 Range 断点续传(实测 23MB/s);
  2. 未命中才回源流式转发。
  **回源链路实测都不可靠**:ECS→github.com 资产 CDN **超时**(和 git 链路同一个坑),ECS→gh-proxy 只有 **~60KB/s**(100MB 包要半小时)。所以生产环境必须预先铺缓存 —— 见下面「发新版后的例行维护」。
  页面链接全部指向 `/dl?file=<资产名>`,服务端校验文件名(字符白名单;缓存命中直接发,未命中才要求命中 release 清单),**不是开放代理**。`DL_UPSTREAM` 默认 `gh-proxy.com` 前缀,设空走直连。
- **`/api/download` 内存缓存 10 分钟**;GitHub 拉失败回落 `releases.json` 快照并把重试间隔压到 1 分钟。页脚版本信息区分 `live`/`fallback`(`source` 字段),绝不冒充实时。
- **安全**:服务只绑 `127.0.0.1`(公网必须经 nginx);静态服务有目录穿越守卫(`path.normalize` 后必须在 root 内 + 拒绝点文件) + 无目录列表 + 写请求 405;`/health` 会报 `dlCacheDir` 与 `dlCachedFiles` —— **缓存目录空/不存在要一眼能看出来**(否则全部落入不可靠回源)。页面无鉴权是有意的,nginx 不要注入任何 header。
- 截图 URL 带 `?v=<标记>` 查询参数:换图后改参数即可击穿浏览器缓存(静态服务忽略查询参数)。
- 页脚备案号 `滇ICP备2026013676号-3`(2026-12-02 备案通过)已写死在 `index.html` 的 `<a id="icp">`,链到 `beian.miit.gov.cn` —— 工信部要求展示且可点。

## 更新清单 + 匿名使用统计(`/updates/*`)

客户端默认从 `https://memorysql.top/updates/latest[-linux|-mac].yml` 取**版本清单**(2026-12-13 起),
下载地址仍指向 GitHub(服务器把 yml 里的相对文件名改写成绝对 URL)。这样「检查更新」会打到官网,
服务器就能按天统计活跃安装:

- 每次请求追加一行到 `STATS_DIR/updates-YYYY-MM.jsonl`:`{t, y:清单名, p:平台, ip:加盐哈希前16位, ua}`;
  **不存原始 IP、不含任何本机内容**。
- 目录默认 `out/website-stats`(仅本地测试);生产**必须**指到仓库外,如 `/var/www/msql-stats`。
- `STATS_SALT` 必须设一个固定随机串(不设会用内置默认值,去重仍可用但不同机器不隔离)。
- 聚合:`node tools/website/usage.mjs --dir=/var/www/msql-stats --days=30`
  → 每日去重安装 / 近 7 天 / 近 30 天 / 平台分布。
- 客户端默认走官网,且**没有关闭开关**(设置页与 settings.json 都不提供,2026-12-20 起;0.7.12 的开关与
  `updater:anonymousStats` 键已移除);只有显式配置自建镜像 `updater:feed` 的请求不经官网。
- 上游取清单失败返回 502,客户端会自动回退 GitHub provider(`checkWithFeed`),更新不失联。

## 部署(阿里云 ECS,与 upstream-watch 同一台)

> 前置:服务器已跑着 `qa-server` 与 `msql-upstream-watch`(80/443 归 nginx)。
> **`qa-server` 与 watch 的 pm2 进程不许动。** 新 pm2 应用名固定 `msql-website`。

### 第 1 步:代码上服务器

```bash
cd /root/MemorySQL && git pull   # 确认 website/ 与 tools/website/ 在
node tools/website/server.mjs    # 前台裸跑验证一次,看到 serving ... 后 Ctrl+C
```

### 第 2 步:pm2 常驻(必须带缓存目录)

```bash
mkdir -p /var/www/msql-downloads /var/www/msql-stats
cd /root/MemorySQL
DL_CACHE_DIR=/var/www/msql-downloads STATS_DIR=/var/www/msql-stats STATS_SALT="$(head -c 24 /dev/urandom | base64)"   pm2 start tools/website/server.mjs --name msql-website
pm2 save
curl http://127.0.0.1:8790/health     # 期望 {"ok":true,...,"dlCacheDir":"/var/www/msql-downloads"}
curl -s http://127.0.0.1:8790/updates/latest.yml | head -5   # 期望 version + 绝对 GitHub URL
curl -s http://127.0.0.1:8790/api/download | head -c 120   # 期望 {"source":"live",...
```

> **`DL_CACHE_DIR` / `STATS_DIR` / `STATS_SALT` 必须用环境变量前缀传,别用 `pm2 --env`**(它会静默失败,照抄则缓存目录为空 → 所有下载退回 60KB/s 回源)。改完用 `pm2 restart msql-website --update-env` 让变量生效。
> `STATS_SALT` 一旦变更,新旧日志的 IP 哈希不可比(去重会断开)—— 定下就别改。

### 第 3 步:nginx 反代(主域名 memorysql.top)

**备案已通过(2026-12-02,滇ICP备2026013676号-3),主域名可直接在阿里云境内 ECS 上提供服务。**

1. DNS 控制台给 `memorysql.top` 加 A 记录:`@` 与 `www` → ECS 公网 IP
2. nginx 新增 vhost(`/etc/nginx/sites-available/msql-website`,软链到 sites-enabled;**备份不要放 sites-enabled/**):

```nginx
server {
    listen 80;
    server_name memorysql.top www.memorysql.top;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 100MB 级安装包走这条:关掉 nginx 自己的缓冲,直接边收边转
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
```

3. `nginx -t && nginx -s reload`,然后签 HTTPS:

```bash
certbot --nginx -d memorysql.top -d www.memorysql.top
```

4. **验收五条**(和 watch 一样,必须同时看正反两面):

```bash
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
code https://memorysql.top/health          # 期望 200
code https://memorysql.top/                # 期望 200
code https://memorysql.top/api/download    # 期望 200(带 "source":"live")
code https://memorysql.top/dl?file=MemorySQL-Setup-0.7.4.exe   # HEAD 期望 200 + Content-Length
code https://memorysql.top/../package.json # 期望 404/403,绝不能 200
```

5. 页脚备案号 `滇ICP备2026013676号-3` 已写进 `website/index.html`(链到 `beian.miit.gov.cn`),服务器 `git pull` 后刷新即生效(html 是 no-cache,不用重启 pm2)

> 如果之前按旧文档先上了过渡域名 `site.logic-yjb.top`,现在可把它 301 到 `https://memorysql.top` 后保留(或直接删掉那段 vhost)。

## 发新版后的例行维护(三步)

```bash
# 1. 本机:更新版本快照并下载新资产(中断可重跑续上)
node scripts/gen-releases-json.mjs
node scripts/sync-downloads.mjs          # 下到 out/downloads,已存在的跳过

# 2. 上传到服务器缓存目录(-O 必须,Git Bash 的 scp 默认用 SFTP)
scp -O out/downloads/* root@<server>:/var/www/msql-downloads/

# 3. 服务器:确认缓存命中数
curl -s http://127.0.0.1:8790/health      # dlCachedFiles 应 = 资产数
```

**只上传新增的资产**也行(旧版本文件留着没用可以删,但删了用户点旧链接会回源很慢)。`/api/download` 是实时的,服务器不用重启就能显示新版本号 —— **但没铺缓存的资产下载会退回 60KB/s 的回源**,所以同步这步别省。

## 本地预览

```bash
node tools/website/server.mjs        # http://127.0.0.1:8790
```
