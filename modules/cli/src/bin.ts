#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { run } from './diligent.ts';

export type PromptInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
};

export type PromptOutput = {
  write(chunk: string): unknown;
};

// The session file lives in DILIGENT_HOME when that is set. Otherwise it is in
// the PC account's own settings folder.
function homeFolder(): string {
  if (process.env.DILIGENT_HOME !== undefined && process.env.DILIGENT_HOME !== '') {
    return path.resolve(process.env.DILIGENT_HOME);
  }
  if (process.platform === 'win32' && process.env.APPDATA !== undefined) {
    return path.join(process.env.APPDATA, 'diligent');
  }
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'diligent');
}

// Asks for one secret. At a keyboard the typing is not shown, and leading
// empty line breaks before any key (such as a leftover Enter from starting the
// command) are ignored. From a pipe, each secret is one line, in the order
// they are asked for.
export function createAsk(stdin: PromptInput = process.stdin, stderr: PromptOutput = process.stderr): (question: string) => Promise<string> {
  // Lines waiting on standard input when it is not a keyboard, such as a pipe.
  let piped: Promise<string[]> | undefined;

  async function pipedLines(): Promise<string[]> {
    const decoder = new StringDecoder('utf8');
    let text = '';
    for await (const chunk of stdin) {
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer);
    }
    text += decoder.end();
    return text.split(/\r\n|\n|\r/);
  }

  return async function ask(question: string): Promise<string> {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      piped ??= pipedLines();
      return (await piped).shift() ?? '';
    }
    stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    try {
      return await new Promise<string>((resolve, reject) => {
        const decoder = new StringDecoder('utf8');
        let typed = '';
        let started = false;
        const cleanup = (): void => {
          stdin.off('data', onData);
          stdin.off('end', onEnd);
          stdin.off('close', onEnd);
          stdin.off('error', onError);
        };
        const finish = (value: string): void => {
          cleanup();
          resolve(value);
        };
        const stop = (error: Error): void => {
          cleanup();
          reject(error);
        };
        const onEnd = (): void => {
          const tail = decoder.end();
          if (tail !== '') {
            typed += tail;
          }
          finish(typed);
        };
        const onError = (error: unknown): void => {
          stop(error instanceof Error ? error : new Error('Stopped.'));
        };
        const onData = (chunk: Buffer | string): void => {
          const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          for (const key of text) {
            if (key === '\r' || key === '\n') {
              if (!started) {
                continue;
              }
              finish(typed);
              return;
            }
            if (key === '\u0003') {
              stop(new Error('Stopped.'));
              return;
            }
            if (key === '\u0004') {
              finish(typed);
              return;
            }
            if (key === '\u007f' || key === '\b') {
              typed = typed.slice(0, -1);
            } else {
              started = true;
              typed += key;
            }
          }
        };
        stdin.on('data', onData);
        stdin.on('end', onEnd);
        stdin.on('close', onEnd);
        stdin.on('error', onError);
      });
    } finally {
      try {
        stdin.setRawMode(false);
      } catch {
        // An abruptly closed TTY descriptor may reject restoring raw mode.
      }
      stdin.pause();
      stderr.write('\n');
    }
  };
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isMain()) {
  try {
    process.exitCode = await run({
      args: process.argv.slice(2),
      home: homeFolder(),
      ask: createAsk(),
      print: (text) => process.stdout.write(`${text}\n`),
      say: (text) => process.stderr.write(`${text}\n`),
      fetch,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Stopped.'}\n`);
    process.exitCode = 1;
  }
}
