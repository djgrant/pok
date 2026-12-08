/**
 * Minimal output helpers in the style of @pokit/terminal's rail theme, for the
 * launcher's setup flow, which runs before @pokit/terminal is installed.
 */

import * as readline from 'node:readline';
import { stripVTControlCharacters, styleText } from 'node:util';

const out = process.stdout;
const BAR = styleText('dim', '│');

/** Writes the `┌` line that opens a block. */
export function open(title: string): void {
  out.write(`${styleText('dim', '┌')}  ${styleText('bold', title)}\n`);
}

/** Writes a line on the rail, or a bare rail when `text` is empty. */
export function line(text = ''): void {
  out.write(text ? `${BAR}  ${text}\n` : `${BAR}\n`);
}

/** Writes a completed step. */
export function step(text: string): void {
  out.write(`${styleText('green', '◇')}  ${text}\n`);
}

export function warn(text: string): void {
  out.write(`${styleText('yellow', '▲')}  ${text}\n`);
}

export function fail(text: string): void {
  out.write(`${styleText('red', '■')}  ${text}\n`);
}

/** Writes the `└` line that closes a block, with optional lines beneath it. */
export function close(text: string, ...after: string[]): void {
  out.write(`${styleText('dim', '└')}  ${text}\n`);
  for (const text of after) out.write(`   ${text}\n`);
  out.write('\n');
}

/** Joins items as prose: "a", "a and b", "a, b and c". */
export function list(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** Shows a spinner until the returned function is called. */
export function spinner(text: string): () => void {
  const frames = ['◒', '◐', '◓', '◑'];
  let i = 0;
  const draw = () =>
    out.write(`\r\x1b[2K${styleText('magenta', frames[i++ % frames.length]!)}  ${text}`);
  draw();
  const timer = setInterval(draw, 80);
  // Discards what's typed meanwhile, unechoed, so it can't answer the next
  // question or break up the spinner. Line mode is off too, or a line typed
  // without Enter would wait in the tty and join the next answer. Ctrl-C
  // still interrupts, after restoring both.
  const stty = (...settings: string[]) =>
    Bun.spawnSync(['stty', ...settings], { stdin: 'inherit' });
  const discard = () => {};
  const interrupt = () => {
    stty('echo', 'icanon');
    out.write('\n');
    process.exit(130);
  };
  stty('-echo', '-icanon');
  process.stdin.on('data', discard).resume();
  process.on('SIGINT', interrupt);
  return () => {
    clearInterval(timer);
    process.off('SIGINT', interrupt);
    process.stdin.off('data', discard).pause();
    stty('echo', 'icanon');
    out.write('\r\x1b[2K');
  };
}

/**
 * Asks a yes/no question, defaulting to yes. Once answered, the question is
 * redrawn as a completed step with the answer beneath it. End of input counts
 * as no.
 */
export async function confirm(question: string): Promise<boolean> {
  // Bun lets the process exit while a second `for await (const line of
  // console)` loop waits for input, so asking twice needs readline.
  // `terminal: false` leaves the tty in line mode, so Ctrl-C still exits.
  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  let prompt = `${styleText('cyan', '◆')}  ${question} ${styleText('dim', '(Y/n)')} `;
  out.write(prompt);

  // Erases the prompt and the answer the terminal echoed after it.
  const erase = (answer: string) => {
    const width = stripVTControlCharacters(prompt + answer).length;
    const rows = Math.max(1, Math.ceil(width / (out.columns || 80)));
    readline.moveCursor(out, 0, -rows);
    readline.cursorTo(out, 0);
    readline.clearScreenDown(out);
  };

  let answer: boolean | null = null;
  try {
    for await (const input of rl) {
      erase(input);
      const value = input.trim().toLowerCase();
      if (['', 'y', 'yes', 'n', 'no'].includes(value)) {
        answer = value === '' || value.startsWith('y');
        break;
      }
      prompt = `${styleText('yellow', '▲')}  ${question} ${styleText('dim', '(enter y or n)')} `;
      out.write(prompt);
    }
  } finally {
    rl.close();
  }
  if (answer === null) {
    // Input ended mid-prompt, so the cursor is still on the prompt line.
    out.write('\n');
    erase('');
    answer = false;
  }

  step(question);
  line(styleText('dim', answer ? 'Yes' : 'No'));
  return answer;
}

/**
 * Asks for a line of text, pre-filled with `initial` for the user to edit.
 * Once submitted, it is redrawn as a completed step. Returns the trimmed text,
 * which is empty if the user cleared it.
 */
export async function text(label: string, initial: string): Promise<string> {
  out.write(`${styleText('cyan', '◆')}  ${label}\n`);

  // Terminal mode gives line editing (arrows, Ctrl-U) but takes over Ctrl-C.
  const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true });
  rl.on('SIGINT', () => {
    out.write('\n');
    process.exit(130);
  });
  const prompt = `${BAR}  `;
  rl.setPrompt(prompt);
  rl.prompt();
  rl.write(initial);
  const value: string | null = await new Promise((resolve) => {
    rl.once('line', resolve);
    rl.once('close', () => resolve(null));
  });
  rl.close();
  // Input ended mid-line, so the cursor is still on the input line.
  if (value === null) out.write('\n');

  // Erases the label and the edited line, which may have wrapped. The cursor
  // sits on the row after the line, so a line that exactly fills its last row
  // spans one more row than it seems to.
  const width = stripVTControlCharacters(prompt + (value ?? '')).length;
  const rows = 2 + Math.floor(width / (out.columns || 80));
  readline.moveCursor(out, 0, -rows);
  readline.cursorTo(out, 0);
  readline.clearScreenDown(out);

  const result = (value ?? '').trim();
  step(label);
  line(styleText('dim', result || 'skipped'));
  return result;
}
