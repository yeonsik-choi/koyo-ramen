import { $, api, connect, keepScreenOn, sizePicker } from "./common.js";

const MINUTE = 60e3;
const isActive = (w) => w.status === "waiting" || w.status === "called";

let link = null;
let state = null; // 서버가 마지막으로 알려 준 상태
let skew = 0; // 서버 시계와 태블릿 시계의 차이
let tab = "line";
let opened = null; // "더보기"를 펼친 손님
let shiftedAt = -Infinity; // 목록 줄이 마지막으로 밀린 시각
const rows = new Map();

// ---------- 로그인 ----------

let settingUp = false;

async function enter() {
  try {
    const { hasPassword, signedIn } = await api("/staff/me");
    if (signedIn) showDesk();
    else showGate(!hasPassword);
  } catch (error) {
    showGate(false);
    $("gate-error").textContent = error.message;
  }
}

function showGate(first) {
  link?.close();
  link = null;
  state = null;
  keepScreenOn(false);
  settingUp = first;
  $("desk").hidden = true;
  $("gate").hidden = false;
  $("gate-title").textContent = first ? "직원 비밀번호 정하기" : "직원 로그인";
  $("gate-text").textContent = first
    ? "손님은 들어올 수 없게 비밀번호로 막아 둡니다. 6자 이상으로 정해 주십시오."
    : "한 번 로그인하면 이 기기에서는 다시 묻지 않습니다.";
  $("password").autocomplete = first ? "new-password" : "current-password";
  $("password").value = "";
  $("gate-error").textContent = "";
}

function showDesk() {
  $("gate").hidden = true;
  $("desk").hidden = false;
  keepScreenOn(true);
  link ??= connect("/api/ws?staff", {
    banner: $("offline"),
    onData: receive,
    // 로그인이 풀렸는지, 그냥 연결이 끊긴 것인지 확인한다.
    onClose: () => api("/staff/me").then((me) => me.signedIn || showGate(!me.hasPassword), () => {}),
  });
}

$("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("gate-error").textContent = "";
  try {
    await api(settingUp ? "/staff/setup" : "/staff/login", { password: $("password").value });
    $("password").value = "";
    showDesk();
  } catch (error) {
    $("gate-error").textContent = error.message;
  }
});

$("peek").addEventListener("change", () => {
  $("password").type = $("peek").checked ? "text" : "password";
});

// ---------- 상태 받기 ----------

function receive(next) {
  // 버튼을 누른 응답과 실시간 소식은 서로 다른 길로 온다. 늦게 도착한 옛 목록이 새 손님을 지우지 않게 한다.
  if (state && next.seq < state.seq) return;
  const before = state;
  state = next;
  skew = next.now - Date.now();
  render(before === null);
  // 손님이 스스로 취소하면 줄이 갑자기 사라지므로 까닭을 알려 준다.
  for (const w of next.waits) {
    const was = before?.waits.find((old) => old.id === w.id);
    if (w.status === "cancelled" && w.doneBy === "guest" && was && isActive(was)) {
      toast(`${w.no}번 손님이 웨이팅을 취소했습니다`);
    }
  }
}

async function send(what, extra) {
  try {
    const next = await api("/staff/do", { do: what, ...extra });
    receive(next);
    return next;
  } catch (error) {
    if (error.status === 401) showGate(false);
    else toast(error.message);
    return null;
  }
}

// ---------- 화면 그리기 ----------

function render(first = false) {
  if (!state) return;
  const line = state.waits.filter(isActive);
  const past = state.waits.filter((w) => !isActive(w)).sort((a, b) => b.doneAt - a.doneAt);

  $("accept").ariaChecked = String(state.open);
  $("accept").firstChild.textContent = state.open ? "접수 받는 중" : "접수 멈춤";
  $("closed").hidden = state.open;
  $("line-count").textContent = line.length;
  $("past-count").textContent = past.length;
  for (const button of document.querySelectorAll("[data-tab]")) button.ariaPressed = String(button.dataset.tab === tab);

  const items = tab === "line" ? line : past;
  renderList(items, line, first);

  $("empty").hidden = items.length > 0;
  $("empty").querySelector("h2").textContent = tab === "line" ? "기다리는 손님이 없습니다" : "아직 지난 손님이 없습니다";
  $("empty").querySelector("p").textContent =
    tab === "line" ? "손님이 QR을 찍고 등록하면 여기에 바로 나타납니다." : "입장하거나 취소한 손님이 여기에 모입니다.";
}

function renderList(items, line, first) {
  const list = $("list");
  const before = [...list.children].map((el) => el.dataset.id);

  const keep = new Set(items.map((w) => w.id));
  for (const [id, el] of rows) {
    if (keep.has(id)) continue;
    el.remove();
    rows.delete(id);
  }
  items.forEach((w, i) => {
    let el = rows.get(w.id);
    if (!el) {
      el = $("row").content.firstElementChild.cloneNode(true);
      el.dataset.id = w.id;
      el.classList.toggle("new", !first && tab === "line");
      el.addEventListener("animationend", () => el.classList.remove("new"));
      rows.set(w.id, el);
    }
    fillRow(el, w, line);
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] ?? null);
  });

  const after = [...list.children].map((el) => el.dataset.id);
  if (before.some((id, i) => after[i] !== id)) shiftedAt = performance.now();
}

function fillRow(el, w, line) {
  el.dataset.status = w.status;
  el.toggleAttribute("data-coming", w.status === "called" && w.coming);
  el.toggleAttribute("data-next", w === line.find((other) => other.status === "waiting"));
  el.querySelector(".no").textContent = w.no;
  el.querySelector("strong").textContent = `${w.size}명`;
  for (const button of el.querySelectorAll("[data-for]")) {
    button.hidden = !button.dataset.for.split(" ").includes(w.status);
  }
  el.querySelector("[data-do=call]").textContent = w.status === "called" ? "다시 호출" : "호출";
  el.querySelector("[data-do=up]").disabled = line[0] === w;
  el.querySelector("[data-do=down]").disabled = el.querySelector("[data-do=last]").disabled = line.at(-1) === w;
  const isOpen = opened === w.id && isActive(w);
  el.querySelector(".extra").hidden = !isOpen;
  el.querySelector("[data-do=more]").ariaExpanded = String(isOpen);
  fillNote(el, w);
}

function fillNote(el, w) {
  const now = Date.now() + skew;
  const note = el.querySelector(".who span");
  let text;
  let late = false;
  if (w.status === "waiting") {
    const waited = duration(now - w.createdAt);
    text = `${waited ? `${waited}째 기다리는 중` : "방금 등록했습니다"}${w.phone ? "" : ", 휴대폰 없음"}`;
  } else if (w.status === "called") {
    const ago = duration(now - w.calledAt);
    const since = ago ? `${ago} 전 호출` : "방금 호출";
    late = !w.coming && now - w.calledAt > 3 * MINUTE;
    text = !w.phone ? `${since}, 직접 불러 주십시오` : w.coming ? "지금 오는 중입니다" : `${since}, 아직 답이 없습니다`;
  } else {
    const how = {
      seated: "입장",
      noshow: "노쇼",
      cancelled: w.doneBy === "guest" ? "손님이 취소" : "직원이 취소",
    };
    text = `${clock(w.doneAt)} ${how[w.status]}`;
  }
  note.textContent = text;
  note.classList.toggle("late", late);
}

// 1분이 안 됐으면 빈 문자열
function duration(ms) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "";
  return minutes < 60 ? `${minutes}분` : `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

function clock(at) {
  return new Date(at).toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
}

document.addEventListener("visibilitychange", () => {
  if (link) keepScreenOn(true);
});

setInterval(() => {
  if (!state) return;
  for (const w of state.waits) if (rows.has(w.id)) fillNote(rows.get(w.id), w);
}, 10_000);

// ---------- 목록 버튼 ----------

$("list").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-do]");
  if (!button) return;
  // 줄이 막 밀렸다면 옆 손님을 잘못 누른 것일 수 있어 무시한다.
  if (performance.now() - shiftedAt < 450) return;
  const w = state.waits.find((other) => other.id === Number(button.closest("li").dataset.id));
  const what = button.dataset.do;

  if (what === "more") {
    opened = opened === w.id ? null : w.id;
    render();
    if (opened) button.closest("li").scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  if (what === "resize") return resize(w);

  button.disabled = true;
  const done = await send(what, { id: w.id });
  button.disabled = false;
  if (!done) return;

  const moving = what === "up" || what === "down" || what === "last";
  if (!moving) opened = null;
  render();
  const undo = () => send("restore", { id: w.id, to: w.status });
  const who = `${w.no}번 손님`;
  if (what === "call") toast(w.phone ? `${who}을 불렀습니다` : `${who}은 휴대폰이 없습니다. 직접 불러 주십시오`, w.status === "waiting" && undo);
  if (what === "seat") toast(`${who} 입장`, undo);
  if (what === "noshow") toast(`${who} 노쇼`, undo);
  if (what === "cancel") toast(`${who} 대기 취소`, undo);
  if (what === "restore") toast(`${who}을 대기로 되돌렸습니다`);
});

const editPicker = sizePicker($("size"));

function resize(w) {
  const dialog = $("size-dialog");
  $("size-title").textContent = `${w.no}번 손님 인원 고치기`;
  editPicker.set(w.size);
  dialog.returnValue = "";
  dialog.showModal();
  dialog.onclose = () => {
    const { size } = editPicker;
    if (dialog.returnValue === "ok" && size !== w.size) send("resize", { id: w.id, size });
  };
}

for (const button of document.querySelectorAll("[data-tab]")) {
  button.addEventListener("click", () => {
    tab = button.dataset.tab;
    opened = null;
    $("list").scrollTop = 0;
    render(true);
  });
}

// ---------- 접수 열고 닫기, 직접 추가 ----------

$("accept").addEventListener("click", () => state && send(state.open ? "close" : "open"));
$("start").addEventListener("click", () => send("open"));

const addPicker = sizePicker($("new-size"), (size) => ($("add-button").disabled = !size));

$("add").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { size } = addPicker;
  addPicker.set(0); // 곧바로 비워서, 두 번 눌러도 한 팀만 들어간다
  const done = await send("add", { size });
  if (done) toast(`${done.waits.at(-1).no}번으로 추가했습니다. 손님에게 번호를 알려 주십시오`);
  else if (!addPicker.size) addPicker.set(size);
});

// ---------- 메뉴 ----------

function toggleMenu(open) {
  $("menu").hidden = !open;
  $("menu-button").ariaExpanded = String(open);
}

$("menu-button").addEventListener("click", () => toggleMenu($("menu").hidden));
document.addEventListener("click", (event) => {
  if (!event.target.closest("#menu-button")) toggleMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") toggleMenu(false);
});

$("menu").addEventListener("click", async (event) => {
  const what = event.target.closest("[data-menu]")?.dataset.menu;
  if (what === "password") {
    $("password-form").reset();
    $("password-error").textContent = "";
    $("password-dialog").showModal();
  }
  if (what === "clear") {
    const waiting = state.waits.filter(isActive).length;
    $("clear-text").textContent = waiting
      ? `아직 기다리는 ${waiting}팀도 함께 지워지고 되돌릴 수 없습니다. 다음 손님은 1번부터 시작합니다.`
      : "되돌릴 수 없습니다. 다음 손님은 1번부터 시작합니다.";
    $("clear-dialog").returnValue = "";
    $("clear-dialog").showModal();
  }
  if (what === "logout") {
    await api("/staff/logout", {}).catch(() => {});
    enter();
  }
});

$("clear-dialog").addEventListener("close", () => {
  if ($("clear-dialog").returnValue === "ok") send("clear").then((done) => done && toast("목록을 비웠습니다"));
});

$("password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/staff/password", { current: $("current").value, next: $("next").value });
    $("password-dialog").close();
    toast("비밀번호를 바꿨습니다");
  } catch (error) {
    $("password-error").textContent = error.message;
  }
});

for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}

// ---------- 아래 알림 ----------

let toastTimer;

function toast(text, undo) {
  const box = $("toast");
  const button = box.querySelector("button");
  box.querySelector("span").textContent = text;
  box.hidden = false;
  button.hidden = !undo;
  button.onclick = () => {
    box.hidden = true;
    undo();
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), undo ? 7000 : 4000);
}

enter();
