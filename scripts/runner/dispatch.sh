#!/usr/bin/env bash
# Диспетчер заданий на стенде (skills/remote-runner). Лежит в корне заданий стенда рядом с jobs/.
# Запускается командой start из профиля стенда; выполняет задания с меткой queued по одному.
# Задание: jobs/<id>/run.sh → jobs/<id>/log, затем jobs/<id>/exit с кодом выхода (пишется последним).
set -u
JOBS="${1:-$(cd "$(dirname "$0")" && pwd)/jobs}"
# Один диспетчер за раз: повторный запуск, пока идёт задание, просто выходит.
mkdir "$JOBS/.lock" 2>/dev/null || exit 0
trap 'rmdir "$JOBS/.lock"' EXIT
while :; do
  next=$(ls -1d "$JOBS"/*/queued 2>/dev/null | sort | head -1)
  [ -z "$next" ] && break
  job=$(dirname "$next")
  rm -f "$next"
  bash "$job/run.sh" > "$job/log" 2>&1
  echo $? > "$job/exit.tmp" && mv "$job/exit.tmp" "$job/exit"
done
