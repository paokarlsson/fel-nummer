// Anropar Claude via `claude -p` (inga verktyg, ingen session).
import { spawn } from 'node:child_process';

// ---------- claude -p ----------
export async function cli(model: string, system: string, prompt: string): Promise<{ text: string; input: number; output: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        const p = spawn(
          'claude',
          ['-p', '--model', model, '--tools', '', '--system-prompt', system, '--output-format', 'json', '--no-session-persistence'],
          { cwd: process.env.CLI_CWD ?? '/tmp', stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let so = '';
        let se = '';
        p.stdout.on('data', (d) => (so += d));
        p.stderr.on('data', (d) => (se += d));
        const timer = setTimeout(() => p.kill(), 120_000);
        p.on('close', () => {
          clearTimeout(timer);
          try {
            const j = JSON.parse(so);
            if (j.is_error) return reject(new Error(String(j.result)));
            resolve({ text: String(j.result ?? ''), input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0 });
          } catch {
            reject(new Error(`claude -p: ${se || so}`.slice(0, 300)));
          }
        });
        p.stdin.end(prompt);
      });
    } catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
  }
  throw new Error('unreachable');
}

