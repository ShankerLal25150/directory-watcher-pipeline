require("dotenv").config();
const {
  MatrixClient,
  SimpleFsStorageProvider,
  AutojoinRoomsMixin,
} = require("matrix-bot-sdk");
const chokidar = require("chokidar");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mime = require("mime-types");

// ── Config from .env ──────────────────────────────────────────────────────────
const HOMESERVER_URL = process.env.HOMESERVER_URL;  // e.g. https://matrix.example.org
const ACCESS_TOKEN   = process.env.ACCESS_TOKEN;    // bot's access token
const ROOM_ID        = process.env.ROOM_ID;         // !roomid:server.org
const WATCH_DIR      = process.env.WATCH_DIR || "./watch";
const POLL_INTERVAL  = parseInt(process.env.POLL_INTERVAL || "3000", 10); // ms
const MAX_FILE_SIZE_BYTES = parseInt(process.env.MAX_FILE_SIZE_BYTES || "1048576", 10); // 1 MiB
const DUPLICATE_TTL_MS = parseInt(process.env.DUPLICATE_TTL_MS || "600000", 10); // 10 minutes
const SEND_DELAY_MS = parseInt(process.env.SEND_DELAY_MS || "1500", 10); // delay between files
const MAX_SEND_RETRIES = parseInt(process.env.MAX_SEND_RETRIES || "4", 10);
const RETRY_BASE_MS = parseInt(process.env.RETRY_BASE_MS || "2500", 10);
const LOG_DIR = process.env.LOG_DIR || "./logs";
const LOG_FILE = process.env.LOG_FILE || "bot.log";
const ENCRYPTED_ROOM = process.env.ENCRYPTED_ROOM === "true"; // set to "true" if room has E2E encryption

if (!HOMESERVER_URL || !ACCESS_TOKEN || !ROOM_ID) {
  console.error("❌  Missing required env variables. Check your .env file.");
  process.exit(1);
}

if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}
const logFilePath = path.resolve(LOG_DIR, LOG_FILE);

function writeLog(level, message, meta) {
  const timestamp = new Date().toISOString();
  const details = meta ? ` ${JSON.stringify(meta)}` : "";
  const line = `[${timestamp}] [${level}] ${message}${details}`;
  fs.appendFileSync(logFilePath, `${line}\n`, "utf8");

  if (level === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }
}

// ── Matrix client setup ───────────────────────────────────────────────────────
const storage = new SimpleFsStorageProvider("bot-storage.json");
const client  = new MatrixClient(HOMESERVER_URL, ACCESS_TOKEN, storage);
const seenHashes = new Map();
const fileQueue = [];
let isProcessingQueue = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err) {
  const text = String(err?.message || err || "");
  return text.includes("M_LIMIT_EXCEEDED") || text.includes("429") || text.includes("Too Many Requests");
}

async function withRetry(taskName, filename, fn) {
  for (let attempt = 1; attempt <= MAX_SEND_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt === MAX_SEND_RETRIES) {
        throw err;
      }

      const waitMs = RETRY_BASE_MS * attempt;
      writeLog("WARN", `${taskName} rate-limited, retrying`, {
        filename,
        attempt,
        waitMs,
      });
      await sleep(waitMs);
    }
  }
}

function enqueueFile(filePath) {
  fileQueue.push(filePath);
  if (!isProcessingQueue) {
    processQueue();
  }
}

async function processQueue() {
  isProcessingQueue = true;

  try {
    while (fileQueue.length > 0) {
      const filePath = fileQueue.shift();
      await handleFile(filePath);
      await sleep(SEND_DELAY_MS);
    }
  } finally {
    isProcessingQueue = false;
  }
}

// Auto-join any room the bot is invited to (handy during testing)
AutojoinRoomsMixin.setupOnClient(client);

// ── Ensure watch directory exists ─────────────────────────────────────────────
if (!fs.existsSync(WATCH_DIR)) {
  fs.mkdirSync(WATCH_DIR, { recursive: true });
  console.log(`📁  Created watch directory: ${WATCH_DIR}`);
}

// ── File handler ──────────────────────────────────────────────────────────────
async function handleFile(filePath) {
  const filename = path.basename(filePath);

  try {
    // Small delay to ensure the file is fully written before reading
    await new Promise((r) => setTimeout(r, 500));

    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return;

    if (stats.size > MAX_FILE_SIZE_BYTES) {
      writeLog("WARN", `Skipped oversized file: ${filename}`, {
        size: stats.size,
        max: MAX_FILE_SIZE_BYTES,
      });
      return;
    }

    const fileBuffer = fs.readFileSync(filePath);
    const hash = crypto.createHash("sha256").update(fileBuffer).digest("hex");
    const previousSeenAt = seenHashes.get(hash);
    const now = Date.now();
    if (previousSeenAt && now - previousSeenAt < DUPLICATE_TTL_MS) {
      writeLog("WARN", `Skipped duplicate file: ${filename}`, { hash });
      return;
    }
    seenHashes.set(hash, now);
    for (const [knownHash, seenAt] of seenHashes.entries()) {
      if (now - seenAt >= DUPLICATE_TTL_MS) {
        seenHashes.delete(knownHash);
      }
    }

    const extension = path.extname(filename).toLowerCase();
    const isTextFile = extension === ".txt";

    if (isTextFile) {
      const content = fileBuffer.toString("utf8");
      if (!content.trim()) {
        writeLog("WARN", `Skipped empty text file: ${filename}`);
        return;
      }
      const message = `📄 File: ${filename}\n⏱ ${new Date().toISOString()}\n\n${content}`;

      try {
        await withRetry("Text send", filename, async () => client.sendText(ROOM_ID, message));
        fs.unlinkSync(filePath);
        writeLog("INFO", `Sent and deleted text file: ${filename}`);
      } catch (err) {
        writeLog("ERROR", "Failed to send message", {
          filename,
          error: err?.message || String(err),
        });
      }
      return;
    }

    const contentType = mime.lookup(filename) || "application/octet-stream";
    try {
      const mxcUrl = await withRetry("Attachment upload", filename, async () =>
        client.uploadContent(fileBuffer, contentType, filename)
      );
      const msgtype = String(contentType).startsWith("image/")
        ? "m.image"
        : String(contentType).startsWith("audio/")
        ? "m.audio"
        : String(contentType).startsWith("video/")
        ? "m.video"
        : "m.file";

      await withRetry("Attachment send", filename, async () =>
        client.sendMessage(ROOM_ID, {
          body: filename,
          filename,
          info: {
            mimetype: contentType,
            size: stats.size,
          },
          msgtype,
          url: mxcUrl,
        })
      );

      fs.unlinkSync(filePath);
      writeLog("INFO", `Uploaded and deleted attachment: ${filename}`, {
        contentType,
        size: stats.size,
      });
    } catch (err) {
      writeLog("ERROR", "Failed to upload attachment", {
        filename,
        error: err?.message || String(err),
      });
    }
  } catch (err) {
    writeLog("ERROR", `Error handling file: ${filename}`, {
      error: err?.message || String(err),
    });
  }
}

// ── Directory watcher ─────────────────────────────────────────────────────────
function startWatcher() {
  writeLog("INFO", `Watching directory: ${path.resolve(WATCH_DIR)}`);

  const watcher = chokidar.watch(WATCH_DIR, {
    persistent: true,
    ignoreInitial: false,      // also process files already there on startup
    awaitWriteFinish: {
      stabilityThreshold: 500, // wait until file stops changing
      pollInterval: POLL_INTERVAL,
    },
    depth: 0,                  // only top-level files, no subdirs
  });

  watcher
    .on("add", (filePath) => {
      writeLog("INFO", `New file detected: ${path.basename(filePath)}`);
      enqueueFile(filePath);
    })
    .on("error", (err) => writeLog("ERROR", "Watcher error", {
      error: err?.message || String(err),
    }));
}

// ── Start ─────────────────────────────────────────────────────────────────────
(async () => {
  writeLog("INFO", "Matrix File Bot starting...");
  await client.start();
  writeLog("INFO", "Connected to Matrix homeserver");
  startWatcher();
  writeLog("INFO", `Bot is running. Drop files into: ${path.resolve(WATCH_DIR)}`);
})();
