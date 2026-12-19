/* 公共接口：读取留言 / 发布留言 / 返回公告与统计 */
const RATE_LIMIT_MS = 60 * 1000;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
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

async function ensureSchema(db) {
  if (!db) throw new Error("未找到 D1 绑定 DB，请检查 Pages 项目的 D1 绑定设置");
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

async function hashIP(ip, salt) {
  if (!ip) return "unknown";
  const data = new TextEncoder().encode(`${ip}|${salt}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getWords(db) {
  const { results } = await db.prepare("SELECT word FROM blocked_words").all();
  return (results || []).map((r) => r.word).filter(Boolean);
}

function findBlockedWord(words, text) {
  const lower = text.toLowerCase();
  for (const w of words) {
    if (w && lower.includes(w.toLowerCase())) return w;
  }
  return null;
}

/* GET /api/guestbook?page=1&pageSize=20 */
export async function onRequestGet({ request, env }) {
  try {
    await ensureSchema(env.DB);

    const url = new URL(request.url);
    const page = Math.max(1, parseInt(url.searchParams.get("page"), 10) || 1);
    const pageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(url.searchParams.get("pageSize"), 10) || DEFAULT_PAGE_SIZE)
    );
    const offset = (page - 1) * pageSize;

    const { results } = await env.DB.prepare(
      "SELECT * FROM messages ORDER BY id DESC LIMIT ? OFFSET ?"
    ).bind(pageSize, offset).all();

    const ids = (results || []).map((r) => r.id);
    let replies = [];

    if (ids.length) {
      const marks = ids.map(() => "?").join(",");
      const rr = await env.DB.prepare(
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

    const totalRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM messages").first();
    const replyRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM replies").first();
    const announcement = await env.DB.prepare(
      "SELECT id, content, created_at FROM announcements WHERE active = 1 ORDER BY id DESC LIMIT 1"
    ).first();

    return json({
      list,
      page,
      pageSize,
      total: totalRow ? totalRow.total : 0,
      replyCount: replyRow ? replyRow.total : 0,
      announcement: announcement || null,
    });
  } catch (err) {
    console.error("[guestbook] 读取失败：", err);
    return json({ error: "读取留言失败：" + (err.message || "未知错误") }, 500);
  }
}

/* POST /api/guestbook */
export async function onRequestPost({ request, env }) {
  try {
    await ensureSchema(env.DB);

    if (!env.GUESTBOOK_SALT) {
      return json({ error: "服务器未配置 GUESTBOOK_SALT" }, 500);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ error: "请求体格式错误" }, 400);
    }

    if (payload.hp_website) return json({ error: "请求无效" }, 400);

    const nickname = String(payload.nickname ?? "").trim();
    const content = String(payload.content ?? "").trim();
    const website = String(payload.website ?? "").trim();
    const avatar = String(payload.avatar ?? "").trim();

    if (!nickname) return json({ error: "请填写昵称" }, 400);
    if (nickname.length > 32) return json({ error: "昵称最多 32 个字符" }, 400);
    if (!content) return json({ error: "请填写留言内容" }, 400);
    if (content.length > 1000) return json({ error: "留言内容最多 1000 个字符" }, 400);
    if (website && !/^https?:\/\/\S+$/i.test(website)) {
      return json({ error: "网站地址需以 http:// 或 https:// 开头" }, 400);
    }
    if (website.length > 200) return json({ error: "网站地址过长" }, 400);
    if (avatar && !/^https?:\/\//i.test(avatar)) {
      return json({ error: "头像地址无效" }, 400);
    }

    const words = await getWords(env.DB);
    const hit = findBlockedWord(words, [nickname, content, website, avatar].join("\n"));
    if (hit) {
      try {
        await env.DB.prepare(
          "INSERT INTO blocked_logs (word, created_at) VALUES (?, ?)"
        ).bind(hit, new Date().toISOString()).run();
      } catch (e) {}
      return json({ error: "内容包含违规词，请修改后再发布" }, 400);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ipHash = await hashIP(ip, env.GUESTBOOK_SALT);

    const recent = await env.DB.prepare(
      "SELECT created_at FROM messages WHERE ip_hash = ? ORDER BY id DESC LIMIT 1"
    ).bind(ipHash).first();

    if (recent?.created_at) {
      const elapsed = Date.now() - new Date(recent.created_at).getTime();
      if (elapsed < RATE_LIMIT_MS) {
        return json(
          { error: `留言太频繁，请 ${Math.ceil((RATE_LIMIT_MS - elapsed) / 1000)} 秒后再试` },
          429
        );
      }
    }

    const createdAt = new Date().toISOString();
    const result = await env.DB.prepare(
      `INSERT INTO messages (nickname, content, avatar, website, ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(nickname, content, avatar || null, website || null, ipHash, createdAt).run();

    const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ?")
      .bind(result.meta.last_row_id).first();

    if (!row) return json({ error: "发布失败，请稍后重试" }, 500);

    return json({
      message: {
        id: row.id,
        nickname: row.nickname,
        content: row.content,
        website: row.website || "",
        created_at: row.created_at,
        replies: [],
      },
    }, 201);
  } catch (err) {
    console.error("[guestbook] 发布失败：", err);
    return json({ error: "发布留言失败，请稍后重试" }, 500);
  }
}
