// # Responsibility: every @Controller class must be declared by a module, or its routes do not exist at runtime.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

it('declares every controller in a module', () => {
  const sources = files(__dirname).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
  const declared = sources
    .filter((f) => f.endsWith('.module.ts'))
    .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/controllers:\s*\[([\s\S]*?)\]/g)].map((m) => m[1]))
    .join(' ');
  const missing = sources.flatMap((f) =>
    [...readFileSync(f, 'utf8').matchAll(/^@Controller\([^\n]*\)[\s\S]{0,600}?^export class (\w+)/gm)]
      .map((m) => m[1])
      .filter((name) => !new RegExp(`\\b${name}\\b`).test(declared)),
  );
  expect(missing).toEqual([]);
});
