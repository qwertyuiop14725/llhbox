/* 留言板 API：GET 分页读取 / POST 发布 / DELETE 管理员删除
   D1 绑定名：DB（在 Cloudflare 网页控制台配置） */

const ADMIN_KEY = "410329";   // 管理密钥（明文）

const RATE_LIMIT_MS = 60 * 1000;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

let schemaReady = false;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function isAdmin(request) {
  const auth = request.headers.get("Authorization") || "";
  return auth === `Bearer ${ADMIN_KEY}`;
}

async function hashIP(ip, salt) {
  if (!ip) return "unknown";
  const data = new TextEncoder().encode(`${ip}|${salt}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function normalize(row) {
  return {
    id: row.id,
    nickname: row.nickname,
    content: row.content,
    website: row.website || "",
    avatar: row.avatar || "",
    created_at: row.created_at,
  };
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
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_ip ON messages(ip_hash)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id DESC)"),
  ]);
  schemaReady = true;
}

export async function onRequestGet({ request, env }) {
  try {
    const url = new URL(request.url);

    /* 管理密钥验证：GET /api/guestbook?verify=1 */
    if (url.searchParams.get("verify") === "1") {
      if (!isAdmin(request)) return json({ error: "密钥错误" }, 403);
      return json({ ok: true });
    }

    await ensureSchema(env.DB);
    const page = Math.max(1, parseInt(url.searchParams.get("page"), 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(url.searchParams.get("pageSize"), 10) || DEFAULT_PAGE_SIZE));
    const offset = (page - 1) * pageSize;

    const { results } = await env.DB.prepare(
      "SELECT * FROM messages ORDER BY id DESC LIMIT ? OFFSET ?"
    ).bind(pageSize, offset).all();
    const countRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM messages").first();

    return json({ list: (results || []).map(normalize), page, pageSize, total: countRow ? countRow.total : 0 });
  } catch (err) {
    console.error("[guestbook] 读取失败：", err);
    return json({ error: "读取留言失败：" + (err.message || "未知错误") }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    await ensureSchema(env.DB);
    if (!env.GUESTBOOK_SALT) return json({ error: "服务器未配置 GUESTBOOK_SALT" }, 500);

    let payload;
    try { payload = await request.json(); } catch { return json({ error: "请求体格式错误" }, 400); }

    if (payload.hp_website) return json({ error: "请求无效" }, 400); // 蜜罐

    const nickname = String(payload.nickname ?? "").trim();
    const content = String(payload.content ?? "").trim();
    const website = String(payload.website ?? "").trim();
    const avatar = String(payload.avatar ?? "").trim();

    if (!nickname) return json({ error: "请填写昵称" }, 400);
    if (nickname.length > 32) return json({ error: "昵称最多 32 个字符" }, 400);
    if (!content) return json({ error: "请填写留言内容" }, 400);
    if (content.length > 1000) return json({ error: "留言内容最多 1000 个字符" }, 400);
    if (website && !/^https?:\/\/\S+$/i.test(website)) return json({ error: "网站地址需以 http:// 或 https:// 开头" }, 400);
    if (website.length > 200) return json({ error: "网站地址过长" }, 400);
    if (avatar && !/^https?:\/\//i.test(avatar)) return json({ error: "头像地址无效" }, 400);

    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ipHash = await hashIP(ip, env.GUESTBOOK_SALT);

    const recent = await env.DB.prepare(
      "SELECT created_at FROM messages WHERE ip_hash = ? ORDER BY id DESC LIMIT 1"
    ).bind(ipHash).first();
    if (recent?.created_at) {
      const elapsed = Date.now() - new Date(recent.created_at).getTime();
      if (elapsed < RATE_LIMIT_MS) {
        return json({ error: `留言太频繁，请 ${Math.ceil((RATE_LIMIT_MS - elapsed) / 1000)} 秒后再试` }, 429);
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
    return json({ message: normalize(row) }, 201);
  } catch (err) {
    console.error("[guestbook] 发布失败：", err);
    return json({ error: "发布留言失败，请稍后重试" }, 500);
  }
}

export async function onRequestDelete({ request, env }) {
  try {
    if (!isAdmin(request)) return json({ error: "无权限" }, 403);

    const id = parseInt(new URL(request.url).searchParams.get("id"), 10);
    if (!id) return json({ error: "缺少留言 id" }, 400);

    await ensureSchema(env.DB);
    await env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(id).run();
    return json({ ok: true, id });
  } catch (err) {
    console.error("[guestbook] 删除失败：", err);
    return json({ error: "删除失败" }, 500);
  }
}
