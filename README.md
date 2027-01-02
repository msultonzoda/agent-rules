# agent-rules

Общие правила и скиллы для агентов во всех проектах владельца: Claude Code, Codex, Antigravity. Один источник правды: проекты ссылаются сюда и описывают только своё.

## Что внутри

| Путь | Что там |
|---|---|
| [`AGENTS.md`](AGENTS.md) | Общие правила. Загружаются в каждую сессию, поэтому короткие |
| [`scripts/`](scripts/) | Общие проверки, которые проект запускает по тегу через `npx`: `docs-check`, `merge-gate`, `remote-run`, `ux-collect`, `worktree-clean` |
| [`skills/`](skills/) | Скиллы: подробности, которые загружаются только по задаче |
| [`templates/`](templates/) | Каркас документации нового проекта: `AGENTS.md`, `CLAUDE.md`, индексы `docs/README.md` и `docs/adr/README.md` (`docs-adr-README.md`) |
| [`claude-plugin/`](claude-plugin/) | Плагин Claude Code `agent-rules`: хуки, проверяющие правила, агент `pr-reviewer`, команды приёмной, ревью и автономного режима |
| [`install/`](install/) | Установка на компьютер и в облачное окружение |

Скиллы: `docs-authoring`, `code-review`, `logging`, `tool-onboarding`, `test-driven-development`, `systematic-debugging`, `brainstorm`, `system-design`, `writing-plans`, `multi-agent-orchestration`, `remote-runner` (необязательный), `ux-audit`. Когда какой открывать — таблица в конце [`AGENTS.md`](AGENTS.md).

## Куда ставится

| Агент | Правила | Скиллы |
|---|---|---|
| Claude Code | строка импорта в `~/.claude/CLAUDE.md` | ссылки в `~/.claude/skills/` |
| Codex | блок в `~/.codex/AGENTS.md` | ссылки в `~/.agents/skills/` |
| Antigravity | блок в `~/.gemini/GEMINI.md` | ссылки в `~/.agents/skills/` |

Установщик меняет только свой блок между метками `agent-rules:begin` и `agent-rules:end`. Остальное содержимое этих файлов остаётся. Каталог скилла с тем же именем, созданный вами, не трогается.

Пути для Codex и Antigravity взяты из их документации и сторонних руководств на 2026-11-16 и на реальной установке не проверялись. Если агент не видит правил, проверьте путь в его текущей документации.

## Установка

Репозиторий клонируется один раз в домашний каталог, рядом с проектами или где удобно.

Windows:

```powershell
git clone https://github.com/msultonzoda/agent-rules $HOME\agent-rules
powershell -ExecutionPolicy Bypass -File $HOME\agent-rules\install\install.ps1 -Plugins
```

Linux и macOS:

```bash
git clone https://github.com/msultonzoda/agent-rules ~/agent-rules
bash ~/agent-rules/install/install.sh --plugins
```

Ключ `-Plugins` или `--plugins` ставит два плагина через CLI `claude`:

- `agent-rules` из этого клона: `claude plugin marketplace add <путь к клону>`, затем `claude plugin install agent-rules@agent-rules`;
- `ponytail`: `claude plugin marketplace add msultonzoda/ponytail`, затем `claude plugin install ponytail@ponytail`. Это своя копия чужого плагина: его хук пишет текст в каждую сессию, поэтому обновление — синхронизация копии с оригиналом только после просмотра изменений.

Если команды не прошли, выполните то же в сессии Claude Code: `/plugin marketplace add <путь или репозиторий>`, затем `/plugin install <плагин>@<маркетплейс>`.

Проверка: `claude plugin list` показывает `agent-rules` и `ponytail`.

## Обновление

```bash
bash ~/agent-rules/install/install.sh --update --plugins        # Linux, macOS
```

```powershell
powershell -ExecutionPolicy Bypass -File ~\agent-rules\install\install.ps1 -Update -Plugins
```

Одна команда: `git pull --ff-only` клона, повторная установка (свежий текст правил для Codex и Antigravity, ссылки на новые скиллы, удаление ссылок на удалённые) и с `--plugins` — `claude plugin marketplace update` и `claude plugin update` для `agent-rules` и `ponytail` (применяется после перезапуска Claude Code). Новая версия плагина видна при росте `version` в `claude-plugin/.claude-plugin/plugin.json`; забыть её поднять не даёт тест `scripts/plugin-version.test.mjs`.

## Версии

Версия — тег `vГГГГ.ММ.ДД` на коммите слияния в `main` (`version` в `package.json` не меняется, его `npx` не читает). Тег ставит тот, кто сливает: `git tag v2026.12.15 <sha слияния> && git push origin v2026.12.15`. Теги `v*` защищены правилом GitHub: поставленный тег не передвинуть и не удалить, ошибку исправляет следующий тег. Второе слияние за день — `v2026.12.15.2`.

- Правила и скиллы агент читает из клона (`git pull`, последняя версия).
- Скрипты проект запускает через `npx` с тегом, записанным в месте вызова (`AGENTS.md` или `package.json`): новая версия скриптов не меняет проверки проекта молча. Обновить — поменять тег отдельным PR проекта и прогнать его проверки.
- Плагин обновляется по своему `version` в `claude-plugin/.claude-plugin/plugin.json`.

## Защита основной ветки

Настоящий барьер — правило репозитория на GitHub (Settings → Rules → Rulesets): основная ветка только через PR, без удаления и перезаписи истории, без исключений. Оно действует для любого агента, в облаке и в CI. Скопировать правило из другого репозитория:

```bash
gh api repos/<владелец>/<образец>/rulesets/<id> > rs.json   # убрать id, source, _links
gh api -X POST repos/<владелец>/<проект>/rulesets --input rs.json
```

Хук плагина `block-main-writes` — ранний барьер на машине: останавливает коммит или слияние до сети и объясняет, что делать. Он знает только ветки `main` и `master`; другую основную ветку (`develop`, `trunk`) защищает лишь правило GitHub.

## Облачные сессии Claude Code

Облачная сессия не читает ваш `~/.claude`. Чтобы правила работали и там:

1. В настройках облачного окружения добавьте `msultonzoda/agent-rules` в список репозиториев.
2. В скрипт настройки окружения добавьте строку:

```bash
if [ -d agent-rules ]; then bash agent-rules/install/install.sh --claude; fi
```

Репозиторий публичный: `npx -p github:msultonzoda/agent-rules#<тег>` в облаке, CI и на стенде работает без токена.

Плагины в облачной сессии не загружаются из настроек репозитория. Скиллы, включённые на claude.ai, облачные сессии подхватывают сами.

## Как проект использует эти правила

- Подключение нового или живого проекта — команда `/agent-rules:new-project` в его папке: документы по шаблонам, защита ветки, метки, доска, приёмная, штаб.
- В начале `AGENTS.md` проекта одна строка: общие правила лежат в `msultonzoda/agent-rules`, а при их отсутствии в контексте агент читает их из репозитория через `gh api` (`templates/AGENTS.md`), не из папки на диске. Правила и скиллы всегда свежие, по тегу закреплены только скрипты: они меняют результат проверок.
- Скрипты проект зовёт через `npx` с тегом своей версии (`scripts/README.md`), не по пути к клону.
- Правила, которые уже есть здесь, в проект не копируются. Проект пишет только своё и то, что ужесточает общее.
- Улучшение общей части делается PR сюда, а не правкой в проекте.
- Если проект отменяет общее правило, он пишет это явно.

## Как менять правила

Правка идёт отдельной веткой и PR, как в любом проекте. `AGENTS.md` держится коротким: подробности уходят в скилл, а в `AGENTS.md` остаётся одна строка со ссылкой на него.

## Чистка правил

Раз в месяц, отдельным issue и PR. Удаляются:

- дубли: один факт живёт в одном месте, остальные ссылаются;
- правила про модель, флаг или инструмент с истёкшей пометкой «пересмотреть до <дата>»; такую пометку правило про конкретный инструмент получает при добавлении;
- правила, на которые за месяц не сослались ни ТЗ, ни PR, ни ревью: список показывают владельцу, решает он.

Заодно проверяется память агентов в проектах: правило, которое уже есть здесь, из памяти удаляется. Закрывая issue чистки, заводят следующий со сроком через месяц.
