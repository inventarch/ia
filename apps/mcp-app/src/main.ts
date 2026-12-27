#!/usr/bin/env node
import { once } from 'node:events';
import { isEntry } from '@inventarch/runtime/entry';
import { AppProtocol, rpcError } from './protocol.js';
import type { RpcResponse } from './protocol.js';

export const MAX_LINE_BYTES = 4 * 1024 * 1024;

export async function serve(options: { readonly root: string; readonly kits?: string; readonly htmlPath?: string }): Promise<void> {
  const protocol = new AppProtocol(options);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';

  const send = async (response: RpcResponse | undefined): Promise<void> => {
    if (response !== undefined && !process.stdout.write(JSON.stringify(response) + '\n')) {
      await once(process.stdout, 'drain');
    }
  };

  const handleLine = async (text: string): Promise<boolean> => {
    if (text.trim().length === 0) return true;
    if (Buffer.byteLength(text, 'utf8') > MAX_LINE_BYTES) {
      await send(rpcError(null, -32600, 'Message exceeds 4MiB'));
      return false;
    }
    await send(protocol.line(text));
    return true;
  };

  try {
    for await (const chunk of process.stdin) {
      try {
        pending += decoder.decode(chunk as Uint8Array, { stream: true });
      } catch {
        await send(rpcError(null, -32700, 'Invalid UTF-8'));
        return;
      }
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const text = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (!(await handleLine(text))) return;
      }
      if (Buffer.byteLength(pending, 'utf8') > MAX_LINE_BYTES) {
        await send(rpcError(null, -32600, 'Message exceeds 4MiB'));
        return;
      }
    }
    try {
      pending += decoder.decode();
    } catch {
      await send(rpcError(null, -32700, 'Invalid UTF-8'));
      return;
    }
    if (pending.length > 0) await handleLine(pending);
  } finally {
    protocol.close();
  }
}

async function main(): Promise<void> {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    process.stdin.destroy();
    if (error.code !== 'EPIPE') {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  });

  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(
      'Usage: ia-mcp-app [--root <workspace>] [--kits <folder>] [--html <path>]\n' +
        'Canonical InventArch MCP App (SEP-1865) over UTF-8 JSON-RPC lines on stdin/stdout.\n',
    );
    return;
  }

  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if ((flag !== '--root' && flag !== '--kits' && flag !== '--html') || value === undefined || options.has(flag)) {
      process.stderr.write('Usage: ia-mcp-app [--root <workspace>] [--kits <folder>] [--html <path>]\n');
      process.exitCode = 2;
      return;
    }
    options.set(flag, value);
  }

  const kits = options.get('--kits');
  const htmlPath = options.get('--html');
  try {
    await serve({
      root: options.get('--root') ?? process.cwd(),
      ...(kits ? { kits } : {}),
      ...(htmlPath ? { htmlPath } : {}),
    });
  } catch (error) {
    if (!process.stdout.destroyed && (error as NodeJS.ErrnoException).code !== 'EPIPE') {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}

if (isEntry(process.argv[1], import.meta.url)) void main();
