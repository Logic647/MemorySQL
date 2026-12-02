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

- **所有下载走本站服务器镜像**:页面链接全部指向 `/dl?file=<资产名>`,服务端校验资产名必须在当前 release 清单里命中(不是开放代理),然后流式转发给客户端(支持 Range 透传,断点续传取决于上游)。上游默认 `gh-proxy.com` 前缀(ECS 到 github.com 资产链路间歇抽风,gh-proxy 实测资产字节一致),**设 `DL_UPSTREAM=''` 走直连**。流量直接走 ECS 带宽,100MB 级资产注意带宽档位。
- **`/api/download` 内存缓存 10 分钟**;GitHub 拉失败回落 `releases.json` 快照并把重试间隔压到 1 分钟。页脚版本信息区分 `live`/`fallback`(`source` 字段),绝不冒充实时。
- **安全**:服务只绑 `127.0.0.1`(公网必须经 nginx);静态服务有目录穿越守卫(`path.normalize` 后必须在 root 内 + 拒绝点文件) + 无目录列表 + 写请求 405;`/dl` 的文件名只认 `[A-Za-z0-9._-]` 且必须命中资产清单。页面无鉴权是有意的 —— 纯静态公开内容,唯一"写"路径 `/dl` 也只读上游。**没有 token 注入问题**(与 upstream-watch 不同,这里 nginx 不要注入任何 header)。
- 截图 URL 带 `?v=<标记>` 查询参数:换图后改参数即可击穿浏览器缓存(静态服务忽略查询参数)。
- 页脚备案号 `滇ICP备2026013676号-3`(2026-12-02 备案通过)已写死在 `index.html` 的 `<a id="icp">`,链到 `beian.miit.gov.cn` —— 工信部要求展示且可点。

## 部署(阿里云 ECS,与 upstream-watch 同一台)

> 前置:服务器已跑着 `qa-server` 与 `msql-upstream-watch`(80/443 归 nginx)。
> **`qa-server` 与 watch 的 pm2 进程不许动。** 新 pm2 应用名固定 `msql-website`。

### 第 1 步:代码上服务器

```bash
cd /root/MemorySQL && git pull   # 确认 website/ 与 tools/website/ 在
node tools/website/server.mjs    # 前台裸跑验证一次,看到 serving ... 后 Ctrl+C
```

### 第 2 步:pm2 常驻

```bash
pm2 start tools/website/server.mjs --name msql-website   # 环境变量无需任何(默认 127.0.0.1:8790)
pm2 save
curl http://127.0.0.1:8790/health     # 期望 {"ok":true,...}
curl -s http://127.0.0.1:8790/api/download | head -c 120   # 期望 {"source":"live",...
```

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

## 发新版后的例行维护(两条命令)

```bash
node scripts/gen-releases-json.mjs   # 本地:更新快照 → 提交推送
# 服务器无需任何操作:/api/download 实时拉 GitHub,10 分钟内自动带上新版
# 只有快照兜底才会显示旧版,所以快照要跟着发版更新
```

## 本地预览

```bash
node tools/website/server.mjs        # http://127.0.0.1:8790
```
