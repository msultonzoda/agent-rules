#!/usr/bin/env bash
# Установка общих правил agent-rules для Claude Code, Codex и Antigravity (Linux, macOS, облачная сессия).
#   bash install/install.sh             Claude Code, Codex и Antigravity
#   bash install/install.sh --claude    только Claude Code (для скрипта настройки облачного окружения)
#   bash install/install.sh --plugins   дополнительно ставит плагины agent-rules (из этого клона) и ponytail через CLI claude
# Повторный запуск безопасен: заменяется только блок между метками agent-rules, остальное содержимое файлов не трогается.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ONLY_CLAUDE=0
PLUGINS=0
for arg in "$@"; do
  case "$arg" in
    --claude) ONLY_CLAUDE=1 ;;
    --plugins) PLUGINS=1 ;;
    *) echo "Неизвестный ключ: $arg" >&2; exit 2 ;;
  esac
done

BEGIN='<!-- agent-rules:begin -->'
END='<!-- agent-rules:end -->'

# write_block FILE CONTENT: заменяет блок agent-rules в файле или дописывает его в конец.
write_block() {
  local file="$1" content="$2" kept
  mkdir -p "$(dirname "$file")"
  touch "$file"
  kept="$(awk -v b="$BEGIN" -v e="$END" '
    $0 == b { skip = 1; next }
    $0 == e { skip = 0; next }
    !skip { lines[++n] = $0 }
    END { while (n > 0 && lines[n] == "") n--; for (i = 1; i <= n; i++) print lines[i] }
  ' "$file")"
  {
    if [ -n "$kept" ]; then printf '%s\n\n' "$kept"; fi
    printf '%s\n%s\n%s\n' "$BEGIN" "$content" "$END"
  } > "$file"
  echo "  обновлён $file"
}

# link_skills DIR: ссылки на каждый скилл репозитория; чужие каталоги с тем же именем не трогаются.
link_skills() {
  local dir="$1" src name target
  mkdir -p "$dir"
  for target in "$dir"/*; do
    if [ -L "$target" ] && [ ! -e "$target" ] && [[ "$(readlink "$target")" == "$REPO/skills/"* ]]; then
      rm "$target"
      echo "  удалена устаревшая ссылка $target"
    fi
  done
  for src in "$REPO"/skills/*/; do
    src="${src%/}"
    name="$(basename "$src")"
    target="$dir/$name"
    if [ -L "$target" ] || [ ! -e "$target" ]; then
      ln -sfn "$src" "$target"
    else
      echo "  пропущен $target: там уже есть свой каталог" >&2
    fi
  done
  echo "  скиллы связаны в $dir"
}

# Путь для импорта в CLAUDE.md: через ~, если репозиторий лежит в домашнем каталоге.
if [[ "$REPO" == "$HOME/"* ]]; then RULES="~/${REPO#"$HOME/"}/AGENTS.md"; else RULES="$REPO/AGENTS.md"; fi

echo "Claude Code"
write_block "$HOME/.claude/CLAUDE.md" "@$RULES"
link_skills "$HOME/.claude/skills"

if [ "$ONLY_CLAUDE" -eq 0 ]; then
  CONTENT="$(cat "$REPO/AGENTS.md")"
  echo "Codex"
  write_block "$HOME/.codex/AGENTS.md" "$CONTENT"
  echo "Antigravity"
  write_block "$HOME/.gemini/GEMINI.md" "$CONTENT"
  echo "Скиллы для Codex и Antigravity"
  link_skills "$HOME/.agents/skills"
fi

if [ "$PLUGINS" -eq 1 ]; then
  echo "Плагины agent-rules и ponytail"
  if command -v claude >/dev/null 2>&1; then
    # Маркетплейс agent-rules — этот клон: плагин обновляется вместе с git pull.
    claude plugin marketplace add "$REPO" || true
    claude plugin install agent-rules@agent-rules \
      || echo "  agent-rules не установлен: поставьте в сессии Claude Code командами из README" >&2
    # Двухшаговая форма работает и на старых версиях CLI. Ошибку добавления маркетплейса игнорируем: он мог быть добавлен раньше.
    claude plugin marketplace add DietrichGebert/ponytail || true
    claude plugin install ponytail@ponytail \
      || echo "  не установлен: поставьте в сессии Claude Code командами из README" >&2
  else
    echo "  CLI claude не найден: поставьте плагин в сессии Claude Code командами из README" >&2
  fi
fi

echo "Готово. Правила подхватятся в новых сессиях."
