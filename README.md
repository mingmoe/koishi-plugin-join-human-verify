# koishi-plugin-join-human-verify

[![npm](https://img.shields.io/npm/v/koishi-plugin-join-human-verify?style=flat-square)](https://www.npmjs.com/package/koishi-plugin-join-human-verify)

QQ 入群真人验证，支持多种验证模式。验证码提示、踢出前提醒和验证结果均在群内发送，不使用私聊；成员需在对应群内发送验证码完成验证。

插件命令和验证事件仅在 `qq` 平台启用，请使用提供 QQ 平台支持的适配器。

管理员可使用 `verify config` 查看当前运行配置。通过命令修改的设置会持久化到 Koishi 数据库的 `join_human_verify_config` 表，因此宿主需要启用数据库服务。`debug` 仍由插件配置项控制；待验证成员及验证码属于临时运行状态，重启后不会恢复。

入群申请、成员加入及群内验证要求会输出基础日志。可在插件配置中设置 `debug: true` 开启详细诊断日志，默认关闭；日志不会输出验证码或用户消息正文。
