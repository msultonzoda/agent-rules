#!/usr/bin/env bash
# Диспетчер заданий на стенде (skills/remote-runner). Лежит в корне заданий стенда рядом с jobs/.
# Запускается командой start из профиля стенда; выполняет задания с меткой queued по одному.
# Задание: jobs/<id>/run.sh → jobs/<id>/log, затем jobs/<id>/exit с кодом выхода (пишется последним).
# Задание дольше JOB_TIMEOUT (по умолчанию 4h) прерывается с кодом 124.
JOBS="${1:-$(cd "$(dirname "$0")" && pwd)/jobs}"
LOCK="$JOBS/.lock"
[ -d "$JOBS" ] || { echo "dispatch: нет каталога заданий $JOBS" >&2; exit 2; }

# Блокировка с pid: после перезагрузки или убитого диспетчера чужой мёртвый lock снимается.
lock() {
  mkdir "$LOCK" 2>/dev/null && { echo $$ > "$LOCK/pid"; return 0; }
  pid=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then return 1; fi
  rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null && { echo $$ > "$LOCK/pid"; return 0; }
  return 1
}
next() {
  for q in "$JOBS"/*/queued; do [ -e "$q" ] && { echo "$q"; return; }; done
}

while lock; do
  trap 'rm -rf "$LOCK"' EXIT
  while q=$(next) && [ -n "$q" ]; do
    job=$(dirname "$q")
    rm -f "$q"
    timeout "${JOB_TIMEOUT:-4h}" bash "$job/run.sh" > "$job/log" 2>&1
    echo $? > "$job/exit.tmp" && mv "$job/exit.tmp" "$job/exit"
    # Код уже в клоне и удалён с ним; на стенде остаются только журнал и out/.
    rm -f "$job/src.bundle"
  done
  rm -rf "$LOCK"
  trap - EXIT
  # Задание могло прийти, пока lock ещё держался, а его диспетчер вышел: проверить ещё раз.
  [ -n "$(next)" ] || break
done
exit 0
