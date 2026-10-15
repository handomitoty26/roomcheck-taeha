// 벌점 증거 사진 모듈(evidence-photo.js)의 계산 규칙·IndexedDB 상태 전이·드라이브 동기화를 node에서 확인하는 시험(IndexedDB는 fake-indexeddb, 드라이브는 가짜 응답)
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const EP = require("../evidence-photo.js");

test("학기 끝 — 3~8월은 8/31, 9~12월은 다음 해 2월 말, 1~2월은 그해 2월 말(윤년)", () => {
  const cases = {
    "2026-03-01": "2026-08-31", "2026-08-31": "2026-08-31", "2026-09-01": "2027-02-28", "2026-12-31": "2027-02-28",
    "2027-09-15": "2028-02-29", "2028-01-15": "2028-02-29", "2026-02-28": "2026-02-28", "2026-01-01": "2026-02-28",
    "2099-09-01": "2100-02-28", "2399-10-01": "2400-02-29",
  };
  for (const [d, end] of Object.entries(cases)) assert.equal(EP.semesterEnd(d), end, d);
  for (const bad of ["", null, "2026-13-01", "2026-00-10", "엉터리", "2026/03/01"]) assert.equal(EP.semesterEnd(bad), null, String(bad));
});

test("사진 띠 글자 — 촬영 시각, 업무일과 다르면 기록일, 벌점 항목은 넣지 않음, 너무 길면 줄임, 빈 사감은 -", () => {
  const takenAt = new Date(2026, 9, 15, 8, 23, 41).getTime();
  const [a, b] = EP.stampLines({ takenAt, sheetDate: "2026-10-15", roomNo: "302", targetLabel: "20301 홍길동", items: ["침구 미정리"], supervisor: "김사감" });
  assert.equal(a, "촬영 2026-10-15 08:23");
  assert.equal(b, "302호 · 20301 홍길동 · 사감 김사감");
  assert.ok(!(a + b).includes("침구"), "찍은 뒤 항목을 바꿔도 어긋나지 않게 항목은 글자에 없음");
  const [c, c2] = EP.stampLines({ takenAt: new Date(2026, 9, 16, 1, 5).getTime(), sheetDate: "2026-10-15", roomNo: "302", targetLabel: "호실 전체", supervisor: "" });
  assert.equal(c, "촬영 2026-10-16 01:05 · 기록일 10-15");
  assert.equal(c2, "302호 · 호실 전체 · 사감 -");
  const [, e] = EP.stampLines({ takenAt, sheetDate: "2026-10-15", roomNo: "302", targetLabel: "가".repeat(100), supervisor: "s" });
  assert.equal(Array.from(e).length, 64);
  assert.ok(e.endsWith("…"));
});

// EXIF가 든 가짜 JPEG(FFD8 + APP1 Exif + TIFF: IFD0 → Exif IFD → 0x9003 DateTimeOriginal)
function jpegWithExif(dateStr, { le = true, tag = 0x9003 } = {}) {
  const tiff = new DataView(new ArrayBuffer(64));
  const u16 = (o, v) => tiff.setUint16(o, v, le);
  const u32 = (o, v) => tiff.setUint32(o, v, le);
  tiff.setUint16(0, le ? 0x4949 : 0x4d4d); u16(2, 42); u32(4, 8);
  u16(8, 1); u16(10, 0x8769); u16(12, 4); u32(14, 1); u32(18, 26); u32(22, 0); // IFD0: Exif IFD 위치
  u16(26, 1); u16(28, tag); u16(30, 2); u32(32, 20); u32(36, 44); u32(40, 0); // Exif IFD: 날짜 문자열 위치
  Array.from(dateStr).forEach((ch, i) => tiff.setUint8(44 + i, ch.charCodeAt(0)));
  const head = [0xff, 0xd8, 0xff, 0xe1, 0, 72, 0x45, 0x78, 0x69, 0x66, 0, 0];
  return new Uint8Array([...head, ...new Uint8Array(tiff.buffer), 0xff, 0xd9]).buffer;
}

test("EXIF 촬영 시각 — 리틀·빅 엔디언, 원본 시각 없으면 디지털화 시각, 없거나 깨지면 null", () => {
  const want = new Date(2026, 9, 15, 8, 23, 11).getTime();
  assert.equal(EP.exifTakenMs(jpegWithExif("2026:10:15 08:23:11")), want);
  assert.equal(EP.exifTakenMs(jpegWithExif("2026:10:15 08:23:11", { le: false })), want);
  assert.equal(EP.exifTakenMs(jpegWithExif("2026:10:15 08:23:11", { tag: 0x9004 })), want);
  assert.equal(EP.exifTakenMs(jpegWithExif("2026:10:15 08:23:11", { tag: 0x0132 })), null, "다른 태그만 있음");
  assert.equal(EP.exifTakenMs(jpegWithExif("엉터리 날짜")), null);
  assert.equal(EP.exifTakenMs(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]).buffer), null, "EXIF 없음");
  assert.equal(EP.exifTakenMs(new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer), null, "JPEG 아님");
  assert.equal(EP.exifTakenMs(jpegWithExif("2026:10:15 08:23:11").slice(0, 30)), null, "잘린 파일");
});

test("드라이브 파일 이름 — 학번/호실전체, 초 단위 시각, id 앞 6자, 학생 이름·벌점 항목 없음, 쓸 수 없는 글자는 _", () => {
  const takenAt = new Date(2026, 9, 15, 8, 23, 11).getTime();
  assert.equal(EP.fileName({ takenAt, roomNo: "302", key: "stu:20301", items: ["침구 미정리", "실외화 반입"], savedItems: ["실외화 반입"], id: "abcdef123456" }),
    "2026-10-15_302호_20301_082311_abcdef.jpg", "항목은 기록(엑셀 벌점 칸)에만 — 나중에 벌점을 고쳐도 어긋나지 않게");
  assert.equal(EP.fileName({ takenAt, roomNo: "302", key: "room:302", items: ["호실정리불량"], id: "zzzzzz9" }),
    "2026-10-15_302호_호실전체_082311_zzzzzz.jpg");
  assert.equal(EP.fileName({ takenAt, roomNo: '3/0:*?"', key: "stu:1|2", id: "x" }), "2026-10-15_3_0____호_1_2_082311_x.jpg");
  assert.notEqual(EP.fileName({ takenAt, roomNo: "1", key: "stu:1", id: "aaaaaa1" }),
    EP.fileName({ takenAt: takenAt + 1000, roomNo: "1", key: "stu:1", id: "aaaaaa1" }), "초가 다르면 다른 이름");
});

test("장수 한도·되살리기·갤러리·보관 종료 판정", () => {
  assert.equal(EP.canAddPhoto(0), true);
  assert.equal(EP.canAddPhoto(1), true);
  assert.equal(EP.canAddPhoto(2), false);
  for (const bad of [-1, 1.5, NaN, "1", null]) assert.equal(EP.canAddPhoto(bad), false, String(bad));

  const now = Date.now();
  const ok = { date: "2026-10-15", kind: "stu", target: "20301", at: now - 9 * 60 * 1000 };
  assert.equal(EP.shouldRestore(ok, now), true);
  assert.equal(EP.shouldRestore({ ...ok, at: now - 11 * 60 * 1000 }, now), false, "10분 넘음");
  assert.equal(EP.shouldRestore({ ...ok, at: now + 60 * 1000 }, now), false, "미래 시각");
  assert.equal(EP.shouldRestore({ ...ok, kind: "x" }, now), false);
  assert.equal(EP.shouldRestore({ ...ok, target: "" }, now), false);
  assert.equal(EP.shouldRestore({ ...ok, date: "엉터리" }, now), false);
  assert.equal(EP.shouldRestore(null, now), false);

  assert.equal(EP.isGalleryLike(now - 11 * 60 * 1000, now), true);
  assert.equal(EP.isGalleryLike(now - 9 * 60 * 1000, now), false);
  assert.equal(EP.isGalleryLike(0, now), false);
  assert.equal(EP.isGalleryLike(undefined, now), false);

  assert.equal(EP.isExpired({ status: "saved", keepUntil: "2026-08-31" }, "2026-09-01"), true);
  assert.equal(EP.isExpired({ status: "saved", keepUntil: "2026-08-31" }, "2026-08-31"), false, "그날까지는 보관");
  assert.equal(EP.isExpired({ status: "draft", keepUntil: "2026-08-31" }, "2026-09-01"), false);
  assert.equal(EP.isExpired({ status: "saved", keepUntil: null }, "2026-09-01"), false);
});

// ---------- IndexedDB 상태 전이 ----------
let dbCount = 0;
function make({ render, folderName, settle = 0 } = {}) {
  return EP.create({
    appId: "roomcheck-test", dbName: `ev-test-${++dbCount}`, folderName: folderName || (() => "시험_증거사진"),
    renderImage: render || (async () => new Blob(["jpeg"], { type: "image/jpeg" })),
    deleteSettleMs: settle, // 대부분의 시험은 바로 없앰, 남겨 두기는 따로 시험
  });
}
const ctx = (over = {}) => ({ date: "2026-10-15", key: "stu:20301", sheetDate: "2026-10-15", roomNo: "302", targetLabel: "20301 홍길동",
  items: ["침구 미정리"], supervisor: "김사감", session: "s1", ...over });
const file = (lastModified = Date.now()) => ({ lastModified });

test("장수 한도 — 처리 중도 세어 연달아 눌러도 2장, 다른 대상·다른 날은 따로, 실패는 세지 않음", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const ev = make({ render: async () => { await gate; return new Blob(["x"]); } });
  const a = await ev.addFile(file(), ctx());
  const b = await ev.addFile(file(), ctx());
  await assert.rejects(ev.addFile(file(), ctx()), /LIMIT/, "처리 중 2장이면 세 번째 거부");
  const c = await ev.addFile(file(), ctx({ key: "stu:20302" }));
  const d = await ev.addFile(file(), ctx({ date: "2026-10-16" }));
  release();
  await Promise.all([a.done, b.done, c.done, d.done]);
  const list = await ev.forDate("2026-10-15");
  assert.equal(list.filter((p) => p.key === "stu:20301").length, 2);
  assert.ok(list.every((p) => p.status === "draft"));

  // 첫 장은 처리 실패, 다음 장들은 처리 중에 머문다
  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  let calls = 0;
  const failing = make({ render: async () => { calls += 1; if (calls === 1) throw new Error("깨짐"); await gate2; return new Blob(["x"]); } });
  const f1 = await failing.addFile(file(), ctx());
  await f1.done;
  assert.equal((await failing.forDate("2026-10-15"))[0].status, "failed");
  await failing.addFile(file(), ctx());
  await failing.addFile(file(), ctx());
  await assert.rejects(failing.addFile(file(), ctx()), /LIMIT/, "실패 1 + 처리 중 2 = 셀 것 2장");
  release2();

  // 다른 창(세션)의 임시 사진도 센다 — 확정 1장 + 창 A 임시 1장이면 창 B는 못 찍고, 두 창이 다 [저장]해도 2장
  const two = make();
  const s = await two.addFile(file(), ctx({ session: "old" }));
  await s.done;
  await two.commit("old", "stu:20301", ["침구 미정리"]);
  const ra = await two.addFile(file(), ctx({ session: "A" }));
  await ra.done;
  await assert.rejects(two.addFile(file(), ctx({ session: "B" })), /LIMIT/, "다른 창의 임시도 셈");
  await two.commit("A", "stu:20301", ["침구 미정리"]);
  await two.commit("B", "stu:20301", ["침구 미정리"]);
  assert.equal((await two.savedFor("2026-10-15", "stu:20301")).length, 2);
});

test("사진 정보 — 받은 순간 시각·학기 끝·해시·갤러리 판정", async () => {
  const ev = make();
  const before = Date.now();
  const r = await ev.addFile(file(before - 30 * 60 * 1000), ctx());
  await r.done;
  assert.equal(r.gallery, true);
  const [p] = await ev.forDate("2026-10-15");
  assert.ok(Date.parse(p.takenAt) >= before);
  assert.equal(p.keepUntil, EP.semesterEnd(EP.localDate(new Date(p.takenAt))));
  assert.match(p.hash, /^[0-9a-f]{64}$/);
  assert.equal(p.source, "gallery");
  assert.ok(await ev.getBlob(p.id));

  // 호스트가 잰 받은 순간(receivedAt)을 그대로 쓴다 — 시작 정리를 기다린 시간만큼 늦어지지 않게(자정 직전이면 학기 끝·날짜도 그 시각 기준)
  const ev2 = make();
  const at = new Date(2026, 1, 28, 23, 59, 58).getTime();
  const r2 = await ev2.addFile(file(at), ctx({ receivedAt: at }));
  await r2.done;
  const [q] = await ev2.forDate("2026-10-15");
  assert.equal(Date.parse(q.takenAt), at);
  assert.equal(q.keepUntil, "2026-02-28");
  assert.equal(q.source, "camera");

  // EXIF 촬영 시각이 오래되면 파일 시각(lastModified)이 지금이어도 갤러리 사진
  const ev3 = make();
  const now = Date.now();
  const old = new Date(now - 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const exif = `${old.getFullYear()}:${pad(old.getMonth() + 1)}:${pad(old.getDate())} ${pad(old.getHours())}:${pad(old.getMinutes())}:${pad(old.getSeconds())}`;
  const copied = new Blob([jpegWithExif(exif)]);
  copied.lastModified = now;
  const r3 = await ev3.addFile(copied, ctx({ receivedAt: now }));
  assert.equal(r3.gallery, true);
  await r3.done;
});

test("[저장] — 임시는 확정, 처리 중은 저장 예약 뒤 확정, 실패는 버림 / 닫기는 이 창의 임시만 버림", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const ev = make({ render: async () => { n += 1; if (n === 1) return new Blob(["a"]); if (n === 2) { await gate; return new Blob(["b"]); } throw new Error("x"); } });
  const d1 = await ev.addFile(file(), ctx());
  await d1.done; // 1장 임시
  const d2 = await ev.addFile(file(), ctx()); // 처리 중(대기)
  const committed = await ev.commit("s1", "stu:20301", ["침구 미정리", "실외화 반입"]);
  assert.equal(committed, 2);
  release();
  await d2.done;
  const saved = await ev.savedFor("2026-10-15", "stu:20301");
  assert.equal(saved.length, 2, "처리 중이던 사진도 확정");
  assert.ok(saved.every((p) => p.session === null && p.savedItems.length === 2));

  // [저장] 때 이 창의 처리 실패 사진은 "저장하지 못한 사진"으로 남는다(장수에는 안 셈, 앱 시작 정리에도 안 지워짐, 사감이 확인하면 지움)
  let relF;
  const gateF = new Promise((r) => { relF = r; });
  let nF = 0;
  const evF = make({ render: async () => { nF += 1; if (nF === 1) throw new Error("깨짐"); await gateF; return new Blob(["x"]); } });
  const bad = await evF.addFile(file(), ctx());
  await bad.done;
  assert.equal(await evF.commit("s1", "stu:20301", ["침구 미정리"]), 0);
  assert.deepEqual((await evF.unsavedFailures()).map((p) => p.id), [bad.photo.id]);
  assert.equal(await evF.discardStale(), 0, "확인 전에는 앱 시작 때도 남김");
  await evF.addFile(file(), ctx({ session: "s3" }));
  await evF.addFile(file(), ctx({ session: "s3" }));
  await assert.rejects(evF.addFile(file(), ctx({ session: "s3" })), /LIMIT/, "실패는 장수에 안 셈 — 처리 중 2장까지");
  relF();
  await evF.remove([bad.photo.id]);
  assert.equal((await evF.unsavedFailures()).length, 0, "확인하면 지워짐");

  // 처리 중에 [저장]한 사진이 나중에 실패해도 "저장하지 못한 사진"으로 남고, 성공하면 "saved" 알림
  let rel;
  const g = new Promise((r) => { rel = r; });
  let k = 0;
  const evP = make({ render: async () => { k += 1; await g; if (k === 1) throw new Error("깨짐"); return new Blob(["ok"]); } });
  const events = [];
  evP.onChange((e) => events.push(e.type || ""));
  const p1 = await evP.addFile(file(), ctx());
  const p2 = await evP.addFile(file(), ctx());
  assert.equal(await evP.commit("s1", "stu:20301", ["침구 미정리"]), 2);
  rel();
  await p1.done;
  await p2.done;
  assert.deepEqual((await evP.unsavedFailures()).map((p) => p.id), [p1.photo.id]);
  assert.equal((await evP.savedFor("2026-10-15", "stu:20301")).length, 1);
  assert.ok(events.includes("saved"), "저장 예약이 확정되면 saved 알림(호스트가 드라이브 올리기를 잡음)");

  // 다른 창(s2)의 임시·실패는 s2 닫기로만 버려진다
  const ev2 = make({ render: async () => { throw new Error("깨짐"); } });
  const keep = await ev2.addFile(file(), ctx({ session: "s9", key: "stu:1" }));
  await keep.done;
  const gone = await ev2.addFile(file(), ctx({ session: "s2", key: "stu:2" }));
  await gone.done;
  assert.equal(await ev2.discard("s2"), 1);
  const left = await ev2.forDate("2026-10-15");
  assert.deepEqual(left.map((p) => p.session), ["s9"]);
  assert.equal(await ev2.pendingInSession("s9"), 1);
});

test("닫기 — 처리 중에 버린 사진은 처리가 끝나도 되살아나지 않음 / 앱 시작 때 남은 임시는 버림", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const ev = make({ render: async () => { await gate; return new Blob(["x"]); } });
  const r = await ev.addFile(file(), ctx());
  await ev.discard("s1");
  release();
  await r.done;
  assert.equal((await ev.forDate("2026-10-15")).length, 0);
  assert.equal(await ev.getBlob(r.photo.id), null);

  const ev2 = make();
  const a = await ev2.addFile(file(), ctx());
  await a.done;
  await ev2.commit("s1", "stu:20301", ["침구 미정리"]);
  const b = await ev2.addFile(file(), ctx({ session: "s2", key: "stu:2" }));
  await b.done;
  assert.equal(await ev2.discardStale(), 1, "저장한 것은 남기고 임시만");
  assert.equal((await ev2.forDate("2026-10-15")).length, 1);

  // 지난번에 처리 실패로 남은 사진도 앱 시작 때 버린다
  const ev3 = make({ render: async () => { throw new Error("깨짐"); } });
  const f = await ev3.addFile(file(), ctx());
  await f.done;
  assert.equal(await ev3.discardStale(), 1);
  assert.equal((await ev3.forDate("2026-10-15")).length, 0);
});

test("두 창 — 나중에 시작한 창은 아직 열려 있는 창의 저장 전 사진을 지우지 않고, 닫힌(죽은) 창의 것만 지움", async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const held = new Set();
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: { locks: {
    request: (name) => { held.add(name); return new Promise(() => {}); },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  } } });
  try {
    const opts = { appId: "two", dbName: `ev-two-${++dbCount}`, folderName: () => "x", renderImage: async () => new Blob(["x"]) };
    const A = EP.create(opts);
    const r = await A.addFile(file(), ctx({ session: "A1" }));
    await r.done;
    const lockA = [...held][0];
    const B = EP.create(opts);
    assert.equal(await B.discardStale(), 0, "열려 있는 창 A의 사진은 남김");
    assert.equal(await A.commit("A1", "stu:20301", ["침구 미정리"]), 1, "A가 [저장]하면 확정됨");
    const r2 = await A.addFile(file(), ctx({ session: "A2" }));
    await r2.done;
    held.delete(lockA); // 창 A가 죽음
    const C = EP.create(opts);
    assert.equal(await C.discardStale(), 1, "죽은 창의 저장 전 사진은 정리");
    assert.equal((await C.savedFor("2026-10-15", "stu:20301")).length, 1, "확정 사진은 그대로");
  } finally {
    if (had) Object.defineProperty(globalThis, "navigator", had); else delete globalThis.navigator;
  }
});

test("저장 공간 — 여유가 모자라면 처리 전에 실패(공간 부족), 브라우저 할당량 오류도 공간 부족으로", async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setFree = (free) => Object.defineProperty(globalThis, "navigator", {
    value: { storage: { estimate: async () => ({ quota: 100 * 1024 * 1024, usage: 100 * 1024 * 1024 - free }) } }, configurable: true, writable: true,
  });
  try {
    setFree(10 * 1024 * 1024);
    const ev = make();
    const r = await ev.addFile(file(), ctx());
    await r.done;
    const [p] = await ev.forDate("2026-10-15");
    assert.deepEqual([p.status, p.error], ["failed", "NO_SPACE"]);
    assert.equal(await ev.getBlob(p.id), null);

    setFree(80 * 1024 * 1024);
    const ok = make();
    const r2 = await ok.addFile(file(), ctx());
    await r2.done;
    assert.equal((await ok.forDate("2026-10-15"))[0].status, "draft", "여유가 있으면 정상");

    const quota = make({ render: async () => { const e = new Error("가득"); e.name = "QuotaExceededError"; throw e; } });
    const r3 = await quota.addFile(file(), ctx());
    await r3.done;
    assert.equal((await quota.forDate("2026-10-15"))[0].error, "NO_SPACE");
    const other = make({ render: async () => { throw new Error("깨짐"); } });
    const r4 = await other.addFile(file(), ctx());
    await r4.done;
    assert.equal((await other.forDate("2026-10-15"))[0].error, "FAILED");
  } finally {
    if (had) Object.defineProperty(globalThis, "navigator", had); else delete globalThis.navigator;
  }
});

test("지우기 — 안 올라간 사진은 바로, 올라간 사진은 지우는 중(화면에서 숨김)", async () => {
  const ev = make();
  for (const k of ["stu:1", "stu:2"]) { const r = await ev.addFile(file(), ctx({ key: k })); await r.done; }
  await ev.commit("s1", "stu:x", ["a"]);
  const [p1, p2] = await ev.savedFor("2026-10-15", "stu:x");
  assert.ok(p1 && p2);
  // p2는 올라간 것으로 만든다(가짜 드라이브)
  const drive = fakeDrive();
  await ev.syncDrive(drive.fetch);
  const r1 = await ev.remove([p1.id]);
  assert.deepEqual(r1, { now: 0, viaDrive: 1 }, "올라간 사진은 드라이브를 거쳐 지움");
  assert.equal((await ev.savedFor("2026-10-15", "stu:x")).length, 1);
  assert.equal((await ev.forDate("2026-10-15")).length, 1, "지우는 중은 화면에서 숨김");
  assert.equal((await ev.summary()).deleteWaiting, 1);
  assert.equal(await ev.discard(null), 0, "세션이 빈 확정·지우는 중 사진은 버리기 대상이 아님");
  assert.equal((await ev.summary()).deleteWaiting, 1);
  assert.equal((await ev.summary()).saved, 1);

  const ev2 = make();
  const r = await ev2.addFile(file(), ctx());
  await r.done;
  await ev2.commit("s1", "stu:20301", ["a"]);
  const [q] = await ev2.savedFor("2026-10-15", "stu:20301");
  assert.deepEqual(await ev2.remove([q.id]), { now: 1, viaDrive: 0 });
  assert.equal(await ev2.getBlob(q.id), null);
});

test("보관 종료 — 학기 끝이 지난 확정 사진만", async () => {
  const ev = make();
  const r = await ev.addFile(file(), ctx());
  await r.done;
  await ev.commit("s1", "stu:20301", ["a"]);
  const [p] = await ev.savedFor("2026-10-15", "stu:20301");
  assert.equal((await ev.expired(p.keepUntil)).length, 0);
  const next = p.keepUntil.slice(0, 8) + String(Number(p.keepUntil.slice(8)) + 1).padStart(2, "0");
  assert.equal((await ev.expired(next > p.keepUntil ? next : "9999-12-31")).length, 1);
});

// ---------- 드라이브(가짜 응답) ----------
function fakeDrive({ failUploadOnce = false, loseResponseOnce = false } = {}) {
  const files = new Map();
  const calls = [];
  let nextId = 1;
  let failUpload = failUploadOnce;
  let lose = loseResponseOnce;
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  async function fetch(url, opts = {}) {
    calls.push({ url, method: opts.method || "GET" });
    const u = new URL(url);
    if (opts.method === "DELETE") {
      const id = u.pathname.split("/").pop();
      if (!files.has(id)) return res(404, {});
      files.delete(id);
      return res(204, null);
    }
    if (u.pathname.endsWith("/upload/drive/v3/files")) {
      if (failUpload) { failUpload = false; return res(500, {}); }
      const text = await opts.body.text();
      const meta = JSON.parse(text.split("\r\n\r\n")[1].split("\r\n--")[0]);
      const id = `f${nextId++}`;
      files.set(id, meta);
      if (lose) { lose = false; throw new Error("응답 끊김"); }
      return res(200, { id });
    }
    if (u.pathname.endsWith("/drive/v3/files") && opts.method === "POST") {
      const meta = JSON.parse(opts.body);
      const id = `d${nextId++}`;
      files.set(id, meta);
      return res(200, { id });
    }
    const q = u.searchParams.get("q") || "";
    const pid = /key='photoId' and value='([^']+)'/.exec(q);
    const app = /key='app' and value='([^']+)'/.exec(q);
    const nm = /name='([^']+)'/.exec(q);
    if (!pid && !app && !nm) return res(200, { files: [] });
    let list = [...files];
    if (pid) list = list.filter(([, f]) => f.appProperties && f.appProperties.photoId === pid[1]);
    if (app) list = list.filter(([, f]) => f.appProperties && f.appProperties.app === app[1]);
    if (nm) list = list.filter(([, f]) => f.name === nm[1]);
    if (/mimeType='application\/vnd\.google-apps\.folder'/.test(q)) list = list.filter(([, f]) => f.mimeType === "application/vnd.google-apps.folder");
    return res(200, { files: list.map(([id]) => ({ id })) });
  }
  return { fetch, files, calls };
}

async function savedPhotos(ev, n) {
  for (let i = 0; i < n; i++) { const r = await ev.addFile(file(), ctx({ key: `stu:${i}` })); await r.done; }
  for (let i = 0; i < n; i++) await ev.commit("s1", `stu:${i}`, ["침구 미정리"]);
  return (await ev.forDate("2026-10-15")).filter((p) => p.status === "saved");
}

test("드라이브 — 별도 폴더에 새 파일로, appProperties, 두 번째 동기화는 다시 안 올림", async () => {
  const ev = make({ folderName: () => "퇴실체크아웃_증거사진" });
  await savedPhotos(ev, 2);
  const drive = fakeDrive();
  const r1 = await ev.syncDrive(drive.fetch);
  assert.deepEqual(r1, { uploaded: 2, deleted: 0, failed: 0 });
  const folders = [...drive.files.values()].filter((f) => f.mimeType === "application/vnd.google-apps.folder");
  assert.deepEqual(folders.map((f) => f.name), ["퇴실체크아웃_증거사진"]);
  const images = [...drive.files.values()].filter((f) => f.mimeType === "image/jpeg");
  assert.equal(images.length, 2);
  assert.ok(images.every((f) => f.parents[0] === [...drive.files].find(([, x]) => x === folders[0])[0] && f.appProperties.app === "roomcheck-test"));
  assert.ok(images.every((f) => /^2026-\d\d-\d\d_302호_\d+_\d{6}_[0-9a-f]{6}\.jpg$/.test(f.name)));
  assert.equal(folders[0].appProperties.app, "roomcheck-test", "폴더에도 앱 표시");
  const r2 = await ev.syncDrive(drive.fetch);
  assert.deepEqual(r2, { uploaded: 0, deleted: 0, failed: 0 });
  assert.equal([...drive.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 2);
  assert.equal((await ev.summary()).uploadWaiting, 0);
});

test("드라이브 — 두 기숙사 앱의 프로그램 제목이 같아도 앱별 폴더(appProperties.app)로 나뉘고, 사진 찾기도 이 앱 것만", async () => {
  const drive = fakeDrive();
  const mk = (appId) => EP.create({ appId, dbName: `ev-app-${appId}-${++dbCount}`, folderName: () => "같은제목_증거사진",
    renderImage: async () => new Blob(["x"]), deleteSettleMs: 0 });
  const A = mk("app-a");
  const B = mk("app-b");
  await savedPhotos(A, 1);
  await savedPhotos(B, 1);
  await A.syncDrive(drive.fetch);
  await B.syncDrive(drive.fetch);
  const folders = [...drive.files].filter(([, f]) => f.mimeType === "application/vnd.google-apps.folder");
  assert.deepEqual(folders.map(([, f]) => f.appProperties.app).sort(), ["app-a", "app-b"], "같은 이름 폴더가 앱마다 따로");
  const imgs = [...drive.files.values()].filter((f) => f.mimeType === "image/jpeg");
  for (const img of imgs) {
    const folder = drive.files.get(img.parents[0]);
    assert.equal(folder.appProperties.app, img.appProperties.app, "사진은 자기 앱 폴더에");
  }
  assert.ok(drive.calls.filter((c) => /photoId/.test(decodeURIComponent(c.url))).every((c) => /key='app' and value='app-[ab]'/.test(decodeURIComponent(c.url))), "사진 찾기에 앱 조건");
});

test("드라이브 — 실패는 남겨 다음에, 응답을 잃은 재시도는 같은 photoId 파일을 찾아 중복을 만들지 않음", async () => {
  const ev = make();
  await savedPhotos(ev, 1);
  const drive = fakeDrive({ failUploadOnce: true });
  assert.equal((await ev.syncDrive(drive.fetch)).failed, 1);
  assert.equal((await ev.summary()).uploadWaiting, 1);
  assert.equal((await ev.syncDrive(drive.fetch)).uploaded, 1);

  const ev2 = make();
  await savedPhotos(ev2, 1);
  const lost = fakeDrive({ loseResponseOnce: true });
  assert.equal((await ev2.syncDrive(lost.fetch)).failed, 1, "올라갔지만 응답을 잃음");
  assert.equal((await ev2.syncDrive(lost.fetch)).uploaded, 1, "이미 있는 파일을 찾음");
  assert.equal([...lost.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 1, "중복 없음");
});

test("드라이브 — 지우는 중은 드라이브 사본을 지운 뒤 태블릿에서 없앰(404도 성공), 실패면 남김", async () => {
  const ev = make();
  const [a, b] = await savedPhotos(ev, 2);
  const drive = fakeDrive();
  await ev.syncDrive(drive.fetch);
  await ev.remove([a.id, b.id]);
  // b의 드라이브 파일은 누가 먼저 지웠다(404)
  const bFile = [...drive.files].find(([, f]) => f.appProperties && f.appProperties.photoId === b.id)[0];
  drive.files.delete(bFile);
  const r = await ev.syncDrive(drive.fetch);
  assert.equal(r.deleted, 2);
  assert.equal([...drive.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 0);
  assert.equal((await ev.summary()).deleteWaiting, 0);
  assert.equal(await ev.getBlob(a.id), null);

  const ev2 = make();
  const [c] = await savedPhotos(ev2, 1);
  const d2 = fakeDrive();
  await ev2.syncDrive(d2.fetch);
  await ev2.remove([c.id]);
  const broken = async (url, opts = {}) => (opts.method === "DELETE" ? { ok: false, status: 500, json: async () => ({}) } : d2.fetch(url, opts));
  assert.equal((await ev2.syncDrive(broken)).failed, 1);
  assert.equal((await ev2.summary()).deleteWaiting, 1, "실패면 지우는 중으로 남음");
  assert.equal((await ev2.syncDrive(d2.fetch)).deleted, 1);

  // 검색(appProperties)이 아직 새 파일을 못 찾아도 아는 드라이브 id로 지운다
  const ev3 = make();
  const [e] = await savedPhotos(ev3, 1);
  const d3 = fakeDrive();
  await ev3.syncDrive(d3.fetch);
  await ev3.remove([e.id]);
  const lagging = async (url, opts = {}) => (/photoId/.test(decodeURIComponent(url)) ? { ok: true, status: 200, json: async () => ({ files: [] }) } : d3.fetch(url, opts));
  assert.equal((await ev3.syncDrive(lagging)).deleted, 1);
  assert.equal([...d3.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 0, "드라이브 사본도 지워짐");
});

test("드라이브 — 올리는 중에 지우기를 누르면 올린 뒤 다음 동기화에서 드라이브 사본까지 지움", async () => {
  const ev = make();
  const [p] = await savedPhotos(ev, 1);
  const drive = fakeDrive();
  const slow = async (url, opts = {}) => {
    if (new URL(url).pathname.endsWith("/upload/drive/v3/files")) await ev.remove([p.id]); // 올리는 도중에 지우기
    return drive.fetch(url, opts);
  };
  await ev.syncDrive(slow);
  assert.equal((await ev.summary()).deleteWaiting, 1);
  assert.equal((await ev.syncDrive(drive.fetch)).deleted, 1);
  assert.equal([...drive.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 0);
});

test("드라이브 — 올리기 준비 중(드라이브 확인 뒤·올리기 표시 전)에 지운 사진은 올리지 않음(주인 없는 파일 없음)", async () => {
  const ev = make();
  const [p] = await savedPhotos(ev, 1);
  const drive = fakeDrive();
  const racing = async (url, opts = {}) => {
    const r = await drive.fetch(url, opts);
    if (/photoId/.test(decodeURIComponent(url))) await ev.remove([p.id]); // 같은 photoId 확인 직후 사감이 지움
    return r;
  };
  const r = await ev.syncDrive(racing);
  assert.equal(r.uploaded, 0);
  assert.equal([...drive.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 0, "드라이브에 남은 사진 없음");
  assert.equal((await ev.forDate("2026-10-15")).length, 0);
  assert.equal((await ev.summary()).deleteWaiting, 0);
});

test("드라이브 — 본체를 읽는 순간 지워도 주인 없는 파일 없음(올리기 표시가 본체 읽기보다 먼저)", async () => {
  const ev = make();
  const [p] = await savedPhotos(ev, 1);
  const drive = fakeDrive();
  const proto = globalThis.IDBObjectStore.prototype;
  const orig = proto.get;
  let removing = null;
  proto.get = function (key) {
    const r = orig.call(this, key);
    if (!removing && this.name === "blobs" && key === p.id) removing = ev.remove([p.id]); // 올리기 직전 사감이 지움
    return r;
  };
  try { await ev.syncDrive(drive.fetch); await removing; } finally { proto.get = orig; }
  assert.ok(removing, "본체 읽기에서 지우기가 일어남");
  await ev.syncDrive(drive.fetch); // 올라갔다면 지우는 중으로 남아 여기서 드라이브 사본까지 지운다
  assert.equal([...drive.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 0, "주인 없는 파일 없음");
  assert.equal((await ev.summary()).deleteWaiting, 0);
  assert.equal((await ev.forDate("2026-10-15")).length, 0);
});

test("드라이브 — 응답을 잃은 올리기를 지울 때 검색이 늦어도 '지우는 중'을 한동안 남겨 다시 찾아 지움", async () => {
  const opts = { appId: "settle", dbName: `ev-settle-${++dbCount}`, folderName: () => "x", renderImage: async () => new Blob(["x"]), deleteSettleMs: 10 * 60 * 1000 };
  const ev = EP.create(opts);
  const r = await ev.addFile(file(), ctx());
  await r.done;
  await ev.commit("s1", "stu:20301", ["침구 미정리"]);
  const drive = fakeDrive({ loseResponseOnce: true });
  assert.equal((await ev.syncDrive(drive.fetch)).failed, 1, "파일은 만들어졌지만 응답을 잃음(id 모름)");
  await ev.remove([r.photo.id]);
  const lagging = async (url, opts2 = {}) => (/photoId/.test(decodeURIComponent(url)) ? { ok: true, status: 200, json: async () => ({ files: [] }) } : drive.fetch(url, opts2));
  await ev.syncDrive(lagging); // 검색 색인이 아직 — 아무것도 못 찾음
  assert.equal((await ev.summary()).deleteWaiting, 1, "바로 없애지 않고 남김");
  await ev.syncDrive(drive.fetch); // 색인이 따라옴 — 찾아서 지움
  assert.equal([...drive.files.values()].filter((f) => f.mimeType === "image/jpeg").length, 0, "늦게 잡힌 파일도 지워짐");
  assert.equal((await ev.summary()).deleteWaiting, 1, "남겨 두는 시간 안에는 여전히 남김");
  const later = EP.create({ ...opts, deleteSettleMs: 0 }); // 시간이 지난 뒤(같은 저장소)
  assert.equal((await later.syncDrive(drive.fetch)).deleted, 1);
  assert.equal((await later.summary()).deleteWaiting, 0);
});

test("카메라 표시 — 남기고 꺼내면 지워짐, 10분 지나면 되살리지 않음", async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  try {
    const ev = make();
    ev.markCamera({ date: "2026-10-15", kind: "room", target: "302" });
    const m = ev.takeCameraMarker();
    assert.equal(m.target, "302");
    assert.equal(ev.takeCameraMarker(), null, "한 번 꺼내면 지워짐");
    ev.markCamera({ date: "2026-10-15", kind: "room", target: "302" });
    ev.clearCamera();
    assert.equal(ev.takeCameraMarker(), null);
    store.set("roomcheck-test-camera-pending", JSON.stringify({ date: "2026-10-15", kind: "stu", target: "1", at: Date.now() - 11 * 60 * 1000 }));
    assert.equal(ev.takeCameraMarker(), null, "10분 지남");
  } finally {
    delete globalThis.localStorage;
  }
});
