// 备份加解密模块：基于浏览器原生 WebCrypto（兼容 Chrome MV3 与 Node.js 20+，零依赖）。
// 使用 PBKDF2-SHA256（210,000 次迭代）派生 256-bit 密钥 + AES-256-GCM 认证加密。
// 当导出包包含云同步账号信息时，buildExportEnvelope() 在代码层强制要求设置密码并加密，
// 杜绝凭据以明文 JSON 导出。

export const BACKUP_FORMAT = "encrypted-v1";
export const KDF_ITERATIONS = 210000;
const AAD_TEXT = "brf-backup-v1";
const MIN_ITERATIONS = 10000;
const MAX_ITERATIONS = 2000000;

const enc = new TextEncoder();
const dec = new TextDecoder();

export class DecryptionError extends Error {
  constructor(message = "密码错误或备份文件已损坏") {
    super(message);
    this.name = "DecryptionError";
  }
}

/** 分块转 Base64，避免大配置 String.fromCharCode(...bytes) 栈溢出 */
export function bytesToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunkSize = 0x8000;
  let bin = "";
  for (let i = 0; i < u8.length; i += chunkSize) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || "").trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 判断解析后的 JSON 对象是不是加密备份信封 */
export function isEncryptedBackup(obj) {
  return (
    !!obj &&
    typeof obj === "object" &&
    obj.encrypted === true &&
    typeof obj.ciphertext === "string" &&
    typeof obj.salt === "string" &&
    typeof obj.iv === "string"
  );
}

async function deriveAesKey(password, salt, iterations, usages) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("当前环境不支持 WebCrypto 加密");
  const keyMaterial = await subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}

/** 加密任意可 JSON 序列化的对象，返回自描述加密信封 */
export async function encryptJson(payload, password, meta = {}) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("加密密码不能为空");
  }
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt, KDF_ITERATIONS, ["encrypt"]);
  const plainBytes = enc.encode(JSON.stringify(payload));
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(AAD_TEXT) },
    key,
    plainBytes,
  );
  return {
    app: "bili-recommend-filter",
    format: BACKUP_FORMAT,
    encrypted: true,
    includesCredentials: meta.includesCredentials === true,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: KDF_ITERATIONS },
    cipher: "AES-256-GCM",
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    exportedAt: new Date().toISOString(),
  };
}

/** 解密信封并返回原始对象。密码错误或数据被篡改一律抛出 DecryptionError */
export async function decryptJson(envelope, password) {
  if (!isEncryptedBackup(envelope)) {
    throw new DecryptionError("不是有效的加密备份文件");
  }
  if (typeof password !== "string" || password.length === 0) {
    throw new DecryptionError("请输入解密密码");
  }
  const iterations = Number(envelope.kdf?.iterations);
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new DecryptionError("加密参数不受支持或文件已损坏");
  }
  let salt;
  let iv;
  let cipherBytes;
  try {
    salt = base64ToBytes(envelope.salt);
    iv = base64ToBytes(envelope.iv);
    cipherBytes = base64ToBytes(envelope.ciphertext);
  } catch {
    throw new DecryptionError("加密数据格式损坏");
  }
  try {
    const key = await deriveAesKey(password, salt, iterations, ["decrypt"]);
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(AAD_TEXT) },
      key,
      cipherBytes,
    );
    return JSON.parse(dec.decode(plainBuf));
  } catch {
    throw new DecryptionError("密码错误或备份文件已损坏");
  }
}

/**
 * 构造导出数据包（明文 JSON 或加密信封）。
 * 硬安全不变量：includeSyncAccount=true 时必须提供非空密码且强制加密。
 */
export async function buildExportEnvelope({
  settings,
  syncAccount = null,
  includeSyncAccount = false,
  encrypt = false,
  password = "",
}) {
  const withCreds = includeSyncAccount === true;
  if (withCreds && (typeof password !== "string" || password.length === 0)) {
    throw new Error("导出包含云同步账号信息时必须设置加密密码");
  }
  const mustEncrypt = withCreds || encrypt === true;
  if (mustEncrypt && (typeof password !== "string" || password.length === 0)) {
    throw new Error("请先设置加密密码");
  }

  const inner = {
    app: "bili-recommend-filter",
    version: settings?.version || 1,
    exportedAt: new Date().toISOString(),
    settings,
  };
  if (withCreds && syncAccount && typeof syncAccount === "object") {
    inner.syncAccount = syncAccount;
  }

  if (mustEncrypt) {
    return encryptJson(inner, password, { includesCredentials: withCreds });
  }
  return inner;
}
