import qrcode from "qrcode-generator";

export { Shop } from "./shop.js";

export default {
  fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      // 가게가 하나라 Shop도 하나만 둔다. 모든 요청이 한곳에 모여 번호가 겹치지 않는다.
      const shop = env.SHOP.get(env.SHOP.idFromName("koyo"), { locationHint: "apac-ne" });
      return shop.fetch(request);
    }

    if (url.pathname === "/qr.svg") {
      return new Response(qrSvg(`${url.origin}/`), {
        headers: { "content-type": "image/svg+xml", "cache-control": "no-cache" },
      });
    }

    return Response.redirect(`${url.origin}/`, 302);
  },
};

function qrSvg(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();

  const size = qr.getModuleCount();
  const margin = 4;
  const full = size + margin * 2;
  let dots = "";
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (qr.isDark(y, x)) dots += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${full}v${full}H0z"/><path d="${dots}"/></svg>`;
}
