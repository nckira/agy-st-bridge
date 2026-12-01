import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && argv[i + 1]) {
      out.dataDir = argv[++i];
    }
  }
  return out;
}

const CLI = parseArgs(process.argv.slice(2));
const DATA_DIR = path.resolve(CLI.dataDir || path.join(PLUGIN_ROOT, 'data'));
const QUEUE_DIR = path.join(DATA_DIR, 'queue');
const REQ_DIR = path.join(QUEUE_DIR, 'requests');
const DISPATCH_DIR = path.join(QUEUE_DIR, 'dispatched');
const RES_DIR = path.join(QUEUE_DIR, 'responses');
const ABORT_DIR = path.join(QUEUE_DIR, 'aborted');

for (const dir of [REQ_DIR, DISPATCH_DIR, RES_DIR, ABORT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function claimNextPending() {
  const files = fs
    .readdirSync(REQ_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  for (const file of files) {
    const reqId = file.replace(/\.json$/, '');
    if (fs.existsSync(path.join(DISPATCH_DIR, `${reqId}.dispatched`))) continue;
    if (fs.existsSync(path.join(RES_DIR, `${reqId}.txt`))) continue;
    if (fs.existsSync(path.join(ABORT_DIR, `${reqId}.aborted`))) continue;

    writeFileAtomic(path.join(DISPATCH_DIR, `${reqId}.dispatched`), `${new Date().toISOString()}\n`);
    return reqId;
  }
  return null;
}

async function main() {
  while (true) {
    const reqId = claimNextPending();
    if (reqId) {
      const jsonPath = path.join(REQ_DIR, `${reqId}.json`);
      const promptPath = path.join(REQ_DIR, `${reqId}.prompt.md`);
      const replyPath = path.join(RES_DIR, `${reqId}.txt`);
      let meta = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        meta = {
          model: parsed.model || 'agy-clean',
          stream: Boolean(parsed.stream),
          messages: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
        };
      } catch {
        // ignore
      }
      console.log(
        JSON.stringify(
          {
            event: 'new_request',
            reqId,
            ...meta,
            promptFile: promptPath,
            jsonFile: jsonPath,
            replyFile: replyPath,
          },
          null,
          2
        )
      );
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

main();
