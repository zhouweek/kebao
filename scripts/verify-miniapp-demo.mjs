import assert from "node:assert/strict";
import { buildApp } from "../apps/api/dist/app.js";
import { MemoryRepository } from "../apps/api/dist/memory-repository.js";

const repository = new MemoryRepository({
  organizations: [{ id: "org-development", code: "DEMO" }, { id: "other", code: "OTHER" }],
  users: [
    { id: "parent", organizationId: "org-development", role: "GUARDIAN", name: "演示家长", phone: "13800001099" },
    { id: "teacher", organizationId: "org-development", role: "TEACHER", name: "演示教师", phone: "13800002099" },
    { id: "ordinary", organizationId: "org-development", role: "GUARDIAN", name: "普通家长", phone: "13800001001", wechatOpenId: "owner" },
    { id: "other", organizationId: "other", role: "GUARDIAN", name: "演示家长", phone: "13800001099", wechatOpenId: "owner" },
    { id: "admin", organizationId: "org-development", role: "ADMIN", name: "管理员", phone: "13800000001" },
  ],
});
let resolved = 0;
const app = buildApp(repository, {
  tokenSecret: "demo-verification-secret",
  wechatDemoPhoneLoginEnabled: true,
  wechatOpenIdResolver: async (code) => {
    resolved++;
    if (code === "invalid") throw new Error("Invalid WeChat code");
    return "same-wechat";
  },
});
let checks = 0;
async function login(phone, organizationCode = "DEMO", status = 200, loginCode = "valid") {
  const response = await app.inject({
    method: "POST", url: "/auth/wechat/demo-login", payload: { phone, organizationCode, loginCode },
  });
  assert.equal(response.statusCode, status, response.body);
  checks++;
  return response.json().data;
}
try {
  for (const phone of ["13800001099", "13800002099", "13800001099"]) {
    const data = await login(phone);
    assert.equal(data.user.role, phone === "13800001099" ? "GUARDIAN" : "TEACHER");
    assert.equal((await app.inject({ url: "/auth/me", headers: { authorization: `Bearer ${data.accessToken}` } })).statusCode, 200);
    assert.equal((await app.inject({ url: "/admin/students", headers: { authorization: `Bearer ${data.accessToken}` } })).statusCode, 403);
    checks += 3;
  }
  for (const id of ["parent", "teacher"]) {
    assert.equal((await repository.getAuthUser(id, "org-development")).wechatOpenId, null);
    checks++;
  }
  await login("13800001001", "DEMO", 401);
  await login("13800001099", "OTHER", 401);
  await login("13800000001", "DEMO", 401);
  await login("13800001099", "DEMO", 500, "invalid");
  const ordinary = await app.inject({
    method: "POST", url: "/auth/wechat/login",
    payload: { organizationCode: "DEMO", loginCode: "valid", phoneCode: "code" },
  });
  // The ordinary endpoint requires its own phone authorization resolver.
  assert.notEqual(ordinary.statusCode, 200);
  checks++;
  assert.equal(resolved, 7);
  checks++;
  for (const phone of ["13800001099", "13800002099", "13800001099", "13800002099"]) {
    const response = await app.inject({
      method: "POST", url: "/auth/demo/login", payload: { organizationCode: "DEMO", phone },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.user.role, phone === "13800001099" ? "GUARDIAN" : "TEACHER");
    checks += 2;
  }
  assert.equal(resolved, 7, "Public demo does not consume WeChat login codes");
  checks++;
  for (const [organizationCode, phone, expected] of [
    ["OTHER", "13800001099", 401], ["DEMO", "13800000001", 400], ["DEMO", "13800001001", 400],
  ]) {
    const response = await app.inject({
      method: "POST", url: "/auth/demo/login", payload: { organizationCode, phone },
    });
    assert.equal(response.statusCode, expected);
    checks++;
  }
  const disabled = buildApp(repository, { tokenSecret: "test" });
  try {
    assert.equal((await disabled.inject({
      method: "POST", url: "/auth/wechat/demo-login",
      payload: { organizationCode: "DEMO", phone: "13800001099", loginCode: "valid" },
    })).statusCode, 403);
    checks++;
    assert.equal((await disabled.inject({
      method: "POST", url: "/auth/demo/login",
      payload: { organizationCode: "DEMO", phone: "13800001099" },
    })).statusCode, 403);
    checks++;
  } finally { await disabled.close(); }
  console.log(`Demo authentication verification: ${checks}/${checks} passed`);
} finally { await app.close(); }
