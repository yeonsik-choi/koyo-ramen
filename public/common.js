// 손님 화면과 직원 화면이 함께 쓰는 도구

export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  const options = body && {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  let res;
  try {
    res = await fetch(`/api${path}`, options);
  } catch {
    throw new Error("인터넷 연결을 확인하고 다시 눌러 주십시오.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error ?? "문제가 생겼습니다. 잠시 후 다시 해 주십시오.");
    error.status = res.status;
    throw error;
  }
  return data;
}

const MAX_SIZE = 14; // 서버(src/shop.js)와 같은 값

// 인원을 −, + 버튼으로 고르는 칸. 휴대폰 키보드가 올라오지 않는다.
// 0명은 아직 고르지 않았다는 뜻이고, 한 번 고르면 1명 아래로는 내려가지 않는다.
export function sizePicker(box, onChange) {
  const button = (label, lines) => `
    <button type="button" aria-label="${label}">
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="${lines}" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" /></svg>
    </button>`;
  box.innerHTML = `${button("한 명 줄이기", "M5 12h14")}<output></output>${button("한 명 늘리기", "M5 12h14M12 5v14")}`;
  const [less, shown, more] = box.children;

  const picker = {
    size: 0,
    set(size) {
      picker.size = size;
      shown.textContent = `${size}명`;
      shown.toggleAttribute("data-empty", size === 0);
      less.disabled = size <= 1;
      more.disabled = size >= MAX_SIZE;
      onChange?.(size);
    },
  };
  less.addEventListener("click", () => picker.set(picker.size - 1));
  more.addEventListener("click", () => picker.set(picker.size + 1));
  picker.set(0);
  return picker;
}

// 서버와 웹소켓으로 이어 두고 상태가 바뀔 때마다 onData를 부른다.
// 끊기면 다시 잇고, 화면을 껐다 켜면 기다리지 않고 곧바로 새로 잇는다.
export function connect(path, { hello, onData, onClose, banner }) {
  let ws;
  let heardAt = 0;
  let hiddenAt = 0;
  let tries = 0;
  let retryTimer;
  let bannerTimer;
  let stopped = false;

  function open() {
    if (stopped) return;
    clearTimeout(retryTimer);
    const before = ws;
    const mine = new WebSocket(new URL(path, location.href.replace(/^http/, "ws")));
    ws = mine;
    before?.close();
    heardAt = Date.now();

    mine.onopen = sayHello;
    mine.onmessage = ({ data }) => {
      if (mine !== ws) return;
      heardAt = Date.now();
      if (data === "pong") return;
      tries = 0;
      clearTimeout(bannerTimer);
      bannerTimer = undefined;
      banner.hidden = true;
      onData(JSON.parse(data));
    };
    mine.onclose = ({ code }) => {
      if (mine !== ws || stopped) return;
      // 잠깐 끊긴 것까지 알리면 어수선하니 조금 기다렸다 띄운다.
      bannerTimer ??= setTimeout(() => (banner.hidden = false), 2500);
      retryTimer = setTimeout(open, Math.min(500 * 2 ** tries++, 8000));
      onClose?.(code);
    };
  }

  function sayHello() {
    if (hello && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(hello()));
  }

  function onVisible() {
    if (document.hidden) hiddenAt = Date.now();
    else if (Date.now() - hiddenAt > 3000) open();
  }

  const beat = setInterval(() => {
    if (ws.readyState > WebSocket.OPEN) return;
    const quiet = Date.now() - heardAt;
    if (quiet > 35_000) open();
    else if (ws.readyState === WebSocket.OPEN) ws.send("ping");
  }, 15_000);
  document.addEventListener("visibilitychange", onVisible);
  addEventListener("online", open);
  open();

  return {
    sayHello,
    close() {
      stopped = true;
      clearInterval(beat);
      clearTimeout(retryTimer);
      clearTimeout(bannerTimer);
      banner.hidden = true;
      document.removeEventListener("visibilitychange", onVisible);
      removeEventListener("online", open);
      ws.close();
    },
  };
}

// 화면이 저절로 꺼지지 않게 한다. 다른 앱에 다녀오면 풀리므로 다시 보일 때마다 새로 요청한다.
let screenLock;
let asking = false;

export async function keepScreenOn(on) {
  if (!on) {
    screenLock?.release();
    screenLock = undefined;
    return;
  }
  if (asking || document.hidden || (screenLock && !screenLock.released)) return;
  asking = true;
  try {
    screenLock = await navigator.wakeLock?.request("screen");
  } catch {
    // 절전 모드 등으로 거절될 수 있다.
  }
  asking = false;
}
