# 执行记录

- 按 `spec.md` 完成源码改造及两库迁移。来源为本机 Docker 的 `kebao`、`kebao_e2e`，不是已过期的 Render 数据库。
- `kebao` 原始 18 表、90 行，`kebao_e2e` 原始 24 表、199 行，全部字段与原始 SQL 归档均已核对；两库分别使用三张私有维格表。
- 生产唯一持久化数据源为维格云；业务查询和事务在进程内执行，变更通过快照和 manifest 提交，重启从云端恢复。维格表应视为内部存储，应通过后台修改业务数据。
- 备份在 `backups/private/20261210-104223/`；私有配置在 `backups/private/vika-migration/`，不提交 Git，不进入镜像。
- 首次代码提交 `13c7518727ec27a4da6f8044174ba69fc1a2bce9` 已部署成功，Render 部署 ID `dep-dcd1n4142hec738p6im0`。实例为 Free Docker Web。
- API 回归 208/208、独立维格云验收 15/15、类型检查及生产构建通过。补齐平台密码版本恢复后的相关回归 19/19，独立快照检查覆盖不覆盖同版本密码、版本升级重置、哈希校验、会话撤销及机构账号隔离。
- 公网验收 14/14，涵盖健康、就绪、后台入口、认证隔离、机构管理员登录、六类基础数据及注销。直接读取云快照验证本次公网会话已持久化并注销，详见 `render-verification.json`。
- 单写入进程是部署前提；后续升级须先停止旧进程再启动新版本。免费实例休眠、共享实例小时、维格云 API/容量额度仍适用。
- 保留原有本机 PostgreSQL 和历史迁移用于提取、备份及回滚；生产维格云模式不连接 PostgreSQL，不执行 Prisma migrate 或演示 seed。
- 未删除或更改 Render 旧数据库订阅。应用已无数据库依赖；账户层面是否仍有旧服务费用需以 Render Billing 为准。

## 最终上线结果

- 最终运行版本为 `1edcff6`（包含 `b503d63` 的维格云平台密码恢复），Render 部署 ID `dep-dcd32ci9lscs73ds8udg`，控制台已确认 `Deploy succeeded | Live`。
- 已先部署不访问数据库的维护进程，部署 ID `dep-dcd30q8u01pc73872ds0`；确认 Live 且公网返回 maintenance 后，再清空 Docker Command 并部署正式业务版本。旧业务与新业务没有同时作为维格云写入实例运行。
- Render 自动部署为 Off，Docker Command 已清空，使用镜像默认正式入口。保留 Free Docker Web 档、`/ready` 健康路径及现有认证与微信配置。
- 最终公网验收在 2026-12-10 12:59（北京时间）完成，14/14 通过；`/health`、`/ready`、后台及平台入口均返回 200，未认证业务访问返回 401。
- 数据展示数量：校区 1、教室 1、课程 1、教师 2、家长 2、学生 1，与迁入主库一致。
- 直接读取维格云已提交快照，SHA-256 校验通过，revision 为 10；确认本次公网登录会话存在且退出后已注销，证明生产写入实际落在维格云。
- [部署成功截图](evidence/render-live.jpg)；[启动命令已清空及自动部署 Off 截图](evidence/render-settings.jpg)；[公网验收明细](render-verification.json)。
- 先前的 `Failed to fetch (api.render.com)` 和桌面锁定问题均已绕过，所有执行任务及验收项现已完成。
