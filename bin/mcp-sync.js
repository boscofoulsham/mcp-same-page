#!/usr/bin/env node
import { main } from '../src/cli.js';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(`mcp-sync: ${e.stack || e.message}`);
    process.exitCode = 1;
  }
);
