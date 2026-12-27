import { $, api, connect, keepScreenOn, sizePicker } from "./common.js";

const SAVED = "koyo-ticket";
const VIEWS = { waiting: "waiting", called: "called", seated: "seated", noshow: "gone", cancelled: "gone" };

let state = null; // 서버가 마지막으로 알려 준 상태
let turn = 0; // 번호표를 바꿔 물을 때마다 하나씩 올린다
let pending = null; // 등록 요청에 쓴 열쇠. 응답이 끊기면 같은 열쇠로 다시 보낸다
let joining = false;

// ---------- 내 번호표 기억하기 ----------
// 주소 뒤(#)와 브라우저 저장소 두 곳에 둔다. 카메라 앱 안에서 연 페이지를 사파리로 옮겨도 번호표가 따라간다.

const fromAddress = location.hash.match(/^#([0-9a-f]{32})$/)?.[1];
const tickets = [...new Set([fromAddress, recall()])].filter(Boolean);
let token = tickets.shift() ?? null;

function recall() {
  try {
    return localStorage.getItem(SAVED);
  } catch {
    return null;
  }
}

function remember(value) {
  token = value;
  rung = 0;
  history.replaceState(null, "", value ? `#${value}` : location.pathname);
  try {
    if (value) localStorage.setItem(SAVED, value);
    else localStorage.removeItem(SAVED);
  } catch {
    // 저장이 막힌 브라우저에서는 주소에 남은 열쇠만 쓴다.
  }
}

// ---------- 서버 연결 ----------

const link = connect("/api/ws", {
  banner: $("offline"),
  hello: () => ({ token, turn: ++turn }),
  onData(next) {
    if (next.turn !== turn) return; // 번호표를 바꾸기 전에 출발한 옛 소식
    if (token && !next.me) {
      // 어제 번호표이거나, 직원이 목록을 비운 경우
      token = tickets.shift() ?? null;
      if (token) return link.sayHello();
      remember(null);
    }
    joining = false;
    state = next;
    render();
  },
});

// ---------- 화면 그리기 ----------

function render() {
  const { me, open, waiting } = state;
  const view = me ? VIEWS[me.status] : open ? "form" : "closed";
  const changed = document.body.dataset.view !== view;
  document.body.dataset.view = view;
  for (const el of document.querySelectorAll("[data-on]")) el.hidden = !el.dataset.on.split(" ").includes(view);
  if (changed) {
    scrollTo(0, 0);
    if ($("leave-dialog").open) $("leave-dialog").close(); // 취소 창에 호출 화면이 가려지지 않게
  }

  $("count").textContent = waiting ? `지금 ${waiting}팀이 기다리고 있습니다.` : "지금은 기다리는 손님이 없습니다.";
  $("join-button").disabled = joining;
  $("join-button").textContent = "웨이팅 등록";

  if (view === "waiting" || view === "called") {
    $("no").textContent = me.no;
    $("me").textContent = `${me.size}명`;
    document.body.toggleAttribute("data-coming", me.coming);
  }
  if (view === "waiting") {
    $("headline").textContent = me.ahead ? `앞에 ${me.ahead}팀 남았습니다` : "다음 차례입니다";
    renderAlerts();
  }
  if (view === "called") {
    $("headline").textContent = "지금 들어오십시오!";
    $("detail").textContent = me.coming
      ? "직원에게 알렸습니다.\n들어와서 번호를 말씀해 주십시오."
      : "자리가 준비됐습니다.\n출발하면서 아래 버튼을 눌러 주십시오.";
    $("coming").hidden = me.coming;
  }
  if (view === "gone") {
    const mine = me.doneBy === "guest";
    $("gone-title").textContent = mine ? "웨이팅을 취소했습니다" : "웨이팅이 취소됐습니다";
    $("gone-text").textContent = mine
      ? "다음에 또 들러 주십시오."
      : me.status === "noshow"
        ? "부른 뒤에 오시지 않아 취소했습니다. 아직 기다리고 계셨다면 직원에게 말씀해 주십시오."
        : "아직 기다리고 계셨다면 직원에게 말씀해 주십시오.";
  }

  document.title = view === "called" ? "지금 들어오십시오! 코요라멘" : "코요라멘 웨이팅";
  updateAlarm(view === "called" ? me : null);
  keepScreenOn(view === "waiting" || view === "called");
}

// ---------- 버튼 ----------

const picker = sizePicker($("size"), () => ($("join-error").textContent = ""));

$("join").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (joining) return;
  unlockSound();
  const { size } = picker;
  $("join-error").textContent = size ? "" : "인원을 골라 주십시오.";
  if (!size) return;

  joining = true;
  $("join-button").disabled = true;
  $("join-button").textContent = "등록하는 중";
  pending ??= newToken();
  try {
    await api("/join", { size, token: pending });
    remember(pending);
    pending = null;
    link.sayHello();
    if (canPush && Notification.permission === "granted") turnOnPush();
  } catch (error) {
    joining = false;
    $("join-button").disabled = false;
    $("join-button").textContent = "웨이팅 등록";
    $("join-error").textContent = error.message;
  }
});

$("coming").addEventListener("click", async () => {
  silence();
  $("coming").disabled = true;
  try {
    await api("/coming", { token });
  } catch (error) {
    $("detail").textContent = error.message;
  }
  $("coming").disabled = false;
});

$("leave").addEventListener("click", () => {
  $("leave-dialog").returnValue = ""; // 지난번에 고른 값이 남아 닫기만 해도 취소되는 일을 막는다
  $("leave-dialog").showModal();
});
$("leave-dialog").addEventListener("close", async () => {
  if ($("leave-dialog").returnValue !== "leave") return;
  try {
    await api("/cancel", { token });
  } catch (error) {
    $("detail").textContent = error.message;
  }
});

for (const button of document.querySelectorAll("[data-again]")) {
  button.addEventListener("click", () => {
    remember(null);
    picker.set(state.me?.size ?? 0);
    link.sayHello();
  });
}

function newToken() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- 알림: 화면을 끈 동안 ----------
// 안드로이드 크롬, 삼성 인터넷 등은 된다. 아이폰은 홈 화면에 추가한 사이트만 허용해서 버튼이 나오지 않는다.

const canPush = "PushManager" in window && "Notification" in window && "serviceWorker" in navigator;
let pushFailed = false;

function renderAlerts() {
  const { push, ahead } = state.me;
  $("detail").textContent = push
    ? `${ahead ? "화면을 꺼도 괜찮습니다." : "가게 앞에서 기다려 주십시오."}\n차례가 되면 알려 드립니다.`
    : `${ahead ? "이 화면을 켜 두십시오." : "가게 앞에서 화면을 켜 두십시오."}\n차례가 되면 소리로 알려 드립니다.`;
  $("push-on").hidden = !canPush || push || pushFailed || Notification.permission === "denied";
  $("sound-on").hidden = push || sound?.state === "running";
}

$("push-on").addEventListener("click", () => {
  unlockSound();
  turnOnPush();
});

async function turnOnPush() {
  $("push-on").disabled = true;
  try {
    if ((await Notification.requestPermission()) !== "granted") return;
    await navigator.serviceWorker.register("/sw.js");
    const worker = await navigator.serviceWorker.ready;
    const { key } = await api("/push-key");
    const applicationServerKey = Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    const subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    await api("/push", { token, endpoint: subscription.endpoint });
  } catch (error) {
    console.error(error);
    pushFailed = true;
    $("alert-error").textContent = "이 휴대폰에서는 알림을 켤 수 없습니다. 이 화면을 켜 두고 기다려 주십시오.";
  } finally {
    $("push-on").disabled = false;
    if (state?.me?.status === "waiting") renderAlerts();
  }
}

// ---------- 알림: 화면을 켜 둔 동안 ----------
// 브라우저는 손님이 화면을 한 번 만져야 소리를 허락한다. 등록 버튼을 누를 때 함께 풀어 둔다.

let sound;
let alarm;
let rung = 0; // 이미 울린 호출 횟수

async function unlockSound() {
  try {
    if (!sound) {
      sound = new AudioContext();
      // 휴대폰을 잠갔다 풀면 허락이 풀리기도 한다. 그때 "소리 켜기" 버튼을 다시 보여 준다.
      sound.onstatechange = () => state?.me?.status === "waiting" && renderAlerts();
    }
    await sound.resume();
  } catch {
    // 소리를 못 쓰는 브라우저에서는 화면과 진동으로만 알린다.
  }
}

$("sound-on").addEventListener("click", async () => {
  await unlockSound();
  dingdong();
});

function dingdong() {
  if (sound?.state !== "running") return;
  [880, 698.5].forEach((pitch, i) => {
    const start = sound.currentTime + i * 0.32;
    const tone = sound.createOscillator();
    const volume = sound.createGain();
    tone.frequency.value = pitch;
    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.exponentialRampToValueAtTime(0.6, start + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.9);
    tone.connect(volume).connect(sound.destination);
    tone.start(start);
    tone.stop(start + 1);
  });
}

function updateAlarm(me) {
  if (!me || me.coming) return silence();
  if (me.rings === rung) return;
  rung = me.rings;
  silence();
  // 아이폰은 무음 모드여도 재생용 소리는 들린다.
  if (navigator.audioSession) navigator.audioSession.type = "playback";
  let left = 20;
  const ring = () => {
    dingdong();
    navigator.vibrate?.([400, 200, 400]);
    if (--left === 0) clearInterval(alarm);
  };
  ring();
  alarm = setInterval(ring, 3000);
}

function silence() {
  if (!alarm) return;
  clearInterval(alarm);
  alarm = undefined;
  navigator.vibrate?.(0);
  if (navigator.audioSession) navigator.audioSession.type = "auto";
}

document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !state) return;
  const worker = await navigator.serviceWorker?.getRegistration();
  for (const note of (await worker?.getNotifications()) ?? []) note.close();
  const { status } = state.me ?? {};
  keepScreenOn(status === "waiting" || status === "called");
  if (sound) unlockSound();
});
