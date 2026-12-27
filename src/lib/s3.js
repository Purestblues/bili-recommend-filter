// 纯 S3 协议客户端工具（零依赖）：AWS Signature V4 签名、URL 构造与 XML 解析。
// 兼容 Cloudflare R2、MinIO、RustFS、Backblaze B2、AWS S3（Path-Style）
// 以及阿里云 OSS、腾讯云 COS（Virtual-Hosted-Style）。
// 注意：Service Worker 中没有 DOMParser，因此 XML 解析使用轻量正则并解码常见实体。

const enc = new TextEncoder();

/** 符合 AWS SigV4 规范的 RFC 3986 百分号编码 */
export function encodeRfc3986(str) {
  return encodeURIComponent(String(str ?? "")).replace(/[!'()*]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/** 校验并规整 Endpoint（去掉结尾斜杠） */
export function normalizeEndpoint(endpoint) {
  const raw = String(endpoint || "").trim();
  if (!raw) throw new Error("S3 Endpoint 不能为空");
  if (!/^https?:\/\//i.test(raw)) throw new Error("S3 Endpoint 必须以 https:// 或 http:// 开头");
  const u = new URL(raw);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return `${u.origin}${path}`;
}

/** 规整对象键 / 前缀 */
export function normalizeKey(key) {
  return String(key || "")
    .trim()
    .replace(/^\/+/, "");
}

function encodeUriPath(path) {
  return path
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

/** 构造 S3 请求 URL 与规范路径/查询串 */
export function buildS3Url({ endpoint, bucket, key = "", pathStyle = true, query = null }) {
  const normEp = normalizeEndpoint(endpoint);
  const b = String(bucket || "").trim();
  if (!b) throw new Error("S3 Bucket 不能为空");
  const u = new URL(normEp);
  const basePath = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  const cleanKey = normalizeKey(key);

  let origin;
  let host;
  let rawPath;
  if (pathStyle !== false) {
    origin = u.origin;
    host = u.host;
    rawPath = `${basePath}/${b}${cleanKey ? `/${cleanKey}` : ""}`;
  } else {
    host = `${b}.${u.host}`;
    origin = `${u.protocol}//${host}`;
    rawPath = `${basePath}/${cleanKey}`;
  }
  const canonicalUri = rawPath.startsWith("/") ? encodeUriPath(rawPath) : `/${encodeUriPath(rawPath)}`;

  let canonicalQuery = "";
  if (query && typeof query === "object") {
    const pairs = [];
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
    }
    pairs.sort((a, bPair) => (a[0] === bPair[0] ? (a[1] < bPair[1] ? -1 : a[1] > bPair[1] ? 1 : 0) : a[0] < bPair[0] ? -1 : 1));
    canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  }

  const url = `${origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return { url, origin, host, canonicalUri, canonicalQuery };
}

/** 返回 chrome.permissions.request 需要的精确 origin 模式（支持 Virtual-Hosted-Style） */
export function s3OriginPattern(s3Cfg) {
  try {
    const { origin } = buildS3Url({
      endpoint: s3Cfg?.endpoint,
      bucket: s3Cfg?.bucket,
      key: "",
      pathStyle: s3Cfg?.pathStyle !== false,
    });
    return `${origin}/*`;
  } catch {
    return "";
  }
}

function toHex(buf) {
  const u8 = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < u8.length; i++) out += u8[i].toString(16).padStart(2, "0");
  return out;
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return toHex(digest);
}

async function hmacRaw(keyData, msg) {
  const keyBytes = typeof keyData === "string" ? enc.encode(keyData) : keyData;
  const msgBytes = typeof msg === "string" ? enc.encode(msg) : msg;
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", key, msgBytes));
}

function formatAmzDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  const iso = d.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const amzDate = iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  return { amzDate, dateStamp };
}

/**
 * 为 S3 HTTP 请求生成 AWS Signature V4 签名头。
 * 注意：返回的 headers 中不包含 host（浏览器 fetch 禁止手工设置 Host 头，会由浏览器自动带入）。
 */
export async function signS3Request({
  method,
  endpoint,
  region = "auto",
  bucket,
  accessKeyId,
  secretAccessKey,
  key = "",
  pathStyle = true,
  query = null,
  headers = {},
  body = "",
  now = new Date(),
}) {
  const upperMethod = String(method || "GET").toUpperCase();
  const reg = String(region || "auto").trim() || "auto";
  const ak = String(accessKeyId || "").trim();
  const sk = String(secretAccessKey || "").trim();
  if (!ak || !sk) throw new Error("S3 Access Key ID 或 Secret Access Key 不能为空");

  const { url, host, canonicalUri, canonicalQuery } = buildS3Url({
    endpoint,
    bucket,
    key,
    pathStyle,
    query,
  });

  const bodyBytes =
    body == null || body === ""
      ? new Uint8Array(0)
      : body instanceof Uint8Array
        ? body
        : enc.encode(String(body));
  const payloadHash = await sha256Hex(bodyBytes);
  const { amzDate, dateStamp } = formatAmzDate(now);

  // 合并并规范化请求头（用于签名）
  const lowerMap = new Map();
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    const lk = k.trim().toLowerCase();
    if (!lk || lk === "authorization" || lk === "host") continue;
    lowerMap.set(lk, String(v).trim().replace(/\s+/g, " "));
  }
  lowerMap.set("host", host);
  lowerMap.set("x-amz-content-sha256", payloadHash);
  lowerMap.set("x-amz-date", amzDate);

  const sortedKeys = [...lowerMap.keys()].sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${lowerMap.get(k)}\n`).join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalRequest = [
    upperMethod,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${reg}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256Hex(enc.encode(canonicalRequest)),
  ].join("\n");

  const kDate = await hmacRaw(`AWS4${sk}`, dateStamp);
  const kRegion = await hmacRaw(kDate, reg);
  const kService = await hmacRaw(kRegion, "s3");
  const kSigning = await hmacRaw(kService, "aws4_request");
  const signature = toHex(await hmacRaw(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  // 返回给 fetch 的请求头（不含浏览器禁止手动设置的 host）
  const outHeaders = {};
  for (const [k, v] of lowerMap.entries()) {
    if (k === "host") continue;
    outHeaders[k] = v;
  }
  outHeaders.Authorization = authorization;

  return { url, headers: outHeaders };
}

function decodeXmlEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function tagValue(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? decodeXmlEntities(m[1].trim()) : "";
}

/** 解析 S3 ListObjectsV2 XML 响应 */
export function parseListObjectsV2Xml(xml) {
  const text = String(xml || "");
  const out = [];
  const re = /<Contents(?:\s[^>]*)?>([\s\S]*?)<\/Contents>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const block = m[1];
    const key = tagValue(block, "Key");
    if (!key) continue;
    const sizeStr = tagValue(block, "Size");
    const lastModified = tagValue(block, "LastModified");
    const etag = tagValue(block, "ETag").replace(/^"|"$/g, "");
    out.push({
      key,
      size: sizeStr ? Number(sizeStr) || 0 : 0,
      lastModified,
      etag,
    });
  }
  return out;
}

/** 解析 S3 XML 错误响应 */
export function parseS3ErrorXml(xml) {
  const text = String(xml || "");
  if (!text) return null;
  const code = tagValue(text, "Code");
  const message = tagValue(text, "Message");
  if (!code && !message) return null;
  return { code, message };
}
