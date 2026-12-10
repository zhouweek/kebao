/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 公网维格云部署验收；不输出凭据或业务个人信息。
 */
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { deserialize } from "node:v8";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const base = "https://kebao-admin.onrender.com";
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n")
  .filter(line => line.includes("=") && !line.startsWith("#"))
  .map(line => {
    const index = line.indexOf("=");
    return [line.slice(0, index), line.slice(index + 1).replace(/^["']|["']$/g, "")];
  }));
const results = [];
async function request(path, options = {}) {
  return fetch(base + path, { ...options, signal: AbortSignal.timeout(55000) });
}
for (const path of ["/health", "/ready", "/", "/platform"]) {
  const response = await request(path);
  assert.equal(response.status, 200, path);
  results.push({ name: path, passed: true });
}
assert.equal((await request("/admin/students")).status, 401);
results.push({ name: "未认证访问拒绝", passed: true });
const login = await request("/auth/admin/login", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    organizationCode: "DEMO", phone: "13800000001",
    password: env.SEED_ADMIN_PASSWORD || "Admin123!",
  }),
});
assert.equal(login.status, 200, "机构管理员登录");
const { data } = await login.json();
assert.ok(data.accessToken);
results.push({ name: "机构管理员登录及会话云端提交", passed: true });
console.info(JSON.stringify({ stage: "login", mustChangePassword: data.user?.mustChangePassword }));
try {
  for (const resource of ["campuses", "classrooms", "courses", "teachers", "guardians", "students"]) {
    const response = await request(`/admin/${resource}`, {
      headers: { Authorization: `Bearer ${data.accessToken}` },
    });
    const payload = await response.json();
    assert.equal(response.status, 200, `${resource}: ${payload.error?.code ?? response.status}`);
    assert.ok(Array.isArray(payload.data.items));
    results.push({ name: resource, passed: true, count: payload.data.items.length });
  }
} finally {
  const logout = await request("/auth/logout", {
    method: "POST", headers: { Authorization: `Bearer ${data.accessToken}` },
  });
  if (![200, 204].includes(logout.status)) {
    const payload = await logout.json();
    console.info(JSON.stringify({ stage: "logout", status: logout.status, code: payload.error?.code }));
  }
  assert.ok([200, 204].includes(logout.status), `logout HTTP ${logout.status}`);
  results.push({ name: "退出登录", passed: true });
}
async function readCloudTable(id) {
  const response = await fetch(`https://vika.cn/fusion/v1/datasheets/${id}/records?fieldKey=name&pageSize=100`, {
    headers: { Authorization: `Bearer ${env.VIKA_TOKEN}` }, signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  assert.ok(response.ok && result.success && Array.isArray(result.data?.records));
  assert.ok(result.data.records.length >= result.data.total, "验收快照应在单页内");
  return result.data.records;
}
const control = await readCloudTable(env.VIKA_CONTROL_ID);
const manifest = JSON.parse(control.find(row => row.fields["键"] === "manifest").fields["内容"]);
const chunks = await readCloudTable(env.VIKA_CHUNKS_ID);
const encoded = Array.from({ length: manifest.parts }, (_, index) =>
  chunks.find(row => row.fields["键"] === `${manifest.slot}:${index}`).fields["内容"]).join("");
assert.equal(createHash("sha256").update(encoded).digest("hex"), manifest.sha256);
const snapshot = deserialize(gunzipSync(Buffer.from(encoded, "base64")));
const sid = JSON.parse(Buffer.from(data.accessToken.split(".")[1], "base64url").toString()).sid;
const session = snapshot.state.authSessions.get(sid);
assert.ok(session?.revokedAt instanceof Date, "公网登录及退出必须写入维格云");
results.push({ name: "直接读取维格云快照验证公网会话已持久化并注销", passed: true });
const report = { date: new Date().toISOString(), base, expectedVersion: process.env.DEPLOY_VERSION || "13c7518", cloudRevision: manifest.revision,
  total: results.length, passed: results.length, results };
writeFileSync("specs/vika-migration/render-verification.json", JSON.stringify(report, null, 2) + "\n");
console.info(JSON.stringify(report));
