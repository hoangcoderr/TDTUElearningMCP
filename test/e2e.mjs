// Test end-to-end với tài khoản thật (cần TDTU_MSSV/TDTU_PASSWORD). CHỈ gọi tool đọc:
// không nộp bài, không mở attempt quiz. Dùng: node test/e2e.mjs [tên_tool] [-v]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
const verbose = args.includes("-v");
const only = args.find((a) => !a.startsWith("-"));

const client = new Client({ name: "e2e", version: "0.0.1" });
const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...process.env }, stderr: "pipe" });
transport.stderr?.on("data", (d) => process.stderr.write("[srv] " + d));
await client.connect(transport);

async function callRaw(name, input = {}) {
  const r = await client.callTool({ name, arguments: input });
  return { isError: !!r.isError, text: (r.content ?? []).map((c) => c.text).join("") };
}
async function call(name, input) {
  const r = await callRaw(name, input);
  assert.ok(!r.isError, `${name} lỗi: ${r.text.slice(0, 300)}`);
  const data = JSON.parse(r.text);
  assert.equal(data.canh_bao, undefined, `${name} có cảnh báo: ${JSON.stringify(data.canh_bao)}`);
  if (verbose) console.log(`--- ${name} ${JSON.stringify(input ?? {})}\n${r.text.slice(0, 1500)}`);
  return data;
}
const raw = (wsfunction, params) => call("moodle_call", { wsfunction, params });

const result = { pass: 0, fail: 0, skip: 0 };
class Skip extends Error {}
const skip = (why) => {
  throw new Skip(why);
};
async function test(name, fn) {
  if (only && !name.startsWith(only)) return;
  try {
    const note = await fn();
    result.pass++;
    console.log(`PASS  ${name}${note ? ` — ${note}` : ""}`);
  } catch (e) {
    if (e instanceof Skip) {
      result.skip++;
      console.log(`SKIP  ${name} — ${e.message}`);
    } else {
      result.fail++;
      console.log(`FAIL  ${name} — ${e.message}`);
    }
  }
}

// Dữ liệu dùng chung, lấy từ chính tài khoản để không phụ thuộc id cứng.
const me = await call("whoami");
const { ket_qua: courses } = await call("list_courses");
assert.ok(courses.length, "Tài khoản không có môn nào");
const { bai_tap: assigns } = await call("list_assignments", { gioi_han: 300 });
const busiest = assigns[0]?.courseid ?? courses[0].id;

await test("whoami", () => {
  assert.ok(me.userid && me.available_ws_functions > 0);
  return `Moodle ${me.release}, ${me.available_ws_functions} function`;
});

await test("list_courses", async () => {
  const code = courses.find((c) => c.hoc_ky)?.hoc_ky ?? skip("không có môn nào có mã học kỳ");
  const r = await call("list_courses", { semester: code });
  assert.ok(r.ket_qua.length && r.ket_qua.every((c) => c.hoc_ky === code));
  return `${courses.length} môn`;
});

await test("get_current_semester", async () => {
  const r = await call("get_current_semester");
  assert.ok(r.so_mon > 0);
  assert.equal(r.so_bai_tap, (await call("list_assignments")).tong_bai_tap);
  return `${r.hoc_ky}, ${r.so_bai_tap} bài tập`;
});

await test("search_courses", async () => {
  const base = { criterianame: "search", criteriavalue: "toán", perpage: 3 };
  const expected = await raw("core_course_search_courses", { ...base, page: 0 });
  const p1 = await call("search_courses", { query: "toán", perpage: 3 });
  const p2 = await call("search_courses", { query: "toán", perpage: 3, page: 2 });
  assert.deepEqual(p1.khoa_hoc.map((c) => c.id), expected.courses.map((c) => c.id), "trang 1 phải là kết quả đầu tiên");
  assert.ok(!p2.khoa_hoc.some((c) => p1.khoa_hoc.find((d) => d.id === c.id)), "trang 2 trùng trang 1");
  return `${p1.tong} kết quả`;
});

let fileUrl;
await test("get_course_contents", async () => {
  for (const c of courses) {
    const r = await call("get_course_contents", { courseid: c.id });
    fileUrl ??= r.chuong.flatMap((s) => s.muc).flatMap((m) => m.files ?? []).find((f) => f.filesize > 0)?.fileurl;
  }
  const r = await call("get_course_contents", { courseid: busiest, loai: "nop_bai" });
  assert.ok(r.chuong.flatMap((s) => s.muc).every((m) => m.loai === "nop_bai"));
});

await test("list_content_by_type", async () => {
  const r = await call("list_content_by_type", {});
  assert.ok(r.tong_muc > 0);
  const link = r.theo_loai.lien_ket?.find((m) => m.lien_ket);
  if (r.theo_loai.lien_ket) assert.ok(link, "mục liên kết phải có URL đích");
  return `${r.tong_muc} mục`;
});

await test("list_announcements", async () => {
  const r = await call("list_announcements", {});
  const forums = r.ket_qua.flatMap((c) => c.forums);
  for (const f of forums) {
    const direct = await raw("mod_forum_get_forum_discussions", { forumid: f.forumid, page: 0, perpage: 10 });
    assert.deepEqual(f.thao_luan.map((d) => d.discussionid), direct.discussions.map((d) => d.discussion), `forum ${f.forumid}`);
  }
  return `${forums.length} diễn đàn, ${forums.reduce((n, f) => n + f.thao_luan.length, 0)} thảo luận`;
});

await test("get_forum_discussions", async () => {
  const r = await call("list_announcements", {});
  const f = r.ket_qua.flatMap((c) => c.forums).find((x) => x.thao_luan.length) ?? skip("không có diễn đàn nào có bài");
  const d = (await call("get_forum_discussions", { forumid: f.forumid })).thao_luan[0];
  assert.ok(d.tieu_de && d.tao_luc && d.noi_dung);
  const posts = await raw("mod_forum_get_discussion_posts", { discussionid: d.discussionid });
  assert.ok(posts.posts.length > 0, "discussionid phải dùng được để đọc bài viết");
});

await test("list_assignments", async () => {
  const het = await call("list_assignments", { trang_thai: "het_han", gioi_han: 300 });
  const con = await call("list_assignments", { trang_thai: "con_han", gioi_han: 300 });
  const chua = await call("list_assignments", { trang_thai: "chua_mo", gioi_han: 300 });
  assert.equal(het.hien_thi + con.hien_thi + chua.hien_thi, assigns.length, "các bộ lọc phải phủ hết bài tập");
  const st = await call("list_assignments", { courseid: busiest, voi_trang_thai_nop: true });
  assert.ok(st.bai_tap.every((b) => b.nop_bai?.trang_thai));
  return `${assigns.length} bài, ${con.hien_thi} còn hạn`;
});

await test("get_submission_status", async () => {
  const a = assigns[0] ?? skip("không có bài tập");
  const r = await call("get_submission_status", { assignid: a.assignid });
  const direct = await raw("mod_assign_get_submission_status", { assignid: a.assignid });
  assert.equal(r.co_the_sua, !!direct.lastattempt.canedit);
  return `${r.trang_thai}, sửa được: ${r.co_the_sua}`;
});

await test("get_assignment_detail", async () => {
  const a = assigns[0] ?? skip("không có bài tập");
  const r = await call("get_assignment_detail", { assignid: a.assignid });
  assert.equal(r.ten_bai, a.ten_bai);
  assert.ok((await callRaw("get_assignment_detail", { assignid: 999999999 })).isError, "id sai phải báo lỗi");
});

await test("get_upcoming_deadlines", async () => {
  const r = await call("get_upcoming_deadlines", { ngay: 180 });
  assert.ok(r.su_kien.every((e, i, all) => !i || all[i - 1].unix <= e.unix), "phải sắp theo thời gian");
  return `${r.tong} hạn trong 180 ngày`;
});

await test("get_grades", async () => {
  const all = await call("get_grades");
  const c = all.diem.find((g) => g.diem && g.diem !== "-") ?? skip("chưa môn nào có điểm");
  const r = await call("get_grades", { courseid: c.courseid });
  assert.ok(r.diem.some((g) => g.diem !== "-"), "môn đã có điểm thì phải hiện điểm");
  return `${all.co_diem}/${all.tong_mon} môn có điểm`;
});

await test("get_completion", async () => {
  const r = await call("get_completion", { courseid: busiest });
  assert.equal(r.hoan_thanh, r.chi_tiet.filter((s) => s.trang_thai.startsWith("xong")).length);
  return `${r.phan_tram}%`;
});

let quiz;
await test("list_quizzes", async () => {
  await call("list_quizzes");
  for (const c of courses) quiz ??= (await call("list_quizzes", { courseid: c.id })).quizzes[0];
  if (!quiz) skip("không có quiz");
  const direct = (await raw("mod_quiz_get_quizzes_by_courses", { courseids: [quiz.courseid] })).quizzes.find((q) => q.id === quiz.quizid);
  assert.equal(quiz.thoi_gian_lam_phut, direct.timelimit ? Math.round(direct.timelimit / 60) : null);
  return `${quiz.thoi_gian_lam_phut ?? "không giới hạn"} phút, ${quiz.tinh_trang}`;
});

let attemptid;
await test("get_quiz_info", async () => {
  if (!quiz) skip("không có quiz");
  const r = await call("get_quiz_info", { quizid: quiz.quizid });
  if (quiz.tinh_trang !== "dang_mo") assert.equal(r.co_the_lam, false, "quiz chưa mở/đã đóng thì không làm được");
  attemptid = r.cac_lan_lam[0]?.attemptid;
  return `làm được: ${r.co_the_lam}, đã làm ${r.so_lan_da_lam} lần`;
});

await test("get_quiz_attempt", async () => {
  if (!attemptid) skip("chưa có lần làm quiz nào");
  const r = await call("get_quiz_attempt", { attemptid });
  assert.ok(r.so_cau > 0 && r.cau_hoi.every((q) => q.noi_dung));
  const slots = r.cau_hoi.map((q) => q.slot);
  assert.equal(new Set(slots).size, slots.length, "câu hỏi bị lặp");
  return `${r.so_cau} câu, ${new Set(r.cau_hoi.map((q) => q.trang)).size} trang`;
});

await test("list_notifications", async () => `${(await call("list_notifications")).tong} thông báo`);

await test("list_messages", async () => {
  const r = await call("list_messages", { gioi_han: 1 });
  assert.ok(r.hoi_thoai.length <= 1, "phải tôn trọng gioi_han");
});

await test("download_file", async () => {
  if (!fileUrl) skip("không có file nào trong các môn");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdtu-mcp-"));
  try {
    const r = await call("download_file", { fileurl: fileUrl, dest: path.join(dir, "f") });
    assert.equal(fs.statSync(r.path).size, r.bytes);
    const bad = await callRaw("download_file", { fileurl: `${fileUrl.split("?")[0]}?token=${"0".repeat(32)}`, dest: path.join(dir, "bad") });
    assert.ok(bad.isError && !fs.existsSync(path.join(dir, "bad")), "token sai không được lưu thành file");
    return `${r.bytes} byte`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("get_file_link", async () => {
  const site = me.siteurl;
  assert.match((await call("get_file_link", { fileurl: `${site}/pluginfile.php/1/a.pdf` })).url, /\/webservice\/pluginfile\.php\/1\/a\.pdf\?token=\w+$/);
  const other = "https://example.com/pluginfile.php/1/a.pdf";
  assert.equal((await call("get_file_link", { fileurl: other })).url, other, "không được gửi token sang site khác");
});

await test("moodle_functions", async () => {
  const r = await call("moodle_functions", { query: "mod_assign" });
  assert.ok(r.danh_sach.length && r.danh_sach.every((f) => f.includes("mod_assign")));
});

await test("moodle_hints", async () => {
  assert.equal((await call("moodle_hints", { wsfunction: "mod_quiz_start_attempt" })).la_ham_ghi, true);
});

await test("moodle_call", async () => {
  assert.ok((await callRaw("moodle_call", { wsfunction: "core_khong_ton_tai" })).isError);
  const r = await raw("mod_assign_get_assignments", { courseids: courses.map((c) => c.id) });
  if (!r.bi_cat) return "phản hồi nhỏ, chưa chạm giới hạn";
  assert.ok(r.data.startsWith('{"courses"'), "phản hồi lớn phải giữ nội dung JSON thật");
  return "phản hồi lớn được cắt đúng";
});

console.log(`\n${result.pass} pass, ${result.fail} fail, ${result.skip} skip`);
await client.close();
process.exit(result.fail ? 1 : 0);
