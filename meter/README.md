# Sub2API Meter 用量查询

这个目录把提供的 `/meter/` 查询页接入到 Sub2API 的部署目录中。查询页作为独立的 Node 容器运行，使用同一个 PostgreSQL 数据库读取 API Key 对应的账号池，现有 Sub2API 前端和 API 服务保持不变。

## 部署

以下命令在复制后的项目根目录执行。

1. 先启动 Sub2API 主服务，确认 PostgreSQL 容器和网络已经运行。
2. 找到主服务使用的 Docker 网络。

   ```sh
   docker network ls
   ```

3. 在 PostgreSQL 中创建只读查询函数和专用数据库角色。下面的命令会把函数文件复制进数据库容器，角色密码请换成随机长密码。

   ```sh
   docker cp meter/pool-function.sql sub2api-postgres:/tmp/meter-pool-function.sql
   docker compose -f deploy/docker-compose.yml exec postgres sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
   ```

   在 `psql` 中执行以下 SQL。`\i` 的路径是容器内路径。

   ```sql
   CREATE ROLE meter_portal LOGIN PASSWORD 'CHANGE_THIS_PASSWORD';
   \i /tmp/meter-pool-function.sql
   GRANT CONNECT ON DATABASE sub2api TO meter_portal;
   ```

   如果角色已经存在，改用 `ALTER ROLE meter_portal PASSWORD 'CHANGE_THIS_PASSWORD';`。

4. 创建门户配置文件和密码文件。

   ```sh
   cp meter/secrets/config.example.json meter/secrets/config.json
   cp meter/secrets/pgpass.example meter/secrets/pgpass
   chmod 600 meter/secrets/config.json meter/secrets/pgpass
   ```

   编辑 `meter/secrets/config.json`，把 `baseUrl` 改成公开的 Sub2API 根地址。把 `pgpass` 中的密码改成上一步设置的角色密码。

5. 启动 Meter 容器。`METER_NETWORK` 必须是主服务实际使用的网络名称。

   ```sh
   PUBLIC_ORIGIN=https://your-domain.example \
   METER_NETWORK=your_sub2api_network \
   docker compose -f meter/compose.yaml up -d --build
   ```

6. 在 `deploy/Caddyfile` 对应站点中保留本项目已经加入的 `/meter/` 路由，然后校验并重载 Caddy。

   ```sh
   caddy validate --config deploy/Caddyfile
   caddy reload --config deploy/Caddyfile
   ```

## 验收

```sh
curl -sS https://your-domain.example/meter/api/config
```

返回中的 `accountPoolConfigured` 应为 `true`。浏览器打开 `https://your-domain.example/meter/`，输入 Sub2API 客户 API Key 即可查询账号状态、5 小时额度和一周额度。

## 安全边界

- Meter 容器只把 API Key 的 SHA-256 摘要送入数据库函数。
- 查询函数只返回脱敏账号标识、状态和额度字段，不返回 Token、密码或 2FA。
- `meter/secrets/config.json` 和 `meter/secrets/pgpass` 只用于本机部署，已经加入 Git 忽略规则。
- 当前复制项目没有启用额度重置服务。页面中的额度重置操作会保持未配置状态，除非另行配置提供包中的 reset bridge。
