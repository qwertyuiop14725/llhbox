/* 管理接口：验证 / 统计 / 留言管理 / 回复 / 公告 / 违规词
   管理密钥：410329（明文，按需求不加密存储） */

const ADMIN_KEY = "410329";
const DEFAULT_WORDS = ["傻逼", "操你妈", "去死", "赌博", "色情", "毒品", "炸弹", "反动", "垃圾广告"];

let schemaReady = false;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function isAuthed(request) {
  return request.headers.get("Authorization") === `Bearer ${ADMIN_KEY}`;
}

async function ensureSchema(db) {
  if (!db) throw new Error("未找到 D1 绑定 DB");
  if (schemaReady) return;

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nickname TEXT NOT NULL,
      content TEXT NOT NULL,
      avatar TEXT,
      website TEXT,
      ip_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS blocked_words (
      word TEXT PRIMARY KEY
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS blocked_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      word TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_ip ON messages(ip_hash)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_replies_msg ON replies(message_id)"),
  ]);

  const count = await db.prepare("SELECT COUNT(*) AS c FROM blocked_words").first();
  if (!count || count.c === 0) {
    await db.batch(
      DEFAULT_WORDS.map((w) =>
        db.prepare("INSERT OR IGNORE INTO blocked_words (word) VALUES (?)").bind(w)
      )
    );
  }

  schemaReady = true;
}

async function getWords(db) {
  const { results } = await db.prepare("SELECT word FROM blocked_words").all();
  return (results || []).map((r) => r.word).filter(Boolean);
}

/* 北京时间工具 */
function bjStart(daysAgo) {
  const now = new Date();
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = bj.getUTCFullYear();
  const m = bj.getUTCMonth();
  const d = bj.getUTCDate();
  return new Date(Date.UTC(y, m, d - daysAgo) - 8 * 3600 * 1000).toISOString();
}
function bjDayOf(iso) {
  return new Date(new Date(iso).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function bjDayLabel(daysAgo) {
  return new Date(Date.now() + 8 * 3600 * 1000 - daysAgo * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
}

async function getStats(db) {
  const todayStart = bjStart(0);
  const weekStart = bjStart(6);

  const total = await db.prepare("SELECT COUNT(*) AS c FROM messages").first();
  const today = await db.prepare(
    "SELECT COUNT(*) AS c FROM messages WHERE created_at >= ?"
  ).bind(todayStart).first();
  const week = await db.prepare(
    "SELECT COUNT(*) AS c FROM messages WHERE created_at >= ?"
  ).bind(weekStart).first();
  const replies = await db.prepare("SELECT COUNT(*) AS c FROM replies").first();
  const blocked = await db.prepare("SELECT COUNT(*) AS c FROM blocked_logs").first();
  const words = await db.prepare("SELECT COUNT(*) AS c FROM blocked_words").first();
  const announcement = await db.prepare(
    "SELECT id, content, created_at FROM announcements WHERE active = 1 ORDER BY id DESC LIMIT 1"
  ).first();

  const { results } = await db.prepare(
    "SELECT created_at FROM messages WHERE created_at >= ?"
  ).bind(weekStart).all();

  const map = {};
  (results || []).forEach((r) => {
    const day = bjDayOf(r.created_at);
    map[day] = (map[day] || 0) + 1;
  });

  const daily = [];
  for (let i = 6; i >= 0; i--) {
    const day = bjDayLabel(i);
    daily.push({ d: day, c: map[day] || 0 });
  }

  return {
    total: total ? total.c : 0,
    today: today ? today.c : 0,
    week: week ? week.c : 0,
    replies: replies ? replies.c : 0,
    blocked: blocked ? blocked.c : 0,
    words: words ? words.c : 0,
    announcement: announcement || null,
    daily,
  };
}

async function getAdminMessages(db, url) {
  const page = Math.max(1, parseInt(url.searchParams.get("page"), 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get("pageSize"), 10) || 20));
  const offset = (page - 1) * pageSize;
  const q = (url.searchParams.get("q") || "").trim();

  let where = "";
  let params = [];
  if (q) {
    where = "WHERE nickname LIKE ? OR content LIKE ?";
    params = [`%${q}%`, `%${q}%`];
  }

  const { results } = await db.prepare(
    `SELECT * FROM messages ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...params, pageSize, offset).all();

  const ids = (results || []).map((r) => r.id);
  let replies = [];

  if (ids.length) {
    const marks = ids.map(() => "?").join(",");
    const rr = await db.prepare(
      `SELECT * FROM replies WHERE message_id IN (${marks}) ORDER BY id ASC`
    ).bind(...ids).all();
    replies = rr.results || [];
  }

  const grouped = {};
  replies.forEach((r) => {
    (grouped[r.message_id] || (grouped[r.message_id] = [])).push({
      id: r.id,
      content: r.content,
      created_at: r.created_at,
    });
  });

  const list = (results || []).map((r) => ({
    id: r.id,
    nickname: r.nickname,
    content: r.content,
    website: r.website || "",
    avatar: r.avatar || "",
    created_at: r.created_at,
    replies: grouped[r.id] || [],
  }));

  const totalRow = q
    ? await db.prepare(
        "SELECT COUNT(*) AS c FROM messages WHERE nickname LIKE ? OR content LIKE ?"
      ).bind(`%${q}%`, `%${q}%`).first()
    : await db.prepare("SELECT COUNT(*) AS c FROM messages").first();

  return {
    list,
    page,
    pageSize,
    total: totalRow ? totalRow.c : 0,
  };
}

/* GET /api/admin?action=verify|stats|messages|words|announcement */
export async function onRequestGet({ request, env }) {
  try {
    if (!isAuthed(request)) return json({ error: "无权限" }, 403);
    await ensureSchema(env.DB);

    const url = new URL(request.url);
    const action = url.searchParams.get("action");

    if (action === "verify") return json({ ok: true });
    if (action === "stats") return json(await getStats(env.DB));
    if (action === "messages") return json(await getAdminMessages(env.DB, url));

    if (action === "words") {
      const words = await getWords(env.DB);
      return json({ words });
    }

    if (action === "announcement") {
      const announcement = await env.DB.prepare(
        "SELECT id, content, created_at FROM announcements WHERE active = 1 ORDER BY id DESC LIMIT 1"
      ).first();
      return json({ announcement: announcement || null });
    }

    return json({ error: "未知操作" }, 400);
  } catch (err) {
    console.error("[admin] GET 失败：", err);
    return json({ error: "操作失败：" + (err.message || "未知错误") }, 500);
  }
}

/* POST /api/admin  { type: reply | announcement | word | resetWords } */
export async function onRequestPost({ request, env }) {
  try {
    if (!isAuthed(request)) return json({ error: "无权限" }, 403);
    await ensureSchema(env.DB);

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ error: "请求体格式错误" }, 400);
    }

    const type = payload.type;

    if (type === "reply") {
      const messageId = parseInt(payload.messageId, 10);
      const content = String(payload.content || "").trim();

      if (!messageId) return json({ error: "缺少留言 id" }, 400);
      if (!content) return json({ error: "回复内容不能为空" }, 400);
      if (content.length > 500) return json({ error: "回复最多 500 个字符" }, 400);

      const msg = await env.DB.prepare("SELECT id FROM messages WHERE id = ?")
        .bind(messageId).first();
      if (!msg) return json({ error: "留言不存在" }, 404);

      const createdAt = new Date().toISOString();
      const result = await env.DB.prepare(
        "INSERT INTO replies (message_id, content, created_at) VALUES (?, ?, ?)"
      ).bind(messageId, content, createdAt).run();

      return json({
        id: result.meta.last_row_id,
        messageId,
        content,
        created_at: createdAt,
      }, 201);
    }

    if (type === "announcement") {
      const content = String(payload.content || "").trim();
      if (content.length > 500) return json({ error: "公告最多 500 个字符" }, 400);

      if (!content) {
        await env.DB.prepare("UPDATE announcements SET active = 0").run();
        return json({ ok: true, announcement: null });
      }

      const createdAt = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare("UPDATE announcements SET active = 0"),
        env.DB.prepare(
          "INSERT INTO announcements (content, created_at, active) VALUES (?, ?, 1)"
        ).bind(content, createdAt),
      ]);

      return json({
        ok: true,
        announcement: { content, created_at: createdAt },
      }, 201);
    }

    if (type === "word") {
      const word = String(payload.word || "").trim();
      if (!word) return json({ error: "词不能为空" }, 400);
      if (word.length > 20) return json({ error: "词最长 20 个字符" }, 400);

      await env.DB.prepare(
        "INSERT OR IGNORE INTO blocked_words (word) VALUES (?)"
      ).bind(word).run();

      return json({ ok: true }, 201);
    }

    if (type === "resetWords") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM blocked_words"),
        ...DEFAULT_WORDS.map((w) =>
          env.DB.prepare("INSERT OR IGNORE INTO blocked_words (word) VALUES (?)").bind(w)
        ),
      ]);
      return json({ ok: true });
    }

    return json({ error: "未知操作" }, 400);
  } catch (err) {
    console.error("[admin] POST 失败：", err);
    return json({ error: "操作失败：" + (err.message || "未知错误") }, 500);
  }
}

/* DELETE /api/admin?type=message|reply|word&id=... */
export async function onRequestDelete({ request, env }) {
  try {
    if (!isAuthed(request)) return json({ error: "无权限" }, 403);
    await ensureSchema(env.DB);

    const url = new URL(request.url);
    const type = url.searchParams.get("type");

    if (type === "message") {
      const id = parseInt(url.searchParams.get("id"), 10);
      if (!id) return json({ error: "缺少 id" }, 400);

      await env.DB.batch([
        env.DB.prepare("DELETE FROM replies WHERE message_id = ?").bind(id),
        env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(id),
      ]);
      return json({ ok: true, id });
    }

    if (type === "reply") {
      const id = parseInt(url.searchParams.get("id"), 10);
      if (!id) return json({ error: "缺少 id" }, 400);
      await env.DB.prepare("DELETE FROM replies WHERE id = ?").bind(id).run();
      return json({ ok: true, id });
    }

    if (type === "word") {
      const word = url.searchParams.get("word");
      if (!word) return json({ error: "缺少 word" }, 400);
      await env.DB.prepare("DELETE FROM blocked_words WHERE word = ?").bind(word).run();
      return json({ ok: true });
    }

    return json({ error: "未知操作" }, 400);
  } catch (err) {
    console.error("[admin] DELETE 失败：", err);
    return json({ error: "删除失败：" + (err.message || "未知错误") }, 500);
  }
}
