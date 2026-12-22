/* 관리자 라우트: 로그인 · 글 작성/수정/삭제 · 비밀번호 변경 */
"use strict";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const multer = require("multer");
const bcrypt = require("bcryptjs");

const { db, UPLOAD_DIR } = require("../db");
const cfg = require("../config");
const translate = require("../translate"); // 한글 교정 + 한→영 번역(Gemini)
const mailer = require("../mailer"); // 정회원 전환 시 환영 메일 발송

/* 게시물 이원화 처리(백그라운드): ① 한글 오타 자동 교정(원문 교체 + 백업 로그)
 * ② 영어 번역본(_en) 생성. 실패해도 한국어 글은 그대로 노출되므로 안전. */
async function processPostI18n(postId, opts = {}) {
  try {
    const p = db.prepare("SELECT id, title, content FROM posts WHERE id = ?").get(postId);
    if (!p) return;
    // 1) 한글 오타·맞춤법·띄어쓰기 교정 → 원문 교체 + proofread_log 백업
    // 관리자가 '제목'을 직접 입력한 글은 제목을 '그대로' 두기 위해 교정 대상에서 제외
    // (영문 번역은 아래 2)에서 그대로 수행 — 영어 제목은 생성됨).
    const fields = opts.skipTitleProofread ? ["content"] : ["title", "content"];
    for (const f of fields) {
      const r = await translate.proofreadKo(p[f]);
      if (r.changed) {
        try {
          db.prepare("INSERT INTO proofread_log (tbl,row_id,field,original,corrected,created_at) VALUES ('posts',?,?,?,?,?)")
            .run(postId, f, p[f], r.text, new Date().toISOString());
          db.prepare(`UPDATE posts SET ${f} = ? WHERE id = ?`).run(r.text, postId);
          p[f] = r.text;
        } catch (e) { console.error("[i18n] 교정 저장 실패:", e.message); }
      }
    }
    // 2) 영어 번역본 생성(한 번의 호출로 제목+본문)
    const en = await translate.toEnglishObject({ title: p.title, content: p.content });
    db.prepare("UPDATE posts SET title_en = ?, content_en = ? WHERE id = ?")
      .run(en.title || "", en.content || "", postId);
    console.log(`[i18n] post ${postId} 교정+영문 완료`);
  } catch (e) { console.error("[i18n] post", postId, "처리 오류:", e.message); }
}
const oauth = require("../oauth");   // 카카오 인가(나에게 보내기) — baseUrl/state 재사용
const kakaoMemo = require("../kakao"); // 카카오톡 '나에게 보내기' 자동발송
const solapi = require("../solapi"); // 카카오 친구톡(솔라피) — 회원 대상 1000자 발송
const calevents = require("../calevents"); // 회원 캘린더 사이트 일정
const aistats = require("../aistats"); // AI과정 수료생 현황·소속기관
const kb = require("../kb");            // 챗봇 지식베이스(RAG)

// ---- 업로드 설정 ----
const ALLOWED_EXT = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", // 이미지
  ".pdf", ".hwp", ".hwpx", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".zip", ".txt", // 문서
]);
const MAX_FILE = 12 * 1024 * 1024; // 12MB (게시판 첨부)
const MAX_FILES = 12;
const MAX_PARTNER_FILE = 20 * 1024 * 1024; // 20MB (임원사 로고(CI)·기업소개자료)

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const name = crypto.randomBytes(12).toString("hex") + ext;
    cb(null, name);
  },
});
function fileFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_EXT.has(ext)) return cb(null, true);
  const err = new Error("허용되지 않는 파일 형식입니다: " + ext);
  err.status = 400;
  err.publicMessage = "이미지 또는 문서 파일만 업로드할 수 있습니다.";
  cb(err);
}
const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_FILE, files: MAX_FILES },
});

// 원본 파일명을 UTF-8로 복원 (multer/latin1 → utf8)
function fixName(name) {
  try {
    return Buffer.from(name, "latin1").toString("utf8");
  } catch {
    return name;
  }
}

// ---- 관리자 로그인 무차별 대입(brute-force) 방어 ----
// IP 기준 10분 내 실패 10회 초과 시 차단(아이디 로테이션 우회 방지). 성공 시 즉시 해제.
const LOGIN_WIN_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
const loginFails = new Map(); // ip -> [실패 timestamp]
function loginIp(req) {
  let ip = req.ip || "";
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  return ip.slice(0, 45);
}
function loginAllowed(ip) {
  const now = Date.now();
  const arr = (loginFails.get(ip) || []).filter((t) => now - t < LOGIN_WIN_MS);
  loginFails.set(ip, arr);
  return arr.length < LOGIN_MAX_FAILS;
}
function loginFailed(ip) {
  const arr = (loginFails.get(ip) || []).filter((t) => Date.now() - t < LOGIN_WIN_MS);
  arr.push(Date.now());
  loginFails.set(ip, arr);
}

module.exports = function adminRoutes({ verifyCsrf }) {
  const router = express.Router();

  function requireAdmin(req, res, next) {
    if (req.session && req.session.admin) return next();
    return res.redirect("/admin/login?next=" + encodeURIComponent(req.originalUrl));
  }

  // multer 오류를 친절히 렌더
  function handleUpload(field) {
    return (req, res, next) => {
      upload.array(field, MAX_FILES)(req, res, (err) => {
        if (err) {
          if (err.code === "LIMIT_FILE_SIZE") {
            err.status = 413;
            err.publicMessage = "파일 크기는 최대 12MB까지 가능합니다.";
          }
          return next(err);
        }
        next();
      });
    };
  }

  // ---------- 로그인 ----------
  router.get("/login", (req, res) => {
    if (req.session.admin) return res.redirect("/admin");
    res.render("admin-login", {
      ...res.locals,
      title: "관리자 로그인",
      error: null,
      next: req.query.next || "/admin",
    });
  });

  router.post("/login", verifyCsrf, (req, res) => {
    const { username, password } = req.body;
    const nextUrl = safeNext(req.body.next);
    const ip = loginIp(req);
    if (!loginAllowed(ip)) {
      return res.status(429).render("admin-login", {
        ...res.locals,
        title: "관리자 로그인",
        error: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.",
        next: nextUrl,
      });
    }
    const admin = db
      .prepare("SELECT * FROM admins WHERE username = ?")
      .get((username || "").trim());
    const ok = admin && bcrypt.compareSync(password || "", admin.password_hash);
    if (!ok) {
      loginFailed(ip);
      return res.status(401).render("admin-login", {
        ...res.locals,
        title: "관리자 로그인",
        error: "아이디 또는 비밀번호가 올바르지 않습니다.",
        next: nextUrl,
      });
    }
    loginFails.delete(ip); // 성공 시 실패 카운트 해제
    req.session.regenerate((e) => {
      if (e) {
        console.error(e);
        return res.status(500).render("admin-login", {
          ...res.locals,
          title: "관리자 로그인",
          error: "로그인 처리 중 오류가 발생했습니다.",
          next: nextUrl,
        });
      }
      req.session.admin = { id: admin.id, username: admin.username, loginAt: Date.now() };
      req.session.csrf = crypto.randomBytes(16).toString("hex");
      res.redirect(nextUrl);
    });
  });

  router.post("/logout", verifyCsrf, (req, res) => {
    req.session.destroy(() => res.redirect("/"));
  });

  // ---------- 대시보드 ----------
  router.get("/", requireAdmin, (req, res) => {
    // 데일리뉴스(newsletter)는 게시판이 아니지만, 같은 하단 섹션에서 목록을 보여주기 위해
    // 특수 필터값으로 허용한다.
    const board = req.query.board === "newsletter"
      ? "newsletter"
      : (cfg.isBoard(req.query.board) ? req.query.board : "all");
    let rows;
    if (board === "newsletter") {
      // 뉴스레터 행을 posts 목록과 같은 형태로 매핑(_nl 플래그로 템플릿에서 분기)
      rows = db
        .prepare("SELECT id, title, views, created_at FROM newsletter ORDER BY id DESC LIMIT 100")
        .all()
        .map((n) => ({ id: n.id, board: "newsletter", title: n.title, created_at: n.created_at, views: n.views || 0, attach_count: 0, pinned: 0, _nl: true }));
    } else if (board === "all") {
      rows = db
        .prepare(
          `SELECT p.*, (SELECT COUNT(*) FROM attachments a WHERE a.post_id = p.id) AS attach_count
             FROM posts p ORDER BY p.id DESC LIMIT 100`
        )
        .all();
    } else {
      rows = db
        .prepare(
          `SELECT p.*, (SELECT COUNT(*) FROM attachments a WHERE a.post_id = p.id) AS attach_count
             FROM posts p WHERE board = ? ORDER BY p.id DESC LIMIT 100`
        )
        .all(board);
    }
    const counts = {};
    for (const k of cfg.BOARD_KEYS) {
      counts[k] = db.prepare("SELECT COUNT(*) AS n FROM posts WHERE board = ?").get(k).n;
    }
    const stats = {
      postsTotal: db.prepare("SELECT COUNT(*) AS n FROM posts").get().n,
      contactsNew: db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE status = '신규'").get().n,
      contactsTotal: db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n,
      members: db.prepare("SELECT COUNT(*) AS n FROM members").get().n,
      applications: db.prepare("SELECT COUNT(*) AS n FROM edu_applications").get().n,
      newsletter: db.prepare("SELECT COUNT(*) AS n FROM newsletter").get().n,
    };
    res.render("admin-dashboard", {
      ...res.locals,
      title: "관리자",
      posts: rows,
      filterBoard: board,
      counts,
      stats,
      msg: req.query.msg || null,
    });
  });

  // ---------- 글쓰기 ----------
  router.get("/write", requireAdmin, (req, res) => {
    const board = cfg.isBoard(req.query.board) ? req.query.board : "notice";
    res.render("admin-form", {
      ...res.locals,
      title: "새 글 작성",
      mode: "create",
      board,
      post: { title: "", content: "", pinned: 0, author: "관리자" },
      attachments: [],
    });
  });

  router.post("/write", requireAdmin, handleUpload("files"), verifyCsrf, (req, res, next) => {
    try {
      const board = cfg.isBoard(req.body.board) ? req.body.board : "notice";
      const title = (req.body.title || "").trim();
      const content = req.body.content || "";
      const author = (req.body.author || "관리자").trim() || "관리자";
      const pinned = req.body.pinned ? 1 : 0;
      if (!title) {
        cleanupFiles(req.files);
        const err = new Error("제목 필요");
        err.status = 400;
        err.publicMessage = "제목을 입력해 주세요.";
        return next(err);
      }
      const now = new Date().toISOString();
      const pinnedAt = pinned ? now : ""; // 공지 지정 시각 — 10일 후 자동 해제 기준
      const info = db
        .prepare(
          `INSERT INTO posts (board, title, content, author, pinned, pinned_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(board, title, content, author, pinned, pinnedAt, now, now);
      const postId = info.lastInsertRowid;
      insertAttachments(postId, req.files);
      processPostI18n(postId); // 백그라운드: 한글 교정 + 영문 번역(_en)
      res.redirect(`/board/${board}/${postId}`);
    } catch (e) {
      cleanupFiles(req.files);
      next(e);
    }
  });

  // ---------- 도시공동체본부 활동(news): 육하원칙 자동 체계화 작성 ----------
  // 관리자가 '개요(러프 메모) + 사진'만 입력하면 Gemini 가 육하원칙(누가·언제·어디서·무엇을·
  // 어떻게·왜)에 맞춘 보도형 활동 소식으로 구조화해 posts(board='news')에 등록한다.
  // Gemini 키 없음/호출 실패 시 개요 원문을 본문으로 저장(관리자 입력 유실 방지).
  router.get("/news/new", requireAdmin, (req, res) => {
    res.render("admin-news-form", {
      ...res.locals,
      title: "활동 자동작성",
      form: { title: "", overview: "", date: "", place: "", host: "", pinned: 0 },
      error: null,
      geminiOn: !!process.env.GEMINI_API_KEY,
    });
  });

  router.post("/news/new", requireAdmin, handleUpload("files"), verifyCsrf, async (req, res, next) => {
    const form = {
      title: (req.body.title || "").trim(),
      overview: (req.body.overview || "").trim(),
      date: (req.body.date || "").trim(),
      place: (req.body.place || "").trim(),
      host: (req.body.host || "").trim(),
      pinned: req.body.pinned ? 1 : 0,
    };
    const back = (error, status = 400) => {
      cleanupFiles(req.files);
      return res.status(status).render("admin-news-form", {
        ...res.locals, title: "활동 자동작성", form, error, geminiOn: !!process.env.GEMINI_API_KEY,
      });
    };
    if (!form.overview && !form.title) return back("활동 개요를 입력해 주세요.");
    try {
      // 1) Gemini 육하원칙 체계화 (실패/키없음 → 개요 원문 폴백)
      let structured = null;
      try {
        structured = await translate.structureActivity({
          overview: form.overview, date: form.date, place: form.place, host: form.host, title: form.title,
        });
      } catch (e) { console.error("[news] 체계화 오류:", e.message); }
      // 제목: 관리자가 '제목 초안'을 직접 입력했으면 그 값을 '그대로' 사용한다
      // (AI 자동생성 제목으로 덮어쓰지 않음). 비워둔 경우에만 AI 생성 제목 →
      // 개요 첫 줄 순으로 폴백한다.
      const finalTitle =
        form.title ||
        (structured && structured.title) ||
        (form.overview.split(/\n/)[0] || "").slice(0, 60).trim() ||
        "도시공동체본부 활동";
      const finalBody = (structured && structured.body) || form.overview;
      const now = new Date().toISOString();
      const pinnedAt = form.pinned ? now : "";
      const info = db.prepare(
        `INSERT INTO posts (board, title, content, author, pinned, pinned_at, created_at, updated_at)
         VALUES ('news', ?, ?, '관리자', ?, ?, ?, ?)`
      ).run(finalTitle, finalBody, form.pinned, pinnedAt, now, now);
      const postId = info.lastInsertRowid;
      insertAttachments(postId, req.files);
      // 관리자가 제목을 직접 입력했으면 제목은 교정 없이 '그대로' 유지(영문 번역은 수행)
      processPostI18n(postId, { skipTitleProofread: !!form.title }); // 백그라운드
      res.redirect(`/board/news/${postId}`);
    } catch (e) {
      cleanupFiles(req.files);
      next(e);
    }
  });

  // ---------- 수정 ----------
  router.get("/edit/:id", requireAdmin, (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    const post = db.prepare("SELECT * FROM posts WHERE id = ?").get(id);
    if (!post) return next();
    const attachments = db
      .prepare("SELECT * FROM attachments WHERE post_id = ? ORDER BY sort, id")
      .all(id);
    res.render("admin-form", {
      ...res.locals,
      title: "글 수정",
      mode: "edit",
      board: post.board,
      post,
      attachments,
    });
  });

  router.post("/edit/:id", requireAdmin, handleUpload("files"), verifyCsrf, (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const post = db.prepare("SELECT * FROM posts WHERE id = ?").get(id);
      if (!post) {
        cleanupFiles(req.files);
        return next();
      }
      const board = cfg.isBoard(req.body.board) ? req.body.board : post.board;
      const title = (req.body.title || "").trim();
      const content = req.body.content || "";
      const author = (req.body.author || "관리자").trim() || "관리자";
      const pinned = req.body.pinned ? 1 : 0;
      if (!title) {
        cleanupFiles(req.files);
        const err = new Error("제목 필요");
        err.status = 400;
        err.publicMessage = "제목을 입력해 주세요.";
        return next(err);
      }
      const now = new Date().toISOString();
      // 공지 지정 시각: 새로 공지로 체크하면 now(10일 재시작), 이미 공지면 기존 시각 유지
      // (본문만 고치는 수정으로 10일이 늘어나지 않도록), 공지 해제 시 비움.
      const pinnedAt = pinned ? ((post.pinned === 1 && post.pinned_at) ? post.pinned_at : now) : "";
      db.prepare(
        `UPDATE posts SET board = ?, title = ?, content = ?, author = ?, pinned = ?, pinned_at = ?, updated_at = ? WHERE id = ?`
      ).run(board, title, content, author, pinned, pinnedAt, now, id);

      // 삭제 요청된 기존 첨부 제거
      let removeIds = req.body.remove_attachment;
      if (removeIds) {
        if (!Array.isArray(removeIds)) removeIds = [removeIds];
        for (const rid of removeIds) {
          const a = db.prepare("SELECT * FROM attachments WHERE id = ? AND post_id = ?").get(parseInt(rid, 10), id);
          if (a) {
            safeUnlink(a.filename);
            db.prepare("DELETE FROM attachments WHERE id = ?").run(a.id);
          }
        }
      }
      insertAttachments(id, req.files);
      processPostI18n(id); // 백그라운드: 한글 교정 + 영문 재번역(_en)
      res.redirect(`/board/${board}/${id}`);
    } catch (e) {
      cleanupFiles(req.files);
      next(e);
    }
  });

  // ---------- 삭제 ----------
  router.post("/delete/:id", requireAdmin, verifyCsrf, (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    const post = db.prepare("SELECT * FROM posts WHERE id = ?").get(id);
    if (!post) return next();
    const atts = db.prepare("SELECT filename FROM attachments WHERE post_id = ?").all(id);
    db.prepare("DELETE FROM posts WHERE id = ?").run(id); // CASCADE로 attachments 행 삭제
    for (const a of atts) safeUnlink(a.filename);
    // 관리자 대시보드에서 삭제하면 관리자 페이지로, 공개 게시글 뷰에서 삭제하면 공개 목록으로
    if (req.body.from === "admin") return res.redirect("/admin?board=" + encodeURIComponent(post.board));
    res.redirect(`/board/${post.board}`);
  });

  // ---------- 두잉 기고문(칼럼) 관리 ----------
  function coverUpload(req, res, next) {
    upload.single("cover_file")(req, res, (err) => {
      if (err) { req.uploadError = err.publicMessage || "이미지 업로드 중 오류가 발생했습니다."; }
      else if (req.file && !/^image\//.test(req.file.mimetype || "")) {
        safeUnlink(req.file.filename); req.file = null; req.uploadError = "대표 이미지는 이미지 파일만 업로드할 수 있습니다.";
      }
      next();
    });
  }
  // 본문 HTML에서 목차(h2) 추출 + 읽기 시간 계산
  function buildColToc(body) {
    const out = [];
    const re = /<h2[^>]*id="([^"]+)"[^>]*>[\s\S]*?<span class="col-h2-num">([^<]*)<\/span><span class="col-h2-txt">([\s\S]*?)<\/span>/g;
    let m;
    while ((m = re.exec(body))) {
      const label = m[3].replace(/<[^>]+>/g, "").trim();
      if (m[2].trim()) out.push({ id: m[1], num: m[2].trim(), label });
    }
    return out;
  }
  function colReadMin(body) {
    const plain = String(body || "").replace(/<[^>]+>/g, "").replace(/\s+/g, "");
    return Math.max(3, Math.round(plain.length / 650));
  }
  function escHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  // 본문 정규화: WYSIWYG/소스 어느 쪽으로 들어오든 섹션 제목(h2)을 표준형으로 통일.
  //   번호 섹션:   <h2 id="sec-K" class="col-h2"><span class="col-h2-num">N</span><span class="col-h2-txt">제목</span></h2>
  //   무번호 섹션: <h2 id="sec-K" class="col-h2 col-h2--plain"><span class="col-h2-txt">제목</span></h2>  (예: 출처 — 목차·번호 제외)
  // → 편집기에서 '섹션 제목(H2)'만 지정하면 번호·id·목차·읽기시간이 자동 생성/재정렬된다(멱등).
  //   무번호로 두려면 h2 class에 col-h2--plain(또는 data-nonum)을 넣거나, 기존 빈 번호칸을 유지하면 된다.
  function normalizeColBody(body) {
    let hIdx = 0, num = 0;
    return String(body || "").replace(/<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi, (full, attrs, inner) => {
      const txt = inner.match(/<span[^>]*class="[^"]*col-h2-txt[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      let label = txt ? txt[1] : inner.replace(/<span[^>]*class="[^"]*col-h2-num[^"]*"[^>]*>[\s\S]*?<\/span>/i, "");
      label = label.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (!label) return full; // 빈 제목은 그대로 둔다
      hIdx += 1;
      const id = "sec-" + hIdx;
      const emptyNum = /<span[^>]*class="[^"]*col-h2-num[^"]*"[^>]*>\s*<\/span>/i.test(inner);
      const plain = /col-h2--plain/i.test(attrs) || /data-nonum/i.test(attrs) || emptyNum;
      if (plain) {
        return '<h2 id="' + id + '" class="col-h2 col-h2--plain"><span class="col-h2-txt">' + escHtml(label) + "</span></h2>";
      }
      num += 1;
      return '<h2 id="' + id + '" class="col-h2"><span class="col-h2-num">' + num +
        '</span><span class="col-h2-txt">' + escHtml(label) + "</span></h2>";
    });
  }
  function colBodyFromForm(req) {
    const tags = String(req.body.tags || "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    return {
      slug: (req.body.slug || "").trim().toLowerCase().replace(/[^a-z0-9\-]/g, ""),
      category: (req.body.category || "정책 논고").trim(),
      eyebrow: (req.body.eyebrow || "두잉 기고문 · DIF COLUMN").trim(),
      title: (req.body.title || "").trim(),
      subtitle: (req.body.subtitle || "").trim(),
      purpose: (req.body.purpose || "").trim(),
      author: (req.body.author || "").trim(),
      author_title: (req.body.author_title || "").trim(),
      dateline: (req.body.dateline || "").trim(),
      lede: (req.body.lede || "").trim(),
      tags, body: req.body.body || "",
      pinned: req.body.pinned ? 1 : 0,
      published: req.body.published ? 1 : 0,
    };
  }

  router.get("/columns", requireAdmin, (req, res) => {
    const rows = db.prepare("SELECT id, slug, title, author, dateline, published, pinned, views, created_at FROM columns ORDER BY pinned DESC, id DESC").all();
    res.render("admin-columns", { ...res.locals, title: "기고문 관리", columns: rows, msg: req.query.msg || null });
  });
  router.get("/columns/new", requireAdmin, (req, res) => {
    res.render("admin-column-form", { ...res.locals, title: "기고문 작성", mode: "new", c: { category: "정책 논고", eyebrow: "두잉 기고문 · DIF COLUMN", published: 1, pinned: 0, tags: [] }, error: null });
  });
  router.get("/columns/:id/edit", requireAdmin, (req, res, next) => {
    const c = db.prepare("SELECT * FROM columns WHERE id = ?").get(parseInt(req.params.id, 10));
    if (!c) return next();
    try { c.tags = JSON.parse(c.tags || "[]"); } catch (e) { c.tags = []; }
    res.render("admin-column-form", { ...res.locals, title: "기고문 수정", mode: "edit", c, error: null });
  });
  router.post("/columns", requireAdmin, coverUpload, verifyCsrf, (req, res) => {
    const f = colBodyFromForm(req);
    f.body = normalizeColBody(f.body);
    const back = (error) => res.status(400).render("admin-column-form", { ...res.locals, title: "기고문 작성", mode: "new", c: { ...f, tags: f.tags }, error });
    if (req.uploadError) return back(req.uploadError);
    if (!f.title) return back("제목을 입력해 주세요.");
    const cover = req.file ? "/uploads/" + req.file.filename : (req.body.cover || "").trim();
    if (f.slug && db.prepare("SELECT id FROM columns WHERE slug = ?").get(f.slug)) return back("이미 사용 중인 slug입니다. 다른 값을 입력해 주세요.");
    const created = f.dateline ? new Date(f.dateline + "T09:00:00+09:00").toISOString() : new Date().toISOString();
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO columns (slug, category, eyebrow, title, subtitle, purpose, author, author_title, dateline, cover, lede, tags, toc, body, read_min, pinned, published, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(f.slug, f.category, f.eyebrow, f.title, f.subtitle, f.purpose, f.author, f.author_title, f.dateline, cover, f.lede,
      JSON.stringify(f.tags), JSON.stringify(buildColToc(f.body)), f.body, colReadMin(f.body), f.pinned, f.published, created, now);
    res.redirect("/admin/columns?msg=" + encodeURIComponent("기고문이 등록되었습니다."));
  });
  // 본문 에디터(TinyMCE) 인라인 이미지 업로드 — JSON({location}) 응답. (반드시 "/columns/:id" 보다 먼저 등록)
  const IMG_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);
  function uploadImageSingle(req, res, next) {
    upload.single("file")(req, res, (err) => {
      if (err) {
        const msg = err.code === "LIMIT_FILE_SIZE" ? "이미지는 최대 12MB까지 가능합니다." : (err.publicMessage || "이미지 업로드 중 오류가 발생했습니다.");
        return res.status(400).json({ error: msg });
      }
      next();
    });
  }
  router.post("/columns/upload-image", requireAdmin, uploadImageSingle, (req, res) => {
    // 멀티파트 바디의 _csrf 검증(에디터에는 JSON으로 응답)
    if (!req.body || req.body._csrf !== (req.session && req.session.csrf)) {
      if (req.file) safeUnlink(req.file.filename);
      return res.status(403).json({ error: "보안 토큰이 일치하지 않습니다. 새로고침 후 다시 시도해 주세요." });
    }
    if (!req.file) return res.status(400).json({ error: "이미지 파일이 없습니다." });
    const ext = path.extname(req.file.filename).toLowerCase();
    if (!IMG_EXT.has(ext) || !/^image\//.test(req.file.mimetype || "")) {
      safeUnlink(req.file.filename);
      return res.status(400).json({ error: "이미지 파일만 업로드할 수 있습니다." });
    }
    res.json({ location: "/uploads/" + req.file.filename });
  });
  router.post("/columns/:id", requireAdmin, coverUpload, verifyCsrf, (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    const cur = db.prepare("SELECT * FROM columns WHERE id = ?").get(id);
    if (!cur) { if (req.file) safeUnlink(req.file.filename); return next(); }
    const f = colBodyFromForm(req);
    f.body = normalizeColBody(f.body);
    const back = (error) => res.status(400).render("admin-column-form", { ...res.locals, title: "기고문 수정", mode: "edit", c: { ...cur, ...f }, error });
    if (req.uploadError) return back(req.uploadError);
    if (!f.title) return back("제목을 입력해 주세요.");
    if (f.slug && db.prepare("SELECT id FROM columns WHERE slug = ? AND id <> ?").get(f.slug, id)) return back("이미 사용 중인 slug입니다.");
    let cover = cur.cover;
    if (req.file) { if (/^\/uploads\//.test(cur.cover)) safeUnlink(cur.cover); cover = "/uploads/" + req.file.filename; }
    else if (typeof req.body.cover === "string" && req.body.cover.trim()) cover = req.body.cover.trim();
    const created = f.dateline ? new Date(f.dateline + "T09:00:00+09:00").toISOString() : cur.created_at;
    db.prepare(
      "UPDATE columns SET slug = ?, category = ?, eyebrow = ?, title = ?, subtitle = ?, purpose = ?, author = ?, author_title = ?, dateline = ?, cover = ?, lede = ?, tags = ?, toc = ?, body = ?, read_min = ?, pinned = ?, published = ?, created_at = ?, updated_at = ? WHERE id = ?"
    ).run(f.slug, f.category, f.eyebrow, f.title, f.subtitle, f.purpose, f.author, f.author_title, f.dateline, cover, f.lede,
      JSON.stringify(f.tags), JSON.stringify(buildColToc(f.body)), f.body, colReadMin(f.body), f.pinned, f.published, created, new Date().toISOString(), id);
    res.redirect("/admin/columns?msg=" + encodeURIComponent("기고문이 수정되었습니다."));
  });
  router.post("/columns/:id/delete", requireAdmin, verifyCsrf, (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    const c = db.prepare("SELECT cover FROM columns WHERE id = ?").get(id);
    if (!c) return next();
    if (/^\/uploads\//.test(c.cover || "")) safeUnlink(c.cover);
    db.prepare("DELETE FROM columns WHERE id = ?").run(id);
    res.redirect("/admin/columns?msg=" + encodeURIComponent("기고문이 삭제되었습니다."));
  });

  // ---------- 비밀번호 변경 ----------
  router.get("/password", requireAdmin, (req, res) => {
    res.render("admin-password", { ...res.locals, title: "비밀번호 변경", error: null, done: false });
  });

  router.post("/password", requireAdmin, verifyCsrf, (req, res) => {
    const { current, next: newpw, confirm } = req.body;
    const admin = db.prepare("SELECT * FROM admins WHERE id = ?").get(req.session.admin.id);
    const render = (opts) =>
      res.render("admin-password", { ...res.locals, title: "비밀번호 변경", done: false, error: null, ...opts });
    if (!admin || !bcrypt.compareSync(current || "", admin.password_hash)) {
      return render({ error: "현재 비밀번호가 올바르지 않습니다." });
    }
    if (!newpw || newpw.length < 8) {
      return render({ error: "새 비밀번호는 8자 이상이어야 합니다." });
    }
    if (newpw !== confirm) {
      return render({ error: "새 비밀번호 확인이 일치하지 않습니다." });
    }
    const hash = bcrypt.hashSync(newpw, 10);
    db.prepare("UPDATE admins SET password_hash = ? WHERE id = ?").run(hash, admin.id);
    res.render("admin-password", { ...res.locals, title: "비밀번호 변경", error: null, done: true });
  });

  // ---------- 챗봇 지식베이스(RAG) 관리 ----------
  router.get("/kb", requireAdmin, (req, res) => {
    const st = kb.stats();
    const samples = kb.getChunks().slice(0, 40).map((c) => ({ title: c.title, source: c.source, url: c.url, len: c.text.length }));
    res.render("admin-kb", {
      ...res.locals, title: "챗봇 지식베이스(RAG)",
      stats: st, samples, geminiOn: !!process.env.GEMINI_API_KEY,
      msg: req.query.msg || "", err: req.query.err || "",
    });
  });
  router.post("/kb/rebuild", requireAdmin, verifyCsrf, (req, res) => {
    try { kb.rebuild(); res.redirect("/admin/kb?msg=" + encodeURIComponent("지식베이스를 다시 색인했습니다.")); }
    catch (e) { res.redirect("/admin/kb?err=" + encodeURIComponent("재색인 실패: " + e.message)); }
  });

  // ---------- 카카오톡 자동발송(지구촌소식브리프 '나에게 보내기') ----------
  const kakaoRedirectUri = (req) => oauth.baseUrl(req) + "/admin/kakao-memo/callback";

  router.get("/kakao-memo", requireAdmin, (req, res) => {
    const globalnews = require("../globalnews");
    const latest = globalnews.latestGlobalPost();
    let preview = "", previewPostId = 0;
    if (latest) {
      try { preview = globalnews.buildKakaoShortFromPost(latest); previewPostId = latest.id; } catch (e) {}
    }
    let ftPreview = "";
    if (latest) { try { ftPreview = globalnews.buildKakaoMessageFromPost(latest).slice(0, 1000); } catch (e) {} }
    res.render("admin-kakao", {
      ...res.locals,
      title: "카카오톡 자동발송",
      k: kakaoMemo.status(),
      ft: solapi.status(),
      ftRecipients: globalnews.memberPhones().length,
      ftPreview,
      redirectUri: kakaoRedirectUri(req),
      preview,
      previewPostId,
      msg: req.query.msg || "",
      err: req.query.err || "",
    });
  });

  // 1회 동의 시작 → 카카오 인가 페이지로
  router.get("/kakao-memo/connect", requireAdmin, (req, res) => {
    if (!kakaoMemo.isConfigured()) {
      return res.redirect("/admin/kakao-memo?err=" + encodeURIComponent(".env 에 KAKAO_REST_API_KEY 가 없습니다."));
    }
    const state = oauth.signState({ p: "kakao-memo" });
    res.redirect(kakaoMemo.authorizeUrl(kakaoRedirectUri(req), state));
  });

  // 동의 콜백 → refresh_token 저장
  router.get("/kakao-memo/callback", requireAdmin, async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.redirect("/admin/kakao-memo?err=" + encodeURIComponent("동의가 취소되었습니다."));
    if (!code || !oauth.verifyState(state, "kakao-memo")) {
      return res.redirect("/admin/kakao-memo?err=" + encodeURIComponent("인가 검증에 실패했습니다. 다시 시도하세요."));
    }
    try {
      await kakaoMemo.connect(code, kakaoRedirectUri(req));
      res.redirect("/admin/kakao-memo?msg=" + encodeURIComponent("카카오 연결이 완료되었습니다. 매일 오전 8시(KST)에 자동 발송됩니다."));
    } catch (e) {
      res.redirect("/admin/kakao-memo?err=" + encodeURIComponent(e.message));
    }
  });

  // 테스트 발송 — 최신 지구촌소식브리프 글의 실제 발송 메시지로 전송(없으면 안내 문구)
  router.post("/kakao-memo/test", requireAdmin, verifyCsrf, async (req, res) => {
    try {
      const globalnews = require("../globalnews");
      const base = (process.env.BASE_URL || oauth.baseUrl(req)).replace(/\/+$/, "");
      const latest = globalnews.latestGlobalPost();
      let text, link;
      if (latest) {
        text = "[테스트] " + globalnews.buildKakaoShortFromPost(latest);
        link = base + "/board/global/" + latest.id;
      } else {
        text = "[테스트] 도시공동체 지구촌소식 브리프\n카카오톡 자동발송 연동이 정상 작동합니다.";
        link = base + "/board/global";
      }
      const n = await kakaoMemo.sendToMe(text, link);
      res.redirect("/admin/kakao-memo?msg=" + encodeURIComponent(`테스트 발송 완료(${n}통). 카카오톡을 확인하세요.`));
    } catch (e) {
      res.redirect("/admin/kakao-memo?err=" + encodeURIComponent("테스트 발송 실패: " + e.message));
    }
  });

  // 자동발송 ON/OFF
  router.post("/kakao-memo/autosend", requireAdmin, verifyCsrf, (req, res) => {
    kakaoMemo.setAutoSend(req.body.autosend === "1");
    res.redirect("/admin/kakao-memo?msg=" + encodeURIComponent("설정을 저장했습니다."));
  });

  // 연결 해제
  router.post("/kakao-memo/disconnect", requireAdmin, verifyCsrf, (req, res) => {
    kakaoMemo.disconnect();
    res.redirect("/admin/kakao-memo?msg=" + encodeURIComponent("카카오 연결을 해제했습니다."));
  });

  // ---------- 친구톡(솔라피): 회원 대상 1000자 자동발송 ----------
  // ON/OFF
  router.post("/kakao-memo/friendtalk/toggle", requireAdmin, verifyCsrf, (req, res) => {
    if (!solapi.isConfigured()) {
      return res.redirect("/admin/kakao-memo?err=" + encodeURIComponent("솔라피 미설정(.env 에 SOLAPI_API_KEY/SECRET/PFID 필요)"));
    }
    solapi.setOn(req.body.on === "1");
    res.redirect("/admin/kakao-memo?msg=" + encodeURIComponent(req.body.on === "1" ? "친구톡 자동발송을 켰습니다. 매일 오전 8시(KST)에 회원들에게 발송됩니다." : "친구톡 자동발송을 껐습니다."));
  });

  // 테스트 발송 — 관리자 본인 번호로 최신 브리프 전송
  router.post("/kakao-memo/friendtalk/test", requireAdmin, verifyCsrf, async (req, res) => {
    try {
      const to = String(req.body.phone || "").replace(/[^0-9]/g, "");
      if (to.length < 9) throw new Error("테스트 받을 휴대폰 번호를 입력하세요.");
      const globalnews = require("../globalnews");
      const base = (process.env.BASE_URL || oauth.baseUrl(req)).replace(/\/+$/, "");
      const latest = globalnews.latestGlobalPost();
      const text = latest
        ? globalnews.buildKakaoMessageFromPost(latest).slice(0, 1000)
        : "[테스트] 도시공동체 지구촌소식 브리프 — 친구톡 연동이 정상 작동합니다.";
      const link = base + "/board/global" + (latest ? "/" + latest.id : "");
      const r = await solapi.sendFriendtalk([to], text, link);
      res.redirect("/admin/kakao-memo?msg=" + encodeURIComponent(`친구톡 테스트 발송 요청 완료(${r.count}명). 카카오톡을 확인하세요.`));
    } catch (e) {
      res.redirect("/admin/kakao-memo?err=" + encodeURIComponent("친구톡 테스트 실패: " + e.message));
    }
  });

  // ---------- 교육일정(캘린더) 관리 ----------
  router.get("/calendar", requireAdmin, (req, res) => {
    const events = db.prepare("SELECT * FROM edu_events ORDER BY event_date DESC, id DESC LIMIT 200").all();
    res.render("admin-calendar", { ...res.locals, title: "교육일정 관리", events, error: null });
  });
  router.post("/calendar", requireAdmin, verifyCsrf, (req, res, next) => {
    const title = (req.body.title || "").trim();
    const date = (req.body.event_date || "").trim();
    const category = (req.body.category || "기타").trim() || "기타";
    const memo = (req.body.memo || "").trim();
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const events = db.prepare("SELECT * FROM edu_events ORDER BY event_date DESC, id DESC LIMIT 200").all();
      return res.status(400).render("admin-calendar", { ...res.locals, title: "교육일정 관리", events, error: "제목과 날짜(YYYY-MM-DD)를 정확히 입력해 주세요." });
    }
    db.prepare("INSERT INTO edu_events (title, event_date, category, memo, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(title, date, category, memo, new Date().toISOString());
    res.redirect("/admin/calendar");
  });
  router.post("/calendar/delete/:id", requireAdmin, verifyCsrf, (req, res) => {
    db.prepare("DELETE FROM edu_events WHERE id = ?").run(parseInt(req.params.id, 10));
    res.redirect("/admin/calendar");
  });

  // ---------- 교육신청 내역 ----------
  router.get("/applications", requireAdmin, (req, res) => {
    const apps = db.prepare("SELECT * FROM edu_applications ORDER BY id DESC LIMIT 300").all();
    const counts = {
      all: apps.length,
      신규: apps.filter((a) => a.status === "신규" || !a.status).length,
      답변완료: apps.filter((a) => a.status === "답변완료").length,
      거절: apps.filter((a) => a.status === "거절").length,
    };
    const flash = req.session.appFlash || null;
    if (flash) delete req.session.appFlash; // 1회용
    res.render("admin-applications", { ...res.locals, title: "교육신청 내역", apps, counts, flash });
  });

  // 교육신청: 답변 저장 + 신청자 이메일 자동 발송(회원 메일 체계 재사용)
  router.post("/applications/:id/reply", requireAdmin, verifyCsrf, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const app = db.prepare("SELECT * FROM edu_applications WHERE id = ?").get(id);
      if (!app) { req.session.appFlash = { error: "대상 신청을 찾을 수 없습니다." }; return res.redirect("/admin/applications"); }
      const reply = (req.body.reply || "").trim();
      if (!reply) { req.session.appFlash = { error: "답변 내용을 입력해 주세요." }; return res.redirect("/admin/applications"); }
      const now = new Date().toISOString();
      let mailed = false, reason = "no-smtp";
      if (mailer.hasSmtp()) {
        const tpl = require("../mail-templates").eduReplyMail(app, reply);
        try { const r = await mailer.sendMail(app.email, tpl.subject, tpl.text, tpl.html); mailed = !!(r && r.sent); reason = mailed ? "" : ((r && r.reason) || "fail"); }
        catch (e) { reason = e.message; }
      }
      db.prepare("UPDATE edu_applications SET reply = ?, replied_at = ?, status = '답변완료' WHERE id = ?").run(reply, now, id);
      req.session.appFlash = mailed
        ? { ok: `${app.email} 님에게 답변 메일을 발송했습니다.` }
        : { error: `답변은 저장했으나 이메일 발송에 실패했습니다(${reason}). SMTP 설정을 확인하거나 직접 안내해 주세요.` };
      res.redirect("/admin/applications");
    } catch (e) { next(e); }
  });

  // 교육신청: 거절(스팸/부적절) — 선택 시 신청자에게 거절 안내 메일 발송
  router.post("/applications/:id/reject", requireAdmin, verifyCsrf, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const app = db.prepare("SELECT * FROM edu_applications WHERE id = ?").get(id);
      if (!app) { req.session.appFlash = { error: "대상 신청을 찾을 수 없습니다." }; return res.redirect("/admin/applications"); }
      const reason = (req.body.reason || "").trim() || "광고성·부적절한 신청 내용";
      const notify = !!req.body.notify;
      const now = new Date().toISOString();
      let mailed = false;
      if (notify && mailer.hasSmtp()) {
        const tpl = require("../mail-templates").eduRejectMail(app, reason);
        try { const r = await mailer.sendMail(app.email, tpl.subject, tpl.text, tpl.html); mailed = !!(r && r.sent); } catch (e) {}
      }
      db.prepare("UPDATE edu_applications SET status = '거절', reject_reason = ?, replied_at = ? WHERE id = ?").run(reason, now, id);
      req.session.appFlash = { ok: `신청을 거절 처리했습니다${notify ? (mailed ? " · 안내 메일 발송 완료" : " · 메일 발송 실패") : ""}.` };
      res.redirect("/admin/applications");
    } catch (e) { next(e); }
  });

  // 교육신청: 삭제
  router.post("/applications/:id/delete", requireAdmin, verifyCsrf, (req, res) => {
    db.prepare("DELETE FROM edu_applications WHERE id = ?").run(parseInt(req.params.id, 10));
    req.session.appFlash = { ok: "신청 내역을 삭제했습니다." };
    res.redirect("/admin/applications");
  });

  // ---------- 문의 관리 ----------
  const CONTACT_STATUS = ["신규", "확인", "완료"];
  router.get("/contacts", requireAdmin, (req, res) => {
    const filter = CONTACT_STATUS.includes(req.query.status) ? req.query.status : "all";
    const contacts = filter === "all"
      ? db.prepare("SELECT * FROM contacts ORDER BY id DESC LIMIT 500").all()
      : db.prepare("SELECT * FROM contacts WHERE status = ? ORDER BY id DESC LIMIT 500").all(filter);
    const counts = {
      all: db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n,
      신규: db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE status = '신규'").get().n,
      확인: db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE status = '확인'").get().n,
      완료: db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE status = '완료'").get().n,
    };
    const pinFlash = req.session.contactPinFlash || null;
    if (pinFlash) delete req.session.contactPinFlash; // 1회용(새로고침 시 사라짐)
    res.render("admin-contacts", { ...res.locals, title: "문의 관리", contacts, filter, counts, statuses: CONTACT_STATUS, pinFlash });
  });
  router.post("/contacts/:id/status", requireAdmin, verifyCsrf, (req, res) => {
    const status = CONTACT_STATUS.includes(req.body.status) ? req.body.status : "신규";
    db.prepare("UPDATE contacts SET status = ? WHERE id = ?").run(status, parseInt(req.params.id, 10));
    res.redirect("/admin/contacts" + (CONTACT_STATUS.includes(req.body.back) ? "?status=" + encodeURIComponent(req.body.back) : ""));
  });
  router.post("/contacts/:id/delete", requireAdmin, verifyCsrf, (req, res) => {
    db.prepare("DELETE FROM contacts WHERE id = ?").run(parseInt(req.params.id, 10));
    res.redirect("/admin/contacts");
  });
  // 답변 작성 — 저장 시 상태를 '완료'로 (빈 답변이면 답변 삭제)
  router.post("/contacts/:id/reply", requireAdmin, verifyCsrf, (req, res) => {
    const reply = (req.body.reply || "").trim().slice(0, 5000);
    const id = parseInt(req.params.id, 10);
    if (reply) {
      db.prepare("UPDATE contacts SET reply = ?, replied_at = ?, status = '완료' WHERE id = ?")
        .run(reply, new Date().toISOString(), id);
    } else {
      db.prepare("UPDATE contacts SET reply = '', replied_at = '' WHERE id = ?").run(id);
    }
    res.redirect("/admin/contacts" + (CONTACT_STATUS.includes(req.body.back) ? "?status=" + encodeURIComponent(req.body.back) : ""));
  });
  // PIN 재설정 — 새 4자리 PIN을 발급해 해시로 저장 + 문의자에게 이메일 발송.
  // 관리자에게는 새 PIN을 1회용 플래시로 보여줘(전화 안내 등) 원본 PIN을 확인할 수 있게 한다.
  router.post("/contacts/:id/pin-reset", requireAdmin, verifyCsrf, async (req, res) => {
    const backUrl = "/admin/contacts" + (CONTACT_STATUS.includes(req.body.back) ? "?status=" + encodeURIComponent(req.body.back) : "");
    const c = db.prepare("SELECT id, name, email, pw_hash, member_id FROM contacts WHERE id = ?").get(parseInt(req.params.id, 10));
    if (!c) return res.redirect(backUrl);
    if (c.member_id || !c.email || !c.pw_hash) {
      req.session.contactPinFlash = { error: "이 문의는 PIN이 없습니다(회원 문의는 회원 로그인으로 확인합니다)." };
      return res.redirect(backUrl);
    }
    const email = c.email.toLowerCase();
    const pin = String(crypto.randomInt(1000, 10000)); // 1000~9999 (항상 4자리)
    const hash = bcrypt.hashSync(pin, 10);
    db.prepare("UPDATE contacts SET pw_hash = ? WHERE email = ? AND pw_hash <> ''").run(hash, email);
    let mailed = false;
    if (mailer.hasSmtp()) {
      const tpl = mailTpl.contactPinMail(pin, c.name);
      try { const r = await mailer.sendMail(c.email, tpl.subject, tpl.text, tpl.html); mailed = !!(r && r.sent); }
      catch (e) { console.error("[admin] 문의 PIN 재설정 메일 실패:", e.message); }
    }
    req.session.contactPinFlash = { email: c.email, name: c.name, pin, mailed };
    return res.redirect(backUrl);
  });

  // ---------- 회원 관리 ----------
  const MEMBER_TYPES = ["개인회원", "기업회원", "단체회원"];
  const mailTpl = require("../mail-templates");

  // 정회원 전환 환영 메일 발송
  async function sendWelcomeMail(m, paidAt) {
    if (!m || !m.email) return { sent: false, reason: "no-email" };
    const { subject, text, html } = mailTpl.welcomeMemberMail(m, paidAt);
    return mailer.sendMail(m.email, subject, text, html);
  }
  const MEMBER_LIST_COLS =
    "id, member_type, name, org_name, position, interest, grade, fee_paid, fee_paid_at, is_exec, created_at";
  // 목록으로 안전하게 돌아갈 back 경로만 허용
  const safeBack = (v) =>
    (typeof v === "string" && /^\/admin\/members(\/\d+|\?|$)/.test(v)) ? v : "/admin/members";

  router.get("/members", requireAdmin, (req, res) => {
    const q = (req.query.q || "").trim();
    const type = MEMBER_TYPES.includes(req.query.type) ? req.query.type : "";
    const where = [], params = [];
    if (q) {
      where.push("(name LIKE ? OR email LIKE ? OR org_name LIKE ?)");
      const like = "%" + q + "%"; params.push(like, like, like);
    }
    if (type) { where.push("member_type = ?"); params.push(type); }
    const sql = "SELECT " + MEMBER_LIST_COLS + " FROM members" +
      (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC LIMIT 2000";
    const rows = db.prepare(sql).all(...params);
    // 회비 납부(정회원) / 미납(준회원)으로 분리
    const full = rows.filter((m) => m.grade === "정회원");
    const assoc = rows.filter((m) => m.grade !== "정회원");

    const byType = {}; // 탭 배지용 전체 건수
    for (const t of MEMBER_TYPES) {
      byType[t] = db.prepare("SELECT COUNT(*) AS n FROM members WHERE member_type = ?").get(t).n;
    }
    const total = db.prepare("SELECT COUNT(*) AS n FROM members").get().n;
    res.render("admin-members", {
      ...res.locals, title: "회원 관리", full, assoc, q, type, byType, total,
    });
  });

  // 회원 개별 상세 페이지
  router.get("/members/:id", requireAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const m = db.prepare(
      "SELECT id, member_type, name, org_name, position, job, interest, email, phone, " +
      "biz_ceo, biz_sector, biz_website, biz_logo, biz_profile, biz_profile_name, " +
      "grade, fee_paid, fee_paid_at, confirmed_at, is_exec, created_at FROM members WHERE id = ?"
    ).get(id);
    if (!m) {
      return res.status(404).render("message", {
        ...res.locals, title: "회원 없음", heading: "회원을 찾을 수 없습니다",
        body: "삭제되었거나 존재하지 않는 회원입니다.", backUrl: "/admin/members",
      });
    }
    res.render("admin-member", { ...res.locals, title: m.name + " 회원", m });
  });

  // 준회원 → 정회원 승인 (회비 납부 확인 필수) — 완료 시 회원에게 환영 메일 발송
  router.post("/members/:id/approve", requireAdmin, verifyCsrf, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const feeConfirmed = req.body.fee_confirm === "1";
    const back = safeBack(req.body.back);
    if (!feeConfirmed) {
      return res.status(400).render("message", {
        ...res.locals, title: "승인 불가",
        heading: "회비 납부 확인이 필요합니다",
        body: "정회원 승인은 회비 납부 여부를 확인한 후에만 가능합니다. ‘회비 납부 확인’에 체크한 뒤 다시 승인해 주세요.",
        backUrl: back,
      });
    }
    const now = new Date().toISOString();
    const cur = db.prepare("SELECT name, email, member_type, grade, fee_paid_at FROM members WHERE id = ?").get(id);
    if (!cur) return res.redirect("/admin/members");
    const wasFull = cur.grade === "정회원";
    // 기존 납부일이 있으면 유지, 없으면 오늘로 기록
    const paidAt = cur.fee_paid_at ? cur.fee_paid_at : now;
    db.prepare("UPDATE members SET grade = '정회원', fee_paid = 1, fee_paid_at = ?, confirmed_at = ? WHERE id = ?")
      .run(paidAt, now, id);
    // 새로 정회원이 된 경우에만 환영 메일 발송 (발송 실패는 전환을 막지 않음)
    if (!wasFull) {
      try {
        const r = await sendWelcomeMail({ name: cur.name, email: cur.email, member_type: cur.member_type }, paidAt);
        if (!r.sent) console.warn("[mail] 정회원 환영 메일 미발송:", r.reason || "unknown");
      } catch (e) { console.error("[mail] 정회원 환영 메일 오류:", e.message); }
    }
    res.redirect(back);
  });

  // 정회원 → 준회원 전환 (회비 미납 등)
  router.post("/members/:id/revert", requireAdmin, verifyCsrf, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const back = safeBack(req.body.back);
    db.prepare("UPDATE members SET grade = '준회원', fee_paid = 0, fee_paid_at = '', confirmed_at = '' WHERE id = ?")
      .run(id);
    res.redirect(back);
  });

  // 임원 승인/해제 토글 — 임원 전용 업무관리 접근 권한
  router.post("/members/:id/exec", requireAdmin, verifyCsrf, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const back = safeBack(req.body.back);
    const cur = db.prepare("SELECT is_exec FROM members WHERE id = ?").get(id);
    if (cur) db.prepare("UPDATE members SET is_exec = ? WHERE id = ?").run(cur.is_exec ? 0 : 1, id);
    res.redirect(back);
  });

  // 회비 납부 여부 토글
  router.post("/members/:id/fee", requireAdmin, verifyCsrf, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const back = safeBack(req.body.back);
    const cur = db.prepare("SELECT fee_paid FROM members WHERE id = ?").get(id);
    if (cur) {
      const paid = cur.fee_paid ? 0 : 1;
      db.prepare("UPDATE members SET fee_paid = ?, fee_paid_at = ? WHERE id = ?")
        .run(paid, paid ? new Date().toISOString() : "", id);
    }
    res.redirect(back);
  });

  router.post("/members/:id/delete", requireAdmin, verifyCsrf, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const m = db.prepare("SELECT * FROM members WHERE id = ?").get(id);
    if (m) {
      // 1) SNS 연동 회원이면 앱-계정 연결 해제(동의 기록 초기화) → 재로그인 시 동의항목 다시 표시
      if (m.provider && m.provider_id) {
        try {
          const r = await require("../oauth").unlink(m.provider, m.provider_id);
          if (r.ok) console.log(`[oauth] 연결 해제 완료(${m.provider}): ${m.provider_id}`);
          else console.warn(`[oauth] 연결 해제 미수행(${m.provider}): ${r.reason || r.status || "?"}${m.provider === "kakao" && r.reason === "no-admin-key" ? " — .env 에 KAKAO_ADMIN_KEY 설정 필요" : ""}`);
        } catch (e) { console.error("[oauth] 연결 해제 오류:", e.message); }
      }
      // 2) 업로드 파일(기업 로고·소개자료) 정리
      safeUnlink(m.biz_logo);
      safeUnlink(m.biz_profile);
      // 3) 문의 연동 해제(고아 참조 제거)
      try { db.prepare("UPDATE contacts SET member_id = 0 WHERE member_id = ?").run(id); } catch (e) {}
      // 4) 회원 정보 완전 삭제
      db.prepare("DELETE FROM members WHERE id = ?").run(id);
    }
    res.redirect("/admin/members");
  });

  // ---------- 멤버십캘린더 일정 관리 ----------
  // 구글 Calendar API(서비스 계정)가 설정되면 구글 캘린더에 직접 CRUD(양방향),
  // 아니면 로컬 DB(cal_events)에 저장(단방향 + iCal 읽기).
  const gcalapi = require("../gcalapi");
  const timeOk = (t) => t === "" || /^\d{2}:\d{2}$/.test(t);
  const cal = {
    api: () => gcalapi.isConfigured(),
    list: async () => (gcalapi.isConfigured() ? await gcalapi.listForAdmin() : calevents.listForAdmin()),
    get: async (id) => (gcalapi.isConfigured() ? await gcalapi.get(id) : calevents.get(parseInt(id, 10))),
    add: async (p) => (gcalapi.isConfigured() ? await gcalapi.insert(p) : calevents.add(p)),
    update: async (id, p) => (gcalapi.isConfigured() ? await gcalapi.update(id, p) : calevents.update(parseInt(id, 10), p)),
    remove: async (id) => (gcalapi.isConfigured() ? await gcalapi.remove(id) : calevents.remove(parseInt(id, 10))),
  };
  const twoWay = () => gcalapi.isConfigured();

  router.get("/schedule", requireAdmin, async (req, res) => {
    let events = []; try { events = await cal.list(); } catch (e) { console.error("[schedule] 목록 실패:", e.message); }
    res.render("admin-schedule", { ...res.locals, title: "일정 관리", events, error: req.query.err || null, edit: null, msg: req.query.msg || "", twoWay: twoWay() });
  });
  router.get("/schedule/:id/edit", requireAdmin, async (req, res) => {
    let ev = null, events = [];
    try { ev = await cal.get(req.params.id); events = await cal.list(); } catch (e) {}
    if (!ev) return res.redirect("/admin/schedule");
    res.render("admin-schedule", { ...res.locals, title: "일정 관리", events, error: null, edit: ev, msg: "", twoWay: twoWay() });
  });
  router.post("/schedule", requireAdmin, verifyCsrf, async (req, res) => {
    const date = (req.body.event_date || "").trim();
    const title = (req.body.title || "").trim();
    const st = (req.body.start_time || "").trim();
    const et = (req.body.end_time || "").trim();
    const id = (req.body.id || "").trim();
    const render400 = async (msg) => {
      let events = []; try { events = await cal.list(); } catch (e) {}
      res.status(400).render("admin-schedule", { ...res.locals, title: "일정 관리", events, error: msg, edit: id ? { id, event_date: date, start_time: st, end_time: et, title, location: req.body.location, memo: req.body.memo } : null, msg: "", twoWay: twoWay() });
    };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !title) return render400("날짜(YYYY-MM-DD)와 제목을 정확히 입력해 주세요.");
    if (!timeOk(st) || !timeOk(et)) return render400("시간은 HH:MM 형식으로 입력하거나 비워두세요(종일).");
    const payload = { event_date: date, start_time: st, end_time: et, title, location: (req.body.location || "").trim(), memo: (req.body.memo || "").trim() };
    try {
      if (id) await cal.update(id, payload); else await cal.add(payload);
    } catch (e) {
      console.error("[schedule] 저장 실패:", e.message);
      return render400("저장 실패: " + e.message + (twoWay() ? " (구글 캘린더 권한/설정을 확인하세요)" : ""));
    }
    res.redirect("/admin/schedule?msg=" + encodeURIComponent(id ? "일정이 수정되었습니다." : "일정이 등록되었습니다."));
  });
  router.post("/schedule/:id/delete", requireAdmin, verifyCsrf, async (req, res) => {
    try { await cal.remove(req.params.id); }
    catch (e) { return res.redirect("/admin/schedule?err=" + encodeURIComponent("삭제 실패: " + e.message)); }
    res.redirect("/admin/schedule?msg=" + encodeURIComponent("일정이 삭제되었습니다."));
  });

  // ---------- 기업회원 > 임원사 관리 ----------
  const { generateIntro } = require("../partner-intro");
  // 로고(logo, 이미지) + 기업소개자료(profile) 업로드
  // 로고(CI)·기업소개자료 업로드: 최대 20MB. 파일 오류 시 에러 페이지로 보내지 않고
  // req.uploadError 로 넘겨, 핸들러에서 입력값을 보존한 채 폼을 다시 렌더한다(작성 내용 유실 방지).
  const partnerFileMulter = multer({ storage, fileFilter, limits: { fileSize: MAX_PARTNER_FILE, files: 2 } });
  function partnerUpload(req, res, next) {
    partnerFileMulter.fields([{ name: "logo", maxCount: 1 }, { name: "profile", maxCount: 1 }])(req, res, (err) => {
      if (err) {
        req.uploadError = err.code === "LIMIT_FILE_SIZE"
          ? "파일 크기는 최대 20MB까지 업로드할 수 있습니다."
          : (err.publicMessage || "파일 업로드 오류입니다. 이미지 또는 문서 파일만 업로드할 수 있습니다.");
      }
      next();
    });
  }
  const partnerFields = (req) => ({
    name: (req.body.name || "").trim(),
    ceo: (req.body.ceo || "").trim(),
    field: (req.body.field || "").trim(),
    address: (req.body.address || "").trim(),
    phone: (req.body.phone || "").trim(),
    url: (req.body.url || "").trim(),
    region: (req.body.region || "").trim(),
    memo: (req.body.memo || "").trim(),
    intro: (req.body.intro || "").trim(),
    featured: req.body.featured === "1" ? 1 : 0,
    sort_order: parseInt(req.body.sort_order, 10) || 0,
  });

  router.get("/partners", requireAdmin, (req, res) => {
    const partners = db.prepare("SELECT * FROM partners ORDER BY sort_order, id").all();
    res.render("admin-partners", { ...res.locals, title: "임원사 관리", partners });
  });

  router.get("/partners/new", requireAdmin, (req, res) => {
    res.render("admin-partner-form", { ...res.locals, title: "임원사 등록", mode: "new", p: {}, error: null });
  });

  router.get("/partners/:id/edit", requireAdmin, (req, res) => {
    const p = db.prepare("SELECT * FROM partners WHERE id = ?").get(parseInt(req.params.id, 10));
    if (!p) return res.redirect("/admin/partners");
    res.render("admin-partner-form", { ...res.locals, title: "임원사 수정", mode: "edit", p, error: null });
  });

  // 회사소개 자동 생성(미리보기) — 입력값 기반
  router.post("/partners/generate-intro", requireAdmin, verifyCsrf, async (req, res) => {
    const f = partnerFields(req);
    try {
      const intro = await generateIntro(f);
      res.json({ ok: true, intro });
    } catch (e) {
      res.json({ ok: false, error: "자동 생성에 실패했습니다. 잠시 후 다시 시도해 주세요." });
    }
  });

  router.post("/partners", requireAdmin, partnerUpload, verifyCsrf, async (req, res) => {
    const f = partnerFields(req);
    if (req.uploadError) return res.status(400).render("admin-partner-form", { ...res.locals, title: "임원사 등록", mode: "new", p: f, error: req.uploadError });
    if (!f.name) return res.status(400).render("admin-partner-form", { ...res.locals, title: "임원사 등록", mode: "new", p: f, error: "기업명을 입력해 주세요." });
    const files = req.files || {};
    const logo = files.logo && files.logo[0] ? "/uploads/" + files.logo[0].filename : "";
    const profile = files.profile && files.profile[0] ? files.profile[0].filename : "";
    const profileName = files.profile && files.profile[0] ? fixName(files.profile[0].originalname) : "";
    // 회사소개: 입력값 기반 자동 생성(폼에서 미리 생성해 보낸 값이 있으면 사용)
    const intro = f.intro || await generateIntro(f);
    db.prepare(
      "INSERT INTO partners (name, logo, ceo, field, intro, address, phone, url, region, profile_file, profile_name, featured, sort_order, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(f.name, logo, f.ceo, f.field, intro, f.address, f.phone, f.url, f.region, profile, profileName, f.featured, f.sort_order, new Date().toISOString());
    res.redirect("/admin/partners");
  });

  router.post("/partners/:id", requireAdmin, partnerUpload, verifyCsrf, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const cur = db.prepare("SELECT * FROM partners WHERE id = ?").get(id);
    if (!cur) return res.redirect("/admin/partners");
    const f = partnerFields(req);
    if (req.uploadError) return res.status(400).render("admin-partner-form", { ...res.locals, title: "임원사 수정", mode: "edit", p: { ...cur, ...f }, error: req.uploadError });
    if (!f.name) return res.status(400).render("admin-partner-form", { ...res.locals, title: "임원사 수정", mode: "edit", p: { ...cur, ...f }, error: "기업명을 입력해 주세요." });
    const files = req.files || {};
    // /uploads/ 실제 파일만 삭제(정적 /img/ 자산은 보존)
    const unlinkWeb = (webpath) => { if (webpath && webpath.startsWith("/uploads/")) { try { fs.unlinkSync(path.join(UPLOAD_DIR, webpath.slice(9))); } catch (e) {} } };
    const unlinkFile = (fname) => { if (fname) { try { fs.unlinkSync(path.join(UPLOAD_DIR, fname)); } catch (e) {} } };
    // 로고: 새 업로드 우선 → 삭제 체크 → 기존 유지
    let logo = cur.logo;
    if (files.logo && files.logo[0]) { unlinkWeb(cur.logo); logo = "/uploads/" + files.logo[0].filename; }
    else if (req.body.remove_logo === "1") { unlinkWeb(cur.logo); logo = ""; }
    // 기업소개자료: 새 업로드 우선 → 삭제 체크 → 기존 유지
    let profile = cur.profile_file, profileName = cur.profile_name;
    if (files.profile && files.profile[0]) { unlinkFile(cur.profile_file); profile = files.profile[0].filename; profileName = fixName(files.profile[0].originalname); }
    else if (req.body.remove_profile === "1") { unlinkFile(cur.profile_file); profile = ""; profileName = ""; }
    // 회사소개: 폼 값 우선(자동생성 반영), 비었으면 재생성
    const intro = f.intro || await generateIntro(f);
    db.prepare(
      "UPDATE partners SET name=?, logo=?, ceo=?, field=?, intro=?, address=?, phone=?, url=?, region=?, profile_file=?, profile_name=?, featured=?, sort_order=? WHERE id=?"
    ).run(f.name, logo, f.ceo, f.field, intro, f.address, f.phone, f.url, f.region, profile, profileName, f.featured, f.sort_order, id);
    res.redirect("/admin/partners");
  });

  router.post("/partners/:id/delete", requireAdmin, verifyCsrf, (req, res) => {
    db.prepare("DELETE FROM partners WHERE id = ?").run(parseInt(req.params.id, 10));
    res.redirect("/admin/partners");
  });

  // ---------- 트래픽 통계 ----------
  const kstDay = (offset = 0) =>
    new Date(Date.now() + 9 * 3600 * 1000 - offset * 86400 * 1000).toISOString().slice(0, 10);
  router.get("/stats", requireAdmin, (req, res) => {
    const n = (sql, ...a) => db.prepare(sql).get(...a).n;
    const today = kstDay(0);
    // 순방문자(UV) = 고유 visitor 수 (빈 식별자 제외)
    const uvOn = (day) => n("SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day = ? AND visitor <> ''", day);
    const uvSince = (day) => n("SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day >= ? AND visitor <> ''", day);
    const uvBetween = (a, b) => n("SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day BETWEEN ? AND ? AND visitor <> ''", a, b);
    const uvMonth = (ym) => n("SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE substr(day,1,7) = ? AND visitor <> ''", ym);

    const summary = {
      todayUV: uvOn(today),
      weekUV: uvSince(kstDay(6)),
      monthUV: uvSince(kstDay(29)),
      totalUV: n("SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE visitor <> ''"),
      totalPV: n("SELECT COUNT(*) AS n FROM visits"),
    };

    // 기간별 UV 시리즈 (주/월은 기간 내 고유 방문자 — 합산 아님)
    const daily = [], weekly = [], monthly = [];
    for (let i = 29; i >= 0; i--) { const d = kstDay(i); daily.push({ label: d.slice(5).replace("-", "/"), v: uvOn(d) }); }
    for (let w = 11; w >= 0; w--) { const s = kstDay(w * 7 + 6), e = kstDay(w * 7); weekly.push({ label: s.slice(5).replace("-", "/"), v: uvBetween(s, e) }); }
    { const t = new Date(Date.now() + 9 * 3600 * 1000);
      for (let m = 11; m >= 0; m--) { const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - m, 1));
        monthly.push({ label: (d.getUTCMonth() + 1) + "월", v: uvMonth(d.toISOString().slice(0, 7)) }); } }

    const since = db.prepare("SELECT MIN(day) AS m FROM visits").get().m;

    // 유입경로: 기간(시작~종료) 설정 가능. 미지정 시 전체 기간.
    const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
    let refFrom = isDay(req.query.from) ? req.query.from : (since || today);
    let refTo = isDay(req.query.to) ? req.query.to : today;
    if (refFrom > refTo) { const t = refFrom; refFrom = refTo; refTo = t; } // 뒤바뀌면 교정
    const refRange = { from: refFrom, to: refTo, custom: isDay(req.query.from) || isDay(req.query.to) };
    const refRows = db.prepare("SELECT source, COUNT(DISTINCT visitor) AS c FROM visits WHERE source != '내부' AND visitor <> '' AND day BETWEEN ? AND ? GROUP BY source ORDER BY c DESC").all(refFrom, refTo);

    const pageRows = db.prepare("SELECT path, COUNT(DISTINCT visitor) AS c FROM visits WHERE visitor <> '' GROUP BY path ORDER BY c DESC LIMIT 8").all();
    const devRows = db.prepare("SELECT device, COUNT(DISTINCT visitor) AS c FROM visits WHERE visitor <> '' GROUP BY device").all();

    // 일별 상세 테이블: 최근 90일, 일별 총 순방문자 + 유입경로별 순방문자
    const dailyStart = kstDay(89);
    const totRows = db.prepare(
      "SELECT day, COUNT(DISTINCT visitor) AS n FROM visits WHERE day >= ? AND visitor <> '' GROUP BY day"
    ).all(dailyStart);
    const srcRows = db.prepare(
      "SELECT day, source, COUNT(DISTINCT visitor) AS n FROM visits WHERE day >= ? AND visitor <> '' GROUP BY day, source"
    ).all(dailyStart);
    const dmap = {};
    totRows.forEach((r) => { dmap[r.day] = { day: r.day, total: r.n, 직접: 0, 검색: 0, 소셜: 0, 기타: 0, 내부: 0 }; });
    srcRows.forEach((r) => { if (dmap[r.day] && r.source in dmap[r.day]) dmap[r.day][r.source] = r.n; });
    const dailyTable = Object.values(dmap).sort((a, b) => (a.day < b.day ? 1 : -1)); // 최근순

    res.render("admin-stats", { ...res.locals, title: "트래픽 통계", summary, daily, weekly, monthly, refRows, refRange, pageRows, devRows, since, today, dailyTable });
  });

  // ---------- 접속기록(IP 로그) ----------
  router.get("/access-log", requireAdmin, (req, res) => {
    const PER = 100;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const q = (req.query.q || "").trim();          // IP·경로 검색
    const where = [], params = [];
    if (q) { where.push("(ip LIKE ? OR path LIKE ?)"); params.push("%" + q + "%", "%" + q + "%"); }
    const cond = where.length ? " WHERE " + where.join(" AND ") : "";
    const total = db.prepare("SELECT COUNT(*) AS n FROM visits" + cond).get(...params).n;
    const pages = Math.max(1, Math.ceil(total / PER));
    const cur = Math.min(page, pages);
    const rows = db.prepare(
      "SELECT created_at, ip, device, source, path, visitor FROM visits" + cond +
      " ORDER BY id DESC LIMIT ? OFFSET ?"
    ).all(...params, PER, (cur - 1) * PER);
    const uniqueIps = db.prepare("SELECT COUNT(DISTINCT ip) AS n FROM visits WHERE ip <> ''").get().n;
    res.render("admin-access-log", {
      ...res.locals, title: "접속기록(IP)", rows, q, page: cur, pages, total, per: PER, uniqueIps,
    });
  });

  // ---------- 보안 모니터링(의심 접속) ----------
  const THREAT_PATTERNS = [
    { re: /(wp-json|wp-login|wp-admin|wp-content|wp-includes|xmlrpc\.php|wlwmanifest|wp-config)/i, cat: "wordpress" },
    { re: /(\/\.env|\/\.git|\/\.aws|\/\.ssh|\/\.htaccess|\/\.htpasswd|\.sql(\?|$)|\.bak(\?|$))/i, cat: "secret" },
    { re: /(phpmyadmin|\/pma\b|adminer|dbadmin|\/administrator)/i, cat: "dbadmin" },
    { re: /(vendor\/phpunit|eval-stdin|\/cgi-bin|boaform|GponForm|\/shell|\/cmd\b|jndi:|\$\{)/i, cat: "rce" },
    { re: /(\.\.\/|\.\.%2f|%2e%2e|\/etc\/passwd)/i, cat: "traversal" },
    { re: /\.(php|asp|aspx|jsp)(\?|$|\/)/i, cat: "php" },
    { re: /(\/actuator|\/solr\b|\/struts|\/telescope|\/\.vscode)/i, cat: "appscan" },
  ];
  const categorize = (p) => {
    const s = p || "";
    for (const t of THREAT_PATTERNS) if (t.re.test(s)) return t.cat;
    return "other";
  };
  // 기존 접속기록(visits)에서 의심 경로를 함께 집계하기 위한 SQL 조건
  const SUSPECT_SQL =
    "(path LIKE '/wp%' OR path LIKE '%xmlrpc%' OR path LIKE '%wlwmanifest%' OR path LIKE '%/.env%' " +
    "OR path LIKE '%/.git%' OR path LIKE '%/.aws%' OR path LIKE '%phpmyadmin%' OR path LIKE '%adminer%' " +
    "OR path LIKE '%administrator%' OR path LIKE '%.php%' OR path LIKE '%.asp%' OR path LIKE '%cgi-bin%' " +
    "OR path LIKE '%actuator%' OR path LIKE '%/etc/passwd%' OR path LIKE '%..%')";

  router.get("/security", requireAdmin, (req, res) => {
    // 1) 최근 이벤트: security_events(향후) + visits의 의심 경로(기존) 병합
    const secRows = db.prepare(
      "SELECT created_at, ip, method, path, category FROM security_events ORDER BY id DESC LIMIT 300"
    ).all();
    const visRows = db.prepare(
      "SELECT created_at, ip, 'GET' AS method, path FROM visits WHERE " + SUSPECT_SQL + " ORDER BY id DESC LIMIT 300"
    ).all().map((r) => ({ ...r, category: categorize(r.path) }));

    const merged = secRows.concat(visRows)
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const recent = merged.slice(0, 120);

    // 2) 요약
    const secTotal = db.prepare("SELECT COUNT(*) AS n FROM security_events").get().n;
    const visTotal = db.prepare("SELECT COUNT(*) AS n FROM visits WHERE " + SUSPECT_SQL).get().n;
    const total = secTotal + visTotal;
    const uniqueIps = db.prepare(
      "SELECT COUNT(*) AS n FROM (SELECT ip FROM security_events WHERE ip<>'' " +
      "UNION SELECT ip FROM visits WHERE " + SUSPECT_SQL + " AND ip<>'')"
    ).get().n;

    // 3) 유형별 집계 (병합 표본 기준)
    const byCat = {};
    merged.forEach((r) => { byCat[r.category] = (byCat[r.category] || 0) + 1; });

    // 4) 주요 의심 IP (병합 표본 기준)
    const ipMap = {};
    merged.forEach((r) => {
      if (!r.ip) return;
      const m = ipMap[r.ip] || (ipMap[r.ip] = { ip: r.ip, count: 0, cats: {}, last: r.created_at });
      m.count++; m.cats[r.category] = true;
      if (r.created_at > m.last) m.last = r.created_at;
    });
    const topIps = Object.values(ipMap)
      .map((m) => ({ ip: m.ip, count: m.count, cats: Object.keys(m.cats), last: m.last }))
      .sort((a, b) => b.count - a.count).slice(0, 15);

    // 5) 자동 차단된 IP
    const nowIso = new Date().toISOString();
    const blockedList = db.prepare(
      "SELECT ip, reason, hits, until, created_at FROM blocked_ips ORDER BY created_at DESC LIMIT 200"
    ).all().map((b) => ({ ...b, active: !b.until || b.until > nowIso }));
    const blockedActive = blockedList.filter((b) => b.active).length;

    res.render("admin-security", {
      ...res.locals, title: "보안 모니터링", recent, total, uniqueIps, byCat, topIps,
      sampleNote: merged.length, blockedList, blockedActive,
    });
  });
  // 차단 해제
  router.post("/security/unblock", requireAdmin, verifyCsrf, (req, res) => {
    const ip = (req.body.ip || "").trim();
    if (ip) {
      db.prepare("DELETE FROM blocked_ips WHERE ip = ?").run(ip);
      const m = req.app.locals.blockedIps; if (m) m.delete(ip);
    }
    res.redirect("/admin/security");
  });
  // 수동 차단 (7일)
  router.post("/security/block", requireAdmin, verifyCsrf, (req, res) => {
    const ip = (req.body.ip || "").trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) {
      const until = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
      db.prepare(
        "INSERT INTO blocked_ips (ip, reason, hits, until, created_at) VALUES (?, '수동', 1, ?, ?) " +
        "ON CONFLICT(ip) DO UPDATE SET until = excluded.until, reason = '수동'"
      ).run(ip, until, new Date().toISOString());
      const m = req.app.locals.blockedIps; if (m) m.set(ip, Date.parse(until));
    }
    res.redirect("/admin/security");
  });

  // ---------- 뉴스레터 관리 ----------
  router.get("/newsletter", requireAdmin, (req, res) => {
    const PER = 30;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const total = db.prepare("SELECT COUNT(*) AS n FROM newsletter").get().n;
    const pages = Math.max(1, Math.ceil(total / PER));
    const cur = Math.min(page, pages);
    const items = db.prepare(
      "SELECT id, title, source, keyword, url, views, created_at FROM newsletter ORDER BY id DESC LIMIT ? OFFSET ?"
    ).all(PER, (cur - 1) * PER);
    const totalViews = db.prepare("SELECT COALESCE(SUM(views),0) AS n FROM newsletter").get().n;
    const naver = !!(process.env.NAVER_CLIENT_ID && process.env.NAVER_CLIENT_SECRET);
    res.render("admin-newsletter", {
      ...res.locals, title: "뉴스레터 관리", items, page: cur, pages, total, naver, totalViews,
      msg: req.query.msg || "",
    });
  });
  router.post("/newsletter/collect", requireAdmin, verifyCsrf, (req, res) => {
    // 백그라운드로 수집 실행(응답은 즉시) — 결과는 잠시 후 새로고침으로 확인
    try {
      const { collectOnce } = require("../newsletter");
      collectOnce().then((r) => console.log("[newsletter] 수동 수집:", JSON.stringify(r)))
        .catch((e) => console.error("[newsletter] 수동 수집 오류:", e.message));
    } catch (e) { /* 무시 */ }
    if (req.body.from === "admin") return res.redirect("/admin?board=newsletter&msg=collecting");
    res.redirect("/admin/newsletter?msg=collecting");
  });
  router.post("/newsletter/:id/delete", requireAdmin, verifyCsrf, (req, res) => {
    db.prepare("DELETE FROM newsletter WHERE id = ?").run(parseInt(req.params.id, 10));
    if (req.body.from === "admin") return res.redirect("/admin?board=newsletter");
    res.redirect("/admin/newsletter" + (req.body.page ? "?page=" + encodeURIComponent(req.body.page) : ""));
  });

  // ---------- 햇빛소득마을 지역 현황 관리 ----------
  const SOLAR_STATUSES = ["준비중", "추진중", "운영중"];
  // ---------- 지구촌소식 AI기자: 수동 리포트 발행 ----------
  // 스케줄러가 매주 월요일 07:00 에 자동 발행(+재시작 시 캐치업)하지만, 관리자가 즉시 새 리포트를 낼 수도 있게 한다.
  router.post("/global/collect", requireAdmin, verifyCsrf, (req, res) => {
    try {
      const { collectOnce } = require("../globalnews");
      // 자료 조사·집필로 오래 걸린다. 응답은 즉시 돌려주고 백그라운드로 진행.
      // force: 이번 주 리포트가 이미 있어도 다음 주제로 새 리포트를 발행한다.
      collectOnce({ force: true })
        .then((r) => console.log(`[report] 수동 발행 결과: ${r && r.published ? `발행됨 post ${r.postId}` : `미발행(${r && r.reason || "?"})`} · ${r && r.dayKey || ""}`))
        .catch((e) => console.error("[report] 수동 발행 오류:", e.message));
    } catch (e) {
      console.error("[report] 수동 발행 시작 실패:", e.message);
    }
    res.redirect("/admin?board=global&msg=collecting");
  });

  router.get("/solar", requireAdmin, (req, res) => {
    const regions = db.prepare("SELECT * FROM solar_regions ORDER BY sort, code").all();
    res.render("admin-solar", { ...res.locals, title: "햇빛소득마을 관리", regions, statuses: SOLAR_STATUSES, saved: req.query.saved || "" });
  });
  router.post("/solar/:code", requireAdmin, verifyCsrf, (req, res, next) => {
    const row = db.prepare("SELECT code FROM solar_regions WHERE code = ?").get(req.params.code);
    if (!row) return next();
    const status = SOLAR_STATUSES.includes(req.body.status) ? req.body.status : "준비중";
    const villages = Math.max(0, parseInt(req.body.villages, 10) || 0);
    const households = Math.max(0, parseInt(req.body.households, 10) || 0);
    const capacity = Math.max(0, parseFloat(req.body.capacity) || 0);
    const summary = (req.body.summary || "").trim();
    const body = (req.body.body || "").trim();
    db.prepare("UPDATE solar_regions SET status=?, villages=?, households=?, capacity=?, summary=?, body=?, updated_at=? WHERE code=?")
      .run(status, villages, households, capacity, summary, body, new Date().toISOString(), req.params.code);
    res.redirect("/admin/solar?saved=" + encodeURIComponent(req.params.code));
  });

  // ---- 헬퍼 ----
  function insertAttachments(postId, files) {
    if (!files || !files.length) return;
    const stmt = db.prepare(
      `INSERT INTO attachments (post_id, filename, original, mimetype, size, sort)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    files.forEach((f, i) => {
      stmt.run(postId, f.filename, fixName(f.originalname), f.mimetype, f.size, i);
    });
  }

  // ---------- AI활용전문가과정: 수료생 현황·소속기관 ----------
  router.get("/ai-course", requireAdmin, (req, res) => {
    res.render("admin-ai-course", {
      ...res.locals, title: "AI과정 현황 관리",
      stats: aistats.getStats(), orgs: aistats.listOrgs(),
      msg: req.query.msg || "", err: req.query.err || "",
    });
  });
  router.post("/ai-course/stats", requireAdmin, verifyCsrf, (req, res) => {
    const toRows = (labels, pcts) => {
      labels = [].concat(labels || []); pcts = [].concat(pcts || []);
      return labels.map((l, i) => ({ label: String(l || "").trim(), pct: Number(pcts[i]) || 0 })).filter((r) => r.label);
    };
    aistats.setStats({
      total: req.body.total,
      jobs: toRows(req.body.job_label, req.body.job_pct),
      companies: toRows(req.body.comp_label, req.body.comp_pct),
    });
    res.redirect("/admin/ai-course?msg=" + encodeURIComponent("수료생 현황을 저장했습니다."));
  });
  router.post("/ai-course/org", requireAdmin, upload.single("logo"), verifyCsrf, (req, res) => {
    const name = (req.body.name || "").trim();
    if (!name) { if (req.file) cleanupFiles([req.file]); return res.redirect("/admin/ai-course?err=" + encodeURIComponent("기관명을 입력하세요.")); }
    aistats.addOrg(name, req.file ? "/uploads/" + req.file.filename : "");
    res.redirect("/admin/ai-course?msg=" + encodeURIComponent("소속기관을 추가했습니다."));
  });
  router.post("/ai-course/org/:id", requireAdmin, upload.single("logo"), verifyCsrf, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const name = (req.body.name || "").trim();
    if (req.file) aistats.updateOrg(id, name, "/uploads/" + req.file.filename);
    else aistats.updateOrg(id, name);
    res.redirect("/admin/ai-course?msg=" + encodeURIComponent("기관 정보를 수정했습니다."));
  });
  router.post("/ai-course/org/:id/delete", requireAdmin, verifyCsrf, (req, res) => {
    aistats.removeOrg(parseInt(req.params.id, 10));
    res.redirect("/admin/ai-course?msg=" + encodeURIComponent("소속기관을 삭제했습니다."));
  });

  return router;
};

// ---- 파일 유틸 ----
function safeUnlink(filename) {
  if (!filename) return;
  const p = path.join(UPLOAD_DIR, path.basename(filename));
  fs.unlink(p, () => {});
}
function cleanupFiles(files) {
  if (!files) return;
  for (const f of files) safeUnlink(f.filename);
}
function safeNext(next) {
  // 오픈 리다이렉트 방지: 사이트 내부 경로만 허용
  if (typeof next === "string" && next.startsWith("/") && !next.startsWith("//")) return next;
  return "/admin";
}
