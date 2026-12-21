# Sub2API 内置用量查询

Meter 静态资源位于 `backend/internal/web/meter/`，由 Go 编译进 Sub2API。页面和接口共用主服务的端口、API Key 鉴权、Redis 和 PostgreSQL。无需另外安装 Node、Meter 容器、数据库函数或数据库角色。

在项目根目录本地构建并导出 Linux amd64 镜像。

```sh
docker buildx build --platform linux/amd64 -t sub2api-local:meter-native --load .
docker save sub2api-local:meter-native | gzip > /tmp/sub2api-meter-native.tar.gz
```

将归档传到目标服务器，执行 `docker load -i /tmp/sub2api-meter-native.tar.gz`。已有实例应保留原有数据库、Redis、数据卷及其他配置，只更新应用的 image 和端口映射。新实例使用 `deploy/docker-compose.yml` 并按主项目说明配置环境变量。宿主机端口默认 18080，容器内部端口为 8080。

同机 1Panel 反向代理将整个站点转发到 `http://127.0.0.1:18080`，保留原始路径和 Authorization 请求头。启用 HTTPS 后访问 `/meter/`。在公网 HTTP 上请勿输入密钥。

- 用量查询仅通过请求头传递密钥，页面刷新或关闭后清除。带参数的查询接口会拒绝请求。
- 仅展示密钥所在的直连 OpenAI OAuth 分组，禁用复杂路由、回退分组和影子账号的查询。账号使用序号展示。
- 剩余额度来自 Sub2API 已保存的最新数据。过期窗口等待新数据，未启用额度重置。
