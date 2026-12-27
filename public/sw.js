// 손님 휴대폰의 화면이 꺼져 있을 때 호출 알림을 띄운다.

self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("코요라멘에서 부르고 있습니다", {
      body: "자리가 준비됐습니다. 지금 들어오십시오!",
      icon: "/icon-192.png",
      tag: "call",
      renotify: true,
      requireInteraction: true,
      vibrate: [400, 200, 400, 200, 400],
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const pages = await clients.matchAll({ type: "window", includeUncontrolled: true });
      const mine = pages.find((page) => new URL(page.url).pathname === "/");
      return mine ? mine.focus() : clients.openWindow("/");
    })(),
  );
});
