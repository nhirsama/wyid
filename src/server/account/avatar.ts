import { AVATAR_MAX_BYTES, avatarFileError, detectAvatarImageType, type AvatarMimeType } from "@/lib/account/avatar";
import { assert, AccountError } from "./errors";

const extensions: Record<AvatarMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Parse a bounded multipart request in memory and verify image magic bytes before forwarding to ZITADEL. */
export async function avatarFile(request: Request): Promise<File> {
  const maxBody = 1024 * 1024;
  assert(Number(request.headers.get("content-length") || 0) <= maxBody, 413, "request_too_large", "上传内容过大，请选择不超过 512 KiB 的头像图片。");
  const reader = request.body?.getReader();
  assert(reader, 400, "avatar_required", "请选择头像图片。");
  const chunks: ArrayBuffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) {
        await reader.cancel();
        throw new AccountError(413, "request_too_large", "上传内容过大，请选择不超过 512 KiB 的头像图片。");
      }
      chunks.push(Uint8Array.from(value).buffer);
    }
  } finally { reader.releaseLock(); }
  let form: FormData;
  try {
    form = await new Response(new Blob(chunks), { headers: { "Content-Type": request.headers.get("content-type") || "" } }).formData();
  } catch { throw new AccountError(400, "invalid_upload", "上传内容格式无效，请重新选择头像图片。"); }
  const files = form.getAll("file");
  assert(files.length === 1 && files[0] instanceof File, 400, "avatar_required", "请选择一张头像图片。");
  const file = files[0];
  const error = avatarFileError(file);
  assert(!error, file.size > AVATAR_MAX_BYTES ? 413 : 400, "invalid_avatar", error);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const detected = detectAvatarImageType(bytes);
  assert(detected, 400, "invalid_avatar", "头像文件内容无效，仅支持 PNG、JPEG、WebP 或 GIF 图片。");
  assert(detected === file.type.trim().toLowerCase(), 400, "invalid_avatar", "头像文件格式与实际内容不匹配，请重新选择图片。");
  return new File([bytes], `avatar.${extensions[detected]}`, { type: detected });
}
