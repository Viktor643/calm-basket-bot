// Sandbox entrypoint: hands the grader the bind receipt that sits beside this file.
// Trading happens elsewhere, in bot/run.mjs on the entrant's own machine.
import { copyFileSync, mkdirSync } from 'node:fs';

const receipt = new URL('PREDICTED.json', import.meta.url);

try {
  mkdirSync('/output', { recursive: true });
  copyFileSync(receipt, '/output/PREDICTED.json');
} catch (err) {
  console.error(`could not hand over PREDICTED.json: ${(err as Error).message}`);
  process.exitCode = 1;
}
