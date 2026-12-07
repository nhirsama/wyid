import { describe, expect, it } from "vitest";
import { avatarFileError, detectAvatarImageType } from "@/lib/account/avatar";
import { avatarFile } from "@/server/account/avatar";

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56]);

function uploadRequest(bytes: Uint8Array, type: string, name = "avatar.bin") {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(bytes)], name, { type }));
  return new Request("https://login.example.com/api/account/me/avatar", { method: "POST", body: form });
}

describe("avatar MIME allowlist and magic-byte validation", () => {
  it("accepts only PNG, JPEG, WebP, and GIF MIME types", () => {
    for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      expect(avatarFileError({ size: 128, type })).toBe("");
    }
    expect(avatarFileError({ size: 128, type: "" })).toContain("PNG");
    expect(avatarFileError({ size: 128, type: "image/svg+xml" })).toContain("PNG");
    expect(avatarFileError({ size: 128, type: "text/plain" })).toBe("请选择图片文件作为头像。");
  });

  it("detects valid image magic bytes and rejects non-raster content", () => {
    expect(detectAvatarImageType(pngBytes)).toBe("image/png");
    expect(detectAvatarImageType(jpegBytes)).toBe("image/jpeg");
    expect(detectAvatarImageType(gifBytes)).toBe("image/gif");
    expect(detectAvatarImageType(webpBytes)).toBe("image/webp");
    expect(detectAvatarImageType(new TextEncoder().encode("<svg onload=alert(1)></svg>"))).toBeNull();
  });

  it("verifies magic bytes, rejects spoofed MIME types, and normalizes the uploaded File", async () => {
    const file = await avatarFile(uploadRequest(pngBytes, "image/png", "../../evil.png"));
    expect(file.type).toBe("image/png");
    expect(file.name).toBe("avatar.png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(pngBytes);

    await expect(avatarFile(uploadRequest(new TextEncoder().encode("<svg></svg>"), "image/svg+xml", "x.svg")))
      .rejects.toMatchObject({ status: 400, code: "invalid_avatar" });
    await expect(avatarFile(uploadRequest(new TextEncoder().encode("<svg></svg>"), "image/png", "fake.png")))
      .rejects.toMatchObject({ status: 400, code: "invalid_avatar" });
    await expect(avatarFile(uploadRequest(jpegBytes, "image/png", "mismatch.png")))
      .rejects.toMatchObject({ status: 400, code: "invalid_avatar" });
    await expect(avatarFile(uploadRequest(pngBytes, "", "no-type")))
      .rejects.toMatchObject({ status: 400, code: "invalid_avatar" });
  });
});
