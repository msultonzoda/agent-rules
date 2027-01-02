# Плагин agent-rules для Claude Code

Механизмы общих правил: то, что правила требуют, а хуки и команды проверяют. Скиллы в плагин не входят: они ставятся ссылками скриптом установки (`../install/`), потому что нужны и Codex с Antigravity.

| Путь | Что | Правило |
|---|---|---|
| `hooks/block-main-writes.mjs` | В Bash и PowerShell: `commit`, `merge` (кроме `--ff-only`), `cherry-pick`, `revert`, `am` на `main`/`master`; `push` в них, `push --all`/`--mirror`, `branch -f`, `update-ref`; `gh pr merge` и `gh api`, которые сливают PR или пишут в основную ветку (слияние — через `merge-gate`). Каталог и ветка считаются по шагам команды (`cd`, `pushd`, `Set-Location`, `git -C`, `switch`, подоболочки, `bash -c`, `pwsh -Command`). Не трогает `pull`, `reset`, `rebase`, `fetch origin main:main`, пуш тегов, `--abort`/`--continue`. Не разбирает команды из переменных, `eval` и алиасы git | `AGENTS.md` §9 |
| `hooks/require-model.mjs` | Не даёт запустить подагента или сессию без явной `model` | `multi-agent-orchestration` §5 |
| `agents/pr-reviewer.md` | Независимый ревьюер с чистым контекстом | `code-review`, `AGENTS.md` §2 п.5 |
| `agents/implementer.md` | Исполнитель по готовому ТЗ: файлы и командная строка, без браузера и коннекторов | `multi-agent-orchestration` §1 |
| `agents/ui-critic.md` | Критик UI/UX по снимкам: PR и полнота макета | `code-review` §9–10 |
| `agents/skeptic.md` | Проверка ТЗ до запуска исполнителя | `writing-plans` |
| `commands/review-pr.md` | `/agent-rules:review-pr` — ревью ветки или PR | `code-review` |
| `commands/triage.md` | `/agent-rules:triage` — приёмная: входящее в issues | `writing-plans` |
| `commands/autonomous.md` | `/agent-rules:autonomous` — автономный режим штаба (по умолчанию) | `multi-agent-orchestration` |
| `commands/new-project.md` | `/agent-rules:new-project` — подключить проект: документы, защита ветки, метки, доска, приёмная, штаб | `AGENTS.md` §1, §7–8 |
| `commands/digest.md` | `/agent-rules:digest` — сводка владельцу: слито, ждёт решения, риски | `AGENTS.md` §10, `multi-agent-orchestration` §5 |

У проекта может быть свой агент или команда с тем же именем: тогда работает проектная, а плагинная доступна с префиксом `agent-rules:`. Особенности проекта пишутся в его `AGENTS.md`, а не копией файла плагина.

Установка: скрипт `../install/` с ключом `-Plugins` или `--plugins` (маркетплейс — локальный клон). Без клона, в сессии Claude Code:

```text
/plugin marketplace add msultonzoda/agent-rules
```

```text
/plugin install agent-rules@agent-rules
```

Проверка хуков:

```bash
node claude-plugin/hooks/block-main-writes.test.mjs
node claude-plugin/hooks/require-model.test.mjs
```
