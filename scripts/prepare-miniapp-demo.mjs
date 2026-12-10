import { writeFile } from "node:fs/promises";

// Use the live API only: never run a second Vika writer to prepare demo data.
const base = process.env.DEMO_API_BASE_URL ?? "https://kebao-admin.onrender.com";
const password = process.env.DEMO_ADMIN_PASSWORD;
if (!password) throw new Error("Set DEMO_ADMIN_PASSWORD before running this script");
const days = Number(process.env.DEMO_DAYS ?? 3);
if (!Number.isInteger(days) || days < 1 || days > 14) throw new Error("DEMO_DAYS must be between 1 and 14");
let token;
async function api(path, body, headers = {}, method = body ? "POST" : "GET") {
  console.log(`${method} ${path}`);
  const options = {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(180000),
  };
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(`${base}${path}`, options);
      break;
    } catch (error) {
      // A connection timeout happens before sending the HTTP request.
      // Never retry an interrupted request after a connection was established.
      if (error.cause?.code !== "UND_ERR_CONNECT_TIMEOUT" || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  const text = await response.text();
  let result;
  try { result = JSON.parse(text); }
  catch { throw new Error(`${method} ${path}: HTTP ${response.status}, non-JSON response`); }
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(result)}`);
  return result.data;
}
token = (await api("/auth/admin/login", {
  organizationCode: "DEMO", phone: "13800000001", password,
})).accessToken;
async function list(path) {
  const items = [];
  for (let page = 1; ; page++) {
    const data = await api(`${path}?page=${page}&pageSize=100`);
    if (!Array.isArray(data?.items) || !Number.isInteger(data.total) || data.total < 0) {
      throw new Error(`Invalid pagination response: ${path}`);
    }
    items.push(...data.items);
    if (items.length >= data.total) return items;
    if (data.items.length === 0 || page >= 100) throw new Error(`Incomplete pagination: ${path}`);
  }
}
async function ensure(resource, input, match = (item) => item.name === input.name) {
  const found = (await list(`/admin/${resource}`)).find(match);
  if (found) {
    if (!found.isActive) throw new Error(`Existing demo ${resource} is disabled`);
    if (found.name !== input.name) throw new Error(`Demo phone belongs to another account`);
    return found;
  }
  return api(`/admin/${resource}`, input);
}
const campus = await ensure("campuses", { name: "演示校区", address: "演示教学中心", timezone: "Asia/Shanghai" });
const classroom = await ensure("classrooms", { name: "演示多功能教室", campusId: campus.id, capacity: 12 });
const guardian = await ensure("guardians", { name: "演示家长", phone: "13800001099" }, (item) => item.phone === "13800001099");
const teacher = await ensure("teachers", { name: "演示教师", phone: "13800002099", specialty: "书法、钢琴、绘画" }, (item) => item.phone === "13800002099");
const student = await ensure("students", { name: "演示学员", remark: "小程序公开演示专用" });
if (!(student.guardians ?? []).some(item => item.id === guardian.id && item.isPrimary)) {
  await api(`/admin/students/${student.id}/guardians`, {
    guardians: [
      ...(student.guardians ?? []).filter((item) => item.id !== guardian.id).map((item) => ({
        guardianId: item.id, relationship: item.relationship, isPrimary: false,
      })),
      { guardianId: guardian.id, relationship: "家长", isPrimary: true },
    ],
  }, {}, "PUT");
}
const now = new Date();
const day = new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
const sessions = await api("/sessions");
const packages = await list("/admin/course-packages");
const purchases = await list("/admin/course-package-purchases");
const report = { preparedAt: now.toISOString(), base, organizationCode: "DEMO", days, guardian, teacher, student, courses: [], sessions: [] };
for (const [index, name] of ["书法课", "钢琴课", "绘画课"].entries()) {
  const course = await ensure("courses", { name, durationMinutes: 60, description: "小程序演示预约课程" });
  const packageName = `${name}演示课包`;
  const pkg = packages.find((item) => item.name === packageName && item.courseId === course.id) ??
    await api("/admin/course-packages", { name: packageName, courseId: course.id, creditCount: 30, validityMonths: 12, priceCents: 0, status: "ACTIVE" });
  if (pkg.status !== "ACTIVE") throw new Error(`Demo package is not active: ${packageName}`);
  if (!purchases.some((item) => item.studentId === student.id && item.packageId === pkg.id && item.status === "PAID")) {
    await api("/admin/course-package-purchases", {
      studentId: student.id, packageId: pkg.id, paidAmountCents: 0, note: "公开演示赠送课时，无实际支付",
    }, { "Idempotency-Key": `miniapp-demo-${student.id}-${pkg.id}` });
  }
  report.courses.push({ id: course.id, name, packageId: pkg.id, creditsGranted: 30 });
  for (let offset = 0; offset < days; offset++) {
    const date = new Date(`${day}T00:00:00+08:00`);
    date.setUTCDate(date.getUTCDate() + offset);
    const dateText = new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
    const start = new Date(`${dateText}T${String(17 + index * 2).padStart(2, "0")}:00:00+08:00`);
    if (start.getTime() <= now.getTime() + 30 * 60000) continue;
    const existing = sessions.find((item) => item.courseId === course.id && item.teacherId === teacher.id && new Date(item.startsAt).getTime() === start.getTime());
    const session = existing ?? await api("/sessions", {
      courseId: course.id, courseName: name, campusId: campus.id, campusName: campus.name,
      classroomId: classroom.id, classroomName: classroom.name, teacherId: teacher.id, teacherName: teacher.name,
      startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 3600000).toISOString(),
      capacity: 12, status: "PUBLISHED", bookingOpensAt: new Date(now.getTime() - 3600000).toISOString(),
      bookingClosesAt: start.toISOString(), cancelDeadlineAt: start.toISOString(),
    });
    report.sessions.push({ id: session.id, courseName: name, startsAt: session.startsAt, status: session.status });
  }
}
await writeFile(new URL("../miniapp-release/demo-data.json", import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ courses: report.courses, sessionCount: report.sessions.length, guardianPhone: guardian.phone, teacherPhone: teacher.phone }, null, 2));
