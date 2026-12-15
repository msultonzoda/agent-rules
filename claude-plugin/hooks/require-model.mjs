// PreToolUse(Agent, start_session): исполнитель запускается только с явной моделью.
// Без поля model подагент или сессия наследует модель штаба (multi-agent-orchestration §5).
// Вход — JSON хука на stdin; отказ — код 2 и пояснение в stderr.
let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}

const tool = input?.tool_input ?? {};
// fork всегда идёт на модели штаба, а запуск по готовому предложению берёт модель из предложения.
const exempt = tool.subagent_type === 'fork' || tool.proposal_id;
if (exempt || (typeof tool.model === 'string' && tool.model.trim())) process.exit(0);

process.stderr.write(
  'Заблокировано: запуск без явной модели унаследует модель штаба. ' +
    'Укажи model в самом вызове (например, haiku для исполнителя) по multi-agent-orchestration §5; ' +
    'model во frontmatter агента не считается.\n',
);
process.exit(2);
