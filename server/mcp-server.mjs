import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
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
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const QUEUE_DIR = path.join(DATA_DIR, 'queue');
const REQ_DIR = path.join(QUEUE_DIR, 'requests');
const DISPATCH_DIR = path.join(QUEUE_DIR, 'dispatched');
const RES_DIR = path.join(QUEUE_DIR, 'responses');
const ABORT_DIR = path.join(QUEUE_DIR, 'aborted');
const ARCHIVE_DIR = path.join(QUEUE_DIR, 'archive');
const WAIT_SCRIPT = path.join(__dirname, 'wait-next.mjs');

for (const dir of [DATA_DIR, REQ_DIR, DISPATCH_DIR, RES_DIR, ABORT_DIR, ARCHIVE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const DEFAULT_CONFIG = {
  bridgeHost: '127.0.0.1',
  bridgePort: 18765,
  apiKey: '',
  sillyTavernDir: '',
  sillyTavernPort: 8000,
};

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function generateApiKey() {
  return `stbr_${crypto.randomBytes(16).toString('hex')}`;
}

function getLanEndpoints(port) {
  const ifaces = os.networkInterfaces();
  const urls = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push({ interface: name, ip: info.address, endpoint: `http://${info.address}:${port}/v1` });
      }
    }
  }
  return urls;
}

function verifyBearerAuth(req, expectedKey) {
  if (!expectedKey) return true;
  const authHeader = String(req.headers.authorization || '');
  let provided = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    provided = authHeader.slice(7).trim();
  } else if (req.headers['x-api-key']) {
    provided = String(req.headers['x-api-key']).trim();
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedKey, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return { ...DEFAULT_CONFIG, ...parsed };
    }
  } catch (err) {
    console.error('[st-bridge] failed to read config:', err.message);
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(cfg) {
  writeFileAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function validatePort(port, label = 'port') {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new Error(`Invalid ${label}: ${port}. Expected integer between 1024 and 65535.`);
  }
  return n;
}

const MODELS = [
  { id: 'agy-clean', object: 'model', created: 1735689600, owned_by: 'antigravity-st-bridge' },
  { id: 'agy-fast', object: 'model', created: 1735689600, owned_by: 'antigravity-st-bridge' },
  { id: 'agy-debug', object: 'model', created: 1735689600, owned_by: 'antigravity-st-bridge' },
];

let config = loadConfig();
let httpServer = null;
let bridgeRunning = false;
let activeBridgeHost = config.bridgeHost;
let activeBridgePort = config.bridgePort;
let activeApiKey = config.apiKey || '';
let stProcess = null;
let stRunningPort = null;
let seq = 0;

function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return part.text || '';
        if (part?.type === 'image_url') return `[Image: ${part.image_url?.url?.slice(0, 80) || 'inline'}]`;
        return JSON.stringify(part);
      })
      .join('\n');
  }
  return content == null ? '' : String(content);
}

function formatMessageBody(msg) {
  const parts = [];
  const text = normalizeContent(msg?.content);
  if (text) parts.push(text);

  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      const fnName = tc?.function?.name || 'unknown_tool';
      const rawArgs = tc?.function?.arguments ?? '';
      let renderedArgs = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
      try {
        const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const keys = Object.keys(parsed);
          if (keys.length === 1 && typeof parsed[keys[0]] === 'string') {
            renderedArgs = parsed[keys[0]];
          }
        }
      } catch {
        // keep raw string
      }
      parts.push(`[Tool Call: ${fnName}]\n${renderedArgs}`);
    }
  }
  return parts.join('\n\n');
}

function detectOutputToolWrapper(body) {
  if (!body || body.tool_choice === 'none') return null;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.length === 0) return null;

  const forcedName =
    typeof body.tool_choice === 'object' && body.tool_choice?.type === 'function'
      ? body.tool_choice?.function?.name
      : null;

  const OUTPUT_ARG_NAMES = new Set(['response', 'content', 'text', 'output', 'reply', 'story', 'markdown', 'narrative']);
  const OUTPUT_FN_RE = /(submit|output|content|reply|emit|story|response|izumi)/i;

  const candidates = [];
  for (const t of tools) {
    if (t?.type !== 'function' || !t.function?.name) continue;
    const fn = t.function;
    if (forcedName && fn.name !== forcedName) continue;
    if (/do\s+not\s+invoke/i.test(String(fn.description || ''))) continue;

    const props = fn.parameters?.properties;
    if (!props || typeof props !== 'object') continue;
    const keys = Object.keys(props);
    if (keys.length !== 1) continue;

    const key = keys[0];
    const propSchema = props[key];
    if (propSchema?.type && propSchema.type !== 'string') continue;

    candidates.push({ toolName: fn.name, argKey: key, desc: String(fn.description || '') });
  }

  if (candidates.length === 0) return null;
  if (forcedName) return { toolName: candidates[0].toolName, argKey: candidates[0].argKey };

  const preferred = candidates.find(
    (c) => OUTPUT_ARG_NAMES.has(c.argKey.toLowerCase()) || OUTPUT_FN_RE.test(c.toolName) || OUTPUT_FN_RE.test(c.desc)
  );
  if (preferred) return { toolName: preferred.toolName, argKey: preferred.argKey };
  return null;
}

function unwrapIfDoubleEncoded(replyText, argKey) {
  const trimmed = replyText.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return replyText;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed);
      if (keys.length === 1 && keys[0] === argKey && typeof parsed[argKey] === 'string') {
        return parsed[argKey];
      }
    }
  } catch {
    // not JSON, return raw text
  }
  return replyText;
}

function isProbeRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (messages.length === 0) return true;
  const totalText = messages.map((m) => normalizeContent(m.content)).join('\n').trim();
  if (messages.length <= 2 && totalText.length <= 80) {
    if (/^(hi|hello|hey|ping|test|ok|say\s+["']?(hi|hello|ok|test)["']?)[.!?\s]*$/i.test(totalText)) {
      return true;
    }
    if (body.max_tokens && Number(body.max_tokens) <= 16) {
      return true;
    }
  }
  return false;
}

function inspectWarnings(text) {
  const warnings = [];
  const unresolvedMacros = text.match(/\{\{[a-zA-Z0-9_:-]{2,32}\}\}/g);
  if (unresolvedMacros?.length) {
    warnings.push(`Unresolved macros (${unresolvedMacros.length}): ${[...new Set(unresolvedMacros)].slice(0, 8).join(', ')}`);
  }
  if (/<%[\s\S]*?%>/.test(text)) {
    warnings.push('Unrendered EJS tags (<% ... %>) detected');
  }
  return warnings;
}

function renderPromptMarkdown(reqId, body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const fullText = messages.map((m) => formatMessageBody(m)).join('\n');
  const warnings = inspectWarnings(fullText);
  const outputWrapper = detectOutputToolWrapper(body);
  const lines = [
    `# SillyTavern Request: ${reqId}`,
    '',
    `- **Model**: \`${body.model || 'agy-clean'}\``,
    `- **Stream**: \`${Boolean(body.stream)}\``,
    `- **Messages**: ${messages.length}`,
    `- **Total Chars**: ${fullText.length}`,
    `- **Temperature**: ${body.temperature ?? 'default'}`,
    `- **Max Tokens**: ${body.max_tokens ?? 'default'}`,
    `- **Tools**: ${Array.isArray(body.tools) ? body.tools.length : 0}`,
  ];
  if (outputWrapper) {
    lines.push(
      `- **Output Mode**: \`tool_calls -> ${outputWrapper.toolName}({ ${outputWrapper.argKey} })\` — **Submit plain raw reply text ONLY via \`bridge_commit_reply\`; ST-Bridge automatically wraps it into OpenAI \`tool_calls\`.**`
    );
  }
  if (warnings.length) {
    lines.push(`- **Diagnostics**: ${warnings.join(' | ')}`);
  }
  lines.push('', '---', '');

  messages.forEach((msg, idx) => {
    const role = (msg.role || 'unknown').toUpperCase();
    const name = msg.name ? ` (${msg.name})` : '';
    lines.push(`## [#${idx + 1}] ${role}${name}`, '', formatMessageBody(msg), '', '---', '');
  });

  if (Array.isArray(body.tools) && body.tools.length > 0 && !outputWrapper) {
    lines.push('## TOOLS', '', '```json', JSON.stringify(body.tools, null, 2), '```', '');
  }

  return { markdown: lines.join('\n'), warnings, totalChars: fullText.length, outputWrapper };
}

function archiveFiles(reqId) {
  const targets = [
    path.join(REQ_DIR, `${reqId}.json`),
    path.join(REQ_DIR, `${reqId}.prompt.md`),
    path.join(DISPATCH_DIR, `${reqId}.dispatched`),
    path.join(RES_DIR, `${reqId}.txt`),
    path.join(RES_DIR, `${reqId}.error.txt`),
    path.join(ABORT_DIR, `${reqId}.aborted`),
  ];
  for (const src of targets) {
    if (fs.existsSync(src)) {
      const dst = path.join(ARCHIVE_DIR, path.basename(src));
      try {
        fs.renameSync(src, dst);
      } catch {
        // ignore race
      }
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendSseChunk(res, id, model, delta, finishReason = null) {
  const payload = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendProbeReply(res, body) {
  const id = `chatcmpl-probe-${Date.now()}`;
  const model = body.model || 'agy-clean';
  const text = 'OK';
  if (body.stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sendSseChunk(res, id, model, { role: 'assistant', content: text }, null);
    sendSseChunk(res, id, model, {}, 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    );
  }
}

async function waitForResponse(reqId, isAborted) {
  const txtPath = path.join(RES_DIR, `${reqId}.txt`);
  const errPath = path.join(RES_DIR, `${reqId}.error.txt`);
  const timeoutMs = 15 * 60 * 1000;
  const startedAt = Date.now();

  while (!isAborted()) {
    if (fs.existsSync(errPath)) {
      const errText = fs.readFileSync(errPath, 'utf8').trim() || 'Bridge error';
      return { ok: false, error: errText };
    }
    if (fs.existsSync(txtPath)) {
      const stat1 = fs.statSync(txtPath);
      await new Promise((r) => setTimeout(r, 120));
      if (isAborted()) return { ok: false, aborted: true };
      const stat2 = fs.statSync(txtPath);
      if (stat1.size === stat2.size && stat1.mtimeMs === stat2.mtimeMs) {
        return { ok: true, text: fs.readFileSync(txtPath, 'utf8') };
      }
    }
    if (Date.now() - startedAt > timeoutMs) {
      return { ok: false, error: 'Bridge wait timeout (15 min)' };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, aborted: true };
}

function splitIntoChunks(text, chunkSize = 48) {
  const chunks = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks.length ? chunks : [''];
}

function createBridgeServer() {
  return http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');

    const url = new URL(req.url || '/', `http://${activeBridgeHost}:${activeBridgePort}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      const pending = fs.readdirSync(REQ_DIR).filter((f) => f.endsWith('.json'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          host: activeBridgeHost,
          port: activeBridgePort,
          authRequired: Boolean(activeApiKey),
          pending,
        })
      );
      return;
    }

    if (!verifyBearerAuth(req, activeApiKey)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: {
            message: 'Unauthorized: invalid or missing Bearer API key.',
            type: 'authentication_error',
          },
        })
      );
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ object: 'list', data: MODELS }));
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: `Invalid JSON: ${err.message}` } }));
        return;
      }

      if (isProbeRequest(body)) {
        sendProbeReply(res, body);
        return;
      }

      seq += 1;
      const reqId = `req_${Date.now()}_${String(seq).padStart(3, '0')}`;
      const model = body.model || 'agy-clean';
      const isStream = Boolean(body.stream);
      const completionId = `chatcmpl-${reqId}`;
      const rendered = renderPromptMarkdown(reqId, body);

      writeFileAtomic(path.join(REQ_DIR, `${reqId}.prompt.md`), rendered.markdown);
      writeFileAtomic(path.join(REQ_DIR, `${reqId}.json`), JSON.stringify(body, null, 2));

      let aborted = false;
      let heartbeat = null;

      req.on('close', () => {
        if (!res.writableEnded) {
          aborted = true;
          if (heartbeat) clearInterval(heartbeat);
          try {
            writeFileAtomic(path.join(ABORT_DIR, `${reqId}.aborted`), `aborted at ${new Date().toISOString()}\n`);
          } catch {
            // ignore
          }
        }
      });

      if (isStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        sendSseChunk(res, completionId, model, { role: 'assistant' }, null);
        heartbeat = setInterval(() => {
          if (!aborted && !res.writableEnded) {
            // Send a valid empty delta chunk so SillyTavern forwards it downstream
            // and reverse proxies (e.g. Cloudflare Tunnel 100s timeout) stay alive
            // without polluting either delta.content or delta.tool_calls.
            sendSseChunk(res, completionId, model, {}, null);
          }
        }, 10000);
      }

      const result = await waitForResponse(reqId, () => aborted);
      if (heartbeat) clearInterval(heartbeat);

      if (result.aborted) {
        archiveFiles(reqId);
        return;
      }

      if (!result.ok) {
        const errPayload = {
          error: {
            message: `[ST-Bridge] ${result.error}`,
            type: 'st_bridge_error',
          },
        };
        if (isStream) {
          // SillyTavern's tryParseStreamingError catches `data.error` and pops a red toastr alert!
          res.write(`data: ${JSON.stringify(errPayload)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(errPayload));
        }
        archiveFiles(reqId);
        return;
      }

      const outputWrapper = rendered.outputWrapper;
      const replyText = outputWrapper
        ? unwrapIfDoubleEncoded(result.text, outputWrapper.argKey)
        : result.text;

      if (outputWrapper) {
        const callId = `call_${reqId}`;
        const argsJson = JSON.stringify({ [outputWrapper.argKey]: replyText });
        if (isStream) {
          sendSseChunk(
            res,
            completionId,
            model,
            {
              tool_calls: [
                {
                  index: 0,
                  id: callId,
                  type: 'function',
                  function: { name: outputWrapper.toolName, arguments: '' },
                },
              ],
            },
            null
          );
          for (const piece of splitIntoChunks(argsJson, 96)) {
            if (aborted || res.writableEnded) break;
            sendSseChunk(
              res,
              completionId,
              model,
              {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: piece },
                  },
                ],
              },
              null
            );
          }
          if (!aborted && !res.writableEnded) {
            sendSseChunk(res, completionId, model, {}, 'tool_calls');
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              id: completionId,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: callId,
                        type: 'function',
                        function: { name: outputWrapper.toolName, arguments: argsJson },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: {
                prompt_tokens: Math.ceil(JSON.stringify(body.messages || []).length / 4),
                completion_tokens: Math.ceil(replyText.length / 4),
                total_tokens: Math.ceil((JSON.stringify(body.messages || []).length + replyText.length) / 4),
              },
            })
          );
        }
      } else if (isStream) {
        for (const piece of splitIntoChunks(replyText, 48)) {
          if (aborted || res.writableEnded) break;
          sendSseChunk(res, completionId, model, { content: piece }, null);
        }
        if (!aborted && !res.writableEnded) {
          sendSseChunk(res, completionId, model, {}, 'stop');
          res.write('data: [DONE]\n\n');
          res.end();
        }
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            id: completionId,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: Math.ceil(JSON.stringify(body.messages || []).length / 4),
              completion_tokens: Math.ceil(replyText.length / 4),
              total_tokens: Math.ceil((JSON.stringify(body.messages || []).length + replyText.length) / 4),
            },
          })
        );
      }

      archiveFiles(reqId);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${url.pathname}` } }));
  });
}

function buildBridgePayload(restarted) {
  const lanMode = !isLoopbackHost(activeBridgeHost);
  const lanEndpoints = lanMode ? getLanEndpoints(activeBridgePort) : [];
  return {
    running: true,
    restarted,
    host: activeBridgeHost,
    port: activeBridgePort,
    endpoint: `http://${lanMode ? '127.0.0.1' : activeBridgeHost}:${activeBridgePort}/v1`,
    authRequired: Boolean(activeApiKey),
    ...(activeApiKey ? { apiKey: activeApiKey } : {}),
    ...(lanMode ? { lanEndpoints } : {}),
    waitCommand: `node "${WAIT_SCRIPT}" --data-dir "${DATA_DIR}"`,
  };
}

async function startBridge(opts = {}) {
  const { port: portOverride, host: hostOverride, apiKey: apiKeyOverride, persist = true } = opts;
  const targetPort = portOverride !== undefined ? validatePort(portOverride, 'bridgePort') : config.bridgePort;
  const targetHost = hostOverride !== undefined ? String(hostOverride).trim() || '127.0.0.1' : config.bridgeHost || '127.0.0.1';
  let targetApiKey = apiKeyOverride !== undefined ? String(apiKeyOverride).trim() : String(config.apiKey || '').trim();

  if (targetApiKey === 'auto') {
    targetApiKey = generateApiKey();
  }
  if (!isLoopbackHost(targetHost) && !targetApiKey) {
    targetApiKey = generateApiKey();
  }

  if (persist) {
    let dirty = false;
    if (targetPort !== config.bridgePort) {
      config.bridgePort = targetPort;
      dirty = true;
    }
    if (targetHost !== config.bridgeHost) {
      config.bridgeHost = targetHost;
      dirty = true;
    }
    if (targetApiKey !== (config.apiKey || '')) {
      config.apiKey = targetApiKey;
      dirty = true;
    }
    if (dirty) saveConfig(config);
  }

  if (
    bridgeRunning &&
    activeBridgePort === targetPort &&
    activeBridgeHost === targetHost &&
    activeApiKey === targetApiKey
  ) {
    return buildBridgePayload(false);
  }

  if (bridgeRunning) {
    await stopBridge();
  }

  activeBridgeHost = targetHost;
  activeBridgePort = targetPort;
  activeApiKey = targetApiKey;

  const srv = createBridgeServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(targetPort, targetHost, () => {
      srv.removeListener('error', reject);
      resolve();
    });
  });

  httpServer = srv;
  bridgeRunning = true;

  return buildBridgePayload(true);
}

async function stopBridge() {
  if (!httpServer) {
    bridgeRunning = false;
    return { stopped: true, wasRunning: false };
  }
  const srv = httpServer;
  httpServer = null;
  bridgeRunning = false;
  await new Promise((resolve) => srv.close(() => resolve()));
  return { stopped: true, wasRunning: true };
}

function checkPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function launchSillyTavern(dirOverride, portOverride, persist = true) {
  const stDir = path.resolve(dirOverride || config.sillyTavernDir || '');
  const stPort = portOverride !== undefined ? validatePort(portOverride, 'sillyTavernPort') : config.sillyTavernPort;

  if (!stDir || !fs.existsSync(path.join(stDir, 'server.js'))) {
    throw new Error(`SillyTavern server.js not found in: ${stDir || '(empty)'}. Pass sillyTavernDir or save it via bridge_config.`);
  }

  if (persist) {
    config.sillyTavernDir = stDir;
    config.sillyTavernPort = stPort;
    saveConfig(config);
  }

  if (await checkPortOpen('127.0.0.1', stPort)) {
    return {
      running: true,
      alreadyOnline: true,
      url: `http://127.0.0.1:${stPort}/`,
      dir: stDir,
      port: stPort,
    };
  }

  if (stProcess && !stProcess.killed) {
    try {
      stProcess.kill();
    } catch {
      // ignore
    }
    stProcess = null;
  }

  const child = spawn(process.execPath, ['server.js', '--disableBrowserLaunch', '--port', String(stPort)], {
    cwd: stDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  stProcess = child;
  stRunningPort = stPort;
  let lastLogs = [];
  const pushLog = (chunk) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    lastLogs.push(...lines);
    if (lastLogs.length > 30) lastLogs = lastLogs.slice(-30);
  };
  child.stdout.on('data', pushLog);
  child.stderr.on('data', pushLog);
  child.on('exit', () => {
    if (stProcess === child) {
      stProcess = null;
      stRunningPort = null;
    }
  });

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`SillyTavern exited early (code ${child.exitCode}):\n${lastLogs.slice(-10).join('\n')}`);
    }
    if (await checkPortOpen('127.0.0.1', stPort)) {
      return {
        running: true,
        alreadyOnline: false,
        url: `http://127.0.0.1:${stPort}/`,
        dir: stDir,
        port: stPort,
        pid: child.pid,
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  return {
    running: false,
    starting: true,
    url: `http://127.0.0.1:${stPort}/`,
    dir: stDir,
    port: stPort,
    pid: child.pid,
    recentLogs: lastLogs.slice(-8),
  };
}

function stopSillyTavern() {
  if (!stProcess) {
    return { stopped: true, managedProcessFound: false };
  }
  const pid = stProcess.pid;
  try {
    stProcess.kill();
  } catch {
    // ignore
  }
  stProcess = null;
  stRunningPort = null;
  return { stopped: true, managedProcessFound: true, pid };
}

function getQueueSummary() {
  const reqFiles = fs.readdirSync(REQ_DIR).filter((f) => f.endsWith('.json')).sort();
  const pending = [];
  const dispatched = [];
  for (const file of reqFiles) {
    const reqId = file.replace(/\.json$/, '');
    if (fs.existsSync(path.join(ABORT_DIR, `${reqId}.aborted`))) continue;
    if (fs.existsSync(path.join(RES_DIR, `${reqId}.txt`))) continue;
    if (fs.existsSync(path.join(DISPATCH_DIR, `${reqId}.dispatched`))) {
      dispatched.push(reqId);
    } else {
      pending.push(reqId);
    }
  }
  const archived = fs.readdirSync(ARCHIVE_DIR).filter((f) => f.endsWith('.json')).length;
  return { pending, dispatched, archived };
}

function readRequest(reqIdArg) {
  let reqId = reqIdArg;
  if (!reqId) {
    const summary = getQueueSummary();
    reqId = summary.pending[0] || summary.dispatched[0];
    if (!reqId) {
      return { found: false, message: 'No pending requests in queue.' };
    }
  }

  const jsonPath = path.join(REQ_DIR, `${reqId}.json`);
  const promptPath = path.join(REQ_DIR, `${reqId}.prompt.md`);
  if (!fs.existsSync(jsonPath)) {
    return { found: false, reqId, message: `Request ${reqId} not found (may already be archived or aborted).` };
  }

  if (!fs.existsSync(path.join(DISPATCH_DIR, `${reqId}.dispatched`))) {
    writeFileAtomic(path.join(DISPATCH_DIR, `${reqId}.dispatched`), `${new Date().toISOString()}\n`);
  }

  const rawBody = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const promptText = fs.existsSync(promptPath)
    ? fs.readFileSync(promptPath, 'utf8')
    : renderPromptMarkdown(reqId, rawBody).markdown;
  const warnings = inspectWarnings(
    (Array.isArray(rawBody.messages) ? rawBody.messages : []).map((m) => normalizeContent(m.content)).join('\n')
  );

  return {
    found: true,
    reqId,
    model: rawBody.model || 'agy-clean',
    stream: Boolean(rawBody.stream),
    messagesCount: Array.isArray(rawBody.messages) ? rawBody.messages.length : 0,
    totalChars: promptText.length,
    diagnostics: warnings,
    promptFile: promptPath,
    replyFile: path.join(RES_DIR, `${reqId}.txt`),
    promptText: promptText.length <= 60000 ? promptText : promptText.slice(0, 60000) + '\n\n[...truncated; read promptFile for full text]',
  };
}

function commitReply(reqId, reply, errorText) {
  if (!reqId) throw new Error('reqId is required');
  if (fs.existsSync(path.join(ABORT_DIR, `${reqId}.aborted`))) {
    return { committed: false, aborted: true, reqId, message: 'Request was aborted by SillyTavern.' };
  }
  if (errorText) {
    writeFileAtomic(path.join(RES_DIR, `${reqId}.error.txt`), String(errorText));
    return { committed: true, isError: true, reqId };
  }
  if (typeof reply !== 'string') {
    throw new Error('reply must be a string');
  }
  writeFileAtomic(path.join(RES_DIR, `${reqId}.txt`), reply);
  return { committed: true, reqId, chars: reply.length };
}

// --- Minimal Zero-Dependency MCP JSON-RPC 2.0 over stdio ---

const TOOLS = [
  {
    name: 'bridge_config',
    description: 'Read or update persistent ST-Bridge settings (bridgeHost, bridgePort, apiKey, sillyTavernDir, sillyTavernPort). Switching bridgeHost to a non-loopback address (e.g. 0.0.0.0 or a LAN/Tailscale IP) automatically enforces Bearer API key auth and generates a random key if empty.',
    inputSchema: {
      type: 'object',
      properties: {
        bridgeHost: { type: 'string', description: 'Bind address: "127.0.0.1" (local only, default), "0.0.0.0" (all interfaces for phone/LAN/Tailscale), or a specific LAN/Tailscale IP.' },
        bridgePort: { type: 'integer', description: 'Custom port for the OpenAI-compatible bridge (1024-65535, default 18765).' },
        apiKey: { type: 'string', description: 'Optional Bearer API key. Pass "auto" to rotate/generate a random key, or "" to disable auth on 127.0.0.1.' },
        sillyTavernDir: { type: 'string', description: 'Absolute path to local SillyTavern installation directory.' },
        sillyTavernPort: { type: 'integer', description: 'Custom port for local SillyTavern (1024-65535, default 8000).' },
      },
    },
  },
  {
    name: 'bridge_start',
    description: 'Start the OpenAI-compatible bridge HTTP server and return endpoint URLs (including LAN/Tailscale endpoints and API key when bound to a non-loopback host) plus the wait-next wakeup command.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Optional bind host override ("127.0.0.1", "0.0.0.0", or a LAN/Tailscale IP).' },
        port: { type: 'integer', description: 'Optional custom port override (1024-65535).' },
        apiKey: { type: 'string', description: 'Optional Bearer API key override ("auto" to generate one).' },
        persistPort: { type: 'boolean', description: 'Whether to save overrides into config (default true).' },
      },
    },
  },
  {
    name: 'bridge_stop',
    description: 'Stop the local OpenAI-compatible bridge server (and optionally stop managed SillyTavern).',
    inputSchema: {
      type: 'object',
      properties: {
        stopSillyTavern: { type: 'boolean', description: 'Also stop the managed SillyTavern process if running.' },
      },
    },
  },
  {
    name: 'bridge_status',
    description: 'Check bridge running state, active endpoint URL, local SillyTavern reachability, queue counts, and wakeup command.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_read_request',
    description: 'Read a queued SillyTavern chat request (defaults to next pending request), returning formatted prompt markdown, model routing mode, and macro/EJS diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        reqId: { type: 'string', description: 'Optional specific request ID to read.' },
      },
    },
  },
  {
    name: 'bridge_commit_reply',
    description: 'Commit the generated assistant reply for a SillyTavern request so the bridge streams it back over SSE.',
    inputSchema: {
      type: 'object',
      properties: {
        reqId: { type: 'string', description: 'Target request ID.' },
        reply: { type: 'string', description: 'Pure in-character assistant reply text.' },
        error: { type: 'string', description: 'Optional error message if generation failed.' },
      },
      required: ['reqId'],
    },
  },
  {
    name: 'st_launch',
    description: 'Launch local SillyTavern headlessly without opening a system browser window (supports custom port).',
    inputSchema: {
      type: 'object',
      properties: {
        sillyTavernDir: { type: 'string', description: 'Optional path override for SillyTavern folder.' },
        port: { type: 'integer', description: 'Optional custom port for SillyTavern (default 8000).' },
      },
    },
  },
  {
    name: 'st_stop',
    description: 'Stop the managed local SillyTavern process started by this plugin.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'bridge_config': {
      let bridgeChanged = false;
      if (args.bridgeHost !== undefined) {
        const nextHost = String(args.bridgeHost).trim() || '127.0.0.1';
        if (nextHost !== config.bridgeHost) bridgeChanged = true;
        config.bridgeHost = nextHost;
      }
      if (args.bridgePort !== undefined) {
        const nextPort = validatePort(args.bridgePort, 'bridgePort');
        if (nextPort !== config.bridgePort) bridgeChanged = true;
        config.bridgePort = nextPort;
      }
      if (args.apiKey !== undefined) {
        const rawKey = String(args.apiKey).trim();
        const nextKey = rawKey === 'auto' ? generateApiKey() : rawKey;
        if (nextKey !== (config.apiKey || '')) bridgeChanged = true;
        config.apiKey = nextKey;
      }
      if (!isLoopbackHost(config.bridgeHost) && !config.apiKey) {
        config.apiKey = generateApiKey();
        bridgeChanged = true;
      }
      if (args.sillyTavernDir !== undefined) {
        config.sillyTavernDir = String(args.sillyTavernDir);
      }
      if (args.sillyTavernPort !== undefined) {
        config.sillyTavernPort = validatePort(args.sillyTavernPort, 'sillyTavernPort');
      }
      saveConfig(config);
      let bridgeInfo = null;
      if (bridgeChanged && bridgeRunning) {
        bridgeInfo = await startBridge({
          host: config.bridgeHost,
          port: config.bridgePort,
          apiKey: config.apiKey,
          persist: false,
        });
      }
      const lanMode = !isLoopbackHost(config.bridgeHost);
      return {
        config,
        authRequired: Boolean(config.apiKey),
        ...(lanMode ? { lanEndpoints: getLanEndpoints(config.bridgePort) } : {}),
        bridgeRunning,
        bridgeInfo,
      };
    }
    case 'bridge_start':
      return await startBridge({
        host: args.host,
        port: args.port,
        apiKey: args.apiKey,
        persist: args.persistPort !== false,
      });
    case 'bridge_stop': {
      const bridgeRes = await stopBridge();
      const stRes = args.stopSillyTavern ? stopSillyTavern() : null;
      return { bridge: bridgeRes, sillyTavern: stRes };
    }
    case 'bridge_status': {
      const stPort = stRunningPort || config.sillyTavernPort;
      const stOnline = await checkPortOpen('127.0.0.1', stPort);
      const lanMode = !isLoopbackHost(activeBridgeHost);
      return {
        bridgeRunning,
        host: activeBridgeHost,
        port: activeBridgePort,
        endpoint: bridgeRunning ? `http://${lanMode ? '127.0.0.1' : activeBridgeHost}:${activeBridgePort}/v1` : null,
        authRequired: Boolean(activeApiKey),
        ...(bridgeRunning && lanMode ? { lanEndpoints: getLanEndpoints(activeBridgePort) } : {}),
        config,
        sillyTavern: {
          online: stOnline,
          url: `http://127.0.0.1:${stPort}/`,
          managedByPlugin: Boolean(stProcess),
        },
        queue: getQueueSummary(),
        dataDir: DATA_DIR,
        waitCommand: `node "${WAIT_SCRIPT}" --data-dir "${DATA_DIR}"`,
      };
    }
    case 'bridge_read_request':
      return readRequest(args.reqId);
    case 'bridge_commit_reply':
      return commitReply(args.reqId, args.reply, args.error);
    case 'st_launch':
      return await launchSillyTavern(args.sillyTavernDir, args.port, true);
    case 'st_stop':
      return stopSillyTavern();
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = msg;
  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'st-bridge', version: '1.2.0' },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      });
      return;
    }

    sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    if (method === 'tools/call') {
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err?.message || err) }],
        },
      });
    } else {
      sendRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: String(err?.message || err) },
      });
    }
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await stopBridge();
    stopSillyTavern();
    process.exit(0);
  });
}
