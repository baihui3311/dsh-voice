/**
 * ④ CT-Transformer 中文标点模型(sherpa-onnx OfflinePunctuation)集成:
 * 终稿落库前可选标点增强(清洗→标点模型→润色输入顺序),不进 partial。
 * 模型未下载/加载失败 → 自动降级现有 R7 规则兜底(ensureTerminalPunctuation)。
 * 模型路径:C:/Users/admin/.dsh/voice-notes/asr/models/punct-ct-transformer/
 * @module dsh-voice-notes/punctuation
 */

import { existsSync } from 'node:fs'
import { ensureTerminalPunctuation } from './transcript-postprocess.ts'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/** 标点模型目录(dataRoot models 下)。 */
export const PUNCT_MODEL_DIR = 'C:/Users/admin/.dsh/voice-notes/asr/models/punct-ct-transformer/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12'

/** 标点模型单文件。 */
export const PUNCT_MODEL_ONNX = join(PUNCT_MODEL_DIR, 'model.onnx')

/** 模型就绪检测(文件存在 + 体积 ≥100MB 阈值防残包)。 */
export function punctModelReady(modelDir?: string): boolean {
  const dir = modelDir ?? PUNCT_MODEL_DIR
  const onnx = join(dir, 'model.onnx')
  if (!existsSync(onnx)) return false
  return existsSync(onnx) && require('node:fs').statSync(onnx).size >= 100 * 1024 * 1024
}

/** 内部缓存的 OfflinePunctuation 实例(lazy 单例)。 */
let punctInstance: { addPunct: (text: string) => string } | null = null
let punctTried = false

/**
 * 标点增强(模型就绪时走 CT-Transformer,未就绪时返回原文走 R7 规则兜底)。
 * @param text - 清洗后的终稿文本。
 * @returns 标点增强后的文本(模型不可用时原样返回)。
 */
export function enhancePunctuation(text: string): string {
  if (text.trim() === '' || text === '[未识别]') return text
  try {
    if (punctInstance === null && !punctTried) {
      punctTried = true
      if (!punctModelReady()) return text
      const sherpa = require('D:/deepseek-harness/node_modules/.pnpm/sherpa-onnx-node@1.13.8/node_modules/sherpa-onnx-node/sherpa-onnx.js')
      punctInstance = new sherpa.OfflinePunctuation({
        model: { ctTransformer: join(PUNCT_MODEL_DIR, 'model.onnx'), numThreads: 1, debug: 0 },
      })
    }
    if (punctInstance === null) return ensureTerminalPunctuation(text)
    const punctuated = punctInstance.addPunct(text)
    // 模型输出句尾仍无终止标点时 R7 兜底(CT-Transformer 对超短文本可能不补)。
    return /[。！？.?!]$/.test(punctuated.trim()) ? punctuated : ensureTerminalPunctuation(punctuated)
  } catch {
    // 模型加载/推理失败 → 降级原文(R7 规则兜底在 cleanLanding 已兜底句尾)。
    return text
  }
}
