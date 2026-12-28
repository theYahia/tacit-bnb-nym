import './style.css';
import { mountHeroFieldAscii } from './ascii/mixnet-canvas.ts';
import { publicReport, runPreflight } from './diagnostics/preflight.ts';

const heroAsciiHost = document.querySelector('#hero-ascii');
if (heroAsciiHost instanceof HTMLElement) mountHeroFieldAscii(heroAsciiHost);

const button = document.querySelector('button');
const status = document.querySelector('#status');
const output = document.querySelector('pre');
if (!(button instanceof HTMLButtonElement) || !(status instanceof HTMLElement) || !(output instanceof HTMLElement)) throw new Error('Missing application elements');
const runButton = button;
const statusElement = status;
const resultElement = output;
runButton.addEventListener('click', () => { void run(); });
async function run(): Promise<void> {
  runButton.disabled = true;
  try {
    const result = await runPreflight((message) => { statusElement.textContent = message; });
    statusElement.textContent = result.gate === 'passed'
      ? 'Preflight passed: Direct & Nym RPC verified BSC Testnet (0x61) and exit IP differs. Open /bsc97.html for the live shielded pool client.'
      : 'Preflight blocked: Nym mixnet probe did not complete. Reload before retrying.';
    resultElement.hidden = false;
    resultElement.textContent = JSON.stringify(publicReport(result), null, 2);
  } catch {
    statusElement.textContent = 'Preflight failed. Reload before another tunnel attempt.';
  }
}
