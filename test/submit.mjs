// NỘP BÀI THẬT. Site tắt chế độ nháp nên chỉ cần lưu là giảng viên đã thấy bài,
// và file mới sẽ THAY THẾ file đã nộp trước đó. Vì vậy phải chỉ rõ bài và file:
//   node test/submit.mjs <assignid> <đường_dẫn_file>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [assignid, file] = process.argv.slice(2);
if (!Number(assignid) || !file) {
  console.error("Dùng: node test/submit.mjs <assignid> <đường_dẫn_file>   (sẽ nộp bài thật)");
  process.exit(2);
}

const client = new Client({ name: "submit-test", version: "0.0.1" });
const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...process.env }, stderr: "pipe" });
transport.stderr?.on("data", (d) => process.stderr.write("[srv] " + d));
await client.connect(transport);

let failed = false;
async function call(name, args) {
  const r = await client.callTool({ name, arguments: args });
  failed ||= !!r.isError;
  console.log(`\n===== ${name} ${r.isError ? "[ERROR]" : ""} =====`);
  console.log((r.content ?? []).map((c) => c.text).join(""));
}

await call("get_assignment_detail", { assignid: Number(assignid) });
await call("submit_assignment", { assignid: Number(assignid), files: [file], submit: false });
await call("get_submission_status", { assignid: Number(assignid) });

await client.close();
process.exit(failed ? 1 : 0);
