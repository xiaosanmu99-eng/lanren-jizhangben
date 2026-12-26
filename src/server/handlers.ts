import { randomUUID } from "node:crypto";
import { planImport, toBackup } from "@/lib/backup";
import { isValidYmd, shanghaiToday } from "@/lib/dates";
import { parseEntry, REASON_TEXT } from "@/lib/parse";
import { parseOcrText } from "@/lib/ocr";
import { charLength, parseEditable, splitDescription, TAG_MAX_LENGTH } from "@/lib/record";
import type { Transaction } from "@/lib/types";
import { summarizeWeek } from "@/lib/week";
import { coerceCents, sumCents } from "@/lib/money";
import {
  clearAttempts,
  clientIp,
  configuredSecret,
  createSession,
  deleteSession,
  hashPassword,
  ownerExists,
  passwordError,
  readSession,
  recordAttempt,
  safeEqual,
  tooManyAttempts,
  verifyPassword,
} from "@/server/auth";
import { ensureReady, query } from "@/server/db";
import {
  accessNotice,
  HttpError,
  json,
  originDenied,
  readCookie,
  readJson,
  requireUser,
  sessionCookie,
  withErrors,
  withIdErrors,
} from "@/server/http";

type Row = {
  id: string;
  amount_cents: number | string;
  spent_on: string;
  merchant: string;
  category: string;
  note: string;
  external_id: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = "id, amount_cents, spent_on, merchant, category, note, external_id, created_at, updated_at";

function toTransaction(row: Row): Transaction {
  return {
    id: row.id,
    amountCents: coerceCents(row.amount_cents),
    date: row.spent_on,
    merchant: row.merchant,
    category: row.category,
    note: row.note,
    externalId: row.external_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function guardMutation(request: Request): Promise<Response | null> {
  await ensureReady();
  const denied = originDenied(request);
  if (denied) return denied;
  return requireUser(request);
}

export const getSession = withErrors(async (request) => {
  await ensureReady();
  const notice = accessNotice(request.headers.get("host"));
  const exists = await ownerExists();
  const authenticated = await readSession(readCookie(request, "ledger_session"));
  return json({
    authenticated,
    ownerExists: exists,
    setupAvailable: !exists && configuredSecret("LEDGER_SETUP_TOKEN") !== null,
    today: shanghaiToday(),
    timeZone: "Asia/Shanghai",
    scope: notice.scope,
    notice: notice.notice,
    ingestionConfigured: configuredSecret("LEDGER_INGEST_TOKEN") !== null,
    scheduleConfigured: configuredSecret("LEDGER_INGEST_TOKEN") !== null,
  });
});

export const login = withErrors(async (request) => {
  await ensureReady();
  const denied = originDenied(request);
  if (denied) return denied;
  if (!(await ownerExists())) throw new HttpError(409, "还没有账本，需要先完成设置");
  const ip = clientIp(request);
  if (await tooManyAttempts(ip)) throw new HttpError(429, "试得太勤了，请稍后再来");
  const body = (await readJson(request)) as { password?: unknown };
  const password = typeof body.password === "string" ? body.password : "";
  const rows = await query<{ password_hash: string }>("SELECT password_hash FROM owner WHERE id = 1");
  const matches = rows[0] ? await verifyPassword(password, rows[0].password_hash) : false;
  if (!matches) {
    await recordAttempt(ip);
    throw new HttpError(401, "口令不对");
  }
  await clearAttempts(ip);
  const token = await createSession();
  return json({ authenticated: true }, 200, { "set-cookie": sessionCookie(token, request, 60 * 60 * 24 * 30) });
});

export const logout = withErrors(async (request) => {
  await ensureReady();
  const denied = originDenied(request);
  if (denied) return denied;
  await deleteSession(readCookie(request, "ledger_session"));
  return json({ authenticated: false }, 200, { "set-cookie": sessionCookie("", request, 0) });
});

export const setup = withErrors(async (request) => {
  await ensureReady();
  const denied = originDenied(request);
  if (denied) return denied;
  if (await ownerExists()) throw new HttpError(409, "账本已经设置过了");
  const secret = configuredSecret("LEDGER_SETUP_TOKEN");
  if (!secret) throw new HttpError(503, "配置口令还没在服务器设好");
  const ip = clientIp(request);
  if (await tooManyAttempts(ip)) throw new HttpError(429, "试得太勤了，请稍后再来");
  const body = (await readJson(request)) as { setupToken?: unknown; password?: unknown };
  const supplied = typeof body.setupToken === "string" ? body.setupToken : "";
  if (!supplied || !safeEqual(supplied, secret)) {
    await recordAttempt(ip);
    throw new HttpError(403, "配置口令不对");
  }
  const problem = passwordError(body.password);
  if (problem) throw new HttpError(400, problem);
  const hash = await hashPassword(body.password as string);
  try {
    await query("INSERT INTO owner (id, password_hash, created_at) VALUES (1, $1, $2)", [
      hash,
      new Date().toISOString(),
    ]);
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
    if (code === "23505") throw new HttpError(409, "账本已经设置过了");
    throw error;
  }
  await clearAttempts(ip);
  const token = await createSession();
  return json({ authenticated: true }, 201, { "set-cookie": sessionCookie(token, request, 60 * 60 * 24 * 30) });
});

export const listTransactions = withErrors(async (request) => {
  const denied = await guardRead(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const category = url.searchParams.get("category");
  const untagged = url.searchParams.get("untagged") === "1";
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const keyword = url.searchParams.get("q")?.trim() ?? "";
  if (category && charLength(category) > TAG_MAX_LENGTH) throw new HttpError(400, "标签最多 20 个字");
  if ((from && !isValidYmd(from)) || (to && !isValidYmd(to))) throw new HttpError(400, "日期无效");
  if ([...keyword].length > 40) throw new HttpError(400, "搜索太长了");
  const pattern = keyword ? `%${keyword.replace(/[\\%_]/g, (mark) => `\\${mark}`)}%` : null;
  const rows = await query<Row>(
    `SELECT ${COLUMNS} FROM transactions
     WHERE (
       ($5::boolean IS TRUE AND btrim(category) = '')
       OR (
         $5::boolean IS NOT TRUE
         AND ($1::text IS NULL OR category = $1)
       )
     )
       AND ($2::text IS NULL OR spent_on >= $2)
       AND ($3::text IS NULL OR spent_on <= $3)
       AND (
         $4::text IS NULL
         OR merchant ILIKE $4 ESCAPE '\\'
         OR note ILIKE $4 ESCAPE '\\'
         OR category ILIKE $4 ESCAPE '\\'
       )
     ORDER BY spent_on DESC, created_at DESC, id DESC
     LIMIT 5001`,
    [untagged ? null : category || null, from, to, pattern, untagged],
  );
  const truncated = rows.length > 5000;
  const transactions = rows.slice(0, 5000).map(toTransaction);
  return json({ transactions, truncated, totalCents: sumCents(transactions.map((item) => item.amountCents)) });
});

export const createTransaction = withErrors(async (request) => {
  const denied = await guardMutation(request);
  if (denied) return denied;
  const editable = parseEditable(await readJson(request));
  if (!editable.ok) throw new HttpError(400, editable.reason);
  const now = new Date().toISOString();
  const rows = await query<Row>(
    `INSERT INTO transactions (id, amount_cents, spent_on, merchant, category, note, external_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $7)
     RETURNING ${COLUMNS}`,
    [
      randomUUID(),
      editable.value.amountCents,
      editable.value.date,
      editable.value.merchant,
      editable.value.category,
      editable.value.note,
      now,
    ],
  );
  return json({ transaction: toTransaction(rows[0]) }, 201);
});

export const updateTransaction = withIdErrors(async (request, context) => {
  const denied = await guardMutation(request);
  if (denied) return denied;
  const { id } = await context.params;
  const editable = parseEditable(await readJson(request));
  if (!editable.ok) throw new HttpError(400, editable.reason);
  const rows = await query<Row>(
    `UPDATE transactions
     SET amount_cents = $2, spent_on = $3, merchant = $4, category = $5, note = $6, updated_at = $7
     WHERE id = $1
     RETURNING ${COLUMNS}`,
    [
      id,
      editable.value.amountCents,
      editable.value.date,
      editable.value.merchant,
      editable.value.category,
      editable.value.note,
      new Date().toISOString(),
    ],
  );
  if (!rows[0]) throw new HttpError(404, "没有这笔账");
  return json({ transaction: toTransaction(rows[0]) });
});

export const clearTransactions = withErrors(async (request) => {
  const denied = await guardMutation(request);
  if (denied) return denied;
  const body = (await readJson(request)) as { confirm?: unknown };
  if (body.confirm !== "清空") throw new HttpError(400, "要清空的话，请输入清空");
  await query("DELETE FROM transactions");
  return json({ deleted: true });
});

export const deleteTransaction = withIdErrors(async (request, context) => {
  const denied = await guardMutation(request);
  if (denied) return denied;
  const { id } = await context.params;
  const rows = await query<{ id: string }>("DELETE FROM transactions WHERE id = $1 RETURNING id", [id]);
  if (!rows[0]) throw new HttpError(404, "没有这笔账");
  return json({ deleted: true });
});

export const exportBackup = withErrors(async (request) => {
  const denied = await guardRead(request);
  if (denied) return denied;
  const rows = await query<Row>(`SELECT ${COLUMNS} FROM transactions ORDER BY spent_on ASC, created_at ASC, id ASC`);
  const today = shanghaiToday();
  const filename = encodeURIComponent(`懒人记账本-备份-${today}.json`);
  return new Response(JSON.stringify(toBackup(rows.map(toTransaction), new Date().toISOString()), null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="ledger-backup-${today}.json"; filename*=UTF-8''${filename}`,
    },
  });
});

export const importBackup = withErrors(async (request) => {
  const denied = await guardMutation(request);
  if (denied) return denied;
  const body = (await readJson(request)) as { backup?: unknown; commit?: unknown; includeSuspects?: unknown };
  const existing = await query<Row>(`SELECT ${COLUMNS} FROM transactions`);
  const plan = planImport(existing.map(toTransaction), body.backup);
  if (!body.commit) return json(publicReport(plan, 0, false));
  const selected = body.includeSuspects === true ? [...plan.fresh, ...plan.suspectRecords] : plan.fresh;
  let inserted = 0;
  for (const record of selected) {
    try {
      await query(
        `INSERT INTO transactions (id, amount_cents, spent_on, merchant, category, note, external_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          record.id,
          record.amountCents,
          record.date,
          record.merchant,
          record.category,
          record.note,
          record.externalId,
          record.createdAt,
          new Date().toISOString(),
        ],
      );
      inserted += 1;
    } catch (error) {
      const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
      if (code === "23505") continue;
      throw error;
    }
  }
  return json(publicReport(plan, inserted, true));
});

export const getRecap = withErrors(async (request) => {
  const denied = await guardRecap(request);
  if (denied) return denied;
  const anchor = new URL(request.url).searchParams.get("anchor") ?? shanghaiToday();
  if (!isValidYmd(anchor)) throw new HttpError(400, "日期无效");
  const summary = summarizeWeek(anchor, []);
  const rows = await query<Row>(
    `SELECT ${COLUMNS} FROM transactions WHERE spent_on >= $1 AND spent_on <= $2`,
    [summary.start, summary.end],
  );
  return json(summarizeWeek(anchor, rows.map(toTransaction)));
});

export const ingest = withErrors(async (request) => {
  await ensureReady();
  const secret = configuredSecret("LEDGER_INGEST_TOKEN");
  // Optional second token for the iOS Shortcut, so it can be rotated
  // independently of the chat-ingest token.
  const shortcutSecret = configuredSecret("LEDGER_SHORTCUT_TOKEN");
  if (!secret && !shortcutSecret) throw new HttpError(503, "记账入口还没配置");
  const header = request.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  const authorized =
    supplied.length > 0 &&
    ((secret !== null && safeEqual(supplied, secret)) ||
      (shortcutSecret !== null && safeEqual(supplied, shortcutSecret)));
  if (!authorized) throw new HttpError(401, "记账入口拒绝了这个请求");
  const body = (await readJson(request)) as {
    text?: unknown;
    externalId?: unknown;
    category?: unknown;
    action?: unknown;
  };
  const action = body.action == null || body.action === "" ? null : body.action;
  if (action != null && action !== "amend" && action !== "ocr") throw new HttpError(400, "操作格式不对");
  // OCR text from a payment screenshot is much longer than a typed line.
  const textLimit = action === "ocr" ? 2000 : 200;
  if (typeof body.text !== "string" || body.text.trim().length === 0 || [...body.text].length > textLimit) {
    throw new HttpError(400, "缺少要记的那句话");
  }
  let categoryOverride: string | null = null;
  if (body.category != null && body.category !== "") {
    if (typeof body.category !== "string") throw new HttpError(400, "标签格式不对");
    categoryOverride = body.category.trim();
    if (charLength(categoryOverride) > TAG_MAX_LENGTH) throw new HttpError(400, "标签最多 20 个字");
    if (!categoryOverride) categoryOverride = null;
  }
  const externalId =
    body.externalId == null || body.externalId === ""
      ? null
      : typeof body.externalId === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(body.externalId)
        ? body.externalId
        : undefined;
  if (externalId === undefined) throw new HttpError(400, "外部编号格式不对");
  if (externalId && action !== "amend") {
    const existing = await query<Row>(`SELECT ${COLUMNS} FROM transactions WHERE external_id = $1`, [externalId]);
    if (existing[0]) return json({ status: "duplicate", duplicate: true, transaction: toTransaction(existing[0]) });
  }
  if (action === "ocr") {
    // Raw OCR text from an iOS Shortcut screenshot of a payment page.
    const ocr = parseOcrText(body.text);
    if (!ocr.ok) {
      return json(
        { status: "needs_confirmation", duplicate: false, reasons: ocr.reasons, message: ocr.reasons.join("，") },
        409,
      );
    }
    const storedOcr = splitDescription(ocr.merchant, categoryOverride ?? ocr.category);
    if (!storedOcr.ok) {
      return json(
        { status: "needs_confirmation", duplicate: false, reasons: [storedOcr.reason], message: storedOcr.reason },
        409,
      );
    }
    const nowOcr = new Date().toISOString();
    const rowsOcr = await query<Row>(
      `INSERT INTO transactions (id, amount_cents, spent_on, merchant, category, note, external_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       RETURNING ${COLUMNS}`,
      [
        randomUUID(),
        ocr.amountCents,
        ocr.spentOn ?? shanghaiToday(),
        storedOcr.merchant,
        storedOcr.category,
        "快捷指令截图",
        externalId,
        nowOcr,
      ],
    );
    const yuan = (Math.abs(ocr.amountCents) / 100).toFixed(2);
    return json(
      {
        status: "saved",
        duplicate: false,
        transaction: toTransaction(rowsOcr[0]),
        message: `已记：${storedOcr.merchant} ¥${yuan}${ocr.amountCents < 0 ? "（退款）" : ""}`,
      },
      201,
    );
  }
  const parsed = parseEntry(body.text, shanghaiToday());
  // An explicit tag from the caller wins over the keyword-detected starter
  // tag, and it can stand in for the description when the line is amount-only.
  const effectiveCategory = categoryOverride ?? parsed.draft.category ?? "";
  const merchantText =
    parsed.draft.merchant && parsed.draft.merchant !== (parsed.draft.category ?? "")
      ? parsed.draft.merchant
      : parsed.draft.merchant || effectiveCategory;
  const blockingReasons = parsed.reasons.filter(
    (reason) => !(reason === "missing_merchant" && effectiveCategory),
  );
  const stored =
    blockingReasons.length === 0 && parsed.draft.amountCents != null && parsed.draft.date
      ? splitDescription(merchantText, effectiveCategory)
      : null;
  if (!stored || !stored.ok || parsed.draft.amountCents == null || !parsed.draft.date) {
    const reasons =
      blockingReasons.length > 0
        ? blockingReasons.map((reason) => REASON_TEXT[reason])
        : [stored && !stored.ok ? stored.reason : "写一句说明，或选一个标签"];
    return json({ status: "needs_confirmation", duplicate: false, reasons, draft: parsed.draft }, 409);
  }
  if (action === "amend") {
    // Amend only the amount of the most recent entry with the same merchant
    // (last 30 days); merchant, tag and date stay as they were.
    const today = shanghaiToday();
    const sinceDate = new Date(`${today}T00:00:00Z`);
    sinceDate.setUTCDate(sinceDate.getUTCDate() - 30);
    const since = sinceDate.toISOString().slice(0, 10);
    const found = await query<Row>(
      `SELECT ${COLUMNS} FROM transactions WHERE merchant = $1 AND spent_on >= $2 ORDER BY spent_on DESC, created_at DESC LIMIT 1`,
      [stored.merchant, since],
    );
    if (!found[0]) {
      return json({ status: "not_found", duplicate: false, reasons: ["最近 30 天里没找到这笔账"] }, 404);
    }
    const now = new Date().toISOString();
    const updated = await query<Row>(
      `UPDATE transactions SET amount_cents = $1, updated_at = $2 WHERE id = $3 RETURNING ${COLUMNS}`,
      [parsed.draft.amountCents, now, found[0].id],
    );
    return json({ status: "amended", duplicate: false, transaction: toTransaction(updated[0]) });
  }
  const now = new Date().toISOString();
  const rows = await query<Row>(
    `INSERT INTO transactions (id, amount_cents, spent_on, merchant, category, note, external_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     RETURNING ${COLUMNS}`,
    [
      randomUUID(),
      parsed.draft.amountCents,
      parsed.draft.date,
      stored.merchant,
      stored.category,
      stored.note,
      externalId,
      now,
    ],
  );
  return json({ status: "saved", duplicate: false, transaction: toTransaction(rows[0]) }, 201);
});

export const health = withErrors(async () => {
  await ensureReady();
  await query("SELECT 1 AS ok");
  return json({ ok: true, database: "postgres" });
});

async function guardRead(request: Request): Promise<Response | null> {
  await ensureReady();
  return requireUser(request);
}

// Weekly recap: the owner's browser session works as before, and the
// ingest bearer token also works so the Sunday 20:00 scheduled recap can
// fetch the summary without a login session. Same secret, same trust level
// as /api/ingest (which can already write); this endpoint is read-only.
async function guardRecap(request: Request): Promise<Response | null> {
  await ensureReady();
  const secret = configuredSecret("LEDGER_INGEST_TOKEN");
  const header = request.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (secret && supplied && safeEqual(supplied, secret)) return null;
  return requireUser(request);
}

function publicReport(
  plan: ReturnType<typeof planImport>,
  inserted: number,
  committed: boolean,
) {
  return {
    committed,
    inserted,
    freshCount: plan.freshCount,
    duplicateIds: plan.duplicateIds,
    suspects: plan.suspects,
    invalid: plan.invalid,
  };
}

