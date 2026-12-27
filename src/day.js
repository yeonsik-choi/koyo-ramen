// 영업일 계산. 자정을 넘겨 영업해도 목록이 끊기지 않도록 한국 시각 새벽 5시에 하루를 넘긴다.
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const SHIFT = 9 * HOUR - 5 * HOUR;

export function businessDay(now) {
  return new Date(now + SHIFT).toISOString().slice(0, 10);
}

export function nextDayStart(now) {
  return (Math.floor((now + SHIFT) / DAY) + 1) * DAY - SHIFT;
}
