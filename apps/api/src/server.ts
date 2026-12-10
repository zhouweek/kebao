import { PrismaClient } from "@prisma/client";
import { buildApp } from "./app.js";
import { MemoryRepository } from "./memory-repository.js";
import { PrismaRepository } from "./prisma-repository.js";
import { createDevelopmentSeed } from "./seed.js";
import {
  NotificationWorker,
  parseWechatTemplateConfig,
  runNotificationWorkerStages,
} from "./notification-worker.js";
import { WechatApi } from "./wechat.js";
import { loadRuntimeConfig } from "./production-config.js";
import { VikaClient } from "./vika-client.js";
import { VikaStore, createVikaRepository } from "./vika-repository.js";
import { bootstrapVikaPlatformAdmin } from "./vika-platform-bootstrap.js";

const config = loadRuntimeConfig();
const prisma = config.storageProvider === "postgres" ? new PrismaClient() : undefined;
const vikaClient = config.vika ? new VikaClient(config.vika.token) : undefined;
const vikaStore = config.vika && vikaClient ? new VikaStore(
  vikaClient.table(config.vika.controlId), vikaClient.table(config.vika.chunksId),
  vikaClient.table(config.vika.recordsId),
) : undefined;
const vikaSnapshot = vikaStore ? await vikaStore.load() : undefined;
if (vikaStore && vikaSnapshot) {
  const bootstrapResult = await bootstrapVikaPlatformAdmin(vikaSnapshot);
  if (bootstrapResult !== "skipped") await vikaStore.commit(vikaSnapshot);
}
const repository = vikaStore
  ? createVikaRepository(vikaStore, vikaSnapshot!)
  : prisma
  ? new PrismaRepository(prisma)
  : new MemoryRepository(createDevelopmentSeed());
const developmentIdentityEnabled = config.storageProvider === "memory" || config.developmentIdentityEnabled;
if (config.storageProvider !== "memory" && config.tokenSecret === "development-only-change-me") {
  throw new Error("连接数据库时必须设置 AUTH_TOKEN_SECRET");
}

const wechatApi =
  process.env.WECHAT_APP_ID && process.env.WECHAT_APP_SECRET
    ? new WechatApi({
        appId: process.env.WECHAT_APP_ID,
        appSecret: process.env.WECHAT_APP_SECRET,
      })
    : undefined;
const notificationWorker = new NotificationWorker(
  repository,
  wechatApi,
  parseWechatTemplateConfig(process.env),
);

const app = buildApp(repository, {
  developmentIdentityEnabled,
  tokenSecret: config.tokenSecret,
  platformTokenSecret: config.platformTokenSecret,
  ...(wechatApi
    ? {
        wechatIdentityResolver: (loginCode: string, phoneCode: string) =>
          wechatApi.resolveIdentity(loginCode, phoneCode),
        wechatOpenIdResolver: (loginCode: string) =>
          wechatApi.resolveOpenId(loginCode),
      }
    : {}),
  wechatDemoPhoneLoginEnabled: config.wechatDemoPhoneLoginEnabled,
  notificationWorker,
  corsOrigins: config.corsOrigins,
  rateLimit: {
    maximum: config.rateLimitMax,
    windowMs: config.rateLimitWindowMs,
  },
  ...(config.metricsToken ? { metricsToken: config.metricsToken } : {}),
  readinessCheck: vikaStore ? () => vikaStore.checkReady() : prisma
    ? async () => {
        await prisma.$queryRaw`SELECT 1`;
      }
    : async () => undefined,
  logger: true,
  trustProxy: config.trustProxy,
  ...(process.env.ADMIN_WEB_ROOT
    ? { adminWebRoot: process.env.ADMIN_WEB_ROOT }
    : {}),
});
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";
const configuredWorkerInterval = Number(
  process.env.NOTIFICATION_WORKER_INTERVAL_MS ?? 60_000,
);
const workerIntervalMs = Number.isFinite(configuredWorkerInterval)
  ? Math.max(10_000, configuredWorkerInterval)
  : 60_000;
let workerRunning = false;
const runNotificationWorker = async () => {
  if (workerRunning) return;
  workerRunning = true;
  try {
    await runNotificationWorkerStages(notificationWorker, (error, stageName) => {
      app.log.error(error, `${stageName}执行失败`);
    });
  } finally {
    workerRunning = false;
  }
};
const notificationTimer = setInterval(() => void runNotificationWorker(), workerIntervalMs);
notificationTimer.unref();
void runNotificationWorker();

app.addHook("onClose", async () => {
  clearInterval(notificationTimer);
  if (prisma) {
    await prisma.$disconnect();
  }
});

try {
  if (prisma) {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
  }
  await app.listen({ port, host });
  app.log.info(
    { host, port, repository: config.storageProvider },
    "课宝 API 已启动",
  );
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "收到退出信号");
  // Render can stop free instances while requests are still open. Bound the
  // drain period so the old process cannot block the next wake-up indefinitely.
  const deadline = setTimeout(() => {
    app.log.error({ signal }, "退出等待超过25秒，强制结束进程");
    process.exit(1);
  }, 25_000);
  deadline.unref();
  try {
    await app.close();
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) {
    app.log.error(error, "服务退出失败");
    process.exit(1);
  }
};
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
