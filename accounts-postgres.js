"use strict";

const crypto = require("node:crypto");
const { Pool } = require("pg");
const { AccountError, internals } = require("./accounts");

const {
  normalizeEmail,
  normalizeDisplayName,
  validateEmail,
  profilePhotoUrl,
  makePublicUser,
  getDailyChallenge,
  getSeasonalEvent,
  hashPassword,
  verifyPassword,
  PASSWORD_MIN_LENGTH,
  MAX_STAGE,
  TARGET_SCORE,
  MAX_PROFILE_PHOTO_BYTES
} = internals;
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('player', 'admin')),
    created_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    last_stage INTEGER NOT NULL DEFAULT 1 CHECK (last_stage BETWEEN 1 AND ${MAX_STAGE}),
    highest_unlocked_stage INTEGER NOT NULL DEFAULT 1 CHECK (highest_unlocked_stage BETWEEN 1 AND ${MAX_STAGE})
  )`,
  `CREATE TABLE IF NOT EXISTS username_claims (
    normalized_name TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS profile_photos (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
    image_data BYTEA NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id)",
  "CREATE INDEX IF NOT EXISTS users_last_active_idx ON users(last_active_at)",
  `CREATE TABLE IF NOT EXISTS score_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stage INTEGER NOT NULL CHECK (stage BETWEEN 1 AND ${MAX_STAGE}),
    score INTEGER NOT NULL CHECK (score BETWEEN ${TARGET_SCORE} AND 10000),
    created_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS score_events_time_idx ON score_events(created_at, user_id)",
  `CREATE TABLE IF NOT EXISTS challenge_progress (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    challenge_id TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0),
    completed_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, challenge_id)
  )`,
  `CREATE TABLE IF NOT EXISTS challenge_stage_credits (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    challenge_id TEXT NOT NULL,
    stage INTEGER NOT NULL CHECK (stage BETWEEN 1 AND ${MAX_STAGE}),
    score INTEGER NOT NULL CHECK (score BETWEEN ${TARGET_SCORE} AND 10000),
    credited_at TEXT NOT NULL,
    PRIMARY KEY (user_id, challenge_id, stage)
  )`,
  `CREATE TABLE IF NOT EXISTS friend_links (
    requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (requester_id, recipient_id),
    CHECK (requester_id != recipient_id)
  )`,
  "CREATE INDEX IF NOT EXISTS friend_links_recipient_idx ON friend_links(recipient_id, status)"
];

function createPostgresAccountStore(options = {}) {
  const databaseUrl = options.databaseUrl || process.env.DATABASE_URL;
  if (typeof databaseUrl !== "string" || !databaseUrl.startsWith("postgres")) {
    throw new Error("DATABASE_URL must be a PostgreSQL connection string.");
  }
  const parsedDatabaseUrl = new URL(databaseUrl);
  parsedDatabaseUrl.searchParams.delete("sslmode");
  const pool = options.pool || new Pool({
    connectionString: parsedDatabaseUrl.toString(),
    ssl: { rejectUnauthorized: true },
    max: 5,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000
  });
  const clock = options.clock || (() => new Date());

  async function get(sql, params = [], client = pool) {
    const result = await client.query(sql, params);
    return result.rows[0];
  }

  async function all(sql, params = [], client = pool) {
    const result = await client.query(sql, params);
    return result.rows;
  }

  async function run(sql, params = [], client = pool) {
    return client.query(sql, params);
  }

  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function getUserById(id, client = pool) {
    const user = await get("SELECT * FROM users WHERE id = $1", [id], client);
    if (!user) return null;
    const [scores, photo] = await Promise.all([
      get("SELECT COALESCE(SUM(score), 0) AS total_points FROM score_events WHERE user_id = $1", [id], client),
      get("SELECT EXISTS (SELECT 1 FROM profile_photos WHERE user_id = $1) AS has_profile_photo", [id], client)
    ]);
    return { ...user, total_points: scores.total_points, has_profile_photo: photo.has_profile_photo };
  }

  async function createSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS).toISOString();
    await run("DELETE FROM sessions WHERE expires_at <= $1", [new Date().toISOString()]);
    await run(
      "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
      [tokenHash, userId, expiresAt]
    );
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
    await run(`
      INSERT INTO users (id, display_name, email, password_hash, role, created_at, last_active_at)
      VALUES ($1, 'Owner', $2, $3, 'admin', $4, $5)
      ON CONFLICT(email) DO UPDATE SET
        display_name = 'Owner',
        password_hash = EXCLUDED.password_hash,
        role = 'admin'
    `, [crypto.randomUUID(), email, passwordHash, now, now]);
  }

  async function refreshUsernameClaims() {
    await transaction(async (client) => {
      await run("DELETE FROM username_claims", [], client);
      const users = await all("SELECT id, display_name FROM users ORDER BY created_at, id", [], client);
      for (const row of users) {
        await run(`
          INSERT INTO username_claims (normalized_name, user_id)
          VALUES ($1, $2)
          ON CONFLICT DO NOTHING
        `, [normalizeDisplayName(row.display_name), row.id], client);
      }
    });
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
    if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, "utf8") > 128) {
      throw new AccountError(400, "INVALID_PASSWORD", "Password must be at least 10 characters and no more than 128 bytes.");
    }

    const usernameClaim = normalizeDisplayName(normalizedName);
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    try {
      await transaction(async (client) => {
        if (await get("SELECT 1 FROM username_claims WHERE normalized_name = $1", [usernameClaim], client)) {
          throw new AccountError(409, "DISPLAY_NAME_IN_USE", "That player name is already in use.");
        }
        await run(`
          INSERT INTO users (id, display_name, email, password_hash, role, created_at, last_active_at)
          VALUES ($1, $2, $3, $4, 'player', $5, $6)
        `, [id, normalizedName, normalizedEmail, passwordHash, now, now], client);
        await run(`
          INSERT INTO username_claims (normalized_name, user_id) VALUES ($1, $2)
        `, [usernameClaim, id], client);
      });
    } catch (error) {
      if (error instanceof AccountError) throw error;
      if (error.code === "23505") {
        if (await get("SELECT 1 FROM username_claims WHERE normalized_name = $1", [usernameClaim])) {
          throw new AccountError(409, "DISPLAY_NAME_IN_USE", "That player name is already in use.");
        }
        if (await get("SELECT 1 FROM users WHERE email = $1", [normalizedEmail])) {
          throw new AccountError(409, "EMAIL_IN_USE", "An account with that email already exists.");
        }
      }
      throw error;
    }

    return { token: await createSession(id), user: makePublicUser(await getUserById(id)) };
  }

  async function login({ email, password }) {
    const normalizedEmail = normalizeEmail(email);
    const row = await get("SELECT * FROM users WHERE email = $1", [normalizedEmail]);
    if (!row || typeof password !== "string" || !(await verifyPassword(password, row.password_hash))) {
      throw new AccountError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }
    const now = new Date().toISOString();
    await run("UPDATE users SET last_active_at = $1 WHERE id = $2", [now, row.id]);
    return {
      token: await createSession(row.id),
      user: makePublicUser(await getUserById(row.id))
    };
  }

  async function getUserForToken(token) {
    if (typeof token !== "string" || token.length < 32 || token.length > 128) return null;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const session = await get(`
      SELECT users.*, sessions.expires_at
      FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = $1
    `, [tokenHash]);
    if (!session) return null;
    if (Date.parse(session.expires_at) <= Date.now()) {
      await run("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
      return null;
    }
    await run("UPDATE users SET last_active_at = $1 WHERE id = $2", [new Date().toISOString(), session.id]);
    return makePublicUser(await getUserById(session.id));
  }

  async function logout(token) {
    if (typeof token !== "string" || token.length < 32 || token.length > 128) return;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await run("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
  }

  async function saveStage(userId, stage) {
    if (!Number.isInteger(stage) || stage < 1 || stage > MAX_STAGE) {
      throw new AccountError(400, "INVALID_STAGE", "Stage must be between 1 and 52.");
    }
    const user = await getUserById(userId);
    if (!user || stage > user.highest_unlocked_stage) {
      throw new AccountError(403, "STAGE_LOCKED", "That stage has not been unlocked.");
    }
    await run("UPDATE users SET last_stage = $1, last_active_at = $2 WHERE id = $3",
      [stage, new Date().toISOString(), userId]);
    return makePublicUser(await getUserById(userId));
  }

  async function recordChallengeStage(userId, challengeId, stage, score, challenge, now, client) {
    if (score < challenge.minimumScore) return;
    const progress = await get(`
      SELECT completed_at FROM challenge_progress
      WHERE user_id = $1 AND challenge_id = $2
    `, [userId, challengeId], client);
    if (progress && progress.completed_at) return;

    const credit = await run(`
      INSERT INTO challenge_stage_credits (user_id, challenge_id, stage, score, credited_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT DO NOTHING
    `, [userId, challengeId, stage, score, now], client);
    if (credit.rowCount === 0) return;

    const credited = await get(`
      SELECT COUNT(*) AS count FROM challenge_stage_credits
      WHERE user_id = $1 AND challenge_id = $2
    `, [userId, challengeId], client);
    const nextProgress = Math.min(challenge.target, Number(credited.count));
    const completedAt = nextProgress >= challenge.target ? now : null;
    await run(`
      INSERT INTO challenge_progress (user_id, challenge_id, progress, completed_at, updated_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT(user_id, challenge_id) DO UPDATE SET
        progress = EXCLUDED.progress,
        completed_at = COALESCE(challenge_progress.completed_at, EXCLUDED.completed_at),
        updated_at = EXCLUDED.updated_at
    `, [userId, challengeId, nextProgress, completedAt, now], client);

    if (completedAt) {
      await run(`
        INSERT INTO score_events (id, user_id, stage, score, created_at)
        VALUES ($1, $2, $3, $4, $5)
      `, [crypto.randomUUID(), userId, stage, challenge.rewardPoints, now], client);
    }
  }

  async function getChallengeStatus(userId, challengeId) {
    const progress = await get(`
      SELECT progress, completed_at FROM challenge_progress
      WHERE user_id = $1 AND challenge_id = $2
    `, [userId, challengeId]);
    return {
      progress: progress ? Number(progress.progress) : 0,
      completed: Boolean(progress && progress.completed_at),
      completedAt: progress ? progress.completed_at : null
    };
  }

  async function getChallenges(userId) {
    const now = clock();
    const daily = getDailyChallenge(now);
    const seasonal = getSeasonalEvent(now);
    const [dailyStatus, seasonalStatus] = await Promise.all([
      getChallengeStatus(userId, daily.challengeId),
      getChallengeStatus(userId, seasonal.id)
    ]);
    return {
      daily: { ...daily, ...dailyStatus },
      seasonal: { ...seasonal, ...seasonalStatus },
      updatedAt: now.toISOString()
    };
  }

  async function completeStage(userId, stage, score) {
    if (!Number.isInteger(stage) || stage < 1 || stage > MAX_STAGE) {
      throw new AccountError(400, "INVALID_STAGE", "Stage must be between 1 and 52.");
    }
    if (!Number.isInteger(score) || score < TARGET_SCORE || score > 10_000) {
      throw new AccountError(400, "TARGET_NOT_MET", "Reach the 12-cut target to complete this stage.");
    }
    const now = clock().toISOString();
    await transaction(async (client) => {
      const user = await getUserById(userId, client);
      if (!user || stage > user.highest_unlocked_stage) {
        throw new AccountError(403, "STAGE_LOCKED", "That stage has not been unlocked.");
      }
      const nextUnlocked = stage === user.highest_unlocked_stage
        ? Math.min(MAX_STAGE, stage + 1)
        : user.highest_unlocked_stage;
      await run(`
        UPDATE users
        SET last_stage = $1, highest_unlocked_stage = $2, last_active_at = $3
        WHERE id = $4
      `, [nextUnlocked, nextUnlocked, now, userId], client);
      await run(`
        INSERT INTO score_events (id, user_id, stage, score, created_at)
        VALUES ($1, $2, $3, $4, $5)
      `, [crypto.randomUUID(), userId, stage, score, now], client);

      const daily = getDailyChallenge(new Date(now));
      await run(`
        DELETE FROM challenge_stage_credits
        WHERE user_id = $1 AND challenge_id LIKE 'daily:%' AND challenge_id != $2
      `, [userId, daily.challengeId], client);
      await run(`
        DELETE FROM challenge_progress
        WHERE user_id = $1 AND challenge_id LIKE 'daily:%' AND challenge_id != $2
      `, [userId, daily.challengeId], client);
      await recordChallengeStage(userId, daily.challengeId, stage, score, daily, now, client);

      const seasonal = getSeasonalEvent(new Date(now));
      if (seasonal.status === "active") {
        await recordChallengeStage(userId, seasonal.id, stage, score, seasonal, now, client);
      }
    });
    return makePublicUser(await getUserById(userId));
  }

  async function getFriendData(userId) {
    const friends = await all(`
      SELECT u.id, u.display_name AS "displayName", links.created_at AS since
      FROM friend_links AS links
      JOIN users AS u ON u.id = CASE
        WHEN links.requester_id = $1 THEN links.recipient_id
        ELSE links.requester_id
      END
      WHERE (links.requester_id = $1 OR links.recipient_id = $1)
        AND links.status = 'accepted'
      ORDER BY LOWER(u.display_name)
    `, [userId]);
    const incoming = await all(`
      SELECT u.id, u.display_name AS "displayName", links.created_at AS "requestedAt"
      FROM friend_links AS links
      JOIN users AS u ON u.id = links.requester_id
      WHERE links.recipient_id = $1 AND links.status = 'pending'
      ORDER BY links.created_at
    `, [userId]);
    const playerIds = [...new Set([...friends, ...incoming].map((player) => player.id))];
    let photoIds = new Set();
    if (playerIds.length) {
      const placeholders = playerIds.map((_, index) => `$${index + 1}`).join(", ");
      const photos = await all(`SELECT user_id FROM profile_photos WHERE user_id IN (${placeholders})`, playerIds);
      photoIds = new Set(photos.map((photo) => photo.user_id));
    }
    const withPhotoUrl = (player) => ({
      ...player,
      profilePhotoUrl: profilePhotoUrl(player.id, photoIds.has(player.id))
    });
    return { friends: friends.map(withPhotoUrl), incoming: incoming.map(withPhotoUrl) };
  }

  async function searchPlayers(userId, search) {
    const query = typeof search === "string" ? search.trim().normalize("NFKC") : "";
    if (query.length > 40) {
      throw new AccountError(400, "SEARCH_TOO_LONG", "Player search must be 40 characters or fewer.");
    }
    const rows = await all(`
      WITH candidates AS (
        SELECT users.id, users.display_name AS "displayName",
          users.last_active_at AS "lastActive",
          EXISTS (SELECT 1 FROM profile_photos WHERE user_id = users.id) AS "hasProfilePhoto",
          CASE
            WHEN EXISTS (
              SELECT 1 FROM friend_links
              WHERE status = 'accepted'
                AND ((requester_id = $1 AND recipient_id = users.id)
                  OR (requester_id = users.id AND recipient_id = $1))
            ) THEN 'friend'
            WHEN EXISTS (
              SELECT 1 FROM friend_links
              WHERE requester_id = $1 AND recipient_id = users.id AND status = 'pending'
            ) THEN 'pending'
            WHEN EXISTS (
              SELECT 1 FROM friend_links
              WHERE requester_id = users.id AND recipient_id = $1 AND status = 'pending'
            ) THEN 'incoming'
            ELSE 'none'
          END AS "friendStatus"
        FROM users
        WHERE users.role = 'player' AND users.id != $1
          AND ($2 = '' OR STRPOS(LOWER(users.display_name), LOWER($2)) > 0)
      )
      SELECT id, "displayName", "lastActive", "friendStatus", "hasProfilePhoto"
      FROM candidates
      ORDER BY CASE "friendStatus"
        WHEN 'incoming' THEN 0
        WHEN 'friend' THEN 1
        WHEN 'pending' THEN 2
        ELSE 3
      END, "lastActive" DESC, LOWER("displayName")
      LIMIT 50
    `, [userId, query]);
    return rows.map((player) => ({
      ...player,
      profilePhotoUrl: profilePhotoUrl(player.id, Boolean(player.hasProfilePhoto))
    }));
  }

  async function requestFriend(userId, targetIdentifier) {
    if (typeof targetIdentifier !== "string" || !targetIdentifier.trim()) {
      throw new AccountError(400, "INVALID_FRIEND", "Choose a player to add.");
    }
    const identifier = targetIdentifier.trim();
    const isUserId = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(identifier);
    let target;
    if (isUserId) {
      target = await get("SELECT id FROM users WHERE id = $1 AND role = 'player'", [identifier]);
    } else {
      const normalizedEmail = normalizeEmail(identifier);
      if (!validateEmail(normalizedEmail)) {
        throw new AccountError(400, "INVALID_EMAIL", "Enter a valid account email or select a player.");
      }
      target = await get("SELECT id FROM users WHERE email = $1 AND role = 'player'", [normalizedEmail]);
    }
    const pending = await get(`
      SELECT COUNT(*) AS count FROM friend_links
      WHERE requester_id = $1 AND status = 'pending'
    `, [userId]);
    if (Number(pending.count) >= 25) {
      throw new AccountError(429, "TOO_MANY_FRIEND_REQUESTS", "You have too many pending friend requests.");
    }
    if (!target || target.id === userId) {
      return { message: "Request sent if that player account exists." };
    }
    const outgoing = await get(`
      SELECT status FROM friend_links WHERE requester_id = $1 AND recipient_id = $2
    `, [userId, target.id]);
    if (outgoing) return { message: "Request sent if that player account exists." };
    const incoming = await get(`
      SELECT status FROM friend_links WHERE requester_id = $1 AND recipient_id = $2
    `, [target.id, userId]);
    if (incoming && incoming.status === "pending") {
      await run(`
        UPDATE friend_links SET status = 'accepted'
        WHERE requester_id = $1 AND recipient_id = $2
      `, [target.id, userId]);
    } else if (!incoming) {
      await run(`
        INSERT INTO friend_links (requester_id, recipient_id, status, created_at)
        VALUES ($1, $2, 'pending', $3)
      `, [userId, target.id, new Date().toISOString()]);
    }
    return { message: "Request sent if that player account exists." };
  }

  async function respondToFriendRequest(userId, friendId, action) {
    if (typeof friendId !== "string" || !friendId || !["accept", "decline"].includes(action)) {
      throw new AccountError(400, "INVALID_FRIEND_REQUEST", "Choose a valid friend request action.");
    }
    const sql = action === "accept"
      ? `UPDATE friend_links SET status = 'accepted'
          WHERE requester_id = $1 AND recipient_id = $2 AND status = 'pending'`
      : `DELETE FROM friend_links
          WHERE requester_id = $1 AND recipient_id = $2 AND status = 'pending'`;
    const result = await run(sql, [friendId, userId]);
    if (result.rowCount === 0) {
      throw new AccountError(404, "FRIEND_REQUEST_NOT_FOUND", "That friend request is no longer available.");
    }
    return { ok: true };
  }

  async function removeFriend(userId, friendId) {
    if (typeof friendId !== "string" || !friendId) {
      throw new AccountError(400, "INVALID_FRIEND", "Choose a valid player.");
    }
    await run(`
      DELETE FROM friend_links
      WHERE ((status = 'accepted'
        AND ((requester_id = $1 AND recipient_id = $2) OR (requester_id = $2 AND recipient_id = $1)))
        OR (requester_id = $1 AND recipient_id = $2 AND status = 'pending'))
    `, [userId, friendId]);
    return { ok: true };
  }

  async function getLeaderboard(period, userId) {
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
    const result = await all(`
      WITH totals AS (
        SELECT users.id, users.display_name AS "displayName",
          COALESCE(SUM(score_events.score), 0) AS points,
          (profile_photos.user_id IS NOT NULL) AS "hasProfilePhoto"
        FROM users
        LEFT JOIN score_events
          ON score_events.user_id = users.id AND score_events.created_at >= $1
        LEFT JOIN profile_photos ON profile_photos.user_id = users.id
        WHERE users.role = 'player'
        GROUP BY users.id, users.display_name, profile_photos.user_id
      ),
      ranked AS (
        SELECT id, "displayName", points, "hasProfilePhoto",
          ROW_NUMBER() OVER (ORDER BY points DESC, LOWER("displayName"), id) AS rank
        FROM totals
      )
      SELECT id, "displayName", points, rank, "hasProfilePhoto"
      FROM ranked
      WHERE rank <= 50 OR id = $2
      ORDER BY rank
    `, [start.toISOString(), userId]);
    const viewer = result.find((player) => player.id === userId) || null;
    return {
      period,
      players: result.map((player) => ({
        rank: Number(player.rank),
        displayName: player.displayName,
        points: Number(player.points),
        isYou: player.id === userId,
        profilePhotoUrl: profilePhotoUrl(player.id, Boolean(player.hasProfilePhoto))
      })),
      yourRank: viewer ? Number(viewer.rank) : null,
      yourPoints: viewer ? Number(viewer.points) : 0
    };
  }

  async function saveProfilePhoto(userId, mimeType, imageData) {
    if (!Buffer.isBuffer(imageData) || imageData.length === 0 || imageData.length > MAX_PROFILE_PHOTO_BYTES) {
      throw new AccountError(400, "INVALID_PROFILE_PHOTO", "Choose a JPG or PNG image under 256 KB.");
    }
    if (!["image/jpeg", "image/png"].includes(mimeType)) {
      throw new AccountError(400, "INVALID_PROFILE_PHOTO", "Profile photos must be JPG or PNG images.");
    }
    const dimensions = internals.getImageDimensions(mimeType, imageData);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1 ||
        dimensions.width > 2048 || dimensions.height > 2048) {
      throw new AccountError(400, "INVALID_PROFILE_PHOTO", "That file is not a supported image.");
    }
    await run(`
      INSERT INTO profile_photos (user_id, mime_type, image_data, updated_at)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT(user_id) DO UPDATE SET
        mime_type = EXCLUDED.mime_type,
        image_data = EXCLUDED.image_data,
        updated_at = EXCLUDED.updated_at
    `, [userId, mimeType, imageData, new Date().toISOString()]);
    return { profilePhotoUrl: profilePhotoUrl(userId, true) };
  }

  async function getProfilePhoto(userId) {
    const photo = await get(`
      SELECT mime_type AS "mimeType", image_data AS "imageData"
      FROM profile_photos
      WHERE user_id = $1 AND EXISTS (
        SELECT 1 FROM users WHERE id = $2 AND role = 'player'
      )
    `, [userId, userId]);
    return photo ? { mimeType: photo.mimeType, imageData: Buffer.from(photo.imageData) } : null;
  }

  async function listPlayers() {
    return all(`
      SELECT id, display_name AS "displayName", email, last_active_at AS "lastActive"
      FROM users WHERE role = 'player'
      ORDER BY last_active_at DESC, created_at DESC
    `);
  }

  async function countPlayers() {
    const result = await get("SELECT COUNT(*) AS count FROM users WHERE role = 'player'");
    return Number(result.count);
  }

  async function initialize() {
    for (const statement of SCHEMA) await run(statement);
    await seedAdmin();
    await refreshUsernameClaims();
  }

  return {
    initialize,
    close: () => pool.end(),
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

module.exports = { createPostgresAccountStore };
