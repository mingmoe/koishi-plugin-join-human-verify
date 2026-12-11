import { Bot, Context, h, Schema } from 'koishi'

export const name = 'join-human-verify'

export const inject = {
  required: ['database'],
}

export interface Config {
  debug?: boolean
}

export const Config: Schema<Config> = Schema.object({
  debug: Schema.boolean().default(false).description('输出详细的验证流程日志'),
})

type CodeType = 'number' | 'letter' | 'alphanumeric'

interface VerifySettings {
  captchaEnabled: boolean
  codeLength: number
  codeType: CodeType
  autoApprove: boolean
  deleteUnverifiedMessages: boolean
  kickEnabled: boolean
  kickTimeMs: number
  kickWarningEnabled: boolean
}

interface StoredVerifySettings extends Omit<VerifySettings, 'kickTimeMs'> {
  id: string
  kickTimeMs: string
  updatedAt: Date
}

declare module 'koishi' {
  interface Tables {
    join_human_verify_config: StoredVerifySettings
  }
}

interface PendingVerify {
  platform: string
  guildId: string
  channelId: string
  userId: string
  code: string
  bot: Bot
  createdAt: number
  kickTimer?: ReturnType<typeof setTimeout>
  warningTimer?: ReturnType<typeof setTimeout>
  warningPromise?: Promise<void>
  warningSent?: boolean
}

export function apply(ctx: Context, config: Config) {
  const qq = ctx.platform('qq')
  const logger = ctx.logger('join-human-verify')
  ctx.model.extend('join_human_verify_config', {
    id: 'string',
    captchaEnabled: 'boolean',
    codeLength: 'integer',
    codeType: 'string',
    autoApprove: 'boolean',
    deleteUnverifiedMessages: 'boolean',
    kickEnabled: 'boolean',
    kickTimeMs: 'string',
    kickWarningEnabled: 'boolean',
    updatedAt: 'timestamp',
  }, { primary: 'id' })

  const settings: VerifySettings = {
    captchaEnabled: false,
    codeLength: 6,
    codeType: 'number',
    autoApprove: false,
    deleteUnverifiedMessages: false,
    kickEnabled: false,
    kickTimeMs: 5 * 60 * 1000,
    kickWarningEnabled: true,
  }
  const settingsId = 'global'
  let settingsLoading: Promise<void> | undefined
  let settingsWriteQueue = Promise.resolve()
  const serializeSettings = (value: VerifySettings) => ({
    ...value,
    kickTimeMs: String(value.kickTimeMs),
    updatedAt: new Date(),
  })
  const ensureSettingsLoaded = () => {
    if (!settingsLoading) {
      settingsLoading = (async () => {
        const [row] = await ctx.database.get('join_human_verify_config', [settingsId])
        if (!row) {
          await ctx.database.create('join_human_verify_config', {
            id: settingsId,
            ...serializeSettings(settings),
          })
          return
        }

        const kickTimeMs = Number(row.kickTimeMs)
        if (
          typeof row.captchaEnabled !== 'boolean'
          || !Number.isInteger(row.codeLength)
          || row.codeLength < 1
          || row.codeLength > 32
          || (row.codeType !== 'number' && row.codeType !== 'letter' && row.codeType !== 'alphanumeric')
          || typeof row.autoApprove !== 'boolean'
          || typeof row.deleteUnverifiedMessages !== 'boolean'
          || typeof row.kickEnabled !== 'boolean'
          || !Number.isSafeInteger(kickTimeMs)
          || kickTimeMs < 1000
          || kickTimeMs > 30 * 86_400_000
          || typeof row.kickWarningEnabled !== 'boolean'
        ) {
          throw new Error('数据库中的入群验证配置无效，请检查 join_human_verify_config 表。')
        }

        Object.assign(settings, {
          captchaEnabled: row.captchaEnabled,
          codeLength: row.codeLength,
          codeType: row.codeType,
          autoApprove: row.autoApprove,
          deleteUnverifiedMessages: row.deleteUnverifiedMessages,
          kickEnabled: row.kickEnabled,
          kickTimeMs,
          kickWarningEnabled: row.kickWarningEnabled,
        })
      })()
    }
    return settingsLoading
  }
  const updateSettings = (patch: Partial<VerifySettings>) => {
    const operation = settingsWriteQueue.then(async () => {
      await ensureSettingsLoaded()
      const next = { ...settings, ...patch }
      await ctx.database.set('join_human_verify_config', [settingsId], serializeSettings(next))
      Object.assign(settings, next)
    })
    settingsWriteQueue = operation.then(() => undefined, () => undefined)
    return operation
  }
  ctx.on('ready', () => ensureSettingsLoaded())

  const debugMode = config.debug ?? false

  const pending = new Map<string, PendingVerify>()
  const debug = (message: string, details?: Record<string, unknown>) => {
    if (debugMode) logger.debug('%s %o', message, details ?? {})
  }
  const keyOf = (platform: string, guildId: string, userId: string) =>
    `${platform}:${guildId}:${userId}`

  const clearKickTimers = (item: PendingVerify) => {
    debug('清理成员验证定时器', { guildId: item.guildId, userId: item.userId })
    if (item.kickTimer) clearTimeout(item.kickTimer)
    if (item.warningTimer) clearTimeout(item.warningTimer)
    item.kickTimer = undefined
    item.warningTimer = undefined
  }

  const warnBeforeKick = (item: PendingVerify) => {
    if (item.warningSent) {
      debug('踢出提醒已发送或正在发送', { guildId: item.guildId, userId: item.userId })
      return item.warningPromise
    }
    item.warningSent = true
    debug('在群内发送踢出前提醒', {
      guildId: item.guildId,
      channelId: item.channelId,
      userId: item.userId,
    })
    item.warningPromise = item.bot.sendMessage(
      item.channelId,
      [h.at(item.userId), '人机验证即将超时，超时后你将被移出群聊。请尽快完成验证。'],
    ).then(() => undefined).catch((error) => {
      logger.warn(
        '群内发送踢出提醒失败（群 %s，频道 %s，成员 %s）：%o',
        item.guildId,
        item.channelId,
        item.userId,
        error,
      )
    })
    return item.warningPromise
  }

  const scheduleKick = (item: PendingVerify) => {
    clearKickTimers(item)
    item.warningSent = false
    item.warningPromise = undefined
    if (!settings.kickEnabled) {
      debug('未安排自动移出：功能未启用', { guildId: item.guildId, userId: item.userId })
      return
    }

    const key = keyOf(item.platform, item.guildId, item.userId)
    const remaining = Math.max(0, settings.kickTimeMs - (Date.now() - item.createdAt))
    const warningLead = Math.min(10_000, settings.kickTimeMs * 0.1)
    debug('安排未验证成员自动移出', {
      guildId: item.guildId,
      userId: item.userId,
      remainingMs: remaining,
      warningEnabled: settings.kickWarningEnabled,
    })

    if (settings.kickWarningEnabled) {
      item.warningTimer = setTimeout(() => {
        if (pending.has(key)) {
          debug('踢出提醒定时器触发', { guildId: item.guildId, userId: item.userId })
          void warnBeforeKick(item)
        } else {
          debug('成员已不在待验证列表，跳过踢出提醒', { guildId: item.guildId, userId: item.userId })
        }
      }, Math.max(0, remaining - warningLead))
    }

    item.kickTimer = setTimeout(async () => {
      if (!pending.has(key)) {
        debug('成员已不在待验证列表，跳过自动移出', { guildId: item.guildId, userId: item.userId })
        return
      }

      try {
        if (settings.kickWarningEnabled) await warnBeforeKick(item)
        debug('调用适配器移出未验证成员', { guildId: item.guildId, userId: item.userId })
        await item.bot.kickGuildMember(item.guildId, item.userId)
        pending.delete(key)
        clearKickTimers(item)
        logger.info(`已移出未完成验证的成员 ${item.userId}`)
      } catch (error) {
        logger.warn('自动移出未验证成员失败（群 %s，成员 %s）：%o', item.guildId, item.userId, error)
      }
    }, remaining)
  }

  qq.command('verify', '人机验证管理')

  qq.command('verify.config', '查看当前人机验证配置', { authority: 3 })
    .action(async () => {
      await ensureSettingsLoaded()
      return [
        '当前人机验证配置：',
        `入群验证：${settings.captchaEnabled ? '开启' : '关闭'}`,
        `验证码长度：${settings.codeLength}`,
        `验证码类型：${settings.codeType}`,
        `自动审批入群申请：${settings.autoApprove ? '开启' : '关闭'}`,
        `撤回未验证用户消息：${settings.deleteUnverifiedMessages ? '开启' : '关闭'}`,
        `未验证成员自动移出：${settings.kickEnabled ? '开启' : '关闭'}`,
        `自动移出等待时间：${settings.kickTimeMs} ms`,
        `踢出前提醒：${settings.kickWarningEnabled ? '开启' : '关闭'}`,
        `详细调试日志：${debugMode ? '开启' : '关闭'}`,
        `当前待验证人数：${pending.size}`,
      ].join('\n')
    })

  qq.command('verify.captcha <action:string>', '开启或关闭人机验证', { authority: 3 })
    .action(async (_, action) => {
      if (action === 'enable') {
        await updateSettings({ captchaEnabled: true })
        debug('已开启人机验证')
        return '已开启人机验证。'
      }
      if (action === 'disable') {
        await updateSettings({ captchaEnabled: false })
        debug('关闭人机验证并清除待验证成员', { pendingCount: pending.size })
        for (const item of pending.values()) clearKickTimers(item)
        pending.clear()
        return '已关闭人机验证。'
      }
      return '用法：verify captcha enable/disable。'
    })

  qq.command('verify.captcha.code.length <length:number>', '设置验证码长度', { authority: 3 })
    .action(async (_, length) => {
      if (!Number.isInteger(length) || length < 1 || length > 32) {
        return '验证码长度必须是 1 到 32 之间的整数。'
      }
      await updateSettings({ codeLength: length })
      debug('已更新验证码长度', { codeLength: settings.codeLength })
      return `验证码长度已设置为 ${length}。`
    })

  qq.command('verify.captcha.code.type <type:string>', '设置验证码类型', { authority: 3 })
    .action(async (_, type) => {
      if (type !== 'number' && type !== 'letter' && type !== 'alphanumeric') {
        return '验证码类型可选：number、letter、alphanumeric。'
      }
      await updateSettings({ codeType: type })
      debug('已更新验证码类型', { codeType: settings.codeType })
      return `验证码类型已设置为 ${type}。`
    })

  qq.command('verify.approve <action:string>', '设置自动审批', { authority: 3 })
    .action(async (_, action) => {
      if (action === 'enable') {
        await updateSettings({ autoApprove: true })
        debug('已开启自动审批')
        return '已开启自动审批申请。'
      }
      if (action === 'disable') {
        await updateSettings({ autoApprove: false })
        debug('已关闭自动审批')
        return '已关闭自动审批申请。'
      }
      return '用法：verify approve enable/disable。'
    })

  qq.command('verify.delete <action:string>', '设置未验证用户消息撤回', { authority: 3 })
    .action(async (_, action) => {
      if (action === 'enable') {
        await updateSettings({ deleteUnverifiedMessages: true })
        debug('已开启撤回未验证用户消息')
        return '已开启撤回未验证用户消息。'
      }
      if (action === 'disable') {
        await updateSettings({ deleteUnverifiedMessages: false })
        debug('已关闭撤回未验证用户消息')
        return '已关闭撤回未验证用户消息。'
      }
      return '用法：verify delete enable/disable。'
    })

  qq.command('verify.kick', '设置未验证用户自动移出')

  qq.command('verify.kick.enable', '开启未验证用户自动移出', { authority: 3 })
    .action(async () => {
      await updateSettings({ kickEnabled: true })
      debug('已开启自动移出', { pendingCount: pending.size })
      for (const item of pending.values()) scheduleKick(item)
      return '已开启未验证用户自动移出。'
    })

  qq.command('verify.kick.disable', '关闭未验证用户自动移出', { authority: 3 })
    .action(async () => {
      await updateSettings({ kickEnabled: false })
      debug('已关闭自动移出', { pendingCount: pending.size })
      for (const item of pending.values()) clearKickTimers(item)
      return '已关闭未验证用户自动移出。'
    })

  qq.command('verify.kick.time <time:string>', '设置未验证用户自动移出时间', { authority: 3 })
    .action(async (_, time) => {
      const match = /^(\d+)(ms|s|m|h|d)?$/i.exec(time)
      if (!match) return '时间格式无效。示例：30s、5m、1h；不带单位时按秒计算。'

      const amount = Number(match[1])
      const unit = (match[2] || 's').toLowerCase()
      const multiplier = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit]
      if (multiplier === undefined) return '时间单位无效。请使用 ms、s、m、h 或 d。'
      const duration = amount * multiplier
      if (!Number.isSafeInteger(duration) || duration < 1000 || duration > 30 * 86_400_000) {
        return '自动移出时间必须在 1 秒到 30 天之间。'
      }

      await updateSettings({ kickTimeMs: duration })
      debug('已更新自动移出时间', { kickTimeMs: settings.kickTimeMs })
      for (const item of pending.values()) scheduleKick(item)
      return `自动移出时间已设为 ${time}。`
    })

  qq.command('verify.kick.warning [action:string]', '设置踢出前提醒', { authority: 3 })
    .action(async (_, action) => {
      if (action === 'enable') {
        await updateSettings({ kickWarningEnabled: true })
        debug('已开启踢出前提醒', { pendingCount: pending.size })
        for (const item of pending.values()) scheduleKick(item)
        return '已开启踢出前提醒。'
      }
      if (action === 'disable') {
        await updateSettings({ kickWarningEnabled: false })
        debug('已关闭踢出前提醒', { pendingCount: pending.size })
        for (const item of pending.values()) scheduleKick(item)
        return '已关闭踢出前提醒。'
      }
      await ensureSettingsLoaded()
      return `踢出前提醒当前${settings.kickWarningEnabled ? '已开启' : '已关闭'}。用法：verify kick warning enable/disable。`
    })

  qq.on('guild-member-request', async (session) => {
    await ensureSettingsLoaded()
    logger.info(
      '收到入群申请（平台 %s，群 %s，成员 %s，自动审批 %s）',
      session.platform,
      session.guildId ?? 'unknown',
      session.userId ?? 'unknown',
      settings.autoApprove ? 'enabled' : 'disabled',
    )
    debug('收到入群申请事件', {
      platform: session.platform,
      guildId: session.guildId,
      userId: session.userId,
      messageId: session.messageId,
      autoApprove: settings.autoApprove,
    })
    if (!settings.autoApprove) {
      logger.info(
        '未自动审批入群申请（群 %s，成员 %s）',
        session.guildId ?? 'unknown',
        session.userId ?? 'unknown',
      )
      debug('自动审批未启用，忽略入群申请')
      return
    }

    const messageId = session.messageId
    if (!messageId) {
      logger.warn(
        '无法自动审批入群申请：缺少申请 ID（群 %s，成员 %s）',
        session.guildId ?? 'unknown',
        session.userId ?? 'unknown',
      )
      debug('入群申请缺少 messageId，无法审批')
      return
    }

    try {
      await session.bot.handleGuildMemberRequest(messageId, true)
      logger.info(
        '机器人已通过入群申请（群 %s，成员 %s，申请 %s）',
        session.guildId ?? 'unknown',
        session.userId ?? 'unknown',
        messageId,
      )
      debug('入群申请已审批', { guildId: session.guildId, userId: session.userId, messageId })
    } catch (error) {
      logger.warn(
        '自动审批失败（群 %s，成员 %s，申请 %s）：%o',
        session.guildId,
        session.userId,
        messageId,
        error,
      )
    }
  })

  qq.on('guild-member-added', async (session) => {
    await ensureSettingsLoaded()
    const userId = session.userId || session.event.user?.id || session.event.member?.user?.id
    const channelId = session.channelId || session.guildId
    logger.info(
      '检测到成员入群（平台 %s，群 %s，成员 %s，验证 %s）',
      session.platform,
      session.guildId ?? 'unknown',
      userId ?? 'unknown',
      settings.captchaEnabled ? 'enabled' : 'disabled',
    )
    debug('收到成员加入事件', {
      platform: session.platform,
      guildId: session.guildId,
      channelId,
      sessionUserId: session.userId,
      eventUserId: session.event.user?.id,
      memberUserId: session.event.member?.user?.id,
      captchaEnabled: settings.captchaEnabled,
    })
    if (!settings.captchaEnabled || !session.guildId || !channelId || !userId) {
      logger.info(
        '本次入群未启动验证（群 %s，成员 %s，原因 %s）',
        session.guildId ?? 'unknown',
        userId ?? 'unknown',
        !settings.captchaEnabled
          ? 'captcha-disabled'
          : !session.guildId
            ? 'missing-guild-id'
            : !channelId
              ? 'missing-channel-id'
              : 'missing-user-id',
      )
      debug('忽略成员加入事件', {
        reason: !settings.captchaEnabled
          ? 'captcha-disabled'
          : !session.guildId
            ? 'missing-guild-id'
            : !channelId
              ? 'missing-channel-id'
              : 'missing-user-id',
      })
      return
    }

    const chars = settings.codeType === 'number'
      ? '0123456789'
      : settings.codeType === 'letter'
        ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
        : '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'

    let code = ''
    for (let i = 0; i < settings.codeLength; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length))
    }

    const item: PendingVerify = {
      platform: session.platform,
      guildId: session.guildId,
      channelId,
      userId,
      code,
      bot: session.bot,
      createdAt: Date.now(),
    }
    pending.set(keyOf(item.platform, item.guildId, item.userId), item)
    debug('已创建待验证成员', {
      platform: item.platform,
      guildId: item.guildId,
      userId: item.userId,
      codeLength: settings.codeLength,
      codeType: settings.codeType,
      pendingCount: pending.size,
    })
    scheduleKick(item)

    try {
      debug('在群内发送验证码', {
        guildId: item.guildId,
        channelId: item.channelId,
        userId: item.userId,
      })
      await session.bot.sendMessage(
        item.channelId,
        [h.at(item.userId), `欢迎加入本群！请在群内发送验证码完成验证：${code}`],
      )
      logger.info(
        '已在群内发送验证要求（群 %s，成员 %s）',
        item.guildId,
        item.userId,
      )
      debug('群内验证码发送成功', {
        guildId: item.guildId,
        channelId: item.channelId,
        userId: item.userId,
      })
    } catch (error) {
      logger.warn(
        '群内发送验证信息失败（群 %s，频道 %s，成员 %s）：%o',
        item.guildId,
        item.channelId,
        item.userId,
        error,
      )
    }
  })

  qq.on('message', async (session) => {
    await ensureSettingsLoaded()
    debug('收到消息事件', {
      platform: session.platform,
      userId: session.userId,
      guildId: session.guildId,
      channelId: session.channelId,
      messageId: session.messageId,
      isDirect: session.isDirect,
      pendingCount: pending.size,
    })
    if (!session.userId) {
      debug('收到消息但缺少 userId，无法检查验证', {
        platform: session.platform,
        guildId: session.guildId,
        channelId: session.channelId,
      })
      return
    }

    const item = [...pending.values()].find((entry) =>
      entry.platform === session.platform
      && entry.userId === session.userId
      && entry.guildId === session.guildId,
    )
    if (!item) {
      debug('收到消息但未找到对应待验证成员', {
        platform: session.platform,
        guildId: session.guildId,
        userId: session.userId,
        pendingCount: pending.size,
      })
      return
    }

    const matches = (session.content || '').trim().toUpperCase() === item.code
    debug(matches ? '验证码匹配' : '验证码不匹配', {
      guildId: item.guildId,
      userId: item.userId,
      isDirect: session.isDirect,
      messageLength: (session.content || '').trim().length,
    })
    if (matches) {
      pending.delete(keyOf(item.platform, item.guildId, item.userId))
      clearKickTimers(item)
      try {
        await session.send('验证成功。')
        debug('已向成员发送验证成功回复', { guildId: item.guildId, userId: item.userId })
      } catch (error) {
        logger.warn('发送验证成功回复失败（群 %s，成员 %s）：%o', item.guildId, item.userId, error)
        throw error
      }
      return
    }

    if (!settings.deleteUnverifiedMessages || !session.guildId || !session.channelId || !session.messageId) {
      debug('未撤回消息', {
        deleteEnabled: settings.deleteUnverifiedMessages,
        hasGuildId: !!session.guildId,
        hasChannelId: !!session.channelId,
        hasMessageId: !!session.messageId,
      })
      return
    }

    try {
      debug('尝试撤回未验证成员消息', {
        guildId: session.guildId,
        userId: session.userId,
        channelId: session.channelId,
        messageId: session.messageId,
      })
      await session.bot.deleteMessage(session.channelId, session.messageId)
      debug('已撤回未验证成员消息', {
        guildId: session.guildId,
        userId: session.userId,
        messageId: session.messageId,
      })
    } catch (error) {
      logger.warn(
        '撤回未验证用户消息失败（群 %s，成员 %s，频道 %s，消息 %s）：%o',
        session.guildId,
        session.userId,
        session.channelId,
        session.messageId,
        error,
      )
    }
  })
}