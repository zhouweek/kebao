# 迁移与部署操作说明

@Author: 项目协作工程师
@Date: 2026-12-10
@Desc: 维格云唯一持久化模式的启动、验证和部署边界。

## 数据位置

- 空间：维格云 `kebao`，ID `spc2yJhv7XSlf`。
- `kebao` 和 `kebao_e2e` 各自有提交控制、数据库快照、原始数据三张私有表。
- 原始数据表保留迁移时 SQL 所有字段及迁移历史，不作为手动编辑入口。
- 当前业务状态由快照及 manifest 保存；应通过管理后台和小程序修改业务数据。
- 本机导出和私有环境变量位于 `backups/private/`，不提交 Git，也不进入 Docker 镜像。

## 一次性迁移

1. 先导出两库完整备份。
2. 在私有环境配置已有 `VIKA_TOKEN`，并设置目标 `VIKA_SPACE_ID`。
3. 从仓库根目录执行 API 的 `vika:migrate` 脚本，使用根目录为工作目录。
4. 脚本核对目标空间名称与管理员权限，复用已创建的同名表；已提交数据不同则停止。
5. 每库导入后比较全部原始字段和仓储集合，再生成私有配置与非凭据验收清单。
6. `VIKA_UPDATE_LOCAL_ENV=true` 只把主命名空间配置合并到本机 `.env`，保留其他配置。

## 本地启动

- 主命名空间和线上不得同时运行写入进程。
- 独立回归应加载 `backups/private/vika-migration/kebao_e2e.env`。
- `STORAGE_PROVIDER=vika` 必须提供 token、三表 ID 和 `VIKA_SINGLE_WRITER=true`。
- 正式模式保留独立认证密钥、HTTPS CORS、代理信任及指标 token 校验。
- 维格云模式加载失败时停止启动；不自动使用演示库或 PostgreSQL 替代。
- 超级管理员忘记密码时，在 Render 同时更新 `PLATFORM_ADMIN_PASSWORD` 和提高 `PLATFORM_ADMIN_PASSWORD_VERSION`；重启时直接提交维格云并注销旧平台会话。同版本不覆盖用户已修改密码。

## Render 上线

1. 使用现有 `kebao-admin` Docker Web 服务的 Free 档。
2. 配置 `STORAGE_PROVIDER=vika`、`VIKA_SINGLE_WRITER=true` 和主命名空间的三表 ID、token。
3. 保留现有认证与微信凭据、HTTPS 来源；移除 PostgreSQL 初始化 hook。
4. 保证旧写入进程已经退出，再部署新版本。维格云不支持多实例原子锁。
5. 上线后访问 `/health` 和 `/ready`，再验证登录和业务数据。
6. 免费 Web 服务的休眠、工作空间小时共享、流量及构建额度仍适用。
7. 禁用自动部署。Render 恢复暂停的服务会先启动上次成功的镜像，不能将“暂停→恢复→滚动部署”视为唯一写入保障。
8. 后续更新可先通过 Docker Command 切换到不访问维格云的维护 HTTP 进程，健康接口返回 200、业务返回 503。确认维护进程已部署成功、旧业务实例退出后，清空 Docker Command 并部署业务版本。维护进程与业务进程重叠不会形成两个维格云写入者。

## 恢复与排障

- 业务执行失败：恢复操作前内存状态。
- 持久化提交失败：返回 503；后续调用先读 manifest 恢复实际已提交版本。
- 分片内容或版本不一致：停止恢复，不能用空库掩盖。
- manifest revision 改变：检查其他写入实例，禁止继续覆盖。
- 不手动修改提交控制和快照表，不删除正在引用的分片。
- 回滚到 PostgreSQL 必须使用最新业务状态转换后的数据，旧备份只包含备份时的数据。
