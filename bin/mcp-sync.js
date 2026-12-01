#!/usr/bin/env node
import { main } from '../src/cli.js';

// `npx mcp-sync | head` closes the pipe early; that's not an error
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw e;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(`mcp-sync: ${e.stack || e.message}`);
    process.exitCode = 1;
  }
);
