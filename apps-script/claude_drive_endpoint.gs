/**
 * Claude Drive Endpoint
 * Google Apps Script Web App
 *
 * Endpoints:
 *   POST /exec  { action: "uploadFile", filename, mimeType, dataBase64 }
 *   POST /exec  { action: "saveClaude", content, mode? }   mode = "overwrite"|"append" (default: overwrite)
 *   POST /exec  { action: "list" }   — list files in claude-uploads (or GET /exec?token=...)
 *
 * Deploy as:
 *   Execute as: Me
 *   Who has access: Anyone  (or Anyone with Google account if you prefer)
 *
 * Set DRIVE_BEARER_TOKEN to a long random string in Project Settings > Script Properties.
 * Until it is set, every request is refused.
 * The caller puts it in the POST body:  { ..., token: "<token>" }
 */

// ── CONFIG ────────────────────────────────────────────────────────────────────
const BEARER_TOKEN   = PropertiesService.getScriptProperties().getProperty('DRIVE_BEARER_TOKEN');
const FOLDER_NAME    = "claude-uploads";
const CLAUDE_MD_NAME = "claude.md";
const MAX_MB         = 50;   // the most Apps Script can put in one Drive file
// ─────────────────────────────────────────────────────────────────────────────


// ── ENTRY POINTS ──────────────────────────────────────────────────────────────

function doPost(e) {
  try {
    if (!checkAuth(e)) return jsonResponse({ ok: false, error: "Unauthorized" }, 401);

    const body = parseBody(e);
    if (!body) return jsonResponse({ ok: false, error: "The body must be a JSON object" }, 400);
    const action = body.action;

    if (action === "uploadFile") return handleUploadFile(body);
    if (action === "saveClaude") return handleSaveClaude(body);
    if (action === "list") return handleList();

    return jsonResponse({ ok: false, error: "Unknown action: " + action }, 400);

  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}

function doGet(e) {
  try {
    if (!checkAuth(e)) return jsonResponse({ ok: false, error: "Unauthorized" }, 401);

    const action = (e.parameter && e.parameter.action) || "list";
    if (action === "list") return handleList();

    return jsonResponse({ ok: false, error: "Unknown action: " + action }, 400);

  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}


// ── HANDLERS ──────────────────────────────────────────────────────────────────

/**
 * Upload any file (base64-encoded) into the claude-uploads folder.
 * Body: { action, filename, mimeType, dataBase64 }
 */
function handleUploadFile(body) {
  const { filename, mimeType, dataBase64 } = body;
  if (!isText(filename) || !isText(dataBase64)) {
    return jsonResponse({ ok: false, error: "filename and dataBase64 are required" }, 400);
  }
  if (dataBase64.length * 3 / 4 > MAX_MB * 1024 * 1024) {
    return jsonResponse({ ok: false, error: "The file is over " + MAX_MB + " MB" }, 413);
  }

  // Everything that can be wrong with the request is found before Drive is touched.
  const blob = Utilities.newBlob(
    Utilities.base64Decode(dataBase64),
    mimeType || "application/octet-stream",
    filename
  );

  const file = oneAtATime(() => {
    const folder = getOrCreateFolder(FOLDER_NAME);
    // The new file first: if Drive refuses it, the old one is still there.
    const old     = notTrashed(folder.getFilesByName(filename));
    const created = folder.createFile(blob);
    old.forEach(f => f.setTrashed(true));
    return created;
  });

  return jsonResponse({
    ok: true,
    action: "uploadFile",
    filename: filename,
    fileId: file.getId(),
    url: file.getUrl()
  });
}

/**
 * Save or update claude.md in the claude-uploads folder.
 * Body: { action, content, mode? }  mode = "overwrite" | "append"
 */
function handleSaveClaude(body) {
  const content = body.content;
  const mode    = body.mode || "overwrite";
  if (typeof content !== "string") {
    return jsonResponse({ ok: false, error: "content is required" }, 400);
  }
  if (mode !== "overwrite" && mode !== "append") {
    return jsonResponse({ ok: false, error: "mode must be overwrite or append" }, 400);
  }

  const file = oneAtATime(() => {
    const folder = getOrCreateFolder(FOLDER_NAME);
    const note   = notTrashed(folder.getFilesByName(CLAUDE_MD_NAME))[0];
    if (!note) return folder.createFile(CLAUDE_MD_NAME, content, "text/plain");
    note.setContent(mode === "append" ? note.getBlob().getDataAsString() + "\n\n" + content : content);
    return note;
  });

  return jsonResponse({
    ok: true,
    action: "saveClaude",
    mode: mode,
    fileId: file.getId(),
    url: file.getUrl()
  });
}

/**
 * List files in the claude-uploads folder.
 */
function handleList() {
  const folder = getOrCreateFolder(FOLDER_NAME);
  const files  = notTrashed(folder.getFiles()).map(f => ({
    name:    f.getName(),
    fileId:  f.getId(),
    url:     f.getUrl(),
    updated: f.getLastUpdated().toISOString()
  }));

  return jsonResponse({ ok: true, folder: FOLDER_NAME, count: files.length, files: files });
}


// ── HELPERS ───────────────────────────────────────────────────────────────────

function getOrCreateFolder(name) {
  const root = DriveApp.getRootFolder();
  return notTrashed(root.getFoldersByName(name))[0] || root.createFolder(name);
}

/** A Drive iterator as a list, without what is in the trash. */
function notTrashed(iter) {
  const found = [];
  while (iter.hasNext()) {
    const item = iter.next();
    if (!item.isTrashed()) found.push(item);
  }
  return found;
}

/** Runs one write at a time, so two appends can't lose one of them. */
function oneAtATime(write) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error("Another request is still writing. Try again.");
  try {
    return write();
  } finally {
    lock.releaseLock();
  }
}

function isText(v) {
  return typeof v === "string" && v.trim() !== "";
}

/** The POST body as an object, or null. */
function parseBody(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    return body && typeof body === "object" ? body : null;
  } catch (_) {
    return null;
  }
}

/**
 * Apps Script doesn't show request headers, so the token comes in the POST body
 * ({ ..., token }) or, for GET, in the address (?token=...).
 * With no token set in Script Properties, nobody gets in.
 */
function checkAuth(e) {
  if (!BEARER_TOKEN) return false;
  const given = (e && e.parameter && e.parameter.token) || (parseBody(e) || {}).token;
  return given === BEARER_TOKEN;
}

function jsonResponse(data, statusCode) {
  // Apps Script doPost/doGet must return ContentService output
  const output = ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
  return output;
}
