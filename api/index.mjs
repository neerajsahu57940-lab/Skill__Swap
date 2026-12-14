// server.ts
import express from "express";
import fs2 from "fs";
import path2 from "path";

// server/db.ts
import fs from "fs";
import path from "path";
var defaultDbPath = process.env.VERCEL ? "/tmp/skillswap.db" : path.resolve(process.cwd(), "skillswap.db");
var DB_FILE = process.env.DB_PATH || defaultDbPath;
var dbDir = path.dirname(DB_FILE);
if (!fs.existsSync(dbDir)) {
  try {
    fs.mkdirSync(dbDir, { recursive: true });
  } catch {
  }
}
var activeAdapter = null;
var activeDriverName = "uninitialized";
var txDepth = 0;
var sqlJsDbRef = null;
function persistSqlJsToDisk() {
  if (!sqlJsDbRef) return;
  try {
    const dir = path.dirname(DB_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const data = sqlJsDbRef.export();
    fs.writeFileSync(DB_FILE, Buffer.from(data));
  } catch {
  }
}
function normalizeSqlJsParams(params) {
  return params.map((p) => {
    if (p === void 0 || p === null) return null;
    if (typeof p === "boolean") return p ? 1 : 0;
    if (typeof p === "bigint") return Number(p);
    if (typeof p === "number" || typeof p === "string" || p instanceof Uint8Array) {
      return p;
    }
    return String(p);
  });
}
function createSqlJsAdapter(sqlDb) {
  sqlJsDbRef = sqlDb;
  return {
    exec(sql) {
      sqlDb.exec(sql);
      const trimmed = sql.trim().toUpperCase();
      if (txDepth === 0 && !trimmed.startsWith("PRAGMA") && !trimmed.startsWith("SELECT") && !trimmed.startsWith("BEGIN")) {
        persistSqlJsToDisk();
      }
    },
    prepare(sql) {
      return {
        run(...params) {
          const stmt = sqlDb.prepare(sql);
          try {
            stmt.run(normalizeSqlJsParams(params));
          } finally {
            stmt.free();
          }
          const changes = sqlDb.getRowsModified();
          if (txDepth === 0) {
            persistSqlJsToDisk();
          }
          return { changes, lastInsertRowid: 0 };
        },
        get(...params) {
          const stmt = sqlDb.prepare(sql);
          try {
            if (params.length > 0) {
              stmt.bind(normalizeSqlJsParams(params));
            }
            if (!stmt.step()) return void 0;
            return stmt.getAsObject();
          } finally {
            stmt.free();
          }
        },
        all(...params) {
          const stmt = sqlDb.prepare(sql);
          const rows = [];
          try {
            if (params.length > 0) {
              stmt.bind(normalizeSqlJsParams(params));
            }
            while (stmt.step()) {
              rows.push(stmt.getAsObject());
            }
            return rows;
          } finally {
            stmt.free();
          }
        }
      };
    },
    close() {
      persistSqlJsToDisk();
      sqlDb.close();
      sqlJsDbRef = null;
    }
  };
}
var initPromise = null;
async function ensureDbReady() {
  if (activeAdapter) return;
  if (!initPromise) {
    initPromise = (async () => {
      const preferSqlJs = Boolean(process.env.VERCEL || process.env.SKILLSWAP_FORCE_SQLJS);
      if (!preferSqlJs) {
        try {
          const modName = "node:sqlite";
          const sqliteMod = await import(modName);
          const nativeDb = new sqliteMod.DatabaseSync(DB_FILE);
          nativeDb.exec("PRAGMA foreign_keys = ON;");
          nativeDb.exec("PRAGMA journal_mode = WAL;");
          nativeDb.exec("PRAGMA busy_timeout = 5000;");
          activeAdapter = nativeDb;
          activeDriverName = "node:sqlite";
          return;
        } catch {
        }
      }
      const sqlJsMod = await import("sql.js/dist/sql-wasm-inline.js");
      const initSqlJs = sqlJsMod.default ?? sqlJsMod;
      const SQL = await initSqlJs();
      let initialBytes = null;
      try {
        if (fs.existsSync(DB_FILE)) {
          initialBytes = fs.readFileSync(DB_FILE);
        }
      } catch {
        initialBytes = null;
      }
      const sqlDb = initialBytes ? new SQL.Database(initialBytes) : new SQL.Database();
      sqlDb.exec("PRAGMA foreign_keys = ON;");
      activeAdapter = createSqlJsAdapter(sqlDb);
      activeDriverName = "sql.js";
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}
function getDbDriverName() {
  return activeDriverName;
}
function getAdapter() {
  if (!activeAdapter) {
    throw new Error("Database has not been initialized. Call ensureDbReady() first.");
  }
  return activeAdapter;
}
var db = {
  exec(sql) {
    getAdapter().exec(sql);
  },
  prepare(sql) {
    return getAdapter().prepare(sql);
  },
  close() {
    getAdapter().close();
  }
};
function initSchema() {
  const existingTxTable = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transactions'").get();
  const existingUsersTable = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  const existingCollegesTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'colleges'").get();
  let hasLegacyCollege = false;
  if (existingCollegesTable?.name) {
    const legacyRow = db.prepare("SELECT id FROM colleges WHERE id IN ('col_nitb', 'col_ext_dtu') LIMIT 1").get();
    if (legacyRow) hasLegacyCollege = true;
  }
  const needsResetForUpgrade = hasLegacyCollege || existingTxTable?.sql && !existingTxTable.sql.includes("Signup Bonus") || existingUsersTable?.sql && !existingUsersTable.sql.includes("verified_admission_year") || existingUsersTable?.sql && !existingUsersTable.sql.includes("experience_level") || existingUsersTable?.sql && !existingUsersTable.sql.includes("is_demo");
  if (needsResetForUpgrade) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS verification_requests;
      DROP TABLE IF EXISTS notifications;
      DROP TABLE IF EXISTS reviews;
      DROP TABLE IF EXISTS transactions;
      DROP TABLE IF EXISTS bookings;
      DROP TABLE IF EXISTS availability_slots;
      DROP TABLE IF EXISTS skill_offers;
      DROP TABLE IF EXISTS user_interests;
      DROP TABLE IF EXISTS wallets;
      DROP TABLE IF EXISTS users;
      DROP TABLE IF EXISTS colleges;
      PRAGMA foreign_keys = ON;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS colleges (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      university_name TEXT NOT NULL,
      email_domain TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0 CHECK(is_primary IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      avatar TEXT NOT NULL,
      title TEXT NOT NULL,
      location TEXT NOT NULL,
      bio TEXT NOT NULL,
      college_id TEXT NOT NULL,
      college_name TEXT NOT NULL,
      university_name TEXT NOT NULL,
      course TEXT NOT NULL,
      department TEXT NOT NULL,
      academic_year TEXT NOT NULL,
      admission_year INTEGER NOT NULL,
      batch TEXT NOT NULL,
      graduation_year INTEGER NOT NULL,
      student_id TEXT NOT NULL,
      college_email TEXT NOT NULL DEFAULT '',
      verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK(verification_status IN ('verified', 'pending', 'unverified')),
      verification_method TEXT NOT NULL DEFAULT 'none' CHECK(verification_method IN ('college_email', 'admin_approved', 'none')),
      verified_admission_year INTEGER,
      verified_graduation_year INTEGER,
      is_mentor_registered INTEGER NOT NULL DEFAULT 0 CHECK(is_mentor_registered IN (0, 1)),
      experience_level TEXT NOT NULL DEFAULT 'Intermediate' CHECK(experience_level IN ('Beginner', 'Intermediate', 'Advanced')),
      is_demo INTEGER NOT NULL DEFAULT 0 CHECK(is_demo IN (0, 1)),
      email_verification_code TEXT,
      skills_known TEXT NOT NULL DEFAULT '[]',
      skills_interested TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verification_requests (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      college_name TEXT NOT NULL,
      university_name TEXT NOT NULL,
      course TEXT NOT NULL,
      department TEXT NOT NULL,
      admission_year INTEGER NOT NULL,
      graduation_year INTEGER NOT NULL,
      student_id TEXT NOT NULL,
      college_email TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS wallets (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      initial_credits INTEGER NOT NULL DEFAULT 10 CHECK(initial_credits = 10),
      balance INTEGER NOT NULL DEFAULT 10 CHECK(balance >= 0),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skill_offers (
      id TEXT PRIMARY KEY,
      mentor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      level TEXT NOT NULL CHECK(level IN ('Beginner', 'Intermediate', 'Advanced')),
      duration INTEGER NOT NULL CHECK(duration IN (30, 60)),
      credit_cost INTEGER NOT NULL CHECK(credit_cost BETWEEN 1 AND 5),
      avg_rating REAL NOT NULL DEFAULT 0,
      review_count INTEGER NOT NULL DEFAULT 0,
      is_demo INTEGER NOT NULL DEFAULT 0 CHECK(is_demo IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS availability_slots (
      id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL REFERENCES skill_offers(id) ON DELETE CASCADE,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      is_booked INTEGER NOT NULL DEFAULT 0 CHECK(is_booked IN (0, 1)),
      UNIQUE(offer_id, start_time)
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL REFERENCES skill_offers(id) ON DELETE CASCADE,
      slot_id TEXT NOT NULL REFERENCES availability_slots(id) ON DELETE CASCADE,
      learner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mentor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('Booked', 'Completed', 'Cancelled')),
      credit_cost INTEGER NOT NULL CHECK(credit_cost BETWEEN 1 AND 5),
      refund_amount INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      cancelled_at TEXT,
      CHECK(learner_id != mentor_id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_active_slot
      ON bookings(slot_id)
      WHERE status = 'Booked';

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      booking_id TEXT REFERENCES bookings(id) ON DELETE SET NULL,
      type TEXT NOT NULL CHECK(type IN ('Signup Bonus', 'Booking Deduction', 'Refund', 'Mentor Earning')),
      amount INTEGER NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK(type != 'Signup Bonus' OR amount = 10),
      UNIQUE(booking_id, user_id, type)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_signup_bonus
      ON transactions(user_id)
      WHERE type = 'Signup Bonus';

    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      offer_id TEXT NOT NULL REFERENCES skill_offers(id) ON DELETE CASCADE,
      learner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mentor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL DEFAULT '',
      is_demo INTEGER NOT NULL DEFAULT 0 CHECK(is_demo IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      related_id TEXT,
      is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_interests (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      interest_type TEXT NOT NULL CHECK(interest_type IN ('known', 'interested', 'topic')),
      UNIQUE(user_id, category, interest_type)
    );
  `);
}
function runInTransaction(fn) {
  txDepth += 1;
  if (txDepth === 1) {
    db.exec("BEGIN IMMEDIATE;");
  }
  try {
    const result = fn();
    if (txDepth === 1) {
      db.exec("COMMIT;");
      if (sqlJsDbRef) {
        persistSqlJsToDisk();
      }
    }
    return result;
  } catch (err) {
    if (txDepth === 1) {
      try {
        db.exec("ROLLBACK;");
      } catch {
      }
    }
    throw err;
  } finally {
    txDepth = Math.max(0, txDepth - 1);
  }
}

// src/config/constants.ts
var PRIMARY_COLLEGE = {
  id: "col_pwioi",
  name: "PW Institute of Innovation (PWIOI)",
  shortName: "PWIOI",
  universityName: "PW Institute of Innovation",
  emailDomain: "pwioi.edu.in"
};
var COLLEGE_COURSES = [
  "B.Tech (SOT)",
  "BBA (SOM)",
  "B.Des",
  "BCA"
];
var COLLEGE_DEPARTMENTS = [
  "Web & Full-Stack Engineering",
  "App & Mobile Development",
  "AI & Machine Learning",
  "DSA & Competitive Coding",
  "UI/UX & Graphic Design",
  "Media, Marketing & Entrepreneurship"
];
var ACADEMIC_YEARS = [
  "1st Year",
  "2nd Year",
  "3rd Year",
  "4th Year"
];
var SKILL_CATEGORIES = [
  "Web Development",
  "App Development",
  "AI and Machine Learning",
  "Data Structures and Algorithms",
  "Java, Python and C++",
  "UI/UX Design",
  "Graphic Design",
  "Video Editing",
  "Digital Marketing",
  "Entrepreneurship"
];
var SKILL_LEVELS = ["Beginner", "Intermediate", "Advanced"];
var INITIAL_MEMBER_CREDITS = 10;
var MAX_ACTIVE_BOOKINGS = 3;

// server/rules.ts
import crypto from "crypto";
var AppRuleError = class extends Error {
  constructor(message, statusCode = 400, code, params) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.params = params;
  }
};
function makeId(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}
function safeParseStringArray(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
function evaluateMentorEligibility(learner, mentor) {
  if (mentor.verification_status !== "verified" || mentor.verified_admission_year == null || mentor.verified_graduation_year == null) {
    return {
      allowed: false,
      code: "UNVERIFIED_MENTOR",
      reason: "Mentor must be a verified college student before hosting sessions."
    };
  }
  if (learner.verification_status !== "verified" || learner.verified_admission_year == null || learner.verified_graduation_year == null) {
    return {
      allowed: false,
      code: "UNVERIFIED_LEARNER",
      reason: "Complete college student verification in your profile before booking peer mentors."
    };
  }
  if (mentor.college_id !== PRIMARY_COLLEGE.id || learner.college_id !== PRIMARY_COLLEGE.id || mentor.college_id !== learner.college_id) {
    return {
      allowed: false,
      code: "DIFFERENT_COLLEGE_MENTOR",
      reason: "Only verified students from the same registered college community can exchange skills."
    };
  }
  const mentorAdm = Number(mentor.verified_admission_year);
  const learnerAdm = Number(learner.verified_admission_year);
  const mentorGrad = Number(mentor.verified_graduation_year);
  const learnerGrad = Number(learner.verified_graduation_year);
  if (mentorAdm > learnerAdm) {
    return {
      allowed: false,
      code: "JUNIOR_MENTOR_FORBIDDEN",
      reason: `Junior batch mentors (${mentorAdm}) cannot mentor senior batch students (${learnerAdm}).`
    };
  }
  if (mentorAdm === learnerAdm) {
    return {
      allowed: true,
      seniorityBadge: "SAME BATCH"
    };
  }
  if (mentorAdm < learnerAdm && mentorGrad <= learnerGrad + 1) {
    return {
      allowed: true,
      seniorityBadge: "SENIOR"
    };
  }
  return {
    allowed: true,
    seniorityBadge: "SENIOR"
  };
}
function grantInitialSignupBonus(userId, createdAt) {
  const existing = db.prepare("SELECT id FROM transactions WHERE user_id = ? AND type = 'Signup Bonus'").get(userId);
  if (existing) {
    throw new AppRuleError(
      `Initial ${INITIAL_MEMBER_CREDITS}-credit free starting bonus has already been granted.`,
      409,
      "DUPLICATE_SIGNUP_BONUS"
    );
  }
  db.prepare(
    `INSERT INTO transactions (id, user_id, booking_id, type, amount, description, created_at)
     VALUES (?, ?, NULL, 'Signup Bonus', ?, ?, ?)`
  ).run(
    makeId("TX"),
    userId,
    INITIAL_MEMBER_CREDITS,
    `Initial ${INITIAL_MEMBER_CREDITS} free starting skill credits`,
    createdAt ?? (/* @__PURE__ */ new Date()).toISOString()
  );
}
function syncWalletFromLedger(userId) {
  const walletRow = db.prepare("SELECT user_id, initial_credits, balance, updated_at FROM wallets WHERE user_id = ?").get(userId);
  if (!walletRow) {
    throw new AppRuleError("Wallet not found for user.", 404);
  }
  const agg = db.prepare(
    `SELECT
        COALESCE(SUM(amount), 0) AS net_amount,
        COALESCE(SUM(CASE WHEN type = 'Signup Bonus' THEN 1 ELSE 0 END), 0) AS signup_bonus_count,
        COALESCE(SUM(CASE WHEN type = 'Mentor Earning' THEN amount ELSE 0 END), 0) AS total_earned,
        COALESCE(SUM(CASE WHEN type = 'Booking Deduction' THEN ABS(amount) ELSE 0 END), 0) AS total_spent,
        COALESCE(SUM(CASE WHEN type = 'Refund' THEN amount ELSE 0 END), 0) AS total_refunded
      FROM transactions
      WHERE user_id = ?`
  ).get(userId);
  const computedBalance = Number(agg.signup_bonus_count) > 0 ? Number(agg.net_amount) : Number(walletRow.initial_credits) + Number(agg.net_amount);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (computedBalance < 0) {
    throw new AppRuleError("Insufficient credits for this operation.", 400, "INSUFFICIENT_CREDITS");
  }
  if (computedBalance !== Number(walletRow.balance)) {
    db.prepare("UPDATE wallets SET balance = ?, updated_at = ? WHERE user_id = ?").run(
      computedBalance,
      now,
      userId
    );
  }
  return {
    userId,
    initialCredits: Number(walletRow.initial_credits),
    balance: computedBalance,
    totalEarned: Number(agg.total_earned),
    totalSpent: Number(agg.total_spent),
    totalRefunded: Number(agg.total_refunded),
    ledgerVerified: true,
    updatedAt: now
  };
}
function addNotification(params) {
  db.prepare(
    `INSERT INTO notifications (id, user_id, type, title, message, related_id, is_read, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(
    makeId("NT"),
    params.userId,
    params.type,
    params.title,
    params.message,
    params.relatedId ?? null,
    params.createdAt ?? (/* @__PURE__ */ new Date()).toISOString()
  );
}
function ensureUpcomingReminders(userId) {
  const nowMs = Date.now();
  const in24hMs = nowMs + 24 * 60 * 60 * 1e3;
  const upcomingRows = db.prepare(
    `SELECT b.id, b.learner_id, b.mentor_id, s.start_time, o.title AS skill_title
       FROM bookings b
       JOIN availability_slots s ON s.id = b.slot_id
       JOIN skill_offers o ON o.id = b.offer_id
       WHERE b.status = 'Booked'
         AND (b.learner_id = ? OR b.mentor_id = ?)`
  ).all(userId, userId);
  for (const row of upcomingRows) {
    const startMs = new Date(row.start_time).getTime();
    if (startMs > nowMs && startMs <= in24hMs) {
      const existing = db.prepare(
        `SELECT id FROM notifications
           WHERE user_id = ? AND type = 'reminder' AND related_id = ?`
      ).get(userId, row.id);
      if (!existing) {
        const roleLabel = row.learner_id === userId ? "learning" : "teaching";
        const hoursLeft = Math.max(1, Math.round((startMs - nowMs) / (1e3 * 60 * 60)));
        addNotification({
          userId,
          type: "reminder",
          title: "Upcoming Session Reminder",
          message: `Your ${roleLabel} session "${row.skill_title}" starts in ~${hoursLeft}h.`,
          relatedId: row.id
        });
      }
    }
  }
}
function createBookingRule(params) {
  const { offerId, slotId, learnerId } = params;
  const bookingId = runInTransaction(() => {
    const learner = db.prepare(
      `SELECT id, name, college_id, verification_status, verified_admission_year, verified_graduation_year
         FROM users WHERE id = ?`
    ).get(learnerId);
    if (!learner) {
      throw new AppRuleError("Selected member does not exist.", 404);
    }
    const offer = db.prepare(
      `SELECT o.id, o.mentor_id, o.title, o.duration, o.credit_cost,
                u.name AS mentor_name, u.college_id AS mentor_college_id,
                u.verification_status AS mentor_verification_status,
                u.verified_admission_year AS mentor_verified_admission_year,
                u.verified_graduation_year AS mentor_verified_graduation_year
         FROM skill_offers o
         JOIN users u ON u.id = o.mentor_id
         WHERE o.id = ?`
    ).get(offerId);
    if (!offer) {
      throw new AppRuleError("Skill offer not found.", 404);
    }
    if (offer.mentor_id === learnerId) {
      throw new AppRuleError("You cannot book your own skill offer.", 400, "SELF_BOOKING");
    }
    const eligibility = evaluateMentorEligibility(learner, {
      id: offer.mentor_id,
      college_id: offer.mentor_college_id,
      verification_status: offer.mentor_verification_status,
      verified_admission_year: offer.mentor_verified_admission_year,
      verified_graduation_year: offer.mentor_verified_graduation_year
    });
    if (!eligibility.allowed) {
      throw new AppRuleError(
        eligibility.reason ?? "Mentor is not eligible for your college or batch.",
        403,
        eligibility.code
      );
    }
    const slot = db.prepare(
      `SELECT id, offer_id, start_time, end_time, is_booked
         FROM availability_slots
         WHERE id = ? AND offer_id = ?`
    ).get(slotId, offerId);
    if (!slot) {
      throw new AppRuleError("Selected time slot not found for this offer.", 404);
    }
    const nowMs = Date.now();
    if (new Date(slot.start_time).getTime() <= nowMs) {
      throw new AppRuleError("Past sessions cannot be booked.", 400, "PAST_SLOT");
    }
    const existingSlotBooking = db.prepare("SELECT id FROM bookings WHERE slot_id = ? AND status = 'Booked'").get(slotId);
    if (Number(slot.is_booked) === 1 || existingSlotBooking) {
      throw new AppRuleError("This time slot is already booked.", 409, "SLOT_OCCUPIED");
    }
    const activeCountRow = db.prepare(
      "SELECT COUNT(*) AS cnt FROM bookings WHERE learner_id = ? AND status = 'Booked'"
    ).get(learnerId);
    if (Number(activeCountRow.cnt) >= MAX_ACTIVE_BOOKINGS) {
      throw new AppRuleError(
        `You already have ${MAX_ACTIVE_BOOKINGS} active bookings. Complete or cancel one before booking another.`,
        400,
        "MAX_ACTIVE_BOOKINGS"
      );
    }
    const overlapRow = db.prepare(
      `SELECT b.id, o.title
         FROM bookings b
         JOIN availability_slots s ON s.id = b.slot_id
         JOIN skill_offers o ON o.id = b.offer_id
         WHERE b.status = 'Booked'
           AND (b.learner_id = ? OR b.mentor_id = ?)
           AND s.start_time < ?
           AND s.end_time > ?`
    ).get(learnerId, learnerId, slot.end_time, slot.start_time);
    if (overlapRow) {
      throw new AppRuleError(
        `Selected slot overlaps with your existing session "${overlapRow.title}".`,
        409,
        "OVERLAPPING_SESSION",
        { title: overlapRow.title }
      );
    }
    const wallet = syncWalletFromLedger(learnerId);
    if (wallet.balance < Number(offer.credit_cost)) {
      throw new AppRuleError(
        `Insufficient credits: "${offer.title}" requires ${offer.credit_cost} credits, but your balance is ${wallet.balance}.`,
        400,
        "INSUFFICIENT_CREDITS",
        { cost: Number(offer.credit_cost), balance: wallet.balance }
      );
    }
    const slotUpdate = db.prepare("UPDATE availability_slots SET is_booked = 1 WHERE id = ? AND is_booked = 0").run(slotId);
    if (Number(slotUpdate.changes) !== 1) {
      throw new AppRuleError("Slot was just booked by another learner.", 409, "SLOT_OCCUPIED");
    }
    const newBookingId = makeId("BK");
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    db.prepare(
      `INSERT INTO bookings (id, offer_id, slot_id, learner_id, mentor_id, status, credit_cost, refund_amount, created_at)
       VALUES (?, ?, ?, ?, ?, 'Booked', ?, 0, ?)`
    ).run(
      newBookingId,
      offer.id,
      slot.id,
      learnerId,
      offer.mentor_id,
      offer.credit_cost,
      nowIso
    );
    db.prepare(
      `INSERT INTO transactions (id, user_id, booking_id, type, amount, description, created_at)
       VALUES (?, ?, ?, 'Booking Deduction', ?, ?, ?)`
    ).run(
      makeId("TX"),
      learnerId,
      newBookingId,
      -Number(offer.credit_cost),
      `Booked "${offer.title}" with ${offer.mentor_name}`,
      nowIso
    );
    syncWalletFromLedger(learnerId);
    addNotification({
      userId: learnerId,
      type: "booking_confirmed",
      title: "Booking Confirmed",
      message: `Booked "${offer.title}" with ${offer.mentor_name} for ${offer.credit_cost} credit${offer.credit_cost === 1 ? "" : "s"} (${newBookingId}).`,
      relatedId: newBookingId,
      createdAt: nowIso
    });
    addNotification({
      userId: offer.mentor_id,
      type: "new_mentee_booking",
      title: "New Session Booked",
      message: `${learner.name} booked your "${offer.title}" session (${newBookingId}).`,
      relatedId: newBookingId,
      createdAt: nowIso
    });
    return newBookingId;
  });
  const record = getBookingById(bookingId);
  if (!record) {
    throw new AppRuleError("Booking created but could not be loaded.", 500);
  }
  return record;
}
function cancelBookingRule(params) {
  const { bookingId, actorUserId } = params;
  const result = runInTransaction(() => {
    const row = db.prepare(
      `SELECT b.*, s.start_time, o.title AS skill_title, u_l.name AS learner_name, u_m.name AS mentor_name
         FROM bookings b
         JOIN availability_slots s ON s.id = b.slot_id
         JOIN skill_offers o ON o.id = b.offer_id
         JOIN users u_l ON u_l.id = b.learner_id
         JOIN users u_m ON u_m.id = b.mentor_id
         WHERE b.id = ?`
    ).get(bookingId);
    if (!row) {
      throw new AppRuleError("Booking not found.", 404);
    }
    if (row.learner_id !== actorUserId) {
      throw new AppRuleError("Only the learner who booked this session can cancel it.", 403);
    }
    if (row.status === "Completed") {
      throw new AppRuleError("Completed sessions cannot be cancelled.", 400, "COMPLETED_CANCEL");
    }
    if (row.status === "Cancelled") {
      throw new AppRuleError("This session is already cancelled.", 400);
    }
    const nowMs = Date.now();
    const startMs = new Date(row.start_time).getTime();
    const hoursUntilStart = (startMs - nowMs) / (1e3 * 60 * 60);
    const isFullRefund = hoursUntilStart >= 2;
    const refundAmount = isFullRefund ? Number(row.credit_cost) : Math.floor(Number(row.credit_cost) * 0.5);
    const refundPercent = isFullRefund ? 100 : 50;
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const bookingUpdate = db.prepare(
      `UPDATE bookings
         SET status = 'Cancelled', refund_amount = ?, cancelled_at = ?
         WHERE id = ? AND status = 'Booked'`
    ).run(refundAmount, nowIso, bookingId);
    if (Number(bookingUpdate.changes) !== 1) {
      throw new AppRuleError("Session status changed concurrently; cancellation aborted.", 409);
    }
    db.prepare("UPDATE availability_slots SET is_booked = 0 WHERE id = ?").run(row.slot_id);
    db.prepare(
      `INSERT INTO transactions (id, user_id, booking_id, type, amount, description, created_at)
       VALUES (?, ?, ?, 'Refund', ?, ?, ?)`
    ).run(
      makeId("TX"),
      row.learner_id,
      bookingId,
      refundAmount,
      `${refundPercent}% refund for cancelling "${row.skill_title}" (${bookingId})`,
      nowIso
    );
    syncWalletFromLedger(row.learner_id);
    addNotification({
      userId: row.learner_id,
      type: "booking_cancelled",
      title: "Session Cancelled & Refunded",
      message: `Cancelled "${row.skill_title}". ${refundAmount} credit${refundAmount === 1 ? "" : "s"} (${refundPercent}% policy) refunded to your wallet.`,
      relatedId: bookingId,
      createdAt: nowIso
    });
    addNotification({
      userId: row.mentor_id,
      type: "mentee_cancelled",
      title: "Session Cancelled by Learner",
      message: `${row.learner_name} cancelled "${row.skill_title}". The time slot is available again.`,
      relatedId: bookingId,
      createdAt: nowIso
    });
    return { refundAmount, refundPercent };
  });
  const updated = getBookingById(bookingId);
  if (!updated) {
    throw new AppRuleError("Cancelled booking could not be loaded.", 500);
  }
  return { booking: updated, ...result };
}
function completeBookingRule(params) {
  const { bookingId, mentorId } = params;
  runInTransaction(() => {
    const row = db.prepare(
      `SELECT b.*, s.start_time, o.title AS skill_title, u_l.name AS learner_name
         FROM bookings b
         JOIN availability_slots s ON s.id = b.slot_id
         JOIN skill_offers o ON o.id = b.offer_id
         JOIN users u_l ON u_l.id = b.learner_id
         WHERE b.id = ?`
    ).get(bookingId);
    if (!row) {
      throw new AppRuleError("Booking not found.", 404);
    }
    if (row.mentor_id !== mentorId) {
      throw new AppRuleError("Only the offer mentor can mark this session complete.", 403);
    }
    if (row.status === "Cancelled") {
      throw new AppRuleError("Cancelled sessions cannot be completed.", 400, "CANCELLED_COMPLETION");
    }
    if (row.status === "Completed") {
      throw new AppRuleError(
        "This session is already completed. Duplicate earnings are blocked.",
        409,
        "ALREADY_COMPLETED"
      );
    }
    const startMs = new Date(row.start_time).getTime();
    if (Date.now() < startMs) {
      throw new AppRuleError(
        "Session cannot be completed before its scheduled start time.",
        400,
        "EARLY_COMPLETION"
      );
    }
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const updateRes = db.prepare(
      `UPDATE bookings
         SET status = 'Completed', completed_at = ?
         WHERE id = ? AND status = 'Booked'`
    ).run(nowIso, bookingId);
    if (Number(updateRes.changes) !== 1) {
      throw new AppRuleError("Session could not be marked complete.", 409);
    }
    db.prepare(
      `INSERT INTO transactions (id, user_id, booking_id, type, amount, description, created_at)
       VALUES (?, ?, ?, 'Mentor Earning', ?, ?, ?)`
    ).run(
      makeId("TX"),
      row.mentor_id,
      bookingId,
      Number(row.credit_cost),
      `Earned from mentoring "${row.skill_title}" with ${row.learner_name}`,
      nowIso
    );
    syncWalletFromLedger(row.mentor_id);
    addNotification({
      userId: row.mentor_id,
      type: "credits_earned",
      title: "Credits Earned",
      message: `Completed "${row.skill_title}" with ${row.learner_name}. +${row.credit_cost} credit${row.credit_cost === 1 ? "" : "s"} added to your wallet.`,
      relatedId: bookingId,
      createdAt: nowIso
    });
    addNotification({
      userId: row.learner_id,
      type: "session_completed",
      title: "Session Completed",
      message: `Your session "${row.skill_title}" was marked complete. Leave a 1\u20135 star rating in My Sessions.`,
      relatedId: bookingId,
      createdAt: nowIso
    });
  });
  const updated = getBookingById(bookingId);
  if (!updated) {
    throw new AppRuleError("Completed booking could not be loaded.", 500);
  }
  return updated;
}
function rateBookingRule(params) {
  const { bookingId, learnerId, rating, comment } = params;
  const cleanRating = Math.round(Number(rating));
  if (!Number.isInteger(cleanRating) || cleanRating < 1 || cleanRating > 5) {
    throw new AppRuleError("Rating must be an integer between 1 and 5 stars.", 400);
  }
  const reviewId = runInTransaction(() => {
    const booking = db.prepare(
      `SELECT b.*, o.title AS skill_title, u_l.name AS learner_name
         FROM bookings b
         JOIN skill_offers o ON o.id = b.offer_id
         JOIN users u_l ON u_l.id = b.learner_id
         WHERE b.id = ?`
    ).get(bookingId);
    if (!booking) {
      throw new AppRuleError("Session booking not found.", 404);
    }
    if (booking.learner_id !== learnerId) {
      throw new AppRuleError("Only the session learner can submit a rating.", 403);
    }
    if (booking.status !== "Completed") {
      throw new AppRuleError("You can only rate sessions after they are completed.", 400);
    }
    const existingReview = db.prepare("SELECT id FROM reviews WHERE booking_id = ?").get(bookingId);
    if (existingReview) {
      throw new AppRuleError("You have already rated this session.", 409, "DUPLICATE_RATING");
    }
    const id = makeId("RV");
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    db.prepare(
      `INSERT INTO reviews (id, booking_id, offer_id, learner_id, mentor_id, rating, comment, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(
      id,
      bookingId,
      booking.offer_id,
      learnerId,
      booking.mentor_id,
      cleanRating,
      comment.trim(),
      nowIso
    );
    const stats = db.prepare(
      `SELECT AVG(rating) AS avg_rating, COUNT(*) AS cnt
         FROM reviews
         WHERE offer_id = ?`
    ).get(booking.offer_id);
    db.prepare("UPDATE skill_offers SET avg_rating = ?, review_count = ? WHERE id = ?").run(
      Number(Number(stats.avg_rating || 0).toFixed(2)),
      Number(stats.cnt || 0),
      booking.offer_id
    );
    addNotification({
      userId: booking.mentor_id,
      type: "review_received",
      title: "New Session Review",
      message: `${booking.learner_name} rated "${booking.skill_title}" ${cleanRating}/5 stars.`,
      relatedId: booking.offer_id,
      createdAt: nowIso
    });
    return id;
  });
  const reviewRow = db.prepare(
    `SELECT r.*, u.name AS learner_name, u.avatar AS learner_avatar
       FROM reviews r
       JOIN users u ON u.id = r.learner_id
       WHERE r.id = ?`
  ).get(reviewId);
  return mapReview(reviewRow);
}
function assertMentorCanPublish(userId, targetCohort = "same_and_juniors") {
  const mentor = db.prepare(
    `SELECT id, college_id, college_name, verification_status, verified_admission_year, verified_graduation_year
       FROM users WHERE id = ?`
  ).get(userId);
  if (!mentor) {
    throw new AppRuleError("Mentor profile not found.", 404);
  }
  if (mentor.college_id !== PRIMARY_COLLEGE.id) {
    throw new AppRuleError(
      `Only verified students of ${PRIMARY_COLLEGE.name} can publish mentor offers in this college community.`,
      403,
      "DIFFERENT_COLLEGE_MENTOR"
    );
  }
  if (mentor.verification_status !== "verified" || mentor.verified_admission_year == null || mentor.verified_graduation_year == null) {
    throw new AppRuleError(
      "You must complete student college verification before registering as a mentor.",
      403,
      "UNVERIFIED_MENTOR"
    );
  }
  if (targetCohort === "include_seniors") {
    throw new AppRuleError(
      "Junior or same-batch students cannot register to mentor senior batches. Mentors can only teach their own batch or junior batches.",
      403,
      "JUNIOR_MENTOR_FORBIDDEN"
    );
  }
  const latestJuniorAdm = db.prepare(
    "SELECT MAX(verified_admission_year) AS max_adm FROM users WHERE college_id = ? AND verification_status = 'verified'"
  ).get(PRIMARY_COLLEGE.id);
  const hasJuniorBatches = latestJuniorAdm?.max_adm != null && Number(mentor.verified_admission_year) < Number(latestJuniorAdm.max_adm);
  if (!hasJuniorBatches && targetCohort !== "same_and_juniors") {
    throw new AppRuleError(
      "Junior batch students cannot mentor senior batch students.",
      403,
      "JUNIOR_MENTOR_FORBIDDEN"
    );
  }
}
function registerMentorRule(params) {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(params.userId);
  if (!user) {
    throw new AppRuleError("Student profile not found.", 404);
  }
  const submittedCollege = params.collegeName.trim();
  if (submittedCollege.toLowerCase() !== PRIMARY_COLLEGE.name.toLowerCase()) {
    throw new AppRuleError(
      `Mentor registration rejected: "${submittedCollege}" is outside ${PRIMARY_COLLEGE.name}. External tutors and other college students are excluded.`,
      403,
      "DIFFERENT_COLLEGE_MENTOR"
    );
  }
  if (params.targetCohort === "include_seniors") {
    throw new AppRuleError(
      "Junior batch students cannot become mentors for senior students.",
      403,
      "JUNIOR_MENTOR_FORBIDDEN"
    );
  }
  assertMentorCanPublish(params.userId, params.targetCohort);
  runInTransaction(() => {
    db.prepare(
      `UPDATE users
       SET university_name = ?, course = ?, department = ?, academic_year = ?, student_id = ?, is_mentor_registered = 1
       WHERE id = ?`
    ).run(
      params.universityName.trim() || PRIMARY_COLLEGE.universityName,
      params.course.trim() || String(user.course),
      params.department.trim() || String(user.department),
      params.academicYear.trim() || String(user.academic_year),
      params.studentId.trim() || String(user.student_id),
      params.userId
    );
  });
  return getUserProfile(params.userId);
}
function createOfferRule(params) {
  const title = params.title.trim();
  const description = params.description.trim();
  const category = params.category.trim();
  const level = params.level;
  const duration = Number(params.duration);
  const creditCost = Number(params.creditCost);
  if (title.length < 4) {
    throw new AppRuleError("Skill title must be at least 4 characters.", 400);
  }
  if (description.length < 15) {
    throw new AppRuleError("Description must be at least 15 characters.", 400);
  }
  if (!SKILL_CATEGORIES.includes(category)) {
    throw new AppRuleError("Please choose a valid skill category.", 400);
  }
  if (!SKILL_LEVELS.includes(level)) {
    throw new AppRuleError("Skill level must be Beginner, Intermediate, or Advanced.", 400);
  }
  if (duration !== 30 && duration !== 60) {
    throw new AppRuleError("Session duration must be 30 or 60 minutes.", 400);
  }
  if (!Number.isInteger(creditCost) || creditCost < 1 || creditCost > 5) {
    throw new AppRuleError("Credit cost must be between 1 and 5 credits.", 400);
  }
  if (!Array.isArray(params.slots) || params.slots.length === 0) {
    throw new AppRuleError("At least one future availability time slot is required.", 400);
  }
  assertMentorCanPublish(params.mentorId, params.targetCohort ?? "same_and_juniors");
  const nowMs = Date.now();
  const normalizedSlots = [];
  const seenTimes = /* @__PURE__ */ new Set();
  for (const s of params.slots) {
    const startMs = new Date(s.startTime).getTime();
    if (Number.isNaN(startMs)) {
      throw new AppRuleError("Invalid slot date/time format.", 400);
    }
    if (startMs <= nowMs) {
      throw new AppRuleError("All initial availability slots must be in the future.", 400);
    }
    const isoStart = new Date(startMs).toISOString();
    if (seenTimes.has(isoStart)) continue;
    seenTimes.add(isoStart);
    const isoEnd = new Date(startMs + duration * 60 * 1e3).toISOString();
    normalizedSlots.push({ startTime: isoStart, endTime: isoEnd });
  }
  if (normalizedSlots.length === 0) {
    throw new AppRuleError("At least one valid future time slot is required.", 400);
  }
  const offerId = runInTransaction(() => {
    const id = makeId("OFR");
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    db.prepare(
      `INSERT INTO skill_offers (id, mentor_id, title, description, category, level, duration, credit_cost, avg_rating, review_count, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)`
    ).run(id, params.mentorId, title, description, category, level, duration, creditCost, nowIso);
    db.prepare("UPDATE users SET is_mentor_registered = 1 WHERE id = ?").run(params.mentorId);
    for (const slot of normalizedSlots) {
      db.prepare(
        `INSERT INTO availability_slots (id, offer_id, start_time, end_time, is_booked)
         VALUES (?, ?, ?, ?, 0)`
      ).run(makeId("SLT"), id, slot.startTime, slot.endTime);
    }
    return id;
  });
  const offer = getOfferById(offerId, params.mentorId);
  if (!offer) {
    throw new AppRuleError("Offer created but could not be loaded.", 500);
  }
  return offer;
}
function updateOfferRule(params) {
  const title = params.title.trim();
  const description = params.description.trim();
  const category = params.category.trim();
  const level = params.level;
  const duration = Number(params.duration);
  const creditCost = Number(params.creditCost);
  if (title.length < 4) throw new AppRuleError("Title must be at least 4 characters.", 400);
  if (description.length < 15) {
    throw new AppRuleError("Description must be at least 15 characters.", 400);
  }
  if (!SKILL_CATEGORIES.includes(category)) {
    throw new AppRuleError("Invalid category.", 400);
  }
  if (!SKILL_LEVELS.includes(level)) {
    throw new AppRuleError("Invalid skill level.", 400);
  }
  if (duration !== 30 && duration !== 60) {
    throw new AppRuleError("Duration must be 30 or 60 minutes.", 400);
  }
  if (!Number.isInteger(creditCost) || creditCost < 1 || creditCost > 5) {
    throw new AppRuleError("Credit cost must be between 1 and 5 credits.", 400);
  }
  assertMentorCanPublish(params.mentorId);
  runInTransaction(() => {
    const existing = db.prepare("SELECT id, mentor_id FROM skill_offers WHERE id = ?").get(params.offerId);
    if (!existing) throw new AppRuleError("Skill offer not found.", 404);
    if (existing.mentor_id !== params.mentorId) {
      throw new AppRuleError("Only the offer mentor can edit this offer.", 403);
    }
    db.prepare(
      `UPDATE skill_offers
       SET title = ?, description = ?, category = ?, level = ?, duration = ?, credit_cost = ?
       WHERE id = ?`
    ).run(title, description, category, level, duration, creditCost, params.offerId);
    const unbookedSlots = db.prepare("SELECT id, start_time FROM availability_slots WHERE offer_id = ? AND is_booked = 0").all(params.offerId);
    for (const sl of unbookedSlots) {
      const endIso2 = new Date(
        new Date(sl.start_time).getTime() + duration * 60 * 1e3
      ).toISOString();
      db.prepare("UPDATE availability_slots SET end_time = ? WHERE id = ?").run(endIso2, sl.id);
    }
  });
  const updated = getOfferById(params.offerId, params.mentorId);
  if (!updated) throw new AppRuleError("Offer not found after update.", 500);
  return updated;
}
function addOfferSlotRule(params) {
  assertMentorCanPublish(params.mentorId);
  const startMs = new Date(params.startTime).getTime();
  if (Number.isNaN(startMs)) {
    throw new AppRuleError("Invalid slot date/time.", 400);
  }
  if (startMs <= Date.now()) {
    throw new AppRuleError("New availability slots must be in the future.", 400);
  }
  const slotId = runInTransaction(() => {
    const offer = db.prepare("SELECT id, mentor_id, duration FROM skill_offers WHERE id = ?").get(params.offerId);
    if (!offer) throw new AppRuleError("Skill offer not found.", 404);
    if (offer.mentor_id !== params.mentorId) {
      throw new AppRuleError("Only the offer mentor can add slots.", 403);
    }
    const isoStart = new Date(startMs).toISOString();
    const isoEnd = new Date(startMs + Number(offer.duration) * 60 * 1e3).toISOString();
    const duplicate = db.prepare("SELECT id FROM availability_slots WHERE offer_id = ? AND start_time = ?").get(params.offerId, isoStart);
    if (duplicate) {
      throw new AppRuleError("This exact time slot already exists for this offer.", 409);
    }
    const id = makeId("SLT");
    db.prepare(
      `INSERT INTO availability_slots (id, offer_id, start_time, end_time, is_booked)
       VALUES (?, ?, ?, ?, 0)`
    ).run(id, params.offerId, isoStart, isoEnd);
    return id;
  });
  const row = db.prepare("SELECT * FROM availability_slots WHERE id = ?").get(slotId);
  return mapSlot(row);
}
function removeOfferSlotRule(params) {
  runInTransaction(() => {
    const slot = db.prepare(
      `SELECT s.id, s.is_booked, o.mentor_id
         FROM availability_slots s
         JOIN skill_offers o ON o.id = s.offer_id
         WHERE s.id = ?`
    ).get(params.slotId);
    if (!slot) throw new AppRuleError("Time slot not found.", 404);
    if (slot.mentor_id !== params.mentorId) {
      throw new AppRuleError("Only the offer mentor can remove this slot.", 403);
    }
    if (Number(slot.is_booked) === 1) {
      throw new AppRuleError("Cannot remove a slot that currently has an active booking.", 400);
    }
    db.prepare("DELETE FROM availability_slots WHERE id = ?").run(params.slotId);
  });
}
function createMemberRule(params) {
  const name = params.name.trim();
  const email = params.email.trim().toLowerCase();
  const title = params.title.trim() || "PWIOI Student";
  const location = params.location.trim() || "PWIOI Bengaluru Campus";
  const bio = params.bio.trim() || "Exploring peer mentorship and skill exchange on SkillSwap at PWIOI.";
  const collegeName = params.collegeName?.trim() || PRIMARY_COLLEGE.name;
  const isPrimaryCollege = collegeName.toLowerCase() === PRIMARY_COLLEGE.name.toLowerCase();
  const collegeId = isPrimaryCollege ? PRIMARY_COLLEGE.id : `col_ext_${collegeName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
  const universityName = params.universityName?.trim() || PRIMARY_COLLEGE.universityName;
  const course = params.course?.trim() || COLLEGE_COURSES[0];
  const department = params.department?.trim() || COLLEGE_DEPARTMENTS[0];
  const academicYear = params.academicYear?.trim() || ACADEMIC_YEARS[0];
  const admissionYear = Math.min(2030, Math.max(2018, Number(params.admissionYear || 2026)));
  const graduationYear = Math.max(
    admissionYear + 2,
    Math.min(2035, Number(params.graduationYear || admissionYear + 4))
  );
  const batch = String(admissionYear);
  const studentId = params.studentId?.trim() || makeId("STU");
  const collegeEmail = (params.collegeEmail ?? email).trim().toLowerCase();
  const hasInstitutionalEmail = isPrimaryCollege && collegeEmail.endsWith(`@${PRIMARY_COLLEGE.emailDomain}`);
  const verificationStatus = hasInstitutionalEmail ? "verified" : "unverified";
  const verificationMethod = hasInstitutionalEmail ? "college_email" : "none";
  if (name.length < 2) throw new AppRuleError("Name must be at least 2 characters.", 400);
  if (!email.includes("@")) throw new AppRuleError("Please enter a valid email address.", 400);
  const userId = runInTransaction(() => {
    const dup = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (dup) throw new AppRuleError("A member with this email already exists.", 409);
    const id = makeId("USR").toLowerCase();
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const avatarPool = [
      "/src/assets/images/avatar_aarav_1797243212561.jpg",
      "/src/assets/images/avatar_priya_1797243211754.jpg",
      "/src/assets/images/avatar_marcus_1797243213363.jpg",
      "/src/assets/images/avatar_elena_1797243212651.jpg",
      "/src/assets/images/avatar_kenji_1797243212511.jpg",
      "/src/assets/images/avatar_sofia_1797243213617.jpg"
    ];
    const avatar = avatarPool[Math.floor(Math.random() * avatarPool.length)];
    db.prepare(
      `INSERT INTO users (
        id, name, email, avatar, title, location, bio,
        college_id, college_name, university_name, course, department, academic_year,
        admission_year, batch, graduation_year, student_id, college_email,
        verification_status, verification_method, verified_admission_year, verified_graduation_year,
        is_mentor_registered, experience_level, is_demo, skills_known, skills_interested, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'Intermediate', 0, '[]', '[]', ?)`
    ).run(
      id,
      name,
      email,
      avatar,
      title,
      location,
      bio,
      collegeId,
      collegeName,
      universityName,
      course,
      department,
      academicYear,
      admissionYear,
      batch,
      graduationYear,
      studentId,
      collegeEmail,
      verificationStatus,
      verificationMethod,
      hasInstitutionalEmail ? admissionYear : null,
      hasInstitutionalEmail ? graduationYear : null,
      nowIso
    );
    db.prepare(
      `INSERT INTO wallets (user_id, initial_credits, balance, updated_at)
       VALUES (?, ?, ?, ?)`
    ).run(id, INITIAL_MEMBER_CREDITS, INITIAL_MEMBER_CREDITS, nowIso);
    grantInitialSignupBonus(id, nowIso);
    syncWalletFromLedger(id);
    addNotification({
      userId: id,
      type: "welcome",
      title: "Welcome to SkillSwap",
      message: hasInstitutionalEmail ? `Your college email verified your ${batch} batch membership and unlocked ${INITIAL_MEMBER_CREDITS} free starting credits.` : `Your account started with ${INITIAL_MEMBER_CREDITS} free credits. Complete college student verification in Profile to exchange skills.`,
      createdAt: nowIso
    });
    return id;
  });
  return getUserProfile(userId);
}
function requestCollegeEmailVerificationRule(userId, collegeEmailRaw) {
  const collegeEmail = collegeEmailRaw.trim().toLowerCase();
  if (!collegeEmail.endsWith(`@${PRIMARY_COLLEGE.emailDomain}`)) {
    throw new AppRuleError(
      `Institutional email must end with @${PRIMARY_COLLEGE.emailDomain}. Use Admin Verification if your college does not issue institutional emails.`,
      400,
      "INVALID_COLLEGE_EMAIL"
    );
  }
  const user = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
  if (!user) throw new AppRuleError("Member not found.", 404);
  const code = String(Math.floor(1e5 + Math.random() * 9e5));
  db.prepare(
    `UPDATE users
     SET college_email = ?, email_verification_code = ?, college_id = ?, college_name = ?, university_name = ?
     WHERE id = ?`
  ).run(
    collegeEmail,
    code,
    PRIMARY_COLLEGE.id,
    PRIMARY_COLLEGE.name,
    PRIMARY_COLLEGE.universityName,
    userId
  );
  return { codePreview: code, collegeEmail };
}
function confirmCollegeEmailVerificationRule(userId, codeRaw) {
  const code = codeRaw.trim();
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  if (!user) throw new AppRuleError("Member not found.", 404);
  if (!user.email_verification_code || String(user.email_verification_code) !== code) {
    throw new AppRuleError("Invalid college verification code.", 400, "INVALID_VERIFICATION_CODE");
  }
  const admYear = Number(user.admission_year);
  const gradYear = Number(user.graduation_year);
  db.prepare(
    `UPDATE users
     SET verification_status = 'verified',
         verification_method = 'college_email',
         verified_admission_year = ?,
         verified_graduation_year = ?,
         email_verification_code = NULL
     WHERE id = ?`
  ).run(admYear, gradYear, userId);
  addNotification({
    userId,
    type: "verification",
    title: "College Student Verified",
    message: `Verified ${PRIMARY_COLLEGE.name} student (${admYear} batch) via institutional email.`
  });
  return getUserProfile(userId);
}
function submitAdminVerificationRule(params) {
  const user = db.prepare("SELECT id, name FROM users WHERE id = ?").get(params.userId);
  if (!user) throw new AppRuleError("Member not found.", 404);
  const collegeName = params.collegeName.trim();
  const studentId = params.studentId.trim();
  if (!collegeName || !studentId) {
    throw new AppRuleError("College name and student ID are required for verification.", 400);
  }
  const id = makeId("VR");
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  runInTransaction(() => {
    db.prepare(
      `INSERT INTO verification_requests (
        id, user_id, college_name, university_name, course, department,
        admission_year, graduation_year, student_id, college_email, status, notes, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?)`
    ).run(
      id,
      params.userId,
      collegeName,
      params.universityName.trim() || PRIMARY_COLLEGE.universityName,
      params.course.trim() || COLLEGE_COURSES[0],
      params.department.trim() || COLLEGE_DEPARTMENTS[0],
      Number(params.admissionYear),
      Number(params.graduationYear),
      studentId,
      params.collegeEmail.trim(),
      nowIso
    );
    db.prepare(
      `UPDATE users
       SET verification_status = CASE WHEN verification_status = 'verified' THEN 'verified' ELSE 'pending' END
       WHERE id = ?`
    ).run(params.userId);
  });
  return getVerificationRequests().find((r) => r.id === id);
}
function reviewVerificationRequestRule(params) {
  const reqRow = db.prepare("SELECT * FROM verification_requests WHERE id = ?").get(params.requestId);
  if (!reqRow) throw new AppRuleError("Verification request not found.", 404);
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const isSamePrimaryCollege = String(reqRow.college_name).trim().toLowerCase() === PRIMARY_COLLEGE.name.toLowerCase();
  if (params.action === "approve" && !isSamePrimaryCollege) {
    throw new AppRuleError(
      `Cannot approve "${String(reqRow.college_name)}" for the ${PRIMARY_COLLEGE.name} campus exchange.`,
      403,
      "DIFFERENT_COLLEGE_MENTOR"
    );
  }
  runInTransaction(() => {
    const newStatus = params.action === "approve" ? "approved" : "rejected";
    db.prepare(
      `UPDATE verification_requests
       SET status = ?, notes = ?, reviewed_at = ?
       WHERE id = ?`
    ).run(newStatus, params.notes?.trim() ?? "", nowIso, params.requestId);
    if (params.action === "approve") {
      const adm = Number(reqRow.admission_year);
      const grad = Number(reqRow.graduation_year);
      db.prepare(
        `UPDATE users
         SET college_id = ?,
             college_name = ?,
             university_name = ?,
             course = ?,
             department = ?,
             admission_year = ?,
             batch = ?,
             graduation_year = ?,
             student_id = ?,
             verification_status = 'verified',
             verification_method = 'admin_approved',
             verified_admission_year = ?,
             verified_graduation_year = ?
         WHERE id = ?`
      ).run(
        PRIMARY_COLLEGE.id,
        PRIMARY_COLLEGE.name,
        String(reqRow.university_name),
        String(reqRow.course),
        String(reqRow.department),
        adm,
        String(adm),
        grad,
        String(reqRow.student_id),
        adm,
        grad,
        String(reqRow.user_id)
      );
      addNotification({
        userId: String(reqRow.user_id),
        type: "verification",
        title: "Admin Approved Student Verification",
        message: `Your ${PRIMARY_COLLEGE.name} (${adm} batch) academic profile is now verified.`,
        relatedId: params.requestId,
        createdAt: nowIso
      });
    } else {
      db.prepare(
        `UPDATE users
         SET verification_status = CASE WHEN verification_status = 'verified' THEN 'verified' ELSE 'unverified' END
         WHERE id = ?`
      ).run(String(reqRow.user_id));
    }
  });
  return getVerificationRequests().find((r) => r.id === params.requestId);
}
function claimSignupBonusRule(userId) {
  return runInTransaction(() => {
    const user = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
    if (!user) throw new AppRuleError("Member not found.", 404, "USER_NOT_FOUND");
    grantInitialSignupBonus(userId);
    return syncWalletFromLedger(userId);
  });
}
function updateProfileRule(params) {
  const name = params.name.trim();
  if (name.length < 2) throw new AppRuleError("Display name must be at least 2 characters.", 400);
  runInTransaction(() => {
    const existing = db.prepare("SELECT id, course, department, academic_year, student_id, experience_level FROM users WHERE id = ?").get(params.userId);
    if (!existing) throw new AppRuleError("Member not found.", 404);
    const nextExp = params.experienceLevel && SKILL_LEVELS.includes(params.experienceLevel) ? params.experienceLevel : existing.experience_level;
    db.prepare(
      `UPDATE users
       SET name = ?, title = ?, location = ?, bio = ?, course = ?, department = ?, academic_year = ?, student_id = ?, experience_level = ?, skills_known = ?, skills_interested = ?
       WHERE id = ?`
    ).run(
      name,
      params.title.trim(),
      params.location.trim(),
      params.bio.trim(),
      params.course?.trim() || existing.course,
      params.department?.trim() || existing.department,
      params.academicYear?.trim() || existing.academic_year,
      params.studentId?.trim() || existing.student_id,
      nextExp,
      JSON.stringify(params.skillsKnown.map((s) => s.trim()).filter(Boolean)),
      JSON.stringify(params.skillsInterested.map((s) => s.trim()).filter(Boolean)),
      params.userId
    );
    db.prepare("DELETE FROM user_interests WHERE user_id = ? AND interest_type = 'topic'").run(
      params.userId
    );
    for (const cat of params.interestCategories) {
      if (SKILL_CATEGORIES.includes(cat)) {
        db.prepare(
          `INSERT OR IGNORE INTO user_interests (id, user_id, category, interest_type)
           VALUES (?, ?, ?, 'topic')`
        ).run(makeId("INT"), params.userId, cat);
      }
    }
  });
  return getUserProfile(params.userId);
}
function mapSlot(row) {
  return {
    id: String(row.id),
    offerId: String(row.offer_id),
    startTime: String(row.start_time),
    endTime: String(row.end_time),
    isBooked: Number(row.is_booked) === 1
  };
}
function mapReview(row) {
  return {
    id: String(row.id),
    bookingId: String(row.booking_id),
    offerId: String(row.offer_id),
    learnerId: String(row.learner_id),
    learnerName: String(row.learner_name),
    learnerAvatar: String(row.learner_avatar),
    mentorId: String(row.mentor_id),
    rating: Number(row.rating),
    comment: String(row.comment ?? ""),
    isDemo: Number(row.is_demo) === 1,
    createdAt: String(row.created_at)
  };
}
function getUserProfile(userId) {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  if (!row) throw new AppRuleError("Member not found.", 404);
  const interestRows = db.prepare("SELECT * FROM user_interests WHERE user_id = ?").all(userId);
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    avatar: String(row.avatar),
    title: String(row.title),
    location: String(row.location),
    bio: String(row.bio),
    collegeId: String(row.college_id),
    collegeName: String(row.college_name),
    universityName: String(row.university_name),
    course: String(row.course),
    department: String(row.department),
    academicYear: String(row.academic_year),
    admissionYear: Number(row.admission_year),
    batch: String(row.verified_admission_year ?? row.admission_year),
    graduationYear: Number(row.graduation_year),
    studentId: String(row.student_id),
    collegeEmail: String(row.college_email ?? ""),
    verificationStatus: row.verification_status,
    verificationMethod: row.verification_method,
    verifiedAdmissionYear: row.verified_admission_year != null ? Number(row.verified_admission_year) : null,
    verifiedGraduationYear: row.verified_graduation_year != null ? Number(row.verified_graduation_year) : null,
    isMentorRegistered: Number(row.is_mentor_registered) === 1,
    experienceLevel: row.experience_level || "Intermediate",
    isDemo: Number(row.is_demo) === 1,
    skillsKnown: safeParseStringArray(row.skills_known),
    skillsInterested: safeParseStringArray(row.skills_interested),
    interests: interestRows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      category: String(r.category),
      interestType: r.interest_type
    })),
    createdAt: String(row.created_at)
  };
}
function getVerificationRequests() {
  const rows = db.prepare(
    `SELECT vr.*, u.name AS user_name
       FROM verification_requests vr
       JOIN users u ON u.id = vr.user_id
       ORDER BY CASE WHEN vr.status = 'pending' THEN 0 ELSE 1 END, vr.created_at DESC`
  ).all();
  return rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    userName: String(r.user_name),
    collegeName: String(r.college_name),
    universityName: String(r.university_name),
    course: String(r.course),
    department: String(r.department),
    admissionYear: Number(r.admission_year),
    graduationYear: Number(r.graduation_year),
    studentId: String(r.student_id),
    collegeEmail: String(r.college_email ?? ""),
    status: r.status,
    notes: String(r.notes ?? ""),
    createdAt: String(r.created_at),
    reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null
  }));
}
function getAllOffers(viewerUserId) {
  const viewer = viewerUserId ? db.prepare(
    `SELECT id, college_id, verification_status, verified_admission_year, verified_graduation_year
           FROM users WHERE id = ?`
  ).get(viewerUserId) : void 0;
  const rows = db.prepare(
    `SELECT o.*,
              u.name AS mentor_name,
              u.avatar AS mentor_avatar,
              u.title AS mentor_title,
              u.bio AS mentor_bio,
              u.skills_known AS mentor_skills_known,
              u.experience_level AS mentor_experience_level,
              u.is_demo AS mentor_is_demo,
              u.college_id AS mentor_college_id,
              u.college_name AS mentor_college_name,
              u.university_name AS mentor_university_name,
              u.course AS mentor_course,
              u.department AS mentor_department,
              u.academic_year AS mentor_academic_year,
              u.admission_year AS mentor_admission_year,
              u.graduation_year AS mentor_graduation_year,
              u.verification_status AS mentor_verification_status,
              u.verified_admission_year AS mentor_verified_admission_year,
              u.verified_graduation_year AS mentor_verified_graduation_year,
              EXISTS(SELECT 1 FROM reviews r WHERE r.offer_id = o.id AND r.is_demo = 1) AS has_demo_reviews
       FROM skill_offers o
       JOIN users u ON u.id = o.mentor_id
       ORDER BY o.avg_rating DESC, o.created_at DESC`
  ).all();
  const allSlots = db.prepare("SELECT * FROM availability_slots ORDER BY start_time ASC").all();
  const slotsByOffer = /* @__PURE__ */ new Map();
  for (const s of allSlots) {
    const mapped = mapSlot(s);
    const list = slotsByOffer.get(mapped.offerId) ?? [];
    list.push(mapped);
    slotsByOffer.set(mapped.offerId, list);
  }
  const nowMs = Date.now();
  const result = [];
  for (const row of rows) {
    let seniorityBadge = "SAME BATCH";
    if (viewer) {
      const eligibility = evaluateMentorEligibility(viewer, {
        id: String(row.mentor_id),
        college_id: String(row.mentor_college_id),
        verification_status: String(row.mentor_verification_status),
        verified_admission_year: row.mentor_verified_admission_year != null ? Number(row.mentor_verified_admission_year) : null,
        verified_graduation_year: row.mentor_verified_graduation_year != null ? Number(row.mentor_verified_graduation_year) : null
      });
      if (!eligibility.allowed) {
        continue;
      }
      seniorityBadge = eligibility.seniorityBadge ?? "SAME BATCH";
    }
    const offerSlots = slotsByOffer.get(String(row.id)) ?? [];
    const futureAvailable = offerSlots.filter(
      (s) => !s.isBooked && new Date(s.startTime).getTime() > nowMs
    );
    const verifiedAdm = Number(row.mentor_verified_admission_year ?? row.mentor_admission_year);
    const verifiedGrad = Number(row.mentor_verified_graduation_year ?? row.mentor_graduation_year);
    result.push({
      id: String(row.id),
      mentorId: String(row.mentor_id),
      mentorName: String(row.mentor_name),
      mentorAvatar: String(row.mentor_avatar),
      mentorTitle: String(row.mentor_title),
      mentorBio: String(row.mentor_bio ?? ""),
      mentorSkills: safeParseStringArray(row.mentor_skills_known),
      mentorExperienceLevel: row.mentor_experience_level || "Intermediate",
      mentorIsDemo: Number(row.mentor_is_demo) === 1,
      mentorCollegeId: String(row.mentor_college_id),
      mentorCollegeName: String(row.mentor_college_name),
      mentorUniversityName: String(row.mentor_university_name),
      mentorCourse: String(row.mentor_course),
      mentorDepartment: String(row.mentor_department),
      mentorAcademicYear: String(row.mentor_academic_year),
      mentorBatch: String(verifiedAdm),
      mentorAdmissionYear: verifiedAdm,
      mentorGraduationYear: verifiedGrad,
      mentorVerificationStatus: row.mentor_verification_status,
      seniorityBadge,
      title: String(row.title),
      description: String(row.description),
      category: String(row.category),
      level: row.level,
      duration: Number(row.duration),
      creditCost: Number(row.credit_cost),
      avgRating: Number(row.avg_rating),
      reviewCount: Number(row.review_count),
      isDemo: Number(row.is_demo) === 1,
      hasDemoReviews: Number(row.has_demo_reviews) === 1,
      createdAt: String(row.created_at),
      slots: offerSlots,
      availableSlotCount: futureAvailable.length,
      isFullyBooked: futureAvailable.length === 0
    });
  }
  return result;
}
function getOfferById(offerId, viewerUserId) {
  const all = getAllOffers(viewerUserId);
  return all.find((o) => o.id === offerId) ?? null;
}
function hydrateBookings(whereClause, param) {
  const rows = db.prepare(
    `SELECT
        b.*,
        s.start_time,
        s.end_time,
        o.duration,
        o.title AS skill_title,
        o.category AS skill_category,
        o.level AS skill_level,
        um.name AS mentor_name,
        um.avatar AS mentor_avatar,
        um.title AS mentor_title,
        ul.name AS learner_name,
        ul.avatar AS learner_avatar,
        ul.title AS learner_title
      FROM bookings b
      JOIN availability_slots s ON s.id = b.slot_id
      JOIN skill_offers o ON o.id = b.offer_id
      JOIN users um ON um.id = b.mentor_id
      JOIN users ul ON ul.id = b.learner_id
      WHERE ${whereClause}
      ORDER BY s.start_time ASC`
  ).all(param);
  const reviews = db.prepare(
    `SELECT r.*, u.name AS learner_name, u.avatar AS learner_avatar
       FROM reviews r
       JOIN users u ON u.id = r.learner_id`
  ).all();
  const reviewByBooking = /* @__PURE__ */ new Map();
  for (const r of reviews) {
    const mapped = mapReview(r);
    reviewByBooking.set(mapped.bookingId, mapped);
  }
  return rows.map((row) => ({
    id: String(row.id),
    offerId: String(row.offer_id),
    slotId: String(row.slot_id),
    learnerId: String(row.learner_id),
    mentorId: String(row.mentor_id),
    status: row.status,
    creditCost: Number(row.credit_cost),
    refundAmount: Number(row.refund_amount),
    createdAt: String(row.created_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
    cancelledAt: row.cancelled_at ? String(row.cancelled_at) : null,
    startTime: String(row.start_time),
    endTime: String(row.end_time),
    duration: Number(row.duration),
    skillTitle: String(row.skill_title),
    skillCategory: String(row.skill_category),
    skillLevel: row.skill_level,
    mentorName: String(row.mentor_name),
    mentorAvatar: String(row.mentor_avatar),
    mentorTitle: String(row.mentor_title),
    learnerName: String(row.learner_name),
    learnerAvatar: String(row.learner_avatar),
    learnerTitle: String(row.learner_title),
    review: reviewByBooking.get(String(row.id)) ?? null
  }));
}
function getBookingById(bookingId) {
  const list = hydrateBookings("b.id = ?", bookingId);
  return list[0] ?? null;
}
function getLeaderboard(viewerUserId) {
  const viewer = viewerUserId ? db.prepare(
    `SELECT id, college_id, verification_status, verified_admission_year, verified_graduation_year
           FROM users WHERE id = ?`
  ).get(viewerUserId) : void 0;
  const rows = db.prepare(
    `SELECT
        u.id AS mentor_id,
        u.name AS mentor_name,
        u.avatar AS mentor_avatar,
        u.title AS mentor_title,
        u.college_id AS mentor_college_id,
        u.college_name AS mentor_college_name,
        u.department AS mentor_department,
        u.course AS mentor_course,
        u.admission_year AS mentor_admission_year,
        u.verification_status AS mentor_verification_status,
        u.experience_level AS mentor_experience_level,
        u.is_demo AS mentor_is_demo,
        u.verified_admission_year AS mentor_verified_admission_year,
        u.verified_graduation_year AS mentor_verified_graduation_year,
        COUNT(DISTINCT CASE WHEN b.status = 'Completed' THEN b.id END) AS completed_sessions,
        COALESCE(
          (SELECT SUM(t.amount) FROM transactions t WHERE t.user_id = u.id AND t.type = 'Mentor Earning'),
          0
        ) AS total_credits_earned,
        COALESCE(
          (SELECT AVG(r.rating) FROM reviews r WHERE r.mentor_id = u.id),
          0
        ) AS avg_rating,
        COALESCE(
          (SELECT COUNT(*) FROM reviews r WHERE r.mentor_id = u.id),
          0
        ) AS review_count,
        (SELECT COUNT(*) FROM skill_offers o WHERE o.mentor_id = u.id) AS active_offer_count
      FROM users u
      LEFT JOIN bookings b ON b.mentor_id = u.id
      WHERE u.college_id = ?
        AND u.verification_status = 'verified'
      GROUP BY u.id
      ORDER BY completed_sessions DESC, avg_rating DESC, total_credits_earned DESC, u.name ASC`
  ).all(PRIMARY_COLLEGE.id);
  return rows.filter((r) => {
    if (!viewer) return true;
    if (viewer.college_id !== PRIMARY_COLLEGE.id) return false;
    const eligibility = evaluateMentorEligibility(viewer, {
      id: String(r.mentor_id),
      college_id: String(r.mentor_college_id),
      verification_status: String(r.mentor_verification_status),
      verified_admission_year: r.mentor_verified_admission_year != null ? Number(r.mentor_verified_admission_year) : null,
      verified_graduation_year: r.mentor_verified_graduation_year != null ? Number(r.mentor_verified_graduation_year) : null
    });
    return eligibility.allowed;
  }).map((r) => {
    let seniorityBadge = null;
    if (viewer && viewer.verified_admission_year != null && r.mentor_verified_admission_year != null) {
      seniorityBadge = Number(r.mentor_verified_admission_year) === Number(viewer.verified_admission_year) ? "SAME BATCH" : "SENIOR";
    }
    const isDemo = Number(r.mentor_is_demo) === 1;
    return {
      mentorId: String(r.mentor_id),
      mentorName: String(r.mentor_name),
      mentorAvatar: String(r.mentor_avatar),
      mentorTitle: String(r.mentor_title),
      mentorBatch: String(r.mentor_verified_admission_year ?? r.mentor_admission_year),
      mentorDepartment: String(r.mentor_department),
      mentorCourse: String(r.mentor_course),
      mentorVerificationStatus: r.mentor_verification_status,
      mentorCollegeName: String(r.mentor_college_name),
      mentorExperienceLevel: r.mentor_experience_level || "Intermediate",
      mentorIsDemo: isDemo,
      isDemoStats: isDemo,
      seniorityBadge,
      completedSessions: Number(r.completed_sessions),
      avgRating: Number(Number(r.avg_rating || 0).toFixed(2)),
      reviewCount: Number(r.review_count),
      totalCreditsEarned: Number(r.total_credits_earned),
      activeOfferCount: Number(r.active_offer_count)
    };
  });
}
function getRecommendationsForUser(userId, offers, userProfile) {
  const bookedCatRows = db.prepare(
    `SELECT o.category, COUNT(*) AS cnt
       FROM bookings b
       JOIN skill_offers o ON o.id = b.offer_id
       WHERE b.learner_id = ?
       GROUP BY o.category
       ORDER BY cnt DESC`
  ).all(userId);
  const bookedCategoryCounts = /* @__PURE__ */ new Map();
  for (const r of bookedCatRows) {
    bookedCategoryCounts.set(r.category, Number(r.cnt));
  }
  const interestCats = new Set(userProfile.interests.map((i) => i.category));
  const alreadyBookedOfferIds = new Set(
    db.prepare("SELECT offer_id FROM bookings WHERE learner_id = ? AND status = 'Booked'").all(userId).map((r) => r.offer_id)
  );
  const candidates = offers.filter(
    (o) => o.mentorId !== userId && !o.isFullyBooked && !alreadyBookedOfferIds.has(o.id)
  );
  const scored = candidates.map((offer) => {
    const bookedCount = bookedCategoryCounts.get(offer.category) ?? 0;
    let score = offer.avgRating * 2 + (offer.reviewCount > 0 ? 1 : 0);
    let reason = `${offer.seniorityBadge === "SENIOR" ? "Senior Mentor" : "Same Batch"} \xB7 ${offer.category}`;
    if (bookedCount > 0) {
      score += 50 + bookedCount * 10;
      reason = `Based on your ${bookedCount} previous ${offer.category} booking${bookedCount > 1 ? "s" : ""}`;
    } else if (interestCats.has(offer.category)) {
      score += 25;
      reason = `Matches your ${offer.category} learning interest`;
    }
    return { offer, reason, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 4);
}
function getBootstrapData(userId) {
  const memberRows = db.prepare("SELECT id FROM users ORDER BY created_at ASC, name ASC").all();
  if (memberRows.length === 0) {
    throw new AppRuleError("No members exist in database.", 500);
  }
  const resolvedUserId = userId && memberRows.some((m) => m.id === userId) ? userId : memberRows[0].id;
  ensureUpcomingReminders(resolvedUserId);
  const members = memberRows.map((m) => getUserProfile(m.id));
  const currentUser = members.find((m) => m.id === resolvedUserId) ?? members[0];
  const wallet = syncWalletFromLedger(currentUser.id);
  const txRows = db.prepare(
    `SELECT t.*, o.title AS offer_title
       FROM transactions t
       LEFT JOIN bookings b ON b.id = t.booking_id
       LEFT JOIN skill_offers o ON o.id = b.offer_id
       WHERE t.user_id = ?
       ORDER BY t.created_at DESC`
  ).all(currentUser.id);
  const transactions = txRows.map((t) => ({
    id: String(t.id),
    userId: String(t.user_id),
    bookingId: t.booking_id ? String(t.booking_id) : null,
    type: t.type,
    amount: Number(t.amount),
    description: String(t.description),
    createdAt: String(t.created_at),
    offerTitle: t.offer_title ? String(t.offer_title) : null
  }));
  const offers = getAllOffers(currentUser.id);
  const myBookings = hydrateBookings("b.learner_id = ?", currentUser.id);
  const mentorBookings = hydrateBookings("b.mentor_id = ?", currentUser.id);
  const notifRows = db.prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 40").all(currentUser.id);
  const notifications = notifRows.map((n) => ({
    id: String(n.id),
    userId: String(n.user_id),
    type: String(n.type),
    title: String(n.title),
    message: String(n.message),
    relatedId: n.related_id ? String(n.related_id) : null,
    isRead: Number(n.is_read) === 1,
    createdAt: String(n.created_at)
  }));
  const allReviews = db.prepare(
    `SELECT r.*, u.name AS learner_name, u.avatar AS learner_avatar
       FROM reviews r
       JOIN users u ON u.id = r.learner_id
       ORDER BY r.created_at DESC`
  ).all();
  const reviewsByOffer = {};
  for (const r of allReviews) {
    const mapped = mapReview(r);
    if (!reviewsByOffer[mapped.offerId]) reviewsByOffer[mapped.offerId] = [];
    reviewsByOffer[mapped.offerId].push(mapped);
  }
  const leaderboard = getLeaderboard(currentUser.id);
  const recommendations = getRecommendationsForUser(currentUser.id, offers, currentUser);
  const verificationRequests = getVerificationRequests();
  return {
    members,
    currentUser,
    wallet,
    transactions,
    offers,
    myBookings,
    mentorBookings,
    notifications,
    leaderboard,
    recommendations,
    reviewsByOffer,
    verificationRequests
  };
}

// server/seed.ts
function addHours(baseMs, hours) {
  return new Date(baseMs + hours * 60 * 60 * 1e3).toISOString();
}
function addDaysAtHour(baseDate, daysOffset, hourUtc) {
  const d = new Date(
    Date.UTC(
      baseDate.getUTCFullYear(),
      baseDate.getUTCMonth(),
      baseDate.getUTCDate() + daysOffset,
      hourUtc,
      0,
      0,
      0
    )
  );
  return d.toISOString();
}
function endIso(startIso, durationMinutes) {
  return new Date(new Date(startIso).getTime() + durationMinutes * 60 * 1e3).toISOString();
}
function seedDatabase(forceReset = false) {
  if (!forceReset) {
    const existingCount = db.prepare("SELECT COUNT(*) AS cnt FROM users").get();
    const pwioiRow = db.prepare("SELECT id FROM colleges WHERE id = ?").get(PRIMARY_COLLEGE.id);
    if (Number(existingCount.cnt) > 0 && pwioiRow?.id === PRIMARY_COLLEGE.id) {
      return;
    }
    forceReset = Number(existingCount.cnt) > 0;
  }
  runInTransaction(() => {
    if (forceReset) {
      db.exec(`
        DELETE FROM verification_requests;
        DELETE FROM notifications;
        DELETE FROM reviews;
        DELETE FROM transactions;
        DELETE FROM bookings;
        DELETE FROM availability_slots;
        DELETE FROM skill_offers;
        DELETE FROM user_interests;
        DELETE FROM wallets;
        DELETE FROM users;
        DELETE FROM colleges;
      `);
    }
    db.prepare(
      `INSERT INTO colleges (id, name, university_name, email_domain, is_primary)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      PRIMARY_COLLEGE.id,
      PRIMARY_COLLEGE.name,
      PRIMARY_COLLEGE.universityName,
      PRIMARY_COLLEGE.emailDomain,
      1
    );
    const now = /* @__PURE__ */ new Date();
    const nowMs = now.getTime();
    const createdAt = addHours(nowMs, -240);
    const members = [
      {
        id: "usr_aarav",
        name: "Aarav Mehta",
        email: "aarav.mehta@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_aarav_1797243212561.jpg",
        title: "Full-Stack Web Developer \xB7 PWIOI SOT",
        location: "PWIOI Bengaluru Campus",
        bio: "2026 batch PWIOI School of Technology student building full-stack React, Next.js, and Node.js applications and mentoring peers on clean web architecture.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "B.Tech (SOT)",
        department: "Web & Full-Stack Engineering",
        academicYear: "2nd Year",
        admissionYear: 2026,
        graduationYear: 2030,
        studentId: "2601040067",
        collegeEmail: "aarav.mehta@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "college_email",
        verifiedAdmissionYear: 2026,
        verifiedGraduationYear: 2030,
        isMentorRegistered: 1,
        experienceLevel: "Intermediate",
        isDemo: 1,
        skillsKnown: ["React", "Next.js", "TypeScript", "Node.js", "Tailwind CSS"],
        skillsInterested: ["UI/UX Design", "AI and Machine Learning", "App Development"],
        interests: ["UI/UX Design", "AI and Machine Learning"]
      },
      {
        id: "usr_diya",
        name: "Diya Sharma",
        email: "diya.sharma@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_sofia_1797243213617.jpg",
        title: "Growth, Digital Marketing & Venture Lead \xB7 PWIOI SOM",
        location: "PWIOI Bengaluru Campus",
        bio: "2026 batch PWIOI School of Management student helping campus founders validate MVPs, run SEO/performance ad campaigns, and sharpen pitch decks.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "BBA (SOM)",
        department: "Media, Marketing & Entrepreneurship",
        academicYear: "2nd Year",
        admissionYear: 2026,
        graduationYear: 2029,
        studentId: "2602010112",
        collegeEmail: "diya.sharma@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "college_email",
        verifiedAdmissionYear: 2026,
        verifiedGraduationYear: 2029,
        isMentorRegistered: 1,
        experienceLevel: "Intermediate",
        isDemo: 1,
        skillsKnown: ["Digital Marketing", "SEO & Meta Ads", "Startup Validation", "Pitch Decks"],
        skillsInterested: ["Web Development", "Video Editing"],
        interests: ["Web Development", "UI/UX Design"]
      },
      {
        id: "usr_priya",
        name: "Priya Nair",
        email: "priya.nair@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_priya_1797243211754.jpg",
        title: "UI/UX & Graphic Design Mentor \xB7 PWIOI Senior",
        location: "PWIOI Bengaluru Campus",
        bio: "2025 senior batch product and visual designer at PWIOI mentoring juniors on Figma design systems, usability audits, typography, and brand graphics.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "B.Des",
        department: "UI/UX & Graphic Design",
        academicYear: "3rd Year",
        admissionYear: 2025,
        graduationYear: 2029,
        studentId: "2503010048",
        collegeEmail: "priya.nair@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "college_email",
        verifiedAdmissionYear: 2025,
        verifiedGraduationYear: 2029,
        isMentorRegistered: 1,
        experienceLevel: "Advanced",
        isDemo: 1,
        skillsKnown: ["Figma Design Systems", "UX Research", "Brand Identity", "Typography"],
        skillsInterested: ["AI and Machine Learning", "Entrepreneurship"],
        interests: ["AI and Machine Learning", "Entrepreneurship"]
      },
      {
        id: "usr_kabir",
        name: "Kabir Deshmukh",
        email: "kabir.deshmukh@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_kenji_1797243212511.jpg",
        title: "Mobile App & Creator Media Mentor \xB7 PWIOI Senior",
        location: "PWIOI Bengaluru Campus",
        bio: "2025 senior batch PWIOI builder shipping Flutter/Kotlin mobile apps and producing campus hackathon showcase reels in Premiere Pro and DaVinci Resolve.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "B.Tech (SOT)",
        department: "App & Mobile Development",
        academicYear: "3rd Year",
        admissionYear: 2025,
        graduationYear: 2029,
        studentId: "2501040091",
        collegeEmail: "kabir.deshmukh@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "college_email",
        verifiedAdmissionYear: 2025,
        verifiedGraduationYear: 2029,
        isMentorRegistered: 1,
        experienceLevel: "Advanced",
        isDemo: 1,
        skillsKnown: ["Flutter", "React Native", "Kotlin", "Premiere Pro", "DaVinci Resolve"],
        skillsInterested: ["Entrepreneurship", "Digital Marketing"],
        interests: ["Entrepreneurship", "Digital Marketing"]
      },
      {
        id: "usr_rohan",
        name: "Rohan Kulkarni",
        email: "rohan.kulkarni@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_marcus_1797243213363.jpg",
        title: "AI, Machine Learning & Python Lead \xB7 PWIOI Senior",
        location: "PWIOI Bengaluru Campus",
        bio: "2024 senior batch AI & ML researcher at PWIOI mentoring students on PyTorch training pipelines, RAG systems, and clean Python engineering.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "B.Tech (SOT)",
        department: "AI & Machine Learning",
        academicYear: "4th Year",
        admissionYear: 2024,
        graduationYear: 2028,
        studentId: "2401020019",
        collegeEmail: "rohan.kulkarni@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "college_email",
        verifiedAdmissionYear: 2024,
        verifiedGraduationYear: 2028,
        isMentorRegistered: 1,
        experienceLevel: "Advanced",
        isDemo: 1,
        skillsKnown: ["PyTorch", "LLMs & RAG", "Scikit-Learn", "Python"],
        skillsInterested: ["Web Development", "Entrepreneurship"],
        interests: ["Web Development", "Entrepreneurship"]
      },
      {
        id: "usr_elena",
        name: "Elena Iyer",
        email: "elena.iyer@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_elena_1797243212651.jpg",
        title: "DSA, Java & C++ Systems Mentor \xB7 PWIOI Senior",
        location: "PWIOI Bengaluru Campus",
        bio: "2024 senior batch PWIOI SOT mentor helping peers master Data Structures, Dynamic Programming, C++ STL, and Java OOP for technical interviews.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "B.Tech (SOT)",
        department: "DSA & Competitive Coding",
        academicYear: "4th Year",
        admissionYear: 2024,
        graduationYear: 2028,
        studentId: "2401050031",
        collegeEmail: "elena.iyer@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "admin_approved",
        verifiedAdmissionYear: 2024,
        verifiedGraduationYear: 2028,
        isMentorRegistered: 1,
        experienceLevel: "Advanced",
        isDemo: 1,
        skillsKnown: ["Data Structures & Algorithms", "C++ STL", "Java", "Dynamic Programming"],
        skillsInterested: ["Digital Marketing", "UI/UX Design"],
        interests: ["Digital Marketing", "Entrepreneurship"]
      },
      {
        id: "usr_ananya",
        name: "Ananya Verma",
        email: "ananya.verma@pwioi.edu.in",
        avatar: "/src/assets/images/avatar_sofia_1797243213617.jpg",
        title: "1st Year BCA \xB7 PWIOI Junior Batch",
        location: "PWIOI Bengaluru Campus",
        bio: "2027 incoming PWIOI student learning from senior batches across Web, App, AI, and DSA; restricted from mentoring senior batches.",
        collegeId: PRIMARY_COLLEGE.id,
        collegeName: PRIMARY_COLLEGE.name,
        universityName: PRIMARY_COLLEGE.universityName,
        course: "BCA",
        department: "DSA & Competitive Coding",
        academicYear: "1st Year",
        admissionYear: 2027,
        graduationYear: 2030,
        studentId: "2701040084",
        collegeEmail: "ananya.verma@pwioi.edu.in",
        verificationStatus: "verified",
        verificationMethod: "college_email",
        verifiedAdmissionYear: 2027,
        verifiedGraduationYear: 2030,
        isMentorRegistered: 1,
        experienceLevel: "Beginner",
        isDemo: 1,
        skillsKnown: ["Python Basics", "C++ Syntax"],
        skillsInterested: ["Web Development", "UI/UX Design", "Data Structures and Algorithms"],
        interests: ["Web Development", "Data Structures and Algorithms"]
      }
    ];
    const insertUser = db.prepare(
      `INSERT INTO users (
        id, name, email, avatar, title, location, bio,
        college_id, college_name, university_name, course, department, academic_year,
        admission_year, batch, graduation_year, student_id, college_email,
        verification_status, verification_method, verified_admission_year, verified_graduation_year,
        is_mentor_registered, experience_level, is_demo, skills_known, skills_interested, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertWallet = db.prepare(
      `INSERT INTO wallets (user_id, initial_credits, balance, updated_at)
       VALUES (?, ?, ?, ?)`
    );
    const insertInterest = db.prepare(
      `INSERT INTO user_interests (id, user_id, category, interest_type)
       VALUES (?, ?, ?, 'topic')`
    );
    members.forEach((m, idx) => {
      insertUser.run(
        m.id,
        m.name,
        m.email,
        m.avatar,
        m.title,
        m.location,
        m.bio,
        m.collegeId,
        m.collegeName,
        m.universityName,
        m.course,
        m.department,
        m.academicYear,
        m.admissionYear,
        String(m.admissionYear),
        m.graduationYear,
        m.studentId,
        m.collegeEmail,
        m.verificationStatus,
        m.verificationMethod,
        m.verifiedAdmissionYear,
        m.verifiedGraduationYear,
        m.isMentorRegistered,
        m.experienceLevel,
        m.isDemo,
        JSON.stringify(m.skillsKnown),
        JSON.stringify(m.skillsInterested),
        addHours(nowMs, -240 + idx)
      );
      insertWallet.run(m.id, INITIAL_MEMBER_CREDITS, INITIAL_MEMBER_CREDITS, createdAt);
      grantInitialSignupBonus(m.id, addHours(nowMs, -240 + idx));
      m.interests.forEach((cat, cIdx) => {
        insertInterest.run(`INT-${m.id}-${cIdx}`, m.id, cat);
      });
    });
    const offers = [
      {
        id: "ofr_01",
        mentorId: "usr_aarav",
        title: "Full-Stack Next.js, TypeScript & REST API Architecture",
        description: "Hands-on architecture clinic covering server/client state, typed API endpoints, authentication flows, and deployment checklists.",
        category: "Web Development",
        level: "Advanced",
        duration: 60,
        creditCost: 4
      },
      {
        id: "ofr_02",
        mentorId: "usr_aarav",
        title: "React State, Hooks & Responsive Tailwind Layouts",
        description: "Debug component re-renders, structure modular hooks, and build crisp mobile-first layouts in Tailwind CSS.",
        category: "Web Development",
        level: "Intermediate",
        duration: 30,
        creditCost: 3
      },
      {
        id: "ofr_03",
        mentorId: "usr_kabir",
        title: "Cross-Platform App Development with Flutter & React Native",
        description: "Structure clean navigation stacks, offline caching, and smooth 60fps list animations for Android and iOS builds.",
        category: "App Development",
        level: "Intermediate",
        duration: 60,
        creditCost: 4
      },
      {
        id: "ofr_04",
        mentorId: "usr_kabir",
        title: "Android Kotlin Basics & Mobile API Integration",
        description: "Pair-program your first Kotlin Compose screens, form validation, and async JSON data fetching.",
        category: "App Development",
        level: "Beginner",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_05",
        mentorId: "usr_rohan",
        title: "Applied LLMs, RAG Pipelines & Model Evaluation",
        description: "Design document chunking, hybrid retrieval, and reproducible evaluation suites for real-world AI applications.",
        category: "AI and Machine Learning",
        level: "Advanced",
        duration: 60,
        creditCost: 5
      },
      {
        id: "ofr_06",
        mentorId: "usr_rohan",
        title: "PyTorch Training Loops & Gradient Debugging",
        description: "Diagnose overfitting, memory bottlenecks, and tensor shape mismatches with structured ML workflows.",
        category: "AI and Machine Learning",
        level: "Intermediate",
        duration: 30,
        creditCost: 3
      },
      {
        id: "ofr_07",
        mentorId: "usr_elena",
        title: "Trees, Graphs & Dynamic Programming Interview Prep",
        description: "Break down state transitions, BFS/DFS traversal templates, and time-space optimization for technical rounds.",
        category: "Data Structures and Algorithms",
        level: "Advanced",
        duration: 60,
        creditCost: 4
      },
      {
        id: "ofr_08",
        mentorId: "usr_elena",
        title: "Sliding Window, Two Pointers & Recursion Patterns",
        description: "Build intuition for array and string problems with dry-run walkthroughs and clean edge-case checks.",
        category: "Data Structures and Algorithms",
        level: "Intermediate",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_09",
        mentorId: "usr_elena",
        title: "Modern C++ STL & Java OOP Mastery",
        description: "Compare memory models, STL containers, Java Collections, and clean object-oriented design patterns.",
        category: "Java, Python and C++",
        level: "Intermediate",
        duration: 60,
        creditCost: 3
      },
      {
        id: "ofr_10",
        mentorId: "usr_rohan",
        title: "Clean Python Scripting & Algorithmic Problem Solving",
        description: "Master list comprehensions, generators, type hints, and Pythonic data manipulation from scratch.",
        category: "Java, Python and C++",
        level: "Beginner",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_11",
        mentorId: "usr_priya",
        title: "Figma Design Systems, Auto-Layout & Semantic Tokens",
        description: "Build scalable component libraries, light/dark color tokens, and developer-ready specs in Figma.",
        category: "UI/UX Design",
        level: "Advanced",
        duration: 60,
        creditCost: 4
      },
      {
        id: "ofr_12",
        mentorId: "usr_priya",
        title: "UX Usability Critique for Student Projects",
        description: "Live walkthrough of your web or mobile prototype to spot navigation friction and contrast/accessibility gaps.",
        category: "UI/UX Design",
        level: "Beginner",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_13",
        mentorId: "usr_priya",
        title: "Brand Identity, Poster Typography & Visual Grids",
        description: "Learn hierarchy, grid alignment, and color pairing for club posters, social creatives, and startup branding.",
        category: "Graphic Design",
        level: "Intermediate",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_14",
        mentorId: "usr_kabir",
        title: "Short-Form Video Editing, Pacing & Color Grading",
        description: "Craft crisp hackathon demos and creator reels with clean audio mixing, J-cuts, and LUT grading in Premiere/DaVinci.",
        category: "Video Editing",
        level: "Beginner",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_15",
        mentorId: "usr_diya",
        title: "SEO, Performance Ads & Campus Growth Funnels",
        description: "Plan keyword clusters, conversion landing pages, and measurable Meta/Google ad experiments on a student budget.",
        category: "Digital Marketing",
        level: "Intermediate",
        duration: 30,
        creditCost: 2
      },
      {
        id: "ofr_16",
        mentorId: "usr_diya",
        title: "Startup Idea Validation, MVP Scope & Pitch Deck Clinic",
        description: "Stress-test your campus startup problem statement, user discovery script, and 8-slide demo-day pitch.",
        category: "Entrepreneurship",
        level: "Beginner",
        duration: 60,
        creditCost: 3
      },
      {
        id: "ofr_17",
        mentorId: "usr_priya",
        title: "1-on-1 Design Case Study & Portfolio Review",
        description: "Focused critique of one UX or graphic design case study for internships and campus placements.",
        category: "UI/UX Design",
        level: "Beginner",
        duration: 30,
        creditCost: 1
      },
      {
        id: "ofr_18",
        mentorId: "usr_ananya",
        title: "First-Year Python & C++ Syntax Warmup (2027 Junior)",
        description: "Peer warmup for 2027 incoming batch students; strictly restricted from mentoring 2024\u20132026 senior batches.",
        category: "Java, Python and C++",
        level: "Beginner",
        duration: 30,
        creditCost: 1
      }
    ];
    const insertOffer = db.prepare(
      `INSERT INTO skill_offers (id, mentor_id, title, description, category, level, duration, credit_cost, avg_rating, review_count, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?)`
    );
    offers.forEach((o, i) => {
      insertOffer.run(
        o.id,
        o.mentorId,
        o.title,
        o.description,
        o.category,
        o.level,
        o.duration,
        o.creditCost,
        addHours(nowMs, -180 + i)
      );
    });
    const insertSlot = db.prepare(
      `INSERT INTO availability_slots (id, offer_id, start_time, end_time, is_booked)
       VALUES (?, ?, ?, ?, ?)`
    );
    const offerMap = new Map(offers.map((o) => [o.id, o]));
    const slotHours = [10, 14, 16, 11, 17];
    offers.forEach((o, offerIdx) => {
      if (o.id === "ofr_17") return;
      for (let d = 1; d <= 5; d++) {
        const dayOffset = d + offerIdx % 2;
        const hr = slotHours[(offerIdx + d) % slotHours.length];
        const sTime = addDaysAtHour(now, dayOffset, hr);
        const eTime = endIso(sTime, o.duration);
        insertSlot.run(`slt_${o.id}_d${d}`, o.id, sTime, eTime, 0);
      }
    });
    const specialSlots = [
      { id: "slt_hist_01", offerId: "ofr_01", startTime: addHours(nowMs, -48), isBooked: 1 },
      { id: "slt_hist_02", offerId: "ofr_15", startTime: addHours(nowMs, -36), isBooked: 1 },
      { id: "slt_hist_03", offerId: "ofr_06", startTime: addHours(nowMs, -72), isBooked: 1 },
      { id: "slt_hist_04", offerId: "ofr_11", startTime: addHours(nowMs, -52), isBooked: 1 },
      { id: "slt_hist_05", offerId: "ofr_08", startTime: addHours(nowMs, -28), isBooked: 1 },
      { id: "slt_hist_06", offerId: "ofr_03", startTime: addHours(nowMs, -60), isBooked: 1 },
      { id: "slt_ready_complete", offerId: "ofr_02", startTime: addHours(nowMs, -2), isBooked: 1 },
      { id: "slt_aarav_6h", offerId: "ofr_12", startTime: addHours(nowMs, 6), isBooked: 1 },
      { id: "slt_priya_5h", offerId: "ofr_07", startTime: addHours(nowMs, 5), isBooked: 1 },
      { id: "slt_rohan_45m", offerId: "ofr_09", startTime: addHours(nowMs, 0.75), isBooked: 1 },
      { id: "slt_ananya_future", offerId: "ofr_04", startTime: addHours(nowMs, 30), isBooked: 1 },
      { id: "slt_cancelled_01", offerId: "ofr_08", startTime: addHours(nowMs, 48), isBooked: 0 },
      { id: "slt_ananya_2", offerId: "ofr_12", startTime: addHours(nowMs, 20), isBooked: 1 },
      { id: "slt_ananya_3", offerId: "ofr_15", startTime: addHours(nowMs, 44), isBooked: 1 },
      { id: "slt_ofr17_full", offerId: "ofr_17", startTime: addHours(nowMs, 52), isBooked: 1 }
    ];
    for (const sp of specialSlots) {
      const o = offerMap.get(sp.offerId);
      insertSlot.run(sp.id, sp.offerId, sp.startTime, endIso(sp.startTime, o.duration), sp.isBooked);
    }
    const insertBooking = db.prepare(
      `INSERT INTO bookings (id, offer_id, slot_id, learner_id, mentor_id, status, credit_cost, refund_amount, created_at, completed_at, cancelled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertTx = db.prepare(
      `INSERT INTO transactions (id, user_id, booking_id, type, amount, description, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insertReview = db.prepare(
      `INSERT INTO reviews (id, booking_id, offer_id, learner_id, mentor_id, rating, comment, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
    );
    insertBooking.run(
      "BK-1001",
      "ofr_01",
      "slt_hist_01",
      "usr_diya",
      "usr_aarav",
      "Completed",
      4,
      0,
      addHours(nowMs, -72),
      addHours(nowMs, -47),
      null
    );
    insertTx.run(
      "TX-1001A",
      "usr_diya",
      "BK-1001",
      "Booking Deduction",
      -4,
      'Booked "Full-Stack Next.js, TypeScript & REST API Architecture" with Aarav Mehta',
      addHours(nowMs, -72)
    );
    insertTx.run(
      "TX-1001B",
      "usr_aarav",
      "BK-1001",
      "Mentor Earning",
      4,
      'Earned from mentoring "Full-Stack Next.js, TypeScript & REST API Architecture" with Diya Sharma',
      addHours(nowMs, -47)
    );
    insertReview.run(
      "RV-1001",
      "BK-1001",
      "ofr_01",
      "usr_diya",
      "usr_aarav",
      5,
      "[Demo Review] Clear step-by-step walkthrough of Next.js routing and typed API validation.",
      addHours(nowMs, -46)
    );
    insertBooking.run(
      "BK-1002",
      "ofr_15",
      "slt_hist_02",
      "usr_aarav",
      "usr_diya",
      "Completed",
      2,
      0,
      addHours(nowMs, -60),
      addHours(nowMs, -35),
      null
    );
    insertTx.run(
      "TX-1002A",
      "usr_aarav",
      "BK-1002",
      "Booking Deduction",
      -2,
      'Booked "SEO, Performance Ads & Campus Growth Funnels" with Diya Sharma',
      addHours(nowMs, -60)
    );
    insertTx.run(
      "TX-1002B",
      "usr_diya",
      "BK-1002",
      "Mentor Earning",
      2,
      'Earned from mentoring "SEO, Performance Ads & Campus Growth Funnels" with Aarav Mehta',
      addHours(nowMs, -35)
    );
    insertBooking.run(
      "BK-1003",
      "ofr_06",
      "slt_hist_03",
      "usr_priya",
      "usr_rohan",
      "Completed",
      3,
      0,
      addHours(nowMs, -96),
      addHours(nowMs, -71),
      null
    );
    insertTx.run(
      "TX-1003A",
      "usr_priya",
      "BK-1003",
      "Booking Deduction",
      -3,
      'Booked "PyTorch Training Loops & Gradient Debugging" with Rohan Kulkarni',
      addHours(nowMs, -96)
    );
    insertTx.run(
      "TX-1003B",
      "usr_rohan",
      "BK-1003",
      "Mentor Earning",
      3,
      'Earned from mentoring "PyTorch Training Loops & Gradient Debugging" with Priya Nair',
      addHours(nowMs, -71)
    );
    insertReview.run(
      "RV-1003",
      "BK-1003",
      "ofr_06",
      "usr_priya",
      "usr_rohan",
      5,
      "[Demo Review] Helped isolate a dataloader bottleneck and gradient scaling bug quickly.",
      addHours(nowMs, -70)
    );
    insertBooking.run(
      "BK-1004",
      "ofr_11",
      "slt_hist_04",
      "usr_diya",
      "usr_priya",
      "Completed",
      4,
      0,
      addHours(nowMs, -80),
      addHours(nowMs, -51),
      null
    );
    insertTx.run(
      "TX-1004A",
      "usr_diya",
      "BK-1004",
      "Booking Deduction",
      -4,
      'Booked "Figma Design Systems, Auto-Layout & Semantic Tokens" with Priya Nair',
      addHours(nowMs, -80)
    );
    insertTx.run(
      "TX-1004B",
      "usr_priya",
      "BK-1004",
      "Mentor Earning",
      4,
      'Earned from mentoring "Figma Design Systems, Auto-Layout & Semantic Tokens" with Diya Sharma',
      addHours(nowMs, -51)
    );
    insertReview.run(
      "RV-1004",
      "BK-1004",
      "ofr_11",
      "usr_diya",
      "usr_priya",
      5,
      "[Demo Review] Clean token naming structure that translated straight into Tailwind utilities.",
      addHours(nowMs, -50)
    );
    insertBooking.run(
      "BK-1005",
      "ofr_08",
      "slt_hist_05",
      "usr_priya",
      "usr_elena",
      "Completed",
      2,
      0,
      addHours(nowMs, -55),
      addHours(nowMs, -27),
      null
    );
    insertTx.run(
      "TX-1005A",
      "usr_priya",
      "BK-1005",
      "Booking Deduction",
      -2,
      'Booked "Sliding Window, Two Pointers & Recursion Patterns" with Elena Iyer',
      addHours(nowMs, -55)
    );
    insertTx.run(
      "TX-1005B",
      "usr_elena",
      "BK-1005",
      "Mentor Earning",
      2,
      'Earned from mentoring "Sliding Window, Two Pointers & Recursion Patterns" with Priya Nair',
      addHours(nowMs, -27)
    );
    insertReview.run(
      "RV-1005",
      "BK-1005",
      "ofr_08",
      "usr_priya",
      "usr_elena",
      4,
      "[Demo Review] Great dry-run drills for sliding window invariants and edge cases.",
      addHours(nowMs, -26)
    );
    insertBooking.run(
      "BK-1016",
      "ofr_03",
      "slt_hist_06",
      "usr_aarav",
      "usr_kabir",
      "Completed",
      4,
      0,
      addHours(nowMs, -84),
      addHours(nowMs, -59),
      null
    );
    insertTx.run(
      "TX-1016A",
      "usr_aarav",
      "BK-1016",
      "Booking Deduction",
      -4,
      'Booked "Cross-Platform App Development with Flutter & React Native" with Kabir Deshmukh',
      addHours(nowMs, -84)
    );
    insertTx.run(
      "TX-1016B",
      "usr_kabir",
      "BK-1016",
      "Mentor Earning",
      4,
      'Earned from mentoring "Cross-Platform App Development with Flutter & React Native" with Aarav Mehta',
      addHours(nowMs, -59)
    );
    insertReview.run(
      "RV-1006",
      "BK-1016",
      "ofr_03",
      "usr_aarav",
      "usr_kabir",
      5,
      "[Demo Review] Practical breakdown of state management and offline storage in Flutter.",
      addHours(nowMs, -58)
    );
    insertBooking.run(
      "BK-1006",
      "ofr_02",
      "slt_ready_complete",
      "usr_diya",
      "usr_aarav",
      "Booked",
      3,
      0,
      addHours(nowMs, -24),
      null,
      null
    );
    insertTx.run(
      "TX-1006A",
      "usr_diya",
      "BK-1006",
      "Booking Deduction",
      -3,
      'Booked "React State, Hooks & Responsive Tailwind Layouts" with Aarav Mehta',
      addHours(nowMs, -24)
    );
    insertBooking.run(
      "BK-1007",
      "ofr_12",
      "slt_aarav_6h",
      "usr_aarav",
      "usr_priya",
      "Booked",
      2,
      0,
      addHours(nowMs, -12),
      null,
      null
    );
    insertTx.run(
      "TX-1007A",
      "usr_aarav",
      "BK-1007",
      "Booking Deduction",
      -2,
      'Booked "UX Usability Critique for Student Projects" with Priya Nair',
      addHours(nowMs, -12)
    );
    insertBooking.run(
      "BK-1008",
      "ofr_07",
      "slt_priya_5h",
      "usr_priya",
      "usr_elena",
      "Booked",
      4,
      0,
      addHours(nowMs, -10),
      null,
      null
    );
    insertTx.run(
      "TX-1008A",
      "usr_priya",
      "BK-1008",
      "Booking Deduction",
      -4,
      'Booked "Trees, Graphs & Dynamic Programming Interview Prep" with Elena Iyer',
      addHours(nowMs, -10)
    );
    insertBooking.run(
      "BK-1009",
      "ofr_09",
      "slt_rohan_45m",
      "usr_rohan",
      "usr_elena",
      "Booked",
      3,
      0,
      addHours(nowMs, -8),
      null,
      null
    );
    insertTx.run(
      "TX-1009A",
      "usr_rohan",
      "BK-1009",
      "Booking Deduction",
      -3,
      'Booked "Modern C++ STL & Java OOP Mastery" with Elena Iyer',
      addHours(nowMs, -8)
    );
    const ananyaBookings = [
      {
        id: "BK-1010",
        offerId: "ofr_04",
        slotId: "slt_ananya_future",
        mentorId: "usr_kabir",
        cost: 2,
        title: "Android Kotlin Basics & Mobile API Integration",
        mentorName: "Kabir Deshmukh"
      },
      {
        id: "BK-1012",
        offerId: "ofr_12",
        slotId: "slt_ananya_2",
        mentorId: "usr_priya",
        cost: 2,
        title: "UX Usability Critique for Student Projects",
        mentorName: "Priya Nair"
      },
      {
        id: "BK-1013",
        offerId: "ofr_15",
        slotId: "slt_ananya_3",
        mentorId: "usr_diya",
        cost: 2,
        title: "SEO, Performance Ads & Campus Growth Funnels",
        mentorName: "Diya Sharma"
      }
    ];
    ananyaBookings.forEach((ab, i) => {
      const ts = addHours(nowMs, -14 + i);
      insertBooking.run(
        ab.id,
        ab.offerId,
        ab.slotId,
        "usr_ananya",
        ab.mentorId,
        "Booked",
        ab.cost,
        0,
        ts,
        null,
        null
      );
      insertTx.run(
        `TX-${ab.id}`,
        "usr_ananya",
        ab.id,
        "Booking Deduction",
        -ab.cost,
        `Booked "${ab.title}" with ${ab.mentorName}`,
        ts
      );
    });
    insertBooking.run(
      "BK-1011",
      "ofr_08",
      "slt_cancelled_01",
      "usr_diya",
      "usr_elena",
      "Cancelled",
      2,
      2,
      addHours(nowMs, -20),
      null,
      addHours(nowMs, -15)
    );
    insertTx.run(
      "TX-1011A",
      "usr_diya",
      "BK-1011",
      "Booking Deduction",
      -2,
      'Booked "Sliding Window, Two Pointers & Recursion Patterns" with Elena Iyer',
      addHours(nowMs, -20)
    );
    insertTx.run(
      "TX-1011B",
      "usr_diya",
      "BK-1011",
      "Refund",
      2,
      '100% refund for cancelling "Sliding Window, Two Pointers & Recursion Patterns" (BK-1011)',
      addHours(nowMs, -15)
    );
    insertBooking.run(
      "BK-1015",
      "ofr_17",
      "slt_ofr17_full",
      "usr_diya",
      "usr_priya",
      "Booked",
      1,
      0,
      addHours(nowMs, -4),
      null,
      null
    );
    insertTx.run(
      "TX-1015A",
      "usr_diya",
      "BK-1015",
      "Booking Deduction",
      -1,
      'Booked "1-on-1 Design Case Study & Portfolio Review" with Priya Nair',
      addHours(nowMs, -4)
    );
    db.prepare(
      `INSERT INTO verification_requests (
        id, user_id, college_name, university_name, course, department,
        admission_year, graduation_year, student_id, college_email, status, notes, created_at, reviewed_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 'PWIOI Student ID & campus registrar verified (Demo)', ?, ?)`
    ).run(
      "VR-1000",
      "usr_elena",
      PRIMARY_COLLEGE.name,
      PRIMARY_COLLEGE.universityName,
      "B.Tech (SOT)",
      "DSA & Competitive Coding",
      2024,
      2028,
      "2401050031",
      "elena.iyer@pwioi.edu.in",
      addHours(nowMs, -220),
      addHours(nowMs, -218)
    );
    const ratedOffers = db.prepare(
      `SELECT offer_id, AVG(rating) AS avg_rating, COUNT(*) AS cnt
         FROM reviews
         GROUP BY offer_id`
    ).all();
    for (const ro of ratedOffers) {
      db.prepare("UPDATE skill_offers SET avg_rating = ?, review_count = ? WHERE id = ?").run(
        Number(Number(ro.avg_rating).toFixed(2)),
        Number(ro.cnt),
        ro.offer_id
      );
    }
    for (const m of members) {
      syncWalletFromLedger(m.id);
    }
    const insertNotif = db.prepare(
      `INSERT INTO notifications (id, user_id, type, title, message, related_id, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertNotif.run(
      "NT-01",
      "usr_aarav",
      "credits_earned",
      "Credits Earned (Demo)",
      'Completed "Full-Stack Next.js, TypeScript & REST API Architecture" with Diya Sharma (PWIOI 2026 Batch). +4 credits added to your wallet.',
      "BK-1001",
      1,
      addHours(nowMs, -47)
    );
    insertNotif.run(
      "NT-02",
      "usr_aarav",
      "session_completed",
      "Rate Your Completed Session",
      'Your session "SEO, Performance Ads & Campus Growth Funnels" is complete. Share a 1\u20135 star rating in My Sessions.',
      "BK-1002",
      0,
      addHours(nowMs, -35)
    );
    insertNotif.run(
      "NT-03",
      "usr_aarav",
      "booking_confirmed",
      "Booking Confirmed",
      'Booked "UX Usability Critique for Student Projects" with Priya Nair (PWIOI 2025 Senior, BK-1007).',
      "BK-1007",
      0,
      addHours(nowMs, -12)
    );
  });
}

// server.ts
var app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
var appReadyPromise = null;
async function ensureAppReady() {
  if (!appReadyPromise) {
    appReadyPromise = (async () => {
      await ensureDbReady();
      initSchema();
      seedDatabase(false);
    })().catch((err) => {
      appReadyPromise = null;
      throw err;
    });
  }
  return appReadyPromise;
}
app.use(async (_req, _res, next) => {
  try {
    await ensureAppReady();
    next();
  } catch (err) {
    next(err);
  }
});
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowedOrigin = process.env.ALLOWED_ORIGIN || process.env.APP_URL;
  if (origin) {
    const requestHost = req.headers["x-forwarded-host"] || req.headers.host;
    const isSameOrigin = requestHost && origin.includes(String(requestHost));
    if (isSameOrigin || allowedOrigin && origin === allowedOrigin || process.env.NODE_ENV !== "production") {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
  }
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});
function handleError(err, res) {
  if (err instanceof AppRuleError) {
    res.status(err.statusCode).json({
      error: err.message,
      errorCode: err.code,
      errorParams: err.params
    });
    return;
  }
  console.error("API error:", err);
  const msg = err instanceof Error ? err.message : "Internal server error";
  res.status(500).json({ error: msg });
}
app.get("/api/health", (_req, res) => {
  try {
    const row = db.prepare("SELECT COUNT(*) AS users FROM users").get();
    res.json({
      ok: true,
      users: Number(row.users),
      env: process.env.VERCEL ? "vercel" : "node",
      driver: getDbDriverName()
    });
  } catch (err) {
    handleError(err, res);
  }
});
app.get("/api/bootstrap", (req, res) => {
  try {
    const userId = typeof req.query.userId === "string" ? req.query.userId : void 0;
    const payload = getBootstrapData(userId);
    res.json(payload);
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/users", (req, res) => {
  try {
    const body = req.body ?? {};
    const member = createMemberRule({
      name: String(body.name ?? ""),
      email: String(body.email ?? ""),
      title: String(body.title ?? ""),
      location: String(body.location ?? ""),
      bio: String(body.bio ?? ""),
      collegeName: body.collegeName != null ? String(body.collegeName) : void 0,
      universityName: body.universityName != null ? String(body.universityName) : void 0,
      course: body.course != null ? String(body.course) : void 0,
      department: body.department != null ? String(body.department) : void 0,
      academicYear: body.academicYear != null ? String(body.academicYear) : void 0,
      admissionYear: body.admissionYear != null ? Number(body.admissionYear) : void 0,
      graduationYear: body.graduationYear != null ? Number(body.graduationYear) : void 0,
      studentId: body.studentId != null ? String(body.studentId) : void 0,
      collegeEmail: body.collegeEmail != null ? String(body.collegeEmail) : void 0
    });
    res.status(201).json({ member });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/users/:userId/claim-bonus", (req, res) => {
  try {
    const { userId } = req.params;
    const wallet = claimSignupBonusRule(userId);
    res.json({ wallet });
  } catch (err) {
    handleError(err, res);
  }
});
app.put("/api/users/:userId/profile", (req, res) => {
  try {
    const { userId } = req.params;
    const body = req.body ?? {};
    const profile = updateProfileRule({
      userId,
      name: String(body.name ?? ""),
      title: String(body.title ?? ""),
      location: String(body.location ?? ""),
      bio: String(body.bio ?? ""),
      course: body.course != null ? String(body.course) : void 0,
      department: body.department != null ? String(body.department) : void 0,
      academicYear: body.academicYear != null ? String(body.academicYear) : void 0,
      studentId: body.studentId != null ? String(body.studentId) : void 0,
      experienceLevel: body.experienceLevel != null ? body.experienceLevel : void 0,
      skillsKnown: Array.isArray(body.skillsKnown) ? body.skillsKnown.map(String) : [],
      skillsInterested: Array.isArray(body.skillsInterested) ? body.skillsInterested.map(String) : [],
      interestCategories: Array.isArray(body.interestCategories) ? body.interestCategories.map(String) : []
    });
    res.json({ profile });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/users/:userId/mentor-register", (req, res) => {
  try {
    const { userId } = req.params;
    const body = req.body ?? {};
    const profile = registerMentorRule({
      userId,
      collegeName: String(body.collegeName ?? ""),
      universityName: String(body.universityName ?? ""),
      course: String(body.course ?? ""),
      department: String(body.department ?? ""),
      academicYear: String(body.academicYear ?? ""),
      admissionYear: Number(body.admissionYear),
      graduationYear: Number(body.graduationYear),
      studentId: String(body.studentId ?? ""),
      collegeEmail: String(body.collegeEmail ?? ""),
      targetCohort: body.targetCohort === "include_seniors" ? "include_seniors" : "same_and_juniors"
    });
    res.json({ profile });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/users/:userId/verify-email/request", (req, res) => {
  try {
    const { userId } = req.params;
    const { collegeEmail } = req.body ?? {};
    const result = requestCollegeEmailVerificationRule(userId, String(collegeEmail ?? ""));
    res.json(result);
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/users/:userId/verify-email/confirm", (req, res) => {
  try {
    const { userId } = req.params;
    const { code } = req.body ?? {};
    const profile = confirmCollegeEmailVerificationRule(userId, String(code ?? ""));
    res.json({ profile });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/users/:userId/verify-admin", (req, res) => {
  try {
    const { userId } = req.params;
    const body = req.body ?? {};
    const requestItem = submitAdminVerificationRule({
      userId,
      collegeName: String(body.collegeName ?? ""),
      universityName: String(body.universityName ?? ""),
      course: String(body.course ?? ""),
      department: String(body.department ?? ""),
      admissionYear: Number(body.admissionYear),
      graduationYear: Number(body.graduationYear),
      studentId: String(body.studentId ?? ""),
      collegeEmail: String(body.collegeEmail ?? "")
    });
    res.status(201).json({ request: requestItem });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/verification-requests/:requestId/review", (req, res) => {
  try {
    const { requestId } = req.params;
    const { action, notes } = req.body ?? {};
    if (action !== "approve" && action !== "reject") {
      throw new AppRuleError("Action must be 'approve' or 'reject'.", 400);
    }
    const requestItem = reviewVerificationRequestRule({
      requestId,
      action,
      notes: notes != null ? String(notes) : void 0
    });
    res.json({ request: requestItem });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/offers", (req, res) => {
  try {
    const { mentorId, title, description, category, level, duration, creditCost, targetCohort, slots } = req.body ?? {};
    const offer = createOfferRule({
      mentorId: String(mentorId ?? ""),
      title: String(title ?? ""),
      description: String(description ?? ""),
      category: String(category ?? ""),
      level: String(level ?? ""),
      duration: Number(duration),
      creditCost: Number(creditCost),
      targetCohort: targetCohort === "include_seniors" ? "include_seniors" : "same_and_juniors",
      slots: Array.isArray(slots) ? slots : []
    });
    res.status(201).json({ offer });
  } catch (err) {
    handleError(err, res);
  }
});
app.put("/api/offers/:offerId", (req, res) => {
  try {
    const { offerId } = req.params;
    const { mentorId, title, description, category, level, duration, creditCost } = req.body ?? {};
    const offer = updateOfferRule({
      offerId,
      mentorId: String(mentorId ?? ""),
      title: String(title ?? ""),
      description: String(description ?? ""),
      category: String(category ?? ""),
      level: String(level ?? ""),
      duration: Number(duration),
      creditCost: Number(creditCost)
    });
    res.json({ offer });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/offers/:offerId/slots", (req, res) => {
  try {
    const { offerId } = req.params;
    const { mentorId, startTime } = req.body ?? {};
    const slot = addOfferSlotRule({
      offerId,
      mentorId: String(mentorId ?? ""),
      startTime: String(startTime ?? "")
    });
    res.status(201).json({ slot });
  } catch (err) {
    handleError(err, res);
  }
});
app.delete("/api/slots/:slotId", (req, res) => {
  try {
    const { slotId } = req.params;
    const mentorId = String(req.body?.mentorId ?? req.query.mentorId ?? "");
    removeOfferSlotRule({ slotId, mentorId });
    res.json({ ok: true });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/bookings", (req, res) => {
  try {
    const { offerId, slotId, learnerId } = req.body ?? {};
    const booking = createBookingRule({
      offerId: String(offerId ?? ""),
      slotId: String(slotId ?? ""),
      learnerId: String(learnerId ?? "")
    });
    res.status(201).json({ booking });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/bookings/:bookingId/cancel", (req, res) => {
  try {
    const { bookingId } = req.params;
    const { actorUserId } = req.body ?? {};
    const result = cancelBookingRule({
      bookingId,
      actorUserId: String(actorUserId ?? "")
    });
    res.json(result);
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/bookings/:bookingId/complete", (req, res) => {
  try {
    const { bookingId } = req.params;
    const { mentorId } = req.body ?? {};
    const booking = completeBookingRule({
      bookingId,
      mentorId: String(mentorId ?? "")
    });
    res.json({ booking });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/bookings/:bookingId/rate", (req, res) => {
  try {
    const { bookingId } = req.params;
    const { learnerId, rating, comment } = req.body ?? {};
    const review = rateBookingRule({
      bookingId,
      learnerId: String(learnerId ?? ""),
      rating: Number(rating),
      comment: String(comment ?? "")
    });
    res.status(201).json({ review });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/notifications/read-all", (req, res) => {
  try {
    const userId = String(req.body?.userId ?? "");
    if (!userId) throw new AppRuleError("userId is required.", 400);
    db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = ?").run(userId);
    res.json({ ok: true });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/notifications/:id/read", (req, res) => {
  try {
    const { id } = req.params;
    db.prepare("UPDATE notifications SET is_read = 1 WHERE id = ?").run(id);
    res.json({ ok: true });
  } catch (err) {
    handleError(err, res);
  }
});
app.post("/api/demo/reset", (_req, res) => {
  try {
    seedDatabase(true);
    const payload = getBootstrapData("usr_aarav");
    res.json(payload);
  } catch (err) {
    handleError(err, res);
  }
});
app.use("/api/*", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});
app.use((err, _req, res, _next) => {
  handleError(err, res);
});
async function startServer() {
  await ensureAppReady();
  const PORT = Number(process.env.PORT || 3e3);
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path2.resolve(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      const indexFile = path2.join(distPath, "index.html");
      if (fs2.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send("Build output missing.");
      }
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`SkillSwap server running on http://0.0.0.0:${PORT}`);
  });
}
if (!process.env.VERCEL && !process.env.SKILLSWAP_NO_LISTEN) {
  startServer();
}

// server/vercel-entry.ts
var vercel_entry_default = app;
export {
  vercel_entry_default as default
};
