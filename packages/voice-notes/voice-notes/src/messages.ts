/**
 * Host-side bilingual message catalog for strings that reach the user through
 * Remote payloads, fail_reason columns, or job labels (M6). The locale follows
 * the plugin config (`locale: 'zh' | 'en'`, volatile). Client-facing results
 * that need structure (M14) return keys alongside ok/ms.
 * @module dsh-voice-notes/messages
 */

/** Message keys used by the host for user-visible strings. */
export type MsgKey =
  | 'import.jobLabel'
  | 'import.jobResumeLabel'
  | 'import.cancelledSuffix'
  | 'import.cancelledTitle'
  | 'import.speechUnavailable'
  | 'import.tooLarge'
  | 'import.tooLong'
  | 'classify.noModel'
  | 'classify.truncated'
  | 'classify.streamFailed'
  | 'classify.customFailed'
  | 'classify.customAuth'
  | 'classify.customEmpty'
  | 'classify.probeOk'
  | 'classify.probeAuth'
  | 'classify.probeTimeout'
  | 'classify.degradedNote'
  | 'classify.unnamedItem'
  | 'classify.parseJsonFailed'
  | 'classify.customNoEndpoint'
  | 'recovery.noAudio'
  | 'recovery.noAudioRetained'
  | 'recovery.title'
  | 'category.reserved'
  | 'category.exists'
  | 'category.notFound'
  | 'category.builtinProtected'
  | 'category.badKey'

/** Parameters substituted into messages via {name} slots. */
export type MsgParams = Record<string, string | number>

/** Bilingual catalog; zh is the source of truth, en mirrors keys. */
export const MESSAGES: Record<'zh' | 'en', Record<MsgKey, string>> = {
  zh: {
    'import.jobLabel': '导入转写：{id}',
    'import.jobResumeLabel': '导入续跑：{id}',
    'import.cancelledSuffix': '（已取消）',
    'import.cancelledTitle': '已取消',
    'import.speechUnavailable': '语音识别不可用：组合中缺少 speechToText 服务',
    'import.tooLarge': '文件超过大小上限（{limit} MB）',
    'import.tooLong': '文件超过时长上限（{limit} 小时）',
    'classify.noModel': '未配置分类模型：请在设置中选择模型来源',
    'classify.truncated': '分类在 token 上限处截断（JSON 不完整）',
    'classify.streamFailed': '模型流式调用失败',
    'classify.customFailed': '自定义 API 调用失败：{reason}',
    'classify.customAuth': '鉴权失败（HTTP {status}），请检查 API Key',
    'classify.customEmpty': '响应缺少 choices[0].message.content',
    'classify.probeOk': '连接成功',
    'classify.probeAuth': '鉴权失败（HTTP {status}）',
    'classify.probeTimeout': '连接测试超时（15s）',
    'classify.degradedNote': '分类结构不完整（{issues}），已归入其他。原文要点：{title}',
    'classify.unnamedItem': '未命名条目',
    'classify.parseJsonFailed': '模型输出无法解析为 JSON',
    'classify.customNoEndpoint': '自定义 API 未配置 baseUrl 或模型',
    'recovery.noAudio': '恢复转写时音频文件缺失',
    'recovery.noAudioRetained': '录音结束前未保留任何音频',
    'recovery.title': '已恢复上次录音',
    'category.reserved': '类别键 “{key}” 为内置类别保留',
    'category.exists': '类别键 “{key}” 已存在',
    'category.notFound': '类别 “{key}” 不存在',
    'category.builtinProtected': '内置类别不可修改或删除',
    'category.badKey': '类别键需以小写字母开头，仅含小写字母/数字/连字符/下划线（2–32 位）',
  },
  en: {
    'import.jobLabel': 'Import transcription: {id}',
    'import.jobResumeLabel': 'Import resume: {id}',
    'import.cancelledSuffix': ' (cancelled)',
    'import.cancelledTitle': 'Cancelled',
    'import.speechUnavailable': 'Speech recognition unavailable: the composition provides no speechToText service',
    'import.tooLarge': 'File exceeds the size cap ({limit} MB)',
    'import.tooLong': 'File exceeds the duration cap ({limit} hours)',
    'classify.noModel': 'No classification model configured: pick a model source in settings',
    'classify.truncated': 'Classification truncated at the token cap (incomplete JSON)',
    'classify.streamFailed': 'Model stream call failed',
    'classify.customFailed': 'Custom API call failed: {reason}',
    'classify.customAuth': 'Authentication failed (HTTP {status}); check the API key',
    'classify.customEmpty': 'Response is missing choices[0].message.content',
    'classify.probeOk': 'Connection ok',
    'classify.probeAuth': 'Authentication failed (HTTP {status})',
    'classify.probeTimeout': 'Connection test timed out (15s)',
    'classify.degradedNote': 'Incomplete classification structure ({issues}); landed as other. Key point: {title}',
    'classify.unnamedItem': 'Unnamed item',
    'classify.parseJsonFailed': 'Model output could not be parsed as JSON',
    'classify.customNoEndpoint': 'Custom API is missing baseUrl or model',
    'recovery.noAudio': 'Audio file missing during recovery transcription',
    'recovery.noAudioRetained': 'No audio was retained before the recording ended',
    'recovery.title': 'Recovered your last recording',
    'category.reserved': 'Category key “{key}” is reserved for the builtin set',
    'category.exists': 'Category key “{key}” already exists',
    'category.notFound': 'Category “{key}” does not exist',
    'category.builtinProtected': 'Builtin categories cannot be modified or deleted',
    'category.badKey': 'Category keys start with a lowercase letter and use lowercase letters, digits, hyphens or underscores (2–32 chars)',
  },
}

/** Render one message with `{slot}` substitution. */
export function msg(locale: 'zh' | 'en', key: MsgKey, params: MsgParams = {}): string {
  let text = MESSAGES[locale][key]
  for (const [slot, value] of Object.entries(params)) {
    text = text.split(`{${slot}}`).join(String(value))
  }
  return text
}
