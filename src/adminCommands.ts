// Đọc tham số và in kết quả cho các lệnh quản trị trong cli.ts.
/* eslint-disable no-console */
import { parseArgs } from "node:util";
import type { Pool } from "pg";
import * as admin from "./admin.js";

type Values = Record<string, string | boolean | undefined>;
type Command = Readonly<{ usage: string; options: Record<string, "string" | "boolean">; run: (pool: Pool, values: Values) => Promise<void> }>;

const required = (values: Values, name: string): string => {
  const value = values[name];
  if (typeof value !== "string" || value.trim() === "") throw new admin.AdminError(`Thiếu --${name}.`);
  return value.trim();
};

const list = (value: Values[string]): string[] =>
  typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];

const time = (value: Date | null): string => value ? value.toISOString() : "-";

const permissionOptions = { tasks: "boolean", "tasks-read": "boolean", outbox: "boolean", events: "boolean", "events-read": "boolean", manage: "boolean", transcribe: "boolean" } as const;
const permissions = (values: Values) => ({
  canWriteTasks: values.tasks === true, canReadTasks: values["tasks-read"] === true, canDraft: values.outbox === true,
  canEmitEvents: values.events === true, canReadEvents: values["events-read"] === true, canManage: values.manage === true, canTranscribe: values.transcribe === true,
});

const eventsLabel = (emit: boolean, read: boolean): string => emit && read ? "both" : emit ? "emit" : read ? "read" : "no";

const threadAndTag = { thread: "string", tag: "string" } as const;
const groupAndDmTag = { "group-tag": "string", "dm-tag": "string" } as const;

export const adminCommands: Record<string, Command> = {
  "key:create": {
    usage: "key:create --name <app> (--all | --tags a,b | --threads id1,id2) [--tasks | --tasks-read] [--outbox] [--events] [--events-read] [--manage] [--transcribe]",
    options: { name: "string", all: "boolean", tags: "string", threads: "string", ...permissionOptions },
    run: async (pool, values) => {
      const name = required(values, "name");
      const { key, warnings } = await admin.createKey(pool, {
        name, all: values.all === true, tags: list(values.tags), threadIds: list(values.threads), ...permissions(values),
      });
      for (const warning of warnings) console.error(warning);
      console.log(key);
      console.error("Key chỉ hiện một lần. Cất ngay vào nơi giữ bí mật của app.");
    },
  },
  "key:list": {
    usage: "key:list",
    options: {},
    run: async (pool) => {
      for (const key of await admin.listKeys(pool)) {
        const scope = key.scope_all ? "all" : [
          key.scope_tags.length ? `tags=${key.scope_tags.join(",")}` : "",
          key.scope_thread_ids.length ? `threads=${key.scope_thread_ids.join(",")}` : "",
        ].filter(Boolean).join(" ");
        console.log([key.name, scope, `tasks=${key.can_write_tasks ? "write" : key.can_read_tasks ? "read" : "no"}`, `outbox=${key.can_draft ? "yes" : "no"}`, `events=${eventsLabel(key.can_emit_events, key.can_read_events)}`, `manage=${key.can_manage ? "yes" : "no"}`, `transcribe=${key.can_transcribe ? "yes" : "no"}`, `created=${time(key.created_at)}`, `used=${time(key.last_used_at)}`, `revoked=${time(key.revoked_at)}`].join("\t"));
      }
    },
  },
  "key:grant": {
    usage: "key:grant --name <app> [--events] [--events-read] [--tasks] [--tasks-read] [--outbox] [--manage] [--transcribe]",
    options: { name: "string", ...permissionOptions },
    run: async (pool, values) => {
      const name = required(values, "name");
      await admin.grantKey(pool, name, permissions(values));
      console.log(`Đã cấp thêm quyền cho key "${name}". Giá trị key giữ nguyên.`);
    },
  },
  "key:revoke": {
    usage: "key:revoke --name <app>",
    options: { name: "string" },
    run: async (pool, values) => {
      const name = required(values, "name");
      await admin.revokeKey(pool, name);
      console.log(`Đã thu hồi key "${name}".`);
    },
  },
  "tag:list": {
    usage: "tag:list",
    options: {},
    run: async (pool) => {
      const { tags, rules, membershipRules } = await admin.listTags(pool);
      for (const tag of tags) console.log(`${tag.name}\t${tag.threads} thread`);
      for (const rule of rules) console.log(`luật\t${rule.tag}\t${rule.name_regex}${rule.active ? "" : "\t(đang tắt)"}`);
      for (const rule of membershipRules) console.log(`luật thành viên\t${rule.group_tag}\t${rule.dm_tag}${rule.active ? "" : "\t(đang tắt)"}`);
    },
  },
  "tag:add": {
    usage: "tag:add --thread <id> --tag <t>",
    options: threadAndTag,
    run: async (pool, values) => {
      await admin.addTag(pool, required(values, "thread"), required(values, "tag"));
      console.log("Đã gắn nhãn.");
    },
  },
  "tag:remove": {
    usage: "tag:remove --thread <id> --tag <t>",
    options: threadAndTag,
    run: async (pool, values) => {
      const rules = await admin.removeTag(pool, required(values, "thread"), required(values, "tag"));
      console.log("Đã gỡ nhãn.");
      for (const rule of rules) console.error(`Chú ý: luật "${rule}" vẫn khớp tên thread, nên nhãn sẽ được gắn lại ở lần đồng bộ sau.`);
    },
  },
  "tag:rule:add": {
    usage: "tag:rule:add --tag <t> --regex <r>",
    options: { tag: "string", regex: "string" },
    run: async (pool, values) => {
      // Không trim regex: khoảng trắng đầu cuối là một phần của mẫu.
      const regex = values.regex;
      if (typeof regex !== "string" || regex === "") throw new admin.AdminError("Thiếu --regex.");
      await admin.addTagRule(pool, required(values, "tag"), regex);
      console.log("Đã thêm luật. Chạy tag:apply-rules để áp cho thread đang có.");
    },
  },
  "tag:apply-rules": {
    usage: "tag:apply-rules",
    options: {},
    run: async (pool) => {
      const byName = await admin.applyTagRules(pool);
      const byMembership = await admin.applyMembershipRules(pool);
      console.log(`Đã thêm ${byName} nhãn theo tên, ${byMembership} nhãn theo thành viên.`);
    },
  },
  "tag:member-rule:add": {
    usage: "tag:member-rule:add --group-tag <t> --dm-tag <t>",
    options: groupAndDmTag,
    run: async (pool, values) => {
      await admin.addMembershipRule(pool, required(values, "group-tag"), required(values, "dm-tag"));
      console.log("Đã thêm luật thành viên. Chạy tag:apply-rules để áp cho chat riêng đang có.");
    },
  },
  "tag:member-rule:list": {
    usage: "tag:member-rule:list",
    options: {},
    run: async (pool) => {
      for (const rule of await admin.listMembershipRules(pool)) console.log(`${rule.group_tag}\t${rule.dm_tag}${rule.active ? "" : "\t(đang tắt)"}`);
    },
  },
  "tag:member-rule:remove": {
    usage: "tag:member-rule:remove --group-tag <t> --dm-tag <t>",
    options: groupAndDmTag,
    run: async (pool, values) => {
      await admin.removeMembershipRule(pool, required(values, "group-tag"), required(values, "dm-tag"));
      console.log("Đã xoá luật thành viên. Nhãn đã gắn vẫn giữ; muốn gỡ thì dùng tag:remove.");
    },
  },
  "alias:add": {
    usage: "alias:add --uid <uid> --alias <tên> [--note <ghi chú>]",
    options: { uid: "string", alias: "string", note: "string" },
    run: async (pool, values) => {
      await admin.addAlias(pool, required(values, "uid"), required(values, "alias"), typeof values.note === "string" ? values.note : null);
      console.log("Đã thêm biệt danh.");
    },
  },
};

export async function runAdminCommand(command: Command, args: string[], openPool: () => Pool): Promise<void> {
  let values: Values;
  try {
    const options = Object.fromEntries(Object.entries(command.options).map(([name, type]) => [name, { type }]));
    values = parseArgs({ args, options, strict: true, allowPositionals: false }).values as Values;
  } catch {
    console.error(`Cách dùng: ${command.usage}`);
    process.exitCode = 1;
    return;
  }
  const pool = openPool();
  try {
    await command.run(pool, values);
  } catch (error) {
    if (!(error instanceof admin.AdminError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
