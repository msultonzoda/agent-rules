# Общие скрипты

Скрипты запускаются из корня проекта по пути к клону `agent-rules`: так у всех проектов одна версия, без копий. Нужен Node.js 20+; `merge-gate` нужен ещё `gh`.

| Скрипт | Что делает | Правило |
|---|---|---|
| `docs-check.mjs` | Индекс, шапки, битые ссылки и пути к коду, ссылки на скиллы; храповик по `docs/.docs-check-baseline.json` | `docs-authoring` |
| `merge-gate.mjs` | Проверка по дереву «PR + свежая база» во временном worktree, затем слияние с `--match-head-commit` | `multi-agent-orchestration` §3.1 |

```bash
node ../agent-rules/scripts/docs-check.mjs                      # новые нарушения → код 1
node ../agent-rules/scripts/merge-gate.mjs 123 --dry-run -- npm test
node ../agent-rules/scripts/merge-gate.mjs 123 -- "go vet ./... && go test ./..."
```

Команду проверки для `merge-gate` проект называет в своём `AGENTS.md` («Команды проверки»). Она выполняется во временном worktree без `node_modules` и прочих игнорируемых файлов: если проверке нужна установка зависимостей, она входит в команду. Временный worktree удаляется `git worktree remove --force`, поэтому команда не должна создавать в нём junction или символические ссылки на внешние каталоги.

Тесты: `node --test scripts/*.test.mjs`.
