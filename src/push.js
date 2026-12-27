// 웹 푸시. 휴대폰 화면이 꺼져 있어도 브라우저 회사의 알림 서버를 거쳐 손님에게 닿는다.
// 내용 없이 신호만 보내고, 문구는 public/sw.js 가 띄운다.

const SERVICES = [
  /^fcm\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.push\.apple\.com$/,
  /\.notify\.windows\.com$/,
];
const CURVE = { name: "ECDSA", namedCurve: "P-256" };

// 손님 쪽에서 보내온 주소라 그대로 믿지 않고, 알려진 알림 서버만 허용한다.
export function isPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && SERVICES.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

export async function createKeys() {
  const pair = await crypto.subtle.generateKey(CURVE, true, ["sign", "verify"]);
  return {
    publicKey: base64url(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

export async function sendPush(endpoint, keys, subject) {
  const key = await crypto.subtle.importKey("jwk", keys.privateKey, CURVE, false, ["sign"]);
  const text = new TextEncoder();
  const part = (value) => base64url(text.encode(JSON.stringify(value)));
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, text.encode(unsigned));

  return fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${unsigned}.${base64url(signature)}, k=${keys.publicKey}`,
      TTL: "600", // 10분 안에 못 전하면 이미 늦은 호출이라 버린다
      Urgency: "high",
    },
  });
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
