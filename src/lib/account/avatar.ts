// ZITADEL's native avatar uploader accepts raster images up to 512 KiB.
export const AVATAR_MAX_BYTES = 512 * 1024;
export const AVATAR_ALLOWED_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type AvatarMimeType = (typeof AVATAR_ALLOWED_TYPES)[number];
export const AVATAR_ACCEPT = AVATAR_ALLOWED_TYPES.join(",");
export const AVATAR_HINT = "支持 PNG、JPEG、WebP 或 GIF 图片，文件大小不超过 512 KiB。";

const allowedSet = new Set<string>(AVATAR_ALLOWED_TYPES);

export function avatarFileError(file: Pick<Blob, "size" | "type">) {
  if (!file.size) return "请选择有内容的头像图片。";
  if (file.size > AVATAR_MAX_BYTES) return "头像图片不能超过 512 KiB，请选择较小的图片。";
  const type = file.type.trim().toLowerCase();
  if (!type) return "头像仅支持 PNG、JPEG、WebP 或 GIF 图片。";
  if (!type.startsWith("image/")) return "请选择图片文件作为头像。";
  if (!allowedSet.has(type)) return "头像仅支持 PNG、JPEG、WebP 或 GIF 图片。";
  return "";
}

/** Detect actual raster image format from file magic bytes (never trusting MIME alone). */
export function detectAvatarImageType(bytes: Uint8Array): AvatarMimeType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function avatarSource(value?: string) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
