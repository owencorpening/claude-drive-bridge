// Runs the real apps-script/claude_drive_endpoint.gs with stand-ins for Google's
// services. Drive is never contacted. drive.calls lists every use of it.
import fs from "node:fs";
import vm from "node:vm";

const SCRIPT = process.env.GS_FILE || new URL("../apps-script/claude_drive_endpoint.gs", import.meta.url);
export const SECRET = "right-secret";

const iterator = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };

export function load({ props = { DRIVE_BEARER_TOKEN: SECRET } } = {}) {
  const drive = { calls: [], folders: [], refuse: null, locked: false, lockFree: true };
  const use = (what) => {
    drive.calls.push(what);
    if (drive.refuse && drive.refuse.test(what)) throw new Error("Access denied: DriveApp.");
  };
  let ids = 0;
  const makeFile = (name, bytes, type) => {
    const file = { name, bytes: Buffer.from(bytes), type, trashed: false, id: "file-" + ++ids };
    Object.assign(file, {
      getId: () => file.id, getName: () => name, getUrl: () => "https://drive.example/" + file.id,
      getLastUpdated: () => new Date("2027-01-01T00:00:00Z"), isTrashed: () => file.trashed,
      setTrashed: (v) => { use("trash"); file.trashed = v; },
      getBlob: () => ({ getDataAsString: () => file.bytes.toString("utf8") }),
      setContent: (s) => { use("setContent"); if (!drive.locked) drive.unlockedWrite = true; file.bytes = Buffer.from(String(s)); },
    });
    return file;
  };
  const makeFolder = (name) => {
    const folder = { name, files: [], trashed: false, isTrashed: () => folder.trashed };
    folder.getFiles = () => { use("getFiles"); return iterator(folder.files); };
    folder.getFilesByName = (n) => { use("getFilesByName"); return iterator(folder.files.filter((f) => f.name === n)); };
    folder.createFile = (...a) => {
      use("createFile");
      const f = a.length === 1 ? makeFile(a[0].name, a[0].bytes, a[0].type) : makeFile(a[0], a[1], a[2]);
      folder.files.push(f);
      return f;
    };
    return folder;
  };
  drive.add = (folder, name, text, trashed = false) => {
    const f = makeFile(name, text, "text/plain");
    f.trashed = trashed;
    folder.files.push(f);
    return f;
  };
  drive.addFolder = (trashed = false) => {
    const f = makeFolder("claude-uploads");
    f.trashed = trashed;
    drive.folders.push(f);
    return f;
  };
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null }) },
    ContentService: { MimeType: { JSON: "JSON" }, createTextOutput: (text) => ({ text, setMimeType(m) { this.mime = m; return this; } }) },
    LockService: { getScriptLock: () => ({
      tryLock: () => (drive.locked = drive.lockFree), releaseLock: () => { drive.locked = false; },
    }) },
    Utilities: {
      base64Decode: (s) => {
        if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error("Could not decode string.");
        return Buffer.from(s, "base64");
      },
      newBlob: (bytes, type, name) => ({ bytes, type, name }),
    },
    DriveApp: { getRootFolder: () => {
      use("getRootFolder");
      return {
        getFoldersByName: (n) => iterator(drive.folders.filter((f) => f.name === n)),
        createFolder: (n) => { use("createFolder"); const f = makeFolder(n); drive.folders.push(f); return f; },
      };
    } },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SCRIPT, "utf8"), sandbox);
  const answer = (out) => JSON.parse(out.text);
  return {
    drive,
    raw: (contents, parameter = {}) => answer(sandbox.doPost({ parameter, postData: { contents } })),
    post: (body, token = SECRET) => answer(sandbox.doPost({ parameter: {}, postData: { contents: JSON.stringify(token === undefined ? body : { token, ...body }) } })),
    get: (parameter) => answer(sandbox.doGet({ parameter })),
    event: (e) => answer(sandbox.doPost(e)),
  };
}
