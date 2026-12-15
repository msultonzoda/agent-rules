// Проверка хука: node claude-plugin/hooks/require-model.test.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./require-model.mjs', import.meta.url));

const cases = [
  [{ tool_name: 'Agent', tool_input: { prompt: 'x', model: 'haiku' } }, 0],
  [{ tool_name: 'Agent', tool_input: { prompt: 'x' } }, 2],
  [{ tool_name: 'Agent', tool_input: { prompt: 'x', model: ' ' } }, 2],
  [{ tool_name: 'Agent', tool_input: { prompt: 'x', subagent_type: 'fork' } }, 0],
  [{ tool_name: 'mcp__ccd_session__start_session', tool_input: { prompt: 'x', model: 'claude-haiku-5-5' } }, 0],
  [{ tool_name: 'mcp__ccd_session__start_session', tool_input: { prompt: 'x' } }, 2],
  [{ tool_name: 'mcp__ccd_session__start_session', tool_input: { proposal_id: 'p1' } }, 0],
];

let bad = 0;
for (const [input, want] of cases) {
  const r = spawnSync('node', [hook], { input: JSON.stringify(input), encoding: 'utf8' });
  const ok = r.status === want;
  if (!ok) bad += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} want ${want} got ${r.status} | ${JSON.stringify(input.tool_input)}`);
}
const garbage = spawnSync('node', [hook], { input: 'not json', encoding: 'utf8' });
if (garbage.status !== 0) bad += 1;
console.log(`${garbage.status === 0 ? 'ok  ' : 'FAIL'} want 0 got ${garbage.status} | не JSON`);
process.exit(bad ? 1 : 0);
