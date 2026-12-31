#!/usr/bin/env node
// 反转X 本机助手：把本机已登录的 Codex 和 Claude Code 变成插件能调用的翻译服务，用的是你自己的订阅额度，不需要 API key。
//
// 为什么要它：浏览器插件跑在沙盒里，不能启动本机程序，也读不到 ~/.codex、Claude Code 的登录。
// 这个小程序在本机 127.0.0.1 上开一个和 OpenAI 一样格式的接口（/chat/completions），插件按「兼容接口」调它，
// 它再去调官方客户端：
//   - Codex：常驻一个 `codex app-server`（Codex 桌面版、ccim 用的同一个官方接口），每次翻译开一个不落盘的临时会话。
//     登录和续期都由官方客户端自己管，这里不碰 auth.json。
//   - Claude Code：每次翻译跑一次 `claude -p`（官方的非交互模式），不带工具、不读项目配置；提前开好一个等着，省掉启动时间。
// 另外提供 /status：两边是否可用、模型列表、订阅额度（5 小时 / 每周用了多少、什么时候重置）、今天和近 7 天的 token 用量。
//
// 安全：只听 127.0.0.1；只接受浏览器插件（Origin 是 chrome-extension://）和本机命令行（没有 Origin）的请求，
// 普通网页发来的请求一律拒绝；Host 头必须是本机地址（防 DNS 重绑定）。
//
// 不依赖任何 npm 包，Node 18+ 直接跑：node bridge/flip-bridge.mjs

import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = +(process.env.FLIP_BRIDGE_PORT || 47861);
const HOME = os.homedir();
const DIR = path.join(HOME, '.flip-bridge');
const WORK = path.join(DIR, 'work'); // Claude Code / Codex 的工作目录：空目录，不读到任何项目的配置
fs.mkdirSync(WORK, { recursive: true });
// 日志（launchd 把输出写到 ~/.flip-bridge/bridge.log）超过 5MB 就从头记
try { const lf = path.join(DIR, 'bridge.log'); if (fs.statSync(lf).size > 5e6) fs.truncateSync(lf, 0); } catch {}

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

// ---------------- 找到本机的 codex 和 claude ----------------
function which(name) {
  try { return execFileSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8', timeout: 5000 }).trim() || null; } catch { return null; }
}
function firstExisting(list) {
  for (const p of list) { try { if (p && fs.statSync(p).isFile()) return p; } catch {} }
  return null;
}
function globNpm(pkgTail) {
  // ~/.nvm/versions/node/*/<pkgTail>
  const root = path.join(HOME, '.nvm/versions/node');
  try { return fs.readdirSync(root).map((v) => path.join(root, v, pkgTail)); } catch { return []; }
}
function findCodex() {
  return firstExisting([
    process.env.FLIP_CODEX_BIN,
    path.join(HOME, '.codex/packages/app-server-daemon/current/bin/codex'), // Codex 桌面版自带、会自动更新
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    which('codex'),
    '/opt/homebrew/bin/codex', '/usr/local/bin/codex',
    ...globNpm('bin/codex'),
  ]);
}
function findClaude() {
  return firstExisting([
    process.env.FLIP_CLAUDE_BIN,
    path.join(HOME, '.local/bin/claude'),
    path.join(HOME, '.claude/local/claude'),
    which('claude'),
    '/opt/homebrew/bin/claude', '/usr/local/bin/claude',
    ...globNpm('bin/claude'),
  ]);
}

// ---------------- 用量记录（按天，存 ~/.flip-bridge/usage.json） ----------------
const USAGE_FILE = path.join(DIR, 'usage.json');
const STATE_FILE = path.join(DIR, 'state.json'); // 最近一次看到的额度，重启后照样能显示
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
let usage = readJson(USAGE_FILE, { days: {} });
let state = readJson(STATE_FILE, {});
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const keep = Object.keys(usage.days).sort().slice(-60); // 只留最近 60 天
    usage.days = Object.fromEntries(keep.map((k) => [k, usage.days[k]]));
    for (const [f, v] of [[USAGE_FILE, usage], [STATE_FILE, state]]) {
      try { fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); } catch {}
    }
  }, 1000);
}
const dayKey = (t = new Date()) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
function addUsage(svc, u) {
  const d = (usage.days[dayKey()] ||= {});
  const s = (d[svc] ||= { requests: 0, input: 0, cached: 0, output: 0 });
  s.requests += 1;
  s.input += u.input || 0;     // 输入 token 总数（含命中缓存的部分）
  s.cached += u.cached || 0;   // 其中命中缓存的
  s.output += u.output || 0;   // 输出 token（含思考）
  saveSoon();
}
function sumUsage(svc, days) {
  const out = { requests: 0, input: 0, cached: 0, output: 0 };
  for (let i = 0; i < days; i++) {
    const d = usage.days[dayKey(new Date(Date.now() - i * 86400000))];
    const s = d && d[svc];
    if (s) for (const k in out) out[k] += s[k] || 0;
  }
  return out;
}

// ---------------- Codex：常驻 app-server ----------------
// 关掉翻译用不到、又会塞进提示词或拖慢启动的东西：MCP 服务、hooks、插件、记忆、多 Agent、浏览器/电脑操作、执行命令……
// 实测（codex-cli 0.180）：每次请求的输入从 1.3 万 token 降到约 5 千，首个会话从 7.7 秒降到 2.7 秒。
const CODEX_OFF = ['apps', 'browser_use', 'browser_use_external', 'computer_use', 'hooks', 'image_generation', 'memories',
  'multi_agent', 'plugins', 'shell_tool', 'unified_exec', 'goals', 'view_image', 'sleep_tool', 'tool_suggest',
  'model_catalog_in_context', 'in_app_browser', 'realtime_conversation', 'collaboration_modes', 'guardian_approval', 'code_mode_host'];
const CODEX_ARGS = ['app-server',
  ...CODEX_OFF.flatMap((f) => ['-c', `features.${f}=false`]),
  '-c', 'mcp_servers={}', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
  '-c', 'include_environment_context=false', '-c', 'include_permissions_instructions=false',
  '-c', 'include_apps_instructions=false', '-c', 'include_collaboration_mode_instructions=false'];

class Codex {
  constructor() { this.proc = null; this.ready = null; this.id = 0; this.pending = new Map(); this.turns = new Map(); this.models = null; this.err = ''; this.limitsAt = 0; this.served = 0; }

  start() {
    if (this.ready) return this.ready;
    const bin = findCodex();
    if (!bin) { this.err = '没找到 codex'; return Promise.reject(new Error(this.err)); }
    this.bin = bin;
    this.ready = new Promise((resolve, reject) => {
      const p = spawn(bin, CODEX_ARGS, { cwd: WORK, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
      this.proc = p;
      let buf = '';
      p.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let m; try { m = JSON.parse(line); } catch { continue; }
          this.onMessage(m);
        }
      });
      let errTail = '';
      p.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
      p.on('exit', (code) => {
        log('codex app-server 退出', code, errTail.split('\n').filter(Boolean).slice(-2).join(' | '));
        this.err = 'codex 退出了：' + (errTail.split('\n').filter(Boolean).pop() || code);
        for (const [, r] of this.pending) r.reject(new Error(this.err));
        for (const [, t] of this.turns) t.fail(new Error(this.err));
        this.pending.clear(); this.turns.clear(); this.proc = null; this.ready = null;
      });
      p.on('error', (e) => { this.err = String(e.message || e); reject(e); });
      this.request('initialize', { clientInfo: { name: 'flip-for-x', title: '反转X', version: '0.1' } })
        .then(() => { this.notify('initialized'); this.err = ''; resolve(); }, reject);
    });
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }

  send(o) { this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'); }
  notify(method, params) { this.send(params ? { method, params } : { method }); }
  request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  onMessage(m) {
    if (m.id != null && m.method) { // 服务端发来的请求（要授权之类）：翻译不需要任何授权，一律拒绝
      this.send({ id: m.id, error: { code: -32601, message: 'not supported' } });
      return;
    }
    if (m.id != null) {
      const r = this.pending.get(m.id);
      if (!r) return;
      this.pending.delete(m.id);
      if (m.error) r.reject(new Error(m.error.message || JSON.stringify(m.error))); else r.resolve(m.result);
      return;
    }
    const p = m.params || {};
    if (m.method === 'account/rateLimits/updated') { this.setLimits(p.rateLimits); return; }
    const t = p.threadId && this.turns.get(p.threadId);
    if (!t) return;
    switch (m.method) {
      case 'item/agentMessage/delta': t.onText(p.delta || ''); break;
      case 'thread/tokenUsage/updated': {
        const u = p.tokenUsage && p.tokenUsage.last;
        if (u) t.usage = { input: u.inputTokens, cached: u.cachedInputTokens, output: u.outputTokens };
        break;
      }
      case 'error': t.error = (p.error && p.error.message) || 'Codex 出错'; break;
      case 'turn/completed': {
        const turn = p.turn || {};
        if (turn.status === 'failed' || (turn.error && turn.status !== 'completed')) t.fail(new Error((turn.error && turn.error.message) || t.error || 'Codex 出错'));
        else t.done();
        break;
      }
    }
  }

  setLimits(rl) {
    if (!rl || (rl.limitId && rl.limitId !== 'codex')) return;
    const windows = {};
    for (const w of [rl.primary, rl.secondary]) {
      if (!w || w.usedPercent == null) continue;
      const key = w.windowDurationMins === 300 ? 'five_hour' : w.windowDurationMins === 10080 ? 'seven_day' : `m${w.windowDurationMins}`;
      windows[key] = { used: w.usedPercent / 100, resetsAt: w.resetsAt || null, minutes: w.windowDurationMins };
    }
    state.codex = { windows, plan: rl.planType || (state.codex && state.codex.plan) || null, at: Date.now() };
    saveSoon();
  }

  async refreshLimits() {
    if (Date.now() - this.limitsAt < 30000) return;
    this.limitsAt = Date.now();
    try { await this.start(); const r = await this.request('account/rateLimits/read', {}); this.setLimits(r.rateLimits); } catch {}
  }

  async listModels() {
    if (this.models) return this.models;
    await this.start();
    const r = await this.request('model/list', {});
    this.models = (r.data || []).filter((m) => !m.hidden).map((m) => ({ id: m.id || m.model, name: m.displayName || m.id }));
    return this.models;
  }

  // 一次翻译：开一个不落盘的临时会话，系统提示词换成翻译的，流式回调 onText。
  async run({ model, system, user, onText, signal }) {
    await this.start();
    const th = await this.request('thread/start', {
      ephemeral: true, model, baseInstructions: system, cwd: WORK, sandbox: 'read-only', approvalPolicy: 'never',
    });
    const threadId = th.thread.id;
    return new Promise((resolve, reject) => {
      const t = {
        usage: null, error: '',
        onText,
        done: () => { cleanup(); resolve(t.usage); },
        fail: (e) => { cleanup(); reject(e); },
      };
      let turnId = null;
      const abort = () => {
        if (turnId) this.request('turn/interrupt', { threadId, turnId }).catch(() => {});
        t.fail(new Error('aborted'));
      };
      const cleanup = () => {
        this.turns.delete(threadId);
        signal && signal.removeEventListener('abort', abort);
        if (t.usage) addUsage('codex', t.usage);
        // 用完就退订，app-server 会把这个临时会话从内存里卸掉；再保险一点：每 300 次、空闲时重启一次 app-server
        this.request('thread/unsubscribe', { threadId }).catch(() => {});
        if (++this.served >= 300 && this.turns.size === 0 && this.proc) { this.served = 0; const old = this.proc; setTimeout(() => old.kill(), 2000); }
      };
      this.turns.set(threadId, t);
      signal && signal.addEventListener('abort', abort);
      this.request('turn/start', { threadId, input: [{ type: 'text', text: user }], effort: 'low', summary: 'none' })
        .then((r) => { turnId = r && r.turn && r.turn.id; }, (e) => t.fail(e));
    });
  }
}

// ---------------- Claude Code：每次一个 claude -p，提前备好一个 ----------------
const CLAUDE_MODELS = [{ id: 'haiku', name: 'Haiku' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'opus', name: 'Opus' }];
const CLAUDE_MAX = 4; // 同时最多几个 claude 进程，多出来的排队

class ClaudeCode {
  constructor() { this.warm = new Map(); this.running = 0; this.queue = []; this.err = ''; }

  args(model, system) {
    return ['-p', '--model', model, '--system-prompt', system, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--disable-slash-commands', '--no-session-persistence', '--effort', 'low',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  }

  spawnProc(model, system) {
    const bin = findClaude();
    if (!bin) { this.err = '没找到 claude'; throw new Error(this.err); }
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // 用订阅登录，不要被环境里的 API key 带走
    delete env.CLAUDECODE;
    const p = spawn(bin, this.args(model, system), { cwd: WORK, stdio: ['pipe', 'pipe', 'pipe'], env });
    p.on('error', () => {});
    p.bornAt = Date.now();
    return p;
  }

  // 用完一个就为同样的「模型 + 提示词」再备一个，下次省掉 1 秒左右的启动；10 分钟没人用就关掉
  takeWarm(key) {
    const w = this.warm.get(key);
    if (!w) return null;
    this.warm.delete(key);
    clearTimeout(w.timer);
    return w.proc.exitCode === null && !w.proc.killed ? w.proc : null;
  }
  refill(key, model, system) {
    if (this.warm.has(key)) return;
    if (this.warm.size >= 3) { const [k, w] = this.warm.entries().next().value; w.proc.kill(); clearTimeout(w.timer); this.warm.delete(k); }
    let proc;
    try { proc = this.spawnProc(model, system); } catch { return; }
    const timer = setTimeout(() => { proc.kill(); this.warm.delete(key); }, 10 * 60 * 1000);
    proc.on('exit', () => { const w = this.warm.get(key); if (w && w.proc === proc) { clearTimeout(w.timer); this.warm.delete(key); } });
    this.warm.set(key, { proc, timer });
  }

  async slot() {
    if (this.running < CLAUDE_MAX) { this.running++; return; }
    await new Promise((r) => this.queue.push(r));
    this.running++;
  }
  release() { this.running--; const n = this.queue.shift(); if (n) n(); }

  async run({ model, system, user, onText, signal }) {
    await this.slot();
    try { return await this.once({ model, system, user, onText, signal }); } finally { this.release(); }
  }

  once({ model, system, user, onText, signal }) {
    const key = model + '\n' + crypto.createHash('sha1').update(system).digest('hex');
    const proc = this.takeWarm(key) || this.spawnProc(model, system);
    setTimeout(() => this.refill(key, model, system), 50);
    return new Promise((resolve, reject) => {
      let buf = '', errTail = '', result = null, settled = false;
      const finish = (e, v) => { if (settled) return; settled = true; signal && signal.removeEventListener('abort', abort); e ? reject(e) : resolve(v); };
      const abort = () => { proc.kill(); finish(new Error('aborted')); };
      signal && signal.addEventListener('abort', abort);
      proc.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'stream_event') {
            const e = m.event || {};
            if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') onText(e.delta.text || '');
          } else if (m.type === 'rate_limit_event') {
            const w = m.rate_limit_info && m.rate_limit_info.unifiedWindows;
            if (w) {
              const windows = {};
              for (const [k, v] of Object.entries(w)) if (v && v.utilization != null) windows[k] = { used: v.utilization, resetsAt: v.resetsAt || null };
              state.claude = { windows, at: Date.now() };
              saveSoon();
            }
          } else if (m.type === 'result') {
            result = m;
          }
        }
      });
      proc.stderr.on('data', (d) => { errTail = (errTail + d).slice(-1500); });
      proc.on('exit', (code) => {
        if (result && !result.is_error) {
          const u = result.usage || {};
          const usageNow = { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, output: u.output_tokens || 0 };
          addUsage('claude', usageNow);
          this.err = '';
          finish(null, usageNow);
        } else {
          const msg = (result && (result.result || (result.errors || []).join(' '))) || errTail.split('\n').filter(Boolean).pop() || `claude 退出（${code}）`;
          this.err = String(msg).slice(0, 200);
          finish(new Error(this.err));
        }
      });
      proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: user } }) + '\n');
      proc.stdin.end();
    });
  }
}

const codex = new Codex();
const claude = new ClaudeCode();

// ---------------- HTTP ----------------
function allowed(req) {
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return false;
  const origin = req.headers.origin;
  return !origin || origin.startsWith('chrome-extension://');
}
function cors(req, res) {
  if (req.headers.origin) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', (d) => { b += d; if (b.length > 4e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const contentText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join('') : '');

async function chat(svc, req, res) {
  const body = await readBody(req);
  const msgs = body.messages || [];
  const system = msgs.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => contentText(m.content)).join('\n\n') || 'You are a helpful translator.';
  const user = msgs.filter((m) => m.role === 'user').map((m) => contentText(m.content)).join('\n\n');
  const model = body.model || (svc === 'codex' ? 'gpt-6.2-sol' : 'sonnet');
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  const id = 'chatcmpl-' + crypto.randomBytes(6).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  const engine = svc === 'codex' ? codex : claude;
  const t0 = Date.now();
  let text = '';
  if (body.stream) {
    let headSent = false;
    const head = () => { if (!headSent) { headSent = true; res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); } };
    const chunk = (delta, finish = null) => { head(); res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`); };
    try {
      const u = await engine.run({ model, system, user, signal: ac.signal, onText: (d) => { text += d; chunk({ content: d }); } });
      chunk({}, 'stop');
      head();
      if (u) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output } })}\n\n`);
      res.end('data: [DONE]\n\n');
      log(svc, model, `${((Date.now() - t0) / 1000).toFixed(1)}s`, u ? `in ${u.input} (cache ${u.cached}) out ${u.output}` : '');
    } catch (e) {
      if (ac.signal.aborted) return;
      log(svc, model, '失败', e.message);
      if (!headSent) return json(res, 502, { error: { message: `${svc === 'codex' ? 'Codex' : 'Claude Code'}：${e.message}` } });
      res.end(`data: ${JSON.stringify({ error: { message: e.message } })}\n\n`);
    }
    return;
  }
  try {
    const u = await engine.run({ model, system, user, signal: ac.signal, onText: (d) => { text += d; } });
    log(svc, model, `${((Date.now() - t0) / 1000).toFixed(1)}s`, u ? `in ${u.input} (cache ${u.cached}) out ${u.output}` : '');
    json(res, 200, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: u ? { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output } : undefined });
  } catch (e) {
    if (ac.signal.aborted) return;
    log(svc, model, '失败', e.message);
    json(res, 502, { error: { message: `${svc === 'codex' ? 'Codex' : 'Claude Code'}：${e.message}` } });
  }
}

async function status() {
  const codexBin = findCodex();
  const claudeBin = findClaude();
  let codexModels = [];
  if (codexBin) {
    await codex.refreshLimits();
    try { codexModels = await codex.listModels(); } catch {}
  }
  return {
    ok: true, version: 1,
    codex: { available: !!codexBin && !codex.err, error: codexBin ? codex.err || undefined : '没找到 codex', plan: state.codex && state.codex.plan, models: codexModels,
      limits: state.codex || null, today: sumUsage('codex', 1), week: sumUsage('codex', 7) },
    claude: { available: !!claudeBin, error: claudeBin ? claude.err || undefined : '没找到 claude', models: CLAUDE_MODELS,
      limits: state.claude || null, today: sumUsage('claude', 1), week: sumUsage('claude', 7) },
  };
}

const server = http.createServer(async (req, res) => {
  if (!allowed(req)) { res.writeHead(403); res.end(); return; }
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/status') return json(res, 200, await status());
    const m = url.pathname.match(/^\/(codex|claude)\/v1\/chat\/completions$/);
    if (req.method === 'POST' && m) return await chat(m[1], req, res);
    const lm = url.pathname.match(/^\/(codex|claude)\/v1\/models$/);
    if (req.method === 'GET' && lm) {
      const list = lm[1] === 'codex' ? await codex.listModels() : CLAUDE_MODELS;
      return json(res, 200, { object: 'list', data: list.map((x) => ({ id: x.id, object: 'model', owned_by: lm[1] })) });
    }
    json(res, 404, { error: { message: 'not found' } });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: { message: String(e.message || e) } });
  }
});

server.on('error', (e) => { log('启动失败', e.message); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  log(`反转X 本机助手已启动：http://127.0.0.1:${PORT}  codex=${findCodex() || '无'}  claude=${findClaude() || '无'}`);
  if (findCodex()) codex.start().catch((e) => log('codex 启动失败', e.message)); // 提前启动，第一次翻译不用等
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (codex.proc) codex.proc.kill(); for (const [, w] of claude.warm) w.proc.kill(); process.exit(0); });
