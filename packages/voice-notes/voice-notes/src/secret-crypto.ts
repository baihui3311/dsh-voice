/**
 * ⑥ API Key 加密存储(收官轮):AES-256-GCM + 密钥文件(首次运行生成随机 32B,
 * 仅当前用户 profile 路径)。密文格式 `enc:v1:<iv_b64>:<tag_b64>:<ct_b64>`。
 * 明文级混淆:密钥与本机同存,防「随手可见」而非硬安全(README 注明)。
 * 兼容:明文检测(isEncryptedText 取反)供存量迁移;坏密钥容错解密失败返回原文标记。
 * @module dsh-voice-notes/secret-crypto
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const MAGIC = 'enc:v1:'
const KEY_BYTES = 32

/** 密钥文件路径(默认 ~/.dsh/voice-notes/secret.key,可注入测试)。 */
let keyFilePath = 'C:/Users/admin/.dsh/voice-notes/secret.key'

/** 测试注入密钥文件路径。 */
export function setKeyFilePath(path: string): void {
  keyFilePath = path
}

/** 读取(必要时生成)32 字节密钥文件。 */
function loadKey(): Buffer {
  if (existsSync(keyFilePath)) {
    const key = readFileSync(keyFilePath)
    if (key.length === KEY_BYTES) return key
  }
  const key = randomBytes(KEY_BYTES)
  mkdirSync(dirname(keyFilePath), { recursive: true })
  writeFileSync(keyFilePath, key)
  return key
}

/** 判断文本是否已是本模块密文格式。 */
export function isEncryptedText(text: string): boolean {
  return text.startsWith(MAGIC)
}

/** AES-256-GCM 加密 → `enc:v1:<iv>:<tag>:<ct>`(全 base64)。 */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12)
  // node:crypto 动态导入由调用方模块体系解析;此处同步 require 等价。
  const cipher = createCipheriv('aes-256-gcm', loadKey(), iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return MAGIC + [iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':')
}

/**
 * AES-256-GCM 解密。坏密钥/坏格式返回 null(调用方回退原文或置空)。
 * 明文输入(非密文格式)返回 null——由 migrateSecret 处理存量迁移。
 */
export function decryptSecret(text: string): string | null {
  if (!isEncryptedText(text)) return null
  try {
    const parts = text.split(':')
    const ivB64 = parts[2] ?? ''
    const tagB64 = parts[3] ?? ''
    const ctB64 = parts[4] ?? ''
    const decipher = createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/**
 * 存量明文迁移:明文 → 加密回写;已密文原样返回。
 * @returns 迁移后的存储值与是否发生迁移。
 */
export function migrateSecret(stored: string): { value: string; migrated: boolean } {
  if (isEncryptedText(stored)) return { value: stored, migrated: false }
  return { value: encryptSecret(stored), migrated: true }
}
