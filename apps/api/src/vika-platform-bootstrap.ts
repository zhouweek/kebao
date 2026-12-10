/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 保留原有平台密码版本恢复规则，修改由启动进程一次性提交至维格云。
 */
import { randomUUID } from "node:crypto";
import { hashPassword } from "./auth.js";
import type { PlatformAccount, PlatformSession } from "./platform.js";
import type { VikaSnapshot } from "./vika-repository.js";

export async function bootstrapVikaPlatformAdmin(
  snapshot: VikaSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"created" | "updated" | "skipped"> {
  if (env.PLATFORM_ADMIN_PASSWORD === undefined) return "skipped";
  const password = env.PLATFORM_ADMIN_PASSWORD.trim();
  if (password.length < 8 || password.length > 128) {
    throw new Error("PLATFORM_ADMIN_PASSWORD 必须为 8 到 128 个字符");
  }
  const configuredVersion = env.PLATFORM_ADMIN_PASSWORD_VERSION?.trim() || "1";
  const version = Number(configuredVersion);
  if (!/^[1-9]\d*$/.test(configuredVersion) || !Number.isSafeInteger(version)) {
    throw new Error("PLATFORM_ADMIN_PASSWORD_VERSION 必须为安全范围内的正整数");
  }
  const username = env.PLATFORM_ADMIN_USERNAME?.trim() || "superadmin";
  if (username.length > 64) throw new Error("PLATFORM_ADMIN_USERNAME 最多 64 个字符");
  const accounts = snapshot.state.platformAccounts as Map<string, PlatformAccount>;
  const sessions = snapshot.state.platformSessions as Map<string, PlatformSession>;
  const existing = [...accounts.values()].find(account => account.username === username);
  if (existing && version <= (existing.passwordVersion ?? 1)) return "skipped";
  const passwordHash = await hashPassword(password);
  const now = new Date();
  if (existing) {
    accounts.set(existing.id, {
      ...existing, passwordHash, passwordVersion: version,
      mustChangePassword: true, updatedAt: now,
    });
    for (const [id, session] of sessions) {
      if (session.accountId === existing.id && !session.revokedAt) {
        sessions.set(id, { ...session, revokedAt: now });
      }
    }
    return "updated";
  }
  const id = randomUUID();
  accounts.set(id, {
    id, username, name: "超级管理员", passwordHash, passwordVersion: version,
    isActive: true, mustChangePassword: true, createdAt: now, updatedAt: now,
  });
  return "created";
}
