import { describe, it, expect } from "vitest";
import { load, SECRET } from "./fakeDrive.js";

const b64 = (s) => Buffer.from(s).toString("base64");
const upload = (filename = "a.txt", text = "hello") => ({ action: "uploadFile", filename, mimeType: "text/plain", dataBase64: b64(text) });
const live = (folder) => folder.files.filter((f) => !f.trashed).map((f) => [f.name, f.bytes.toString()]);

describe("a good request", () => {
  it("uploads a file into the folder, which it makes the first time", () => {
    const { drive, post } = load();
    const r = post(upload());
    expect(r).toMatchObject({ ok: true, action: "uploadFile", filename: "a.txt", fileId: "file-1" });
    expect(drive.folders.map((f) => f.name)).toEqual(["claude-uploads"]);
    expect(live(drive.folders[0])).toEqual([["a.txt", "hello"]]);
    expect(drive.folders[0].files[0].type).toBe("text/plain");
    post(upload("b.txt"));
    expect(drive.folders).toHaveLength(1);
  });

  it("replaces a file of the same name, every copy of it", () => {
    const { drive, post } = load();
    const folder = drive.addFolder();
    drive.add(folder, "a.txt", "old 1");
    drive.add(folder, "a.txt", "old 2");
    drive.add(folder, "other.txt", "stays");
    post(upload("a.txt", "new"));
    expect(live(folder)).toEqual([["other.txt", "stays"], ["a.txt", "new"]]);
  });

  it("saves the note, over the old one or after it", () => {
    const { drive, post } = load();
    expect(post({ action: "saveClaude", content: "one" })).toMatchObject({ ok: true, mode: "overwrite" });
    post({ action: "saveClaude", content: "two", mode: "append" });
    expect(live(drive.folders[0])).toEqual([["claude.md", "one\n\ntwo"]]);
    post({ action: "saveClaude", content: "three", mode: "overwrite" });
    expect(live(drive.folders[0])).toEqual([["claude.md", "three"]]);
    expect(drive.unlockedWrite).toBeUndefined(); // two at once would lose one
    expect(drive.locked).toBe(false);
  });

  it("lists the files by POST, as the page asks, and by GET", () => {
    const { drive, post, get } = load();
    drive.add(drive.addFolder(), "a.txt", "x");
    for (const r of [post({ action: "list" }), get({ token: SECRET }), get({ token: SECRET, action: "list" })]) {
      expect(r).toMatchObject({ ok: true, count: 1, files: [{ name: "a.txt", fileId: "file-1", updated: "2027-01-01T00:00:00.000Z" }] });
    }
  });

  it("leaves what is in the trash there", () => {
    const { drive, post } = load();
    const binned = drive.addFolder(true);
    const folder = drive.addFolder();
    drive.add(folder, "claude.md", "binned", true);
    post({ action: "saveClaude", content: "new", mode: "append" });
    expect(live(folder)).toEqual([["claude.md", "new"]]);
    expect(binned.files).toEqual([]);
    expect(post({ action: "list" }).count).toBe(1);
  });
});

describe("without the right secret", () => {
  const no = { ok: false, error: "Unauthorized" };
  const actions = [upload(), { action: "saveClaude", content: "x" }, { action: "list" }, { action: "nonsense" }, {}];
  const wrong = [undefined, "", " ", "wrong", SECRET + " ", SECRET.toUpperCase(), null, true, 0, [SECRET], { a: 1 }];

  it("changes nothing and always gets the same answer", () => {
    const { drive, raw, get, event } = load();
    drive.add(drive.addFolder(), "private.txt", "x");
    for (const token of wrong) {
      for (const body of actions) expect(raw(JSON.stringify({ ...body, token }))).toEqual(no);
      expect(get({ token })).toEqual(no);
    }
    for (const text of ["", "{", "null", "[]", "5", '"x"']) expect(raw(text)).toEqual(no);
    expect(event({})).toEqual(no);
    expect(event(undefined)).toEqual(no);
    expect(drive.calls).toEqual([]);
  });

  it("nobody gets in when no secret has been set", () => {
    for (const props of [{}, { DRIVE_BEARER_TOKEN: "" }, { BEARER_TOKEN: "set under another name" }]) {
      const { drive, raw, get } = load({ props });
      for (const token of [...wrong, "null", "undefined"]) {
        for (const body of actions) expect(raw(JSON.stringify({ ...body, token }))).toEqual(no);
        expect(get({ token })).toEqual(no);
      }
      expect(drive.calls).toEqual([]);
    }
  });
});

describe("a bad body changes nothing", () => {
  const bad = (body, error) => {
    const { drive, post } = load();
    const folder = drive.addFolder();
    drive.add(folder, "claude.md", "keep me");
    drive.add(folder, "a.txt", "keep me too");
    drive.calls.length = 0;
    const r = post(body);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(error);
    expect(drive.calls).toEqual([]);
  };

  it("not JSON, or not an object", () => {
    for (const text of ["", "{", "null", "5"]) {
      const { drive, raw } = load();
      const r = raw(text, { token: SECRET });
      expect(r).toEqual({ ok: false, error: "The body must be a JSON object" });
      expect(drive.calls).toEqual([]);
    }
  });

  it("an unknown action", () => { bad({ action: "deleteAll" }, /Unknown action/); bad({}, /Unknown action/); });

  it("a file with no name or no data, or data that isn't base64", () => {
    for (const filename of [undefined, "", "  ", 5, { a: 1 }]) bad({ ...upload(), filename }, /filename/);
    for (const dataBase64 of [undefined, "", 5]) bad({ ...upload(), dataBase64 }, /dataBase64/);
    bad({ ...upload(), dataBase64: "not base64!" }, /decode/);
  });

  it("a note with no text, or a mode it doesn't know, doesn't wipe the note", () => {
    for (const content of [undefined, null, 5]) bad({ action: "saveClaude", content }, /content/);
    for (const mode of ["Append", "prepend", 5]) bad({ action: "saveClaude", content: "x", mode }, /mode/);
  });

  it("a note can still be emptied on purpose", () => {
    const { drive, post } = load();
    post({ action: "saveClaude", content: "x" });
    expect(post({ action: "saveClaude", content: "" }).ok).toBe(true);
    expect(live(drive.folders[0])).toEqual([["claude.md", ""]]);
  });
});

describe("names and sizes", () => {
  it("a name with slashes or dots is only a name: the file stays in the folder", () => {
    for (const name of ["../../etc/passwd", "a/b/c.txt", "..", ".", ".hidden", "..\\x.txt", "/"]) {
      const { drive, post } = load();
      expect(post(upload(name))).toMatchObject({ ok: true, filename: name });
      expect(drive.folders).toHaveLength(1);
      expect(live(drive.folders[0])).toEqual([[name, "hello"]]);
    }
  });

  it("a file over 50 MB is refused before Drive is touched, and one just under isn't", () => {
    const size = (mb) => "A".repeat(Math.ceil((mb * 1024 * 1024) / 3) * 4);
    const { drive, post } = load();
    expect(post({ ...upload(), dataBase64: size(50.1) }).error).toMatch(/50 MB/);
    expect(drive.calls).toEqual([]);
    expect(post({ ...upload(), dataBase64: size(49.9) }).ok).toBe(true);
  });
});

describe("Drive refusing", () => {
  it("says so, and the old file is still there", () => {
    const { drive, post } = load();
    const folder = drive.addFolder();
    drive.add(folder, "a.txt", "old");
    drive.refuse = /createFile/;
    expect(post(upload("a.txt", "new"))).toEqual({ ok: false, error: "Access denied: DriveApp." });
    expect(live(folder)).toEqual([["a.txt", "old"]]);
    expect(drive.locked).toBe(false);
  });

  it("at any other step gives an error too", () => {
    for (const step of [/getRootFolder/, /createFolder/, /setContent/, /getFiles$/]) {
      const { drive, post } = load();
      if (!/Folder/.test(step)) drive.add(drive.addFolder(), "claude.md", "old");
      drive.refuse = step;
      const r = post(/getFiles/.test(step) ? { action: "list" } : { action: "saveClaude", content: "x" });
      expect(r).toEqual({ ok: false, error: "Access denied: DriveApp." });
      expect(drive.locked).toBe(false);
    }
  });

  it("waits its turn: if another write is still going, nothing is changed", () => {
    const { drive, post } = load();
    drive.lockFree = false;
    expect(post(upload()).error).toMatch(/Try again/);
    expect(drive.calls).toEqual([]);
  });
});
