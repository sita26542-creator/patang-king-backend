"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");

const scrypt = promisify(crypto.scrypt);
const PASSWORD_COST = 16_384;
const PASSWORD_BLOCK_SIZE = 8;
const PASSWORD_PARALLELIZATION = 1;
const PASSWORD_BYTES = 64;
const PASSWORD_MIN_LENGTH = 10;
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_STAGE = 52;
const TARGET_SCORE = 12;
const MAX_PROFILE_PHOTO_BYTES = 256 * 1024;
const DAILY_CHALLENGES = [
  {
    id: "finish-stage",
    title: "Daily flight",
    description: "Complete any stage with at least 12 cuts.",
    target: 1,
    minimumScore: 12,
    rewardPoints: 25
  },
  {
    id: "high-score",
    title: "High-score flight",
    description: "Complete a stage with at least 15 cuts.",
    target: 1,
    minimumScore: 15,
    rewardPoints: 40
  },
  {
    id: "stage-streak",
    title: "Rooftop streak",
    description: "Complete two different stages today.",
    target: 2,
    minimumScore: 12,
    rewardPoints: 50
  }
];
const CHALLENGE_EVENT_TARGET = 3;
const CHALLENGE_EVENT_REWARD = 100;
const INDIA_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

class AccountError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizeDisplayName(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()
    : "";
}

function validateEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getImageDimensions(mimeType, imageData) {
  if (mimeType === "image/png" &&
      imageData.length >= 24 &&
      imageData.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return {
      width: imageData.readUInt32BE(16),
      height: imageData.readUInt32BE(20)
    };
  }
  if (mimeType !== "image/jpeg" ||
      imageData.length < 4 ||
      imageData[0] !== 0xff ||
      imageData[1] !== 0xd8) {
    return null;
  }

  const frameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset < imageData.length) {
    if (imageData[offset] !== 0xff) return null;
    while (imageData[offset] === 0xff) offset += 1;
    const marker = imageData[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > imageData.length) return null;
    const segmentLength = imageData.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > imageData.length) return null;
    if (frameMarkers.has(marker)) {
      if (segmentLength < 7) return null;
      return {
        height: imageData.readUInt16BE(offset + 3),
        width: imageData.readUInt16BE(offset + 5)
      };
    }
    offset += segmentLength;
  }
  return null;
}

function profilePhotoUrl(userId, hasProfilePhoto) {
  return hasProfilePhoto ? `/api/players/${encodeURIComponent(userId)}/avatar` : null;
}

function makePublicUser(row) {
  return {
    id: row.id,
    displayName: row.display_name,
    email: row.email,
    role: row.role,
    lastActive: row.last_active_at,
    lastStage: row.last_stage,
    highestUnlockedStage: row.highest_unlocked_stage,
    totalPoints: Number(row.total_points || 0),
    hasProfilePhoto: Boolean(row.has_profile_photo),
    profilePhotoUrl: profilePhotoUrl(row.id, Boolean(row.has_profile_photo))
  };
}

function getIndiaDate(now) {
  return new Date(now.getTime() + INDIA_OFFSET_MS).toISOString().slice(0, 10);
}

function getDailyChallenge(now) {
  const date = getIndiaDate(now);
  const dayNumber = Math.floor(Date.parse(`${date}T00:00:00.000Z`) / DAY_MS);
  return {
    ...DAILY_CHALLENGES[dayNumber % DAILY_CHALLENGES.length],
    challengeId: `daily:${date}`,
    date
  };
}

function getSeasonalEvent(now) {
  const date = getIndiaDate(now);
  let year = Number(date.slice(0, 4));
  let startsAt = `${year}-01-10T00:00:00+05:30`;
  let endsAt = `${year}-01-17T00:00:00+05:30`;
  if (now >= new Date(endsAt)) {
    year += 1;
    startsAt = `${year}-01-10T00:00:00+05:30`;
    endsAt = `${year}-01-17T00:00:00+05:30`;
  }
  const startTime = new Date(startsAt);
  const endTime = new Date(endsAt);
  const status = now < startTime ? "upcoming" : now < endTime ? "active" : "ended";
  return {
    id: `uttarayan:${year}`,
    title: `Uttarayan ${year}`,
    description: `Complete ${CHALLENGE_EVENT_TARGET} different stages during the Uttarayan event.`,
    target: CHALLENGE_EVENT_TARGET,
    minimumScore: TARGET_SCORE,
    rewardPoints: CHALLENGE_EVENT_REWARD,
    startsAt,
    endsAt,
    endsOn: `${year}-01-16`,
    status
  };
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, PASSWORD_BYTES, {
    N: PASSWORD_COST,
    r: PASSWORD_BLOCK_SIZE,
    p: PASSWORD_PARALLELIZATION,
    maxmem: 64 * 1024 * 1024
  });
  return `scrypt$${PASSWORD_COST}$${PASSWORD_BLOCK_SIZE}$${PASSWORD_PARALLELIZATION}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

async function verifyPassword(password, encodedHash) {
  const [algorithm, cost, blockSize, parallelization, saltHex, hashHex] = encodedHash.split("$");
  if (
    algorithm !== "scrypt" ||
    Number(cost) !== PASSWORD_COST ||
    Number(blockSize) !== PASSWORD_BLOCK_SIZE ||
    Number(parallelization) !== PASSWORD_PARALLELIZATION ||
    !/^[a-f0-9]{32}$/i.test(saltHex || "") ||
    !/^[a-f0-9]{128}$/i.test(hashHex || "")
  ) {
    return false;
  }
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), PASSWORD_BYTES, {
    N: PASSWORD_COST,
    r: PASSWORD_BLOCK_SIZE,
    p: PASSWORD_PARALLELIZATION,
    maxmem: 64 * 1024 * 1024
  });
  return crypto.timingSafeEqual(actual, expected);
}

function createAccountStore(options = {}) {
  if (options.databaseUrl || process.env.DATABASE_URL) {
    const { createPostgresAccountStore } = require("./accounts-postgres");
    return createPostgresAccountStore(options);
  }

  const clock = options.clock || (() => new Date());
  const databasePath = options.databasePath ||
    process.env.DATABASE_PATH ||
    path.join(__dirname, "data", "multiplayer.sqlite");
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('player', 'admin')),
      created_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      last_stage INTEGER NOT NULL DEFAULT 1 CHECK (last_stage BETWEEN 1 AND ${MAX_STAGE}),
      highest_unlocked_stage INTEGER NOT NULL DEFAULT 1 CHECK (highest_unlocked_stage BETWEEN 1 AND ${MAX_STAGE})
    );
    CREATE TABLE IF NOT EXISTS username_claims (
      normalized_name TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS profile_photos (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
      image_data BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS users_last_active_idx ON users(last_active_at);
    CREATE TABLE IF NOT EXISTS score_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      stage INTEGER NOT NULL CHECK (stage BETWEEN 1 AND ${MAX_STAGE}),
      score INTEGER NOT NULL CHECK (score BETWEEN ${TARGET_SCORE} AND 10000),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS score_events_time_idx ON score_events(created_at, user_id);
    CREATE TABLE IF NOT EXISTS challenge_progress (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      challenge_id TEXT NOT NULL,
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0),
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, challenge_id)
    );
    CREATE TABLE IF NOT EXISTS challenge_stage_credits (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      challenge_id TEXT NOT NULL,
      stage INTEGER NOT NULL CHECK (stage BETWEEN 1 AND ${MAX_STAGE}),
      score INTEGER NOT NULL CHECK (score BETWEEN ${TARGET_SCORE} AND 10000),
      credited_at TEXT NOT NULL,
      PRIMARY KEY (user_id, challenge_id, stage)
    );
    CREATE TABLE IF NOT EXISTS friend_links (
      requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (requester_id, recipient_id),
      CHECK (requester_id != recipient_id)
    );
    CREATE INDEX IF NOT EXISTS friend_links_recipient_idx ON friend_links(recipient_id, status);
  `);

  function getUserById(id) {
    return database.prepare(`
      SELECT users.*,
        COALESCE((SELECT SUM(score) FROM score_events WHERE user_id = users.id), 0) AS total_points,
        EXISTS (SELECT 1 FROM profile_photos WHERE user_id = users.id) AS has_profile_photo
      FROM users
      WHERE users.id = ?
    `).get(id);
  }

  function createSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS).toISOString();
    database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date().toISOString());
    database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(tokenHash, userId, expiresAt);
    return token;
  }

  async function seedAdmin() {
    const email = normalizeEmail(options.adminEmail || process.env.ADMIN_EMAIL);
    const password = options.adminPassword || process.env.ADMIN_PASSWORD;
    if (!email && !password) return;
    if (!validateEmail(email) || typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
      throw new Error("Set a valid ADMIN_EMAIL and an ADMIN_PASSWORD of at least 10 characters.");
    }

    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    database.prepare(`
      INSERT INTO users (id, display_name, email, password_hash, role, created_at, last_active_at)
      VALUES (?, 'Owner', ?, ?, 'admin', ?, ?)
      ON CONFLICT(email) DO UPDATE SET
        display_name = 'Owner',
        password_hash = excluded.password_hash,
        role = 'admin'
    `).run(crypto.randomUUID(), email, passwordHash, now, now);
  }

  function refreshUsernameClaims() {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec("DELETE FROM username_claims");
      const users = database.prepare("SELECT id, display_name FROM users ORDER BY created_at, id").all();
      const claimName = database.prepare(`
        INSERT OR IGNORE INTO username_claims (normalized_name, user_id)
        VALUES (?, ?)
      `);
      users.forEach((row) => {
        claimName.run(normalizeDisplayName(row.display_name), row.id);
      });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  async function register({ displayName, email, password }) {
    const normalizedEmail = normalizeEmail(email);
    const normalizedName = typeof displayName === "string" ? displayName.trim() : "";
    if (normalizedName.length < 2 || normalizedName.length > 40) {
      throw new AccountError(400, "INVALID_DISPLAY_NAME", "Display name must be 2 to 40 characters.");
    }
    if (!validateEmail(normalizedEmail)) {
      throw new AccountError(400, "INVALID_EMAIL", "Enter a valid email address.");
    }
    const usernameClaim = normalizeDisplayName(normalizedName);
    if (database.prepare("SELECT 1 FROM username_claims WHERE normalized_name = ?").get(usernameClaim)) {
      throw new AccountError(409, "DISPLAY_NAME_IN_USE", "That player name is already in use.");
    }
    if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, "utf8") > 128) {
      throw new AccountError(400, "INVALID_PASSWORD", "Password must be at least 10 characters and no more than 128 bytes.");
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare(`
        INSERT INTO users (id, display_name, email, password_hash, role, created_at, last_active_at)
        VALUES (?, ?, ?, ?, 'player', ?, ?)
      `).run(id, normalizedName, normalizedEmail, passwordHash, now, now);
      database.prepare(`
        INSERT INTO username_claims (normalized_name, user_id)
        VALUES (?, ?)
      `).run(usernameClaim, id);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      if (database.prepare("SELECT 1 FROM username_claims WHERE normalized_name = ?").get(usernameClaim)) {
        throw new AccountError(409, "DISPLAY_NAME_IN_USE", "That player name is already in use.");
      }
      if (database.prepare("SELECT 1 FROM users WHERE email = ?").get(normalizedEmail)) {
        throw new AccountError(409, "EMAIL_IN_USE", "An account with that email already exists.");
      }
      throw error;
    }

    return { token: createSession(id), user: makePublicUser(getUserById(id)) };
  }

  async function login({ email, password }) {
    const normalizedEmail = normalizeEmail(email);
    const row = database.prepare("SELECT * FROM users WHERE email = ?").get(normalizedEmail);
    if (!row || typeof password !== "string" || !(await verifyPassword(password, row.password_hash))) {
      throw new AccountError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }
    const now = new Date().toISOString();
    database.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(now, row.id);
    return {
      token: createSession(row.id),
      user: makePublicUser(getUserById(row.id))
    };
  }

  function getUserForToken(token) {
    if (typeof token !== "string" || token.length < 32 || token.length > 128) return null;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const session = database.prepare(`
      SELECT users.*, sessions.expires_at
      FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = ?
    `).get(tokenHash);
    if (!session) return null;
    if (Date.parse(session.expires_at) <= Date.now()) {
      database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    const lastActive = new Date().toISOString();
    database.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(lastActive, session.id);
    return makePublicUser(getUserById(session.id));
  }

  function logout(token) {
    if (typeof token !== "string" || token.length < 32 || token.length > 128) return;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  function saveStage(userId, stage) {
    if (!Number.isInteger(stage) || stage < 1 || stage > MAX_STAGE) {
      throw new AccountError(400, "INVALID_STAGE", "Stage must be between 1 and 52.");
    }
    const user = getUserById(userId);
    if (stage > user.highest_unlocked_stage) {
      throw new AccountError(403, "STAGE_LOCKED", "That stage has not been unlocked.");
    }
    const now = new Date().toISOString();
    database.prepare("UPDATE users SET last_stage = ?, last_active_at = ? WHERE id = ?")
      .run(stage, now, userId);
    return makePublicUser(getUserById(userId));
  }

  function recordChallengeStage(userId, challengeId, stage, score, challenge, now) {
    if (score < challenge.minimumScore) return;

    const progress = database.prepare(`
      SELECT completed_at FROM challenge_progress
      WHERE user_id = ? AND challenge_id = ?
    `).get(userId, challengeId);
    if (progress && progress.completed_at) return;

    const credit = database.prepare(`
      INSERT OR IGNORE INTO challenge_stage_credits (user_id, challenge_id, stage, score, credited_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, challengeId, stage, score, now);
    if (!credit.changes) return;

    const creditedStages = database.prepare(`
      SELECT COUNT(*) AS count FROM challenge_stage_credits
      WHERE user_id = ? AND challenge_id = ?
    `).get(userId, challengeId).count;
    const nextProgress = Math.min(challenge.target, Number(creditedStages));
    const completedAt = nextProgress >= challenge.target ? now : null;
    database.prepare(`
      INSERT INTO challenge_progress (user_id, challenge_id, progress, completed_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, challenge_id) DO UPDATE SET
        progress = excluded.progress,
        completed_at = COALESCE(challenge_progress.completed_at, excluded.completed_at),
        updated_at = excluded.updated_at
    `).run(userId, challengeId, nextProgress, completedAt, now);

    if (completedAt) {
      database.prepare(`
        INSERT INTO score_events (id, user_id, stage, score, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), userId, stage, challenge.rewardPoints, now);
    }
  }

  function getChallengeStatus(userId, challengeId) {
    const progress = database.prepare(`
      SELECT progress, completed_at FROM challenge_progress
      WHERE user_id = ? AND challenge_id = ?
    `).get(userId, challengeId);
    return {
      progress: progress ? Number(progress.progress) : 0,
      completed: Boolean(progress && progress.completed_at),
      completedAt: progress ? progress.completed_at : null
    };
  }

  function getChallenges(userId) {
    const now = clock();
    const daily = getDailyChallenge(now);
    const seasonal = getSeasonalEvent(now);
    return {
      daily: {
        ...daily,
        ...getChallengeStatus(userId, daily.challengeId)
      },
      seasonal: {
        ...seasonal,
        ...getChallengeStatus(userId, seasonal.id)
      },
      updatedAt: now.toISOString()
    };
  }

  function completeStage(userId, stage, score) {
    if (!Number.isInteger(stage) || stage < 1 || stage > MAX_STAGE) {
      throw new AccountError(400, "INVALID_STAGE", "Stage must be between 1 and 52.");
    }
    if (!Number.isInteger(score) || score < TARGET_SCORE || score > 10_000) {
      throw new AccountError(400, "TARGET_NOT_MET", "Reach the 12-cut target to complete this stage.");
    }
    const now = clock().toISOString();
    database.exec("BEGIN IMMEDIATE");
    try {
      const user = getUserById(userId);
      if (stage > user.highest_unlocked_stage) {
        throw new AccountError(403, "STAGE_LOCKED", "That stage has not been unlocked.");
      }
      const nextUnlocked = stage === user.highest_unlocked_stage
        ? Math.min(MAX_STAGE, stage + 1)
        : user.highest_unlocked_stage;
      database.prepare(`
        UPDATE users
        SET last_stage = ?, highest_unlocked_stage = ?, last_active_at = ?
        WHERE id = ?
      `).run(nextUnlocked, nextUnlocked, now, userId);
      database.prepare(`
        INSERT INTO score_events (id, user_id, stage, score, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), userId, stage, score, now);

      const daily = getDailyChallenge(new Date(now));
      database.prepare(`
        DELETE FROM challenge_stage_credits
        WHERE user_id = ? AND challenge_id LIKE 'daily:%' AND challenge_id != ?
      `).run(userId, daily.challengeId);
      database.prepare(`
        DELETE FROM challenge_progress
        WHERE user_id = ? AND challenge_id LIKE 'daily:%' AND challenge_id != ?
      `).run(userId, daily.challengeId);
      recordChallengeStage(userId, daily.challengeId, stage, score, daily, now);

      const seasonal = getSeasonalEvent(new Date(now));
      if (seasonal.status === "active") {
        recordChallengeStage(userId, seasonal.id, stage, score, seasonal, now);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return makePublicUser(getUserById(userId));
  }

  function getFriendData(userId) {
    const friends = database.prepare(`
      SELECT users.id, users.display_name AS displayName, links.created_at AS since,
        EXISTS (SELECT 1 FROM profile_photos WHERE user_id = users.id) AS hasProfilePhoto
      FROM friend_links AS links
      JOIN users ON users.id = CASE
        WHEN links.requester_id = ? THEN links.recipient_id
        ELSE links.requester_id
      END
      WHERE (links.requester_id = ? OR links.recipient_id = ?)
        AND links.status = 'accepted'
      ORDER BY users.display_name COLLATE NOCASE
    `).all(userId, userId, userId);
    const incoming = database.prepare(`
      SELECT users.id, users.display_name AS displayName, links.created_at AS requestedAt,
        EXISTS (SELECT 1 FROM profile_photos WHERE user_id = users.id) AS hasProfilePhoto
      FROM friend_links AS links
      JOIN users ON users.id = links.requester_id
      WHERE links.recipient_id = ? AND links.status = 'pending'
      ORDER BY links.created_at
    `).all(userId);
    return {
      friends: friends.map((player) => ({
        ...player,
        profilePhotoUrl: profilePhotoUrl(player.id, Boolean(player.hasProfilePhoto))
      })),
      incoming: incoming.map((player) => ({
        ...player,
        profilePhotoUrl: profilePhotoUrl(player.id, Boolean(player.hasProfilePhoto))
      }))
    };
  }

  function searchPlayers(userId, search) {
    const query = typeof search === "string" ? search.trim().normalize("NFKC") : "";
    if (query.length > 40) {
      throw new AccountError(400, "SEARCH_TOO_LONG", "Player search must be 40 characters or fewer.");
    }
    return database.prepare(`
      WITH candidates AS (
        SELECT users.id, users.display_name AS displayName,
          users.last_active_at AS lastActive,
          EXISTS (SELECT 1 FROM profile_photos WHERE user_id = users.id) AS hasProfilePhoto,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM friend_links
              WHERE status = 'accepted'
                AND ((requester_id = ? AND recipient_id = users.id)
                  OR (requester_id = users.id AND recipient_id = ?))
            ) THEN 'friend'
            WHEN EXISTS (
              SELECT 1 FROM friend_links
              WHERE requester_id = ? AND recipient_id = users.id AND status = 'pending'
            ) THEN 'pending'
            WHEN EXISTS (
              SELECT 1 FROM friend_links
              WHERE requester_id = users.id AND recipient_id = ? AND status = 'pending'
            ) THEN 'incoming'
            ELSE 'none'
          END AS friendStatus
        FROM users
        WHERE users.role = 'player' AND users.id != ?
          AND (? = '' OR INSTR(LOWER(users.display_name), LOWER(?)) > 0)
      )
      SELECT id, displayName, lastActive, friendStatus, hasProfilePhoto
      FROM candidates
      ORDER BY CASE friendStatus
        WHEN 'incoming' THEN 0
        WHEN 'friend' THEN 1
        WHEN 'pending' THEN 2
        ELSE 3
      END, lastActive DESC, displayName COLLATE NOCASE
      LIMIT 50
    `).all(userId, userId, userId, userId, userId, query, query).map((player) => ({
      ...player,
      profilePhotoUrl: profilePhotoUrl(player.id, Boolean(player.hasProfilePhoto))
    }));
  }

  function requestFriend(userId, targetIdentifier) {
    if (typeof targetIdentifier !== "string" || !targetIdentifier.trim()) {
      throw new AccountError(400, "INVALID_FRIEND", "Choose a player to add.");
    }
    const identifier = targetIdentifier.trim();
    const isUserId = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(identifier);
    let target;
    if (isUserId) {
      target = database.prepare("SELECT id FROM users WHERE id = ? AND role = 'player'").get(identifier);
    } else {
      const normalizedEmail = normalizeEmail(identifier);
      if (!validateEmail(normalizedEmail)) {
        throw new AccountError(400, "INVALID_EMAIL", "Enter a valid account email or select a player.");
      }
      target = database.prepare("SELECT id FROM users WHERE email = ? AND role = 'player'")
        .get(normalizedEmail);
    }

    const pendingCount = database.prepare(`
      SELECT COUNT(*) AS count FROM friend_links
      WHERE requester_id = ? AND status = 'pending'
    `).get(userId).count;
    if (pendingCount >= 25) {
      throw new AccountError(429, "TOO_MANY_FRIEND_REQUESTS", "You have too many pending friend requests.");
    }
    if (!target || target.id === userId) {
      return { message: "Request sent if that player account exists." };
    }

    const outgoing = database.prepare(`
      SELECT status FROM friend_links WHERE requester_id = ? AND recipient_id = ?
    `).get(userId, target.id);
    if (outgoing) return { message: "Request sent if that player account exists." };

    const incoming = database.prepare(`
      SELECT status FROM friend_links WHERE requester_id = ? AND recipient_id = ?
    `).get(target.id, userId);
    if (incoming && incoming.status === "pending") {
      database.prepare(`
        UPDATE friend_links SET status = 'accepted'
        WHERE requester_id = ? AND recipient_id = ?
      `).run(target.id, userId);
    } else if (!incoming) {
      database.prepare(`
        INSERT INTO friend_links (requester_id, recipient_id, status, created_at)
        VALUES (?, ?, 'pending', ?)
      `).run(userId, target.id, new Date().toISOString());
    }
    return { message: "Request sent if that player account exists." };
  }

  function respondToFriendRequest(userId, friendId, action) {
    if (typeof friendId !== "string" || !friendId || !["accept", "decline"].includes(action)) {
      throw new AccountError(400, "INVALID_FRIEND_REQUEST", "Choose a valid friend request action.");
    }
    const statement = action === "accept"
      ? database.prepare(`
        UPDATE friend_links SET status = 'accepted'
        WHERE requester_id = ? AND recipient_id = ? AND status = 'pending'
      `)
      : database.prepare(`
        DELETE FROM friend_links
        WHERE requester_id = ? AND recipient_id = ? AND status = 'pending'
      `);
    const result = statement.run(friendId, userId);
    if (result.changes === 0) {
      throw new AccountError(404, "FRIEND_REQUEST_NOT_FOUND", "That friend request is no longer available.");
    }
    return { ok: true };
  }

  function removeFriend(userId, friendId) {
    if (typeof friendId !== "string" || !friendId) {
      throw new AccountError(400, "INVALID_FRIEND", "Choose a valid player.");
    }
    database.prepare(`
      DELETE FROM friend_links
      WHERE ((status = 'accepted'
        AND ((requester_id = ? AND recipient_id = ?) OR (requester_id = ? AND recipient_id = ?)))
        OR (requester_id = ? AND recipient_id = ? AND status = 'pending'))
    `).run(userId, friendId, friendId, userId, userId, friendId);
    return { ok: true };
  }

  function getLeaderboard(period, userId) {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    if (period === "week") {
      start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    } else if (period === "month") {
      start.setUTCDate(1);
    } else if (period === "year") {
      start.setUTCMonth(0, 1);
    } else if (period !== "day") {
      throw new AccountError(400, "INVALID_RANKING_PERIOD", "Choose day, week, month, or year.");
    }
    const result = database.prepare(`
      WITH totals AS (
        SELECT users.id, users.display_name AS displayName,
          COALESCE(SUM(score_events.score), 0) AS points,
          EXISTS (SELECT 1 FROM profile_photos WHERE user_id = users.id) AS hasProfilePhoto
        FROM users
        LEFT JOIN score_events
          ON score_events.user_id = users.id AND score_events.created_at >= ?
        WHERE users.role = 'player'
        GROUP BY users.id
      ),
      ranked AS (
        SELECT id, displayName, points, hasProfilePhoto,
          ROW_NUMBER() OVER (ORDER BY points DESC, displayName COLLATE NOCASE, id) AS rank
        FROM totals
      )
      SELECT id, displayName, points, rank, hasProfilePhoto
      FROM ranked
      WHERE rank <= 50 OR id = ?
      ORDER BY rank
    `).all(start.toISOString(), userId);
    const viewer = result.find((player) => player.id === userId) || null;
    return {
      period,
      players: result.map((player) => ({
        rank: player.rank,
        displayName: player.displayName,
        points: player.points,
        isYou: player.id === userId,
        profilePhotoUrl: profilePhotoUrl(player.id, Boolean(player.hasProfilePhoto))
      })),
      yourRank: viewer ? viewer.rank : null,
      yourPoints: viewer ? viewer.points : 0
    };
  }

  function saveProfilePhoto(userId, mimeType, imageData) {
    if (!Buffer.isBuffer(imageData) || imageData.length === 0 || imageData.length > MAX_PROFILE_PHOTO_BYTES) {
      throw new AccountError(400, "INVALID_PROFILE_PHOTO", "Choose a JPG or PNG image under 256 KB.");
    }
    if (!["image/jpeg", "image/png"].includes(mimeType)) {
      throw new AccountError(400, "INVALID_PROFILE_PHOTO", "Profile photos must be JPG or PNG images.");
    }
    const dimensions = getImageDimensions(mimeType, imageData);
    if (
      !dimensions ||
      dimensions.width < 1 ||
      dimensions.height < 1 ||
      dimensions.width > 2048 ||
      dimensions.height > 2048
    ) {
      throw new AccountError(400, "INVALID_PROFILE_PHOTO", "That file is not a supported image.");
    }
    database.prepare(`
      INSERT INTO profile_photos (user_id, mime_type, image_data, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        mime_type = excluded.mime_type,
        image_data = excluded.image_data,
        updated_at = excluded.updated_at
    `).run(userId, mimeType, imageData, new Date().toISOString());
    return { profilePhotoUrl: profilePhotoUrl(userId, true) };
  }

  function getProfilePhoto(userId) {
    const photo = database.prepare(`
      SELECT mime_type AS mimeType, image_data AS imageData
      FROM profile_photos
      WHERE user_id = ? AND EXISTS (
        SELECT 1 FROM users WHERE id = ? AND role = 'player'
      )
    `).get(userId, userId);
    return photo ? { mimeType: photo.mimeType, imageData: Buffer.from(photo.imageData) } : null;
  }

  function listPlayers() {
    return database.prepare(`
      SELECT id, display_name AS displayName, email, last_active_at AS lastActive
      FROM users
      WHERE role = 'player'
      ORDER BY last_active_at DESC, created_at DESC
    `).all();
  }

  function countPlayers() {
    return database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'player'").get().count;
  }

  return {
    initialize: async () => {
      await seedAdmin();
      refreshUsernameClaims();
    },
    close: () => database.close(),
    register,
    login,
    getUserForToken,
    logout,
    saveStage,
    completeStage,
    getChallenges,
    getFriendData,
    searchPlayers,
    saveProfilePhoto,
    getProfilePhoto,
    requestFriend,
    respondToFriendRequest,
    removeFriend,
    getLeaderboard,
    listPlayers,
    countPlayers
  };
}

module.exports = {
  AccountError,
  MAX_PROFILE_PHOTO_BYTES,
  createAccountStore,
  internals: {
    normalizeEmail,
    normalizeDisplayName,
    validateEmail,
    getImageDimensions,
    profilePhotoUrl,
    makePublicUser,
    getDailyChallenge,
    getSeasonalEvent,
    hashPassword,
    verifyPassword,
    PASSWORD_MIN_LENGTH,
    MAX_STAGE,
    TARGET_SCORE,
    MAX_PROFILE_PHOTO_BYTES,
    CHALLENGE_EVENT_TARGET,
    CHALLENGE_EVENT_REWARD
  }
};
