# Sub2API 部署映射

环境里有两个独立项目、两个独立服务，部署前先按本表确认，禁止交叉覆盖。

| 服务 | 本地项目与分支 | 服务器 | 部署目录 | Compose 项目 / 容器 | 域名与入口 | 是否内置 Meter |
| --- | --- | --- | --- | --- | --- | --- |
| 标准服务 | `/Users/zheng/Documents/terln/sub2api` / `main` | `216.167.70.247` | `/opt/sub2api/deploy` | `deploy` / `sub2api` | `https://sub2api.terln.com` | 否 |
| Meter 服务 | `/Users/zheng/Documents/terln/sub2api-meter` / `meter` | `43.153.170.25` | `/opt/newsite` | `newsite` / `newsite-sub2api` | `https://new.api.qinglanrelay.xyz/meter/` | 是 |

## 共同规则

- 应用版本维护在 `backend/cmd/server/VERSION`；当前自定义版本为 `0.2.32-dirty`，构建镜像时使用同名版本值。
- 两个服务都包含 2FA 登录导入（含可选邮箱取码 URL）和凭证运营功能。
- 标准服务不包含 Meter 和 Windows Codex 配置页；Meter 服务额外包含 Meter、`/setup.html` 和 Windows Codex 配置页。
- 更新前先备份目标服务器 Compose 配置；只重建应用容器，保留 PostgreSQL、Redis、数据卷和现有 `.env`。

## 标准服务

- 本地目录：`/Users/zheng/Documents/terln/sub2api`
- Git 分支：`main`
- Compose：`/opt/sub2api/deploy/docker-compose.yml`
- 应用容器：`sub2api`
- 宿主机端口：按服务器上的 `docker-compose.yml` 与 `.env` 配置
- 发布前备份现有镜像标签；更新 Compose 中的应用镜像后执行：

```bash
docker compose -f /opt/sub2api/deploy/docker-compose.yml up -d --no-deps sub2api
```

## Meter 服务

- 本地目录：`/Users/zheng/Documents/terln/sub2api-meter`
- Git 分支：`meter`
- Compose：`/opt/newsite/compose.yaml`
- 应用容器：`newsite-sub2api`
- 应用镜像标签：`sub2api-local:meter-setup-<提交短哈希>`
- 宿主机端口：`127.0.0.1:18080 -> 8080`
- 入口：`/meter/`、`/setup.html`、`/admin/accounts`
- 发布前备份 Compose 到 `/opt/newsite/before-setup-<提交短哈希>.*`；更新 Compose 镜像后执行：

```bash
docker compose -f /opt/newsite/compose.yaml --env-file /opt/newsite/.env up -d --no-deps sub2api
```
