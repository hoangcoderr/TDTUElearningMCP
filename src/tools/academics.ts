import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getApi } from "../state.js";
import { fetchAssignments } from "./assignments.js";
import { enrolledCourses, resolveCourses } from "./courses.js";
import {
  fmtDate,
  fmtTime,
  mapLimit,
  nowSec,
  safeStringify,
  stripHtml,
  truncate,
  tryCall,
} from "../util.js";

const GRADE_ITEM_LABEL: Record<string, string> = { course: "Tổng kết môn", category: "Tổng nhóm điểm" };

const COMPLETION_LABEL: Record<number, string> = { 0: "chưa", 1: "xong", 2: "xong (đạt)", 3: "chưa đạt" };

/** Đánh dấu phương án đã chọn / nội dung đã điền rồi mới bóc HTML của câu hỏi. */
function questionText(html: string): string {
  const body = html.slice(Math.max(0, html.indexOf('<div class="content">'))).replace(/<\/legend>/gi, "\n");
  return stripHtml(
    body.replace(/<input\b[^>]*>/gi, (tag) => {
      const type = /\btype="(\w+)"/i.exec(tag)?.[1]?.toLowerCase();
      if (type === "radio" || type === "checkbox") return /\bchecked\b/i.test(tag) ? "[x] " : "[ ] ";
      if (type === "text" || type === "number") return `[${/\bvalue="([^"]*)"/i.exec(tag)?.[1] ?? ""}]`;
      return "";
    }),
  ).replace(/\n\s*\n+/g, "\n");
}

export function registerAcademicTools(server: McpServer): void {
  server.registerTool(
    "get_grades",
    {
      title: "Bảng điểm",
      description: "Xem điểm của bản thân. Chỉ định courseid để xem 1 môn, bỏ trống để xem tổng hợp mọi môn.",
      inputSchema: {
        courseid: z.number().int().optional(),
      },
    },
    async ({ courseid }) => {
      const api = getApi();
      const userid = await api.userId();

      if (courseid) {
        const data = await api.call("gradereport_user_get_grade_items", { courseid, userid });
        const items = data?.usergrades?.[0]?.gradeitems ?? [];
        return {
          content: [
            {
              type: "text",
              text: safeStringify({
                courseid,
                diem: items.map((g: any) => ({
                  ten: g.itemname || GRADE_ITEM_LABEL[g.itemtype] || "(không đặt tên)",
                  loai: `${g.itemtype}${g.itemmodule ? "/" + g.itemmodule : ""}`,
                  diem: stripHtml(g.gradeformatted) || "-",
                  diem_toi_da: g.grademax,
                  phan_tram: g.percentageformatted,
                  nhan_xet: stripHtml(g.feedback) || undefined,
                  cham_luc: fmtTime(g.gradedategraded),
                })),
              }),
            },
          ],
        };
      }

      const data = await api.call("gradereport_overview_get_course_grades", { userid });
      const grades = Array.isArray(data) ? data : (data?.grades ?? []);
      const all = await enrolledCourses();
      const nameById = new Map(all.map((c) => [c.id, c.fullname]));
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              tong_mon: grades.length,
              co_diem: grades.filter((g: any) => g.grade && g.grade !== "-").length,
              diem: grades.map((g: any) => ({
                courseid: g.courseid,
                mon: g.coursefullname ?? g.courseshortname ?? nameById.get(Number(g.courseid)) ?? null,
                diem: g.grade,
                diem_tho: g.rawgrade ?? null,
              })),
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_upcoming_deadlines",
    {
      title: "Hạn nộp sắp tới",
      description: "Gộp hạn nộp assignment + sự kiện lịch học trong N ngày tới (kể cả vừa quá hạn trong 24 giờ qua), sắp xếp theo thời gian.",
      inputSchema: {
        ngay: z.number().int().min(1).max(180).optional().describe("Số ngày tới (mặc định 30)"),
        courseid: z.number().int().optional().describe("Lọc theo 1 môn"),
        chi_bai_tap: z.boolean().optional().describe("true = chỉ lấy deadline assignment"),
      },
    },
    async ({ ngay, courseid, chi_bai_tap }) => {
      const api = getApi();
      const days = ngay ?? 30;
      const from = nowSec() - 86400;
      const to = nowSec() + days * 86400;

      const { current, targets } = await resolveCourses(courseid);
      const canh_bao: string[] = [];
      const courseName = new Map(targets.map((c) => [c.id, c.fullname]));

      // Moodle trả tối đa 50 sự kiện mỗi lần, phải lật trang bằng aftereventid.
      const fetchEvents = async (): Promise<any[]> => {
        const out: any[] = [];
        for (let aftereventid = 0; ; ) {
          const d = await api.call("core_calendar_get_action_events_by_timesort", {
            timesortfrom: from,
            timesortto: to,
            limitnum: 50,
            aftereventid,
          });
          const batch: any[] = d.events ?? [];
          out.push(...batch);
          if (batch.length < 50 || out.length >= 500) return out;
          aftereventid = batch[batch.length - 1].id;
        }
      };

      const [allAssigns, allEvents] = await Promise.all([
        tryCall(canh_bao, "Không lấy được danh sách bài tập", fetchAssignments(targets.map((c) => c.id)), []),
        chi_bai_tap ? [] : tryCall(canh_bao, "Không lấy được lịch", fetchEvents(), []),
      ]);
      const assigns = allAssigns.filter((a) => a.duedate > 0 && a.duedate >= from && a.duedate <= to);
      const assignCmids = new Set(assigns.map((a) => a.cmid));
      const events = allEvents.filter(
        (e) =>
          (!courseid || (e.course?.id ?? e.courseid) === courseid) &&
          // Hạn nộp bài tập đã có ở trên, không liệt kê hai lần.
          !(e.modulename === "assign" && assignCmids.has(e.instance)),
      );

      const rows = [
        ...assigns.map((a: any) => ({
          loai: "bai_nop",
          id: a.id,
          ten: a.name,
          courseid: a.course,
          mon: a._course,
          thoi_gian: fmtTime(a.duedate),
          unix: a.duedate,
          con_lai: humanize(a.duedate - nowSec()),
        })),
        ...events.map((e: any) => ({
          loai: "su_kien",
          id: e.id,
          ten: e.name,
          courseid: e.courseid ?? e.course?.id ?? null,
          mon: e.course?.fullname ?? courseName.get(e.courseid) ?? null,
          kieu: e.eventtype,
          thoi_gian: fmtTime(e.timestart),
          unix: e.timestart,
          con_lai: humanize((e.timestart ?? 0) - nowSec()),
        })),
      ].sort((x, y) => (x.unix || 0) - (y.unix || 0));

      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              khoang_thang: `từ ${fmtDate(from)} đến ${fmtDate(to)}`,
              hoc_ky: current?.code ?? null,
              tong: rows.length,
              canh_bao: canh_bao.length ? canh_bao : undefined,
              su_kien: rows,
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_quizzes",
    {
      title: "Danh sách bài kiểm tra (quiz)",
      description: "Liệt kê quiz theo học kỳ hiện tại hoặc một môn, kèm thời lượng, giờ mở/đóng, số lần làm.",
      inputSchema: {
        courseid: z.number().int().optional(),
      },
    },
    async ({ courseid }) => {
      const api = getApi();
      const { current, targets } = await resolveCourses(courseid);
      const canh_bao: string[] = [];
      const now = nowSec();

      const results = await mapLimit(targets, 4, async (c) => {
        const d: any = await tryCall(
          canh_bao,
          `Không lấy được quiz của ${c.fullname}`,
          api.call("mod_quiz_get_quizzes_by_courses", { courseids: [c.id] }),
          { quizzes: [] },
        );
        return (d.quizzes ?? []).map((q: any) => ({
          quizid: q.id,
          courseid: q.course,
          mon: c.fullname,
          ten: q.name,
          tinh_trang: q.timeopen && now < q.timeopen ? "chua_mo" : q.timeclose && now >= q.timeclose ? "da_dong" : "dang_mo",
          thoi_gian_lam_phut: q.timelimit ? Math.round(q.timelimit / 60) : null,
          mo_luc: fmtTime(q.timeopen),
          dong_luc: fmtTime(q.timeclose),
          so_lan_lam: q.attempts || "không giới hạn",
          diem_toi_da: q.grade,
          mo_ta: truncate(stripHtml(q.intro), 500),
          _close: q.timeclose || Infinity,
        }));
      });

      const flat = results
        .flat()
        .sort((a, b) => (a._close === b._close ? 0 : a._close - b._close))
        .map(({ _close, ...q }) => q);
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              hoc_ky: current?.code ?? null,
              tong: flat.length,
              canh_bao: canh_bao.length ? canh_bao : undefined,
              quizzes: flat,
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_quiz_info",
    {
      title: "Thông tin quiz",
      description: "Xem điều kiện làm quiz (còn được làm không, luật), các lần đã làm và điểm cao nhất.",
      inputSchema: { quizid: z.number().int() },
    },
    async ({ quizid }) => {
      const api = getApi();
      const canh_bao: string[] = [];
      // Moodle 5 đổi tên hàm này; bản cũ hơn chỉ có mod_quiz_get_user_attempts.
      const attemptsFn = (await api.functions()).includes("mod_quiz_get_user_quiz_attempts")
        ? "mod_quiz_get_user_quiz_attempts"
        : "mod_quiz_get_user_attempts";
      const [access, attemptAccess, attempts, best] = await Promise.all([
        api.call("mod_quiz_get_quiz_access_information", { quizid }),
        tryCall(canh_bao, "Không xem được điều kiện làm tiếp", api.call("mod_quiz_get_attempt_access_information", { quizid }), null),
        tryCall(canh_bao, "Không xem được các lần đã làm", api.call(attemptsFn, { quizid, status: "all" }), null),
        tryCall(canh_bao, "Không xem được điểm cao nhất", api.call("mod_quiz_get_user_best_grade", { quizid }), null),
      ]);
      const ly_do = [...(access.preventaccessreasons ?? []), ...(attemptAccess?.preventnewattemptreasons ?? [])].map(stripHtml);
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              quizid,
              co_the_lam: !!access.canattempt && ly_do.length === 0,
              ly_do_khong_the_lam: ly_do.length ? ly_do : undefined,
              canh_bao: canh_bao.length ? canh_bao : undefined,
              xem_lai: access.canreviewmyattempts ?? null,
              luat: access.accessrules ?? [],
              luat_id: access.activerulenames ?? [],
              diem_cao_nhat: best?.hasgrade ? best.grade : null,
              so_lan_da_lam: attempts ? (attempts.attempts ?? []).length : null,
              cac_lan_lam: (attempts?.attempts ?? []).map((a: any) => ({
                attemptid: a.id,
                lan: a.attempt,
                trang_thai: a.state,
                bat_dau: fmtTime(a.timestart),
                ket_thuc: fmtTime(a.timefinish),
                diem: a.sumgrades,
              })),
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "start_quiz_attempt",
    {
      title: "Bắt đầu làm quiz",
      description:
        "BẮT ĐẦU một lần làm quiz thật (attempt). Chỉ dùng khi bạn chủ động muốn vào làm bài — số lần làm bị giới hạn bởi giảng viên. Sau khi gọi, dùng get_quiz_attempt để xem câu hỏi.",
      inputSchema: { quizid: z.number().int() },
    },
    async ({ quizid }) => {
      const api = getApi();
      const data = await api.call("mod_quiz_start_attempt", { quizid });
      const attempt = data?.attempt ?? data;
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              thanh_cong: true,
              attemptid: attempt?.id,
              lan: attempt?.attempt,
              trang_thai: attempt?.state,
              bat_dau: fmtTime(attempt?.timestart),
              luu_y: "Dùng get_quiz_attempt(attemptid) để xem câu hỏi; moodle_call('mod_quiz_process_attempt', ...) để nộp.",
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_quiz_attempt",
    {
      title: "Xem chi tiết lần làm quiz",
      description:
        "Lấy toàn bộ câu hỏi/kết quả (mọi trang) của một attempt (attemptid từ get_quiz_info hoặc start_quiz_attempt). [x] là phương án đã chọn.",
      inputSchema: {
        attemptid: z.number().int(),
        html: z.boolean().optional().describe("true = kèm HTML gốc của từng câu (rất dài). Mặc định chỉ trả text"),
      },
    },
    async ({ attemptid, html }) => {
      const api = getApi();
      const questions: any[] = [];
      let attempt: any;
      let grade: unknown;
      try {
        // Đang làm dở: đọc lần lượt từng trang, nextpage = -1 là hết.
        for (let page = 0; page >= 0; ) {
          const d = await api.call("mod_quiz_get_attempt_data", { attemptid, page });
          attempt = d.attempt;
          questions.push(...(d.questions ?? []));
          page = d.nextpage ?? -1;
        }
      } catch (e) {
        // Đã nộp: chỉ xem được qua review (page = -1 là mọi trang).
        const rev = await api.call("mod_quiz_get_attempt_review", { attemptid, page: -1 }).catch(() => null);
        if (!rev) throw e;
        attempt = rev.attempt;
        grade = rev.grade;
        questions.splice(0, questions.length, ...(rev.questions ?? []));
      }
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              attemptid,
              quizid: attempt?.quiz,
              lan: attempt?.attempt,
              trang_thai: attempt?.state,
              bat_dau: fmtTime(attempt?.timestart),
              ket_thuc: fmtTime(attempt?.timefinish),
              diem: grade,
              so_cau: questions.length,
              cau_hoi: questions.map((q) => ({
                slot: q.slot,
                cau: q.questionnumber ?? q.number,
                loai: q.type,
                trang: q.page,
                trang_thai: q.status,
                diem: q.mark,
                diem_toi_da: q.maxmark,
                noi_dung: questionText(q.html ?? ""),
                sequencecheck: q.sequencecheck,
                html: html ? q.html : undefined,
              })),
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_notifications",
    {
      title: "Thông báo hệ thống",
      description: "Lấy popup notifications (thông báo hệ thống, cả đã đọc lẫn chưa đọc) của tài khoản.",
      inputSchema: {},
    },
    async () => {
      const api = getApi();
      const userid = await api.userId();
      const data = await api.call("message_popup_get_popup_notifications", { useridto: userid });
      const list = data?.notifications ?? [];
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              tong: list.length,
              chua_doc: data?.unreadcount,
              thong_bao: list.map((n: any) => ({
                id: n.id,
                tieu_de: n.subject,
                da_doc: n.read,
                luc: fmtTime(n.timecreated),
                noi_dung: truncate(stripHtml(n.fullmessage ?? n.smallmessage ?? ""), 400),
                url: n.contexturl,
              })),
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_messages",
    {
      title: "Tin nhắn",
      description: "Lấy các hội thoại tin nhắn riêng trên elearning.",
      inputSchema: {
        gioi_han: z.number().int().min(1).max(50).optional().describe("Số hội thoại tối đa (mặc định 20)"),
        offset: z.number().int().min(0).optional().describe("Bỏ qua N hội thoại đầu"),
      },
    },
    async ({ gioi_han, offset }) => {
      const api = getApi();
      const userid = await api.userId();
      const data = await api.call("core_message_get_conversations", {
        userid,
        limitfrom: offset ?? 0,
        limitnum: gioi_han ?? 20,
      });
      const convs = data?.conversations ?? [];
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              tong: convs.length,
              hoi_thoai: convs.map((c: any) => ({
                id: c.id,
                ten: c.name,
                chua_doc: c.unreadcount ?? 0,
                tin_moi_nhat: fmtTime(c.messages?.[0]?.timecreated),
                thanh_vien: (c.members ?? []).map((m: any) => m.fullname),
                tin: (c.messages ?? []).slice(0, 10).map((m: any) => ({
                  tu: m.useridfrom,
                  luc: fmtTime(m.timecreated),
                  noi_dung: truncate(stripHtml(m.text), 300),
                })),
              })),
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_completion",
    {
      title: "Tiến độ hoàn thành môn",
      description: "Xem các hoạt động đã/chưa hoàn thành của một môn (completion tracking).",
      inputSchema: { courseid: z.number().int() },
    },
    async ({ courseid }) => {
      const api = getApi();
      const userid = await api.userId();
      const data = await api.call("core_completion_get_activities_completion_status", { courseid, userid });
      const statuses = data?.statuses ?? [];
      const done = statuses.filter((s: any) => s.state === 1 || s.state === 2);
      return {
        content: [
          {
            type: "text",
            text: safeStringify({
              courseid,
              tong: statuses.length,
              hoan_thanh: done.length,
              phan_tram: statuses.length ? Math.round((done.length / statuses.length) * 100) : 0,
              chi_tiet: statuses.map((s: any) => ({
                cmid: s.cmid,
                kieu: s.modname,
                instance: s.instance,
                trang_thai: COMPLETION_LABEL[s.state] ?? String(s.state),
                luc: fmtTime(s.timecompleted),
              })),
            }),
          },
        ],
      };
    },
  );
}

function humanize(delta: number): string {
  if (!Number.isFinite(delta)) return "";
  if (delta < 0) return "đã quá hạn";
  const d = Math.floor(delta / 86400);
  const h = Math.floor((delta % 86400) / 3600);
  const m = Math.floor((delta % 3600) / 60);
  if (d > 0) return `${d} ngày ${h} giờ nữa`;
  if (h > 0) return `${h} giờ ${m} phút nữa`;
  return `${m} phút nữa`;
}
