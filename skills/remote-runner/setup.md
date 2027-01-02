# Профиль и настройка стенда

Продолжение `remote-runner`: §1–3 — в [`SKILL.md`](SKILL.md). Нужен один раз, при заведении стенда или смене его адреса.

## 4. Профиль стенда

Адрес, VPN и способ запуска не пишутся ни в проект, ни в `agent-rules`: они в двух файлах рабочего компьютера. Сменился адрес или VPN — правится один файл, проекты не трогаются.

`~/.ssh/config` — по алиасу на каждый путь до стенда:

```text
Host stand-lan
  HostName 192.168.x.x
  User <пользователь>
  IdentityFile ~/.ssh/id_stand
  IdentitiesOnly yes
Host stand-vpn
  HostName 10.x.x.x
  User <пользователь>
  IdentityFile ~/.ssh/id_stand
  IdentitiesOnly yes
```

`~/.agent-rules/runners.json` — стенды по имени; `hosts` пробуются по порядку, берётся первый отвечающий:

```json
{
  "stand": {
    "hosts": ["stand-lan", "stand-vpn"],
    "root": "C:/ProgramData/agent-jobs",
    "start": "schtasks /run /tn agent-jobs"
  }
}
```

Проект в `AGENTS.md` называет только имя стенда и какие команды туда отправлять.

## 5. Настройка стенда

Один раз, по одному «добро» владельца на весь набор (`AGENTS.md` §10); физическое (BIOS, пароли, GUI) — владельцу.

1. Вход по SSH только по ключу; сон, гибернация и действие крышки отключены.
2. На стенде есть `bash` и `git` (Linux или WSL), плюс то, что нужно заданиям проекта (Docker, Node.js, Go…).
3. Каталог заданий `<root>` с подкаталогом `jobs/`; в `<root>` скопирован `scripts/runner/dispatch.sh` из `agent-rules`.
4. Команда `start` запускает диспетчер и сразу возвращается:
   - Linux: `"start": "setsid -f bash <root>/dispatch.sh </dev/null >/dev/null 2>&1"`.
   - Windows с WSL: `wsl` из SSH-сессии после перезагрузки может отвечать «Отказано в доступе», поэтому диспетчер запускает задача планировщика в сессии пользователя: `schtasks /create /tn agent-jobs /sc once /st 00:00 /ru <пользователь> /it /tr "\"C:\Program Files\WSL\wsl.exe\" -- bash /mnt/c/ProgramData/agent-jobs/dispatch.sh"`, а `"start": "schtasks /run /tn agent-jobs"`. Рабочие клоны WSL кладёт в свой `$HOME` (быстрее, чем `/mnt/c`).
   - Windows без WSL (выключена виртуализация в BIOS): то же через Git for Windows — `/tr "\"C:\Program Files\Git\bin\bash.exe\" /c/ProgramData/agent-jobs/dispatch.sh"`, ключ `/ru` можно опустить (текущий пользователь). Задания идут в Git Bash: Docker и Linux-инструментов нет.
   - Есть ли виртуализация: `(Get-CimInstance Win32_ComputerSystem).HypervisorPresent` или работающий `wsl -l -v`. `VirtualizationFirmwareEnabled=False` у `Win32_Processor` при работающем гипервизоре — норма, а не выключенный BIOS: владельца в BIOS по ней не отправлять.
5. Проверка: `remote-run run <стенд> -- "git log -1 --format=%h && uname -a"` даёт код 0.

Автовход без пароля и отключение обновлений ради стенда — только явным решением владельца: это ослабляет защиту машины в сети.
