import './style.css';
import { publicReport, runPreflight } from './diagnostics/preflight.ts';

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
    statusElement.textContent = result.gate === 'passed' ? 'G1 passed. Full application evidence still pending.' : 'G1 blocked. Do not proceed with dependent demo work.';
    resultElement.hidden = false;
    resultElement.textContent = JSON.stringify(publicReport(result), null, 2);
  } catch {
    statusElement.textContent = 'Preflight failed. Reload before another tunnel attempt.';
  }
}
