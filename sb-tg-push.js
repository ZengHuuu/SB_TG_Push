#!/usr/bin/env node
'use strict';

/*
 * 烧饼论坛（sb.sb）新帖 → Telegram 实时推送   v1.0.0
 * ------------------------------------------------------------------
 * 原理：定时轮询论坛的 Atom 订阅源（默认 https://sb.sb/atom.xml），
 *       发现没见过的新帖 → 去重、过滤 → 通过 Telegram Bot API 推送到指定会话。
 * 特点：零第三方依赖（只用 Node.js 内置模块），Node.js ≥ 16 即可运行；
 *       状态持久化（重启不重复推送、失败自动补发）；429 限流自动退避；
 *       支持按版块 / 关键词过滤，支持多个 chat_id。
 *
 * 用法：
 *   node sb-tg-push.js               常驻运行（VPS 上用 systemd 托管）
 *   node sb-tg-push.js --check       检查订阅源是否可访问、解析是否正常
 *   node sb-tg-push.js --preview     预览推送消息样式（不发送）
 *   node sb-tg-push.js --test        校验 Bot Token 并发送测试消息
 *   node sb-tg-push.js --chat-id     探测机器人最近会话的 chat_id
 *   node sb-tg-push.js --once        只跑一轮后退出
 *   node sb-tg-push.js --status      查看运行状态
 *   node sb-tg-push.js --help        查看完整帮助
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const VERSION = '1.0.0';

const DEFAULT_CONFIG = {
  telegram: {
    botToken: '',
    chatIds: [],
    apiBase: 'https://api.telegram.org',
    disablePreview: false
  },
  feed: {
    url: 'https://sb.sb/atom.xml',
    intervalSec: 60,
    timeoutSec: 20,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  },
  filter: {
    includeForums: [],
    excludeForums: [],
    includeKeywords: [],
    excludeKeywords: []
  },
  behavior: {
    pushExistingOnFirstRun: false,
    firstRunPushCount: 0,
    summaryMaxLength: 180,
    maxAttempts: 8,
    stateFile: 'data/state.json',
    logFile: ''
  },
  app: {
    timeZone: 'Asia/Shanghai'
  }
};

let LOG_TZ = 'Asia/Shanghai';
let LOG_FILE = '';

/* ============================================================
 * 一、日志与时间
 * ============================================================ */

function z2(n) {
  return String(n).padStart(2, '0');
}

function fmtInTz(date, timeZone) {
  const tz = timeZone || 'Asia/Shanghai';
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date);
    const m = {};
    for (const p of parts) m[p.type] = p.value;
    return `${m.year}-${z2(m.month)}-${z2(m.day)} ${z2(m.hour)}:${z2(m.minute)}:${z2(m.second)}`;
  } catch (e) {
    return `${date.getFullYear()}-${z2(date.getMonth() + 1)}-${z2(date.getDate())} ${z2(date.getHours())}:${z2(date.getMinutes())}:${z2(date.getSeconds())}`;
  }
}

function tsNow() {
  return fmtInTz(new Date(), LOG_TZ);
}

function nowIso() {
  return new Date().toISOString();
}

function formatTimeShort(iso, timeZone) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return fmtInTz(d, timeZone).slice(0, 16);
}

function log(msg, level) {
  const tag = level === 'ERROR' ? '错误' : level === 'WARN' ? '注意' : '信息';
  const line = `[${tsNow()}] [${tag}] ${msg}`;
  if (level === 'ERROR') {
    console.error(line);
  } else {
    console.log(line);
  }
  if (LOG_FILE) {
    try {
      fs.appendFileSync(LOG_FILE, line + '\n');
    } catch (e) {
      // 日志文件写不进去不影响主流程
    }
  }
}

function die(msg) {
  console.error('[失败] ' + msg);
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskToken(t) {
  const s = String(t || '');
  if (s.length <= 12) return '***';
  return s.slice(0, 6) + '…' + s.slice(-4);
}

/* ============================================================
 * 二、命令行参数解析
 * ============================================================ */

function printHelp() {
  console.log(`烧饼论坛（sb.sb）新帖 → Telegram 推送  v${VERSION}

用法：node sb-tg-push.js [选项]

不带选项：常驻运行，每 feed.intervalSec 秒（默认 60）轮询一次订阅源，有新帖就推送到 Telegram。

选项：
  --check         检查订阅源能否访问、解析是否正常，并打印最新帖子
  --preview [N]   预览最近 N 条（默认 3 条）符合条件的 Telegram 消息样式（不发送、不写状态）
  --test          校验 Bot Token，并向每个 chat_id 发送一条测试消息
  --chat-id       查询机器人最近收到消息的会话，帮你找到 chat_id
  --once          只执行一轮（拉取 + 推送），然后退出（适合配合 cron 使用）
  --status        查看当前状态（已记录帖数、待推送数、累计推送数等）
  --dry-run       模拟推送：不真正调用 Telegram，只在日志里打印要发的消息（配合 --once 调试）
  --config <路径> 指定配置文件（默认当前目录 config.json，也可用环境变量 SB_TG_CONFIG）
  -h, --help      显示本帮助
  -v, --version   显示版本号

配置文件各字段说明见 config.example.json 和 README.md。`);
}

function parseArgs(argv) {
  const o = { mode: 'daemon', configPath: '', dryRun: false, previewCount: 3, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.mode = 'check';
    else if (a === '--test') o.mode = 'test';
    else if (a === '--once') o.mode = 'once';
    else if (a === '--preview') {
      o.mode = 'preview';
      const n = parseInt(argv[i + 1], 10);
      if (!isNaN(n) && n > 0) {
        o.previewCount = Math.min(n, 10);
        i++;
      }
    } else if (a === '--status') o.mode = 'status';
    else if (a === '--chat-id' || a === '--chatid') o.mode = 'chatid';
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--config') {
      o.configPath = argv[++i] || '';
      if (!o.configPath) die('--config 后面需要跟配置文件路径');
    } else if (a.indexOf('--config=') === 0) {
      o.configPath = a.slice('--config='.length);
    } else if (a === '-h' || a === '--help') o.help = true;
    else if (a === '-v' || a === '--version') {
      console.log('sb-tg-push v' + VERSION);
      process.exit(0);
    } else {
      die(`未知参数：${a}（可用：--check --test --once --preview --status --chat-id --dry-run --config <路径> --help）`);
    }
  }
  return o;
}

/* ============================================================
 * 三、配置加载
 * ============================================================ */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function mergeConfig(base, extra) {
  const out = {};
  for (const k of Object.keys(base)) {
    const bv = base[k];
    if (isPlainObject(bv)) {
      out[k] = mergeConfig(bv, isPlainObject(extra) && isPlainObject(extra[k]) ? extra[k] : {});
    } else if (extra && Object.prototype.hasOwnProperty.call(extra, k)) {
      out[k] = extra[k];
    } else {
      out[k] = Array.isArray(bv) ? bv.slice() : bv;
    }
  }
  return out;
}

function toArray(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return String(v).split(/[,\n，;；]+/).map((s) => s.trim()).filter(Boolean);
}

function normalizeConfig(cfg) {
  cfg.telegram.botToken = String(cfg.telegram.botToken || '').trim();
  cfg.telegram.chatIds = toArray(cfg.telegram.chatIds);
  cfg.telegram.apiBase = String(cfg.telegram.apiBase || DEFAULT_CONFIG.telegram.apiBase).trim() || DEFAULT_CONFIG.telegram.apiBase;
  cfg.telegram.disablePreview = !!cfg.telegram.disablePreview;

  cfg.feed.url = String(cfg.feed.url || DEFAULT_CONFIG.feed.url).trim();
  let iv = Number(cfg.feed.intervalSec);
  if (!isFinite(iv) || iv <= 0) iv = DEFAULT_CONFIG.feed.intervalSec;
  if (iv < 15) {
    console.error(`[注意] feed.intervalSec=${iv} 太短，已调整为 15 秒（避免给 sb.sb 造成压力）`);
    iv = 15;
  }
  cfg.feed.intervalSec = Math.round(iv);
  let tmo = Number(cfg.feed.timeoutSec);
  if (!isFinite(tmo) || tmo < 5) tmo = DEFAULT_CONFIG.feed.timeoutSec;
  cfg.feed.timeoutSec = Math.round(tmo);
  cfg.feed.userAgent = String(cfg.feed.userAgent || DEFAULT_CONFIG.feed.userAgent);

  cfg.filter.includeForums = toArray(cfg.filter.includeForums);
  cfg.filter.excludeForums = toArray(cfg.filter.excludeForums);
  cfg.filter.includeKeywords = toArray(cfg.filter.includeKeywords);
  cfg.filter.excludeKeywords = toArray(cfg.filter.excludeKeywords);

  cfg.behavior.pushExistingOnFirstRun = !!cfg.behavior.pushExistingOnFirstRun;
  let n = Number(cfg.behavior.firstRunPushCount);
  cfg.behavior.firstRunPushCount = isFinite(n) && n > 0 ? Math.round(n) : 0;
  let sm = Number(cfg.behavior.summaryMaxLength);
  if (!isFinite(sm) || sm < 20) sm = DEFAULT_CONFIG.behavior.summaryMaxLength;
  cfg.behavior.summaryMaxLength = Math.min(Math.round(sm), 1000);
  let ma = Number(cfg.behavior.maxAttempts);
  if (!isFinite(ma) || ma < 1) ma = DEFAULT_CONFIG.behavior.maxAttempts;
  cfg.behavior.maxAttempts = Math.round(ma);
  cfg.behavior.stateFile = String(cfg.behavior.stateFile || 'data/state.json').trim() || 'data/state.json';
  cfg.behavior.logFile = String(cfg.behavior.logFile || '').trim();

  cfg.app.timeZone = String(cfg.app.timeZone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  return cfg;
}

function loadConfig(configPath, allowMissing) {
  let raw = {};
  if (fs.existsSync(configPath)) {
    let txt = fs.readFileSync(configPath, 'utf8');
    txt = txt.replace(/^\uFEFF/, '');
    try {
      raw = JSON.parse(txt);
    } catch (e) {
      die(`配置文件不是合法的 JSON：${configPath}\n  ${e.message}\n请检查是不是少了引号/逗号，或直接对照 config.example.json 重新填写。`);
    }
    if (!isPlainObject(raw)) raw = {};
  } else if (!allowMissing) {
    die(`找不到配置文件：${configPath}\n  请复制 config.example.json 为 config.json 并填写 botToken 和 chatIds，\n  或直接运行 sudo bash deploy.sh 按提示完成配置。`);
  }
  const cfg = normalizeConfig(mergeConfig(DEFAULT_CONFIG, raw));

  // 环境变量覆盖（便于容器 / 临时调试；systemd 部署时用 config.json 即可）
  const env = process.env;
  if (env.TG_BOT_TOKEN) cfg.telegram.botToken = env.TG_BOT_TOKEN.trim();
  if (env.TG_CHAT_IDS) cfg.telegram.chatIds = toArray(env.TG_CHAT_IDS);
  if (env.SB_FEED_URL) cfg.feed.url = env.SB_FEED_URL.trim();
  if (env.SB_INTERVAL_SEC && Number(env.SB_INTERVAL_SEC) > 0) cfg.feed.intervalSec = Math.round(Number(env.SB_INTERVAL_SEC));

  return cfg;
}

function resolveStatePath(cfg, configPath) {
  const p = cfg.behavior.stateFile;
  return path.isAbsolute(p) ? p : path.join(path.dirname(configPath), p);
}

function validateTelegramConfig(cfg) {
  const problems = [];
  const t = cfg.telegram.botToken;
  if (!t) {
    problems.push('telegram.botToken 未填写：请填 @BotFather 发给你的 Bot Token（形如 123456789:AAF...）');
  } else if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(t)) {
    problems.push(`telegram.botToken 格式看起来不对（当前：${maskToken(t)}），正常形如 123456789:AAF_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`);
  }
  if (!cfg.telegram.chatIds.length) {
    problems.push('telegram.chatIds 为空：请填至少一个 chat_id（可先填好 Token 后运行 node sb-tg-push.js --chat-id 自动探测）');
  }
  return problems;
}

function dieIfTelegramInvalid(cfg) {
  const problems = validateTelegramConfig(cfg);
  if (problems.length) {
    console.error('[失败] Telegram 配置不完整：');
    for (const p of problems) console.error('  - ' + p);
    process.exit(1);
  }
}

/* ============================================================
 * 四、状态持久化
 * ============================================================ */

function emptyState() {
  return {
    version: 1,
    initialized: false,
    createdAt: nowIso(),
    seen: [],
    pending: [],
    stats: {
      pushed: 0,
      dropped: 0,
      lastPollAt: '',
      lastPollOk: null,
      lastPushAt: '',
      lastError: ''
    }
  };
}

function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return emptyState();
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!isPlainObject(s)) return emptyState();
    const base = emptyState();
    base.initialized = !!s.initialized;
    base.createdAt = s.createdAt || base.createdAt;
    base.seen = Array.isArray(s.seen) ? s.seen.filter((x) => typeof x === 'string') : [];
    base.pending = Array.isArray(s.pending) ? s.pending.filter((x) => x && x.id && x.link) : [];
    base.stats = Object.assign(base.stats, isPlainObject(s.stats) ? s.stats : {});
    return base;
  } catch (e) {
    // 状态文件损坏：备份后重建，避免服务反复崩溃
    try {
      fs.copyFileSync(statePath, statePath + '.corrupt.' + Date.now());
    } catch (e2) {
      // ignore
    }
    log(`状态文件损坏，已备份并重建：${statePath}（${e.message}）`, 'WARN');
    return emptyState();
  }
}

function saveState(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = statePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, statePath);
}

/* ============================================================
 * 五、HTTP 请求
 * ============================================================ */

function httpRequest(urlStr, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const headers = Object.assign({}, opts.headers || {});
  const timeoutMs = opts.timeoutMs || 20000;
  const maxRedirects = opts.maxRedirects === undefined ? 5 : opts.maxRedirects;
  const body = opts.body === undefined || opts.body === null ? null : Buffer.from(String(opts.body), 'utf8');
  if (body) headers['Content-Length'] = body.length;

  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      reject(new Error('无效的 URL：' + urlStr));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error('不支持的协议：' + u.protocol));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: method, headers: headers }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].indexOf(status) >= 0 && res.headers.location && maxRedirects > 0) {
        res.resume();
        let next;
        try {
          next = new URL(res.headers.location, u).toString();
        } catch (e) {
          next = res.headers.location;
        }
        const nextOpts = Object.assign({}, opts, { maxRedirects: maxRedirects - 1 });
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          nextOpts.method = 'GET';
          nextOpts.body = null;
        }
        httpRequest(next, nextOpts).then(resolve, reject);
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`));
    });
    req.on('error', (err) => reject(err));
    if (body) req.write(body);
    req.end();
  });
}

/* ============================================================
 * 六、Atom / RSS 解析
 * ============================================================ */

function xmlUnescape(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch (e) {
        return m;
      }
    })
    .replace(/&#(\d+);/g, (m, d) => {
      try {
        return String.fromCodePoint(parseInt(d, 10));
      } catch (e) {
        return m;
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlText(block, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i');
  const m = block.match(re);
  if (!m) return '';
  const raw = m[1];
  const cd = raw.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cd) return cd[1].trim();
  return xmlUnescape(raw).trim();
}

function xmlAttr(tag, name) {
  const m =
    tag.match(new RegExp('\\b' + name + '\\s*=\\s*"([^"]*)"', 'i')) ||
    tag.match(new RegExp("\\b" + name + "\\s*=\\s*'([^']*)'", 'i'));
  return m ? xmlUnescape(m[1]).trim() : '';
}

function parseAtom(xml) {
  const entries = [];
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const b = m[1];
    let link = '';
    const linkTags = b.match(/<link\b[^>]*>/gi) || [];
    for (const t of linkTags) {
      const href = xmlAttr(t, 'href');
      if (!href) continue;
      const rel = xmlAttr(t, 'rel') || 'alternate';
      if (rel === 'alternate') {
        link = href;
        break;
      }
      if (!link) link = href;
    }
    const id = xmlText(b, 'id') || link;
    if (!id && !link) continue;

    let author = '';
    const am = b.match(/<author\b[^>]*>([\s\S]*?)<\/author>/i);
    if (am) author = xmlText(am[1], 'name');

    let category = '';
    const cm = b.match(/<category\b[^>]*>/i);
    if (cm) category = xmlAttr(cm[0], 'term') || xmlAttr(cm[0], 'label');

    entries.push({
      id: id || link,
      title: xmlText(b, 'title') || '(无标题)',
      link: link || id,
      author: author,
      category: category,
      published: xmlText(b, 'published') || xmlText(b, 'updated'),
      updated: xmlText(b, 'updated') || xmlText(b, 'published'),
      summary: xmlText(b, 'summary') || xmlText(b, 'content')
    });
  }
  return entries;
}

function parseRss(xml) {
  const entries = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const b = m[1];
    const link = xmlText(b, 'link');
    const id = xmlText(b, 'guid') || link;
    if (!id && !link) continue;

    let category = '';
    const cm = b.match(/<category\b[^>]*>([\s\S]*?)<\/category>/i);
    if (cm) category = cm[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();

    const author = xmlText(b, 'author') || xmlText(b, 'dc:creator');

    entries.push({
      id: id || link,
      title: xmlText(b, 'title') || '(无标题)',
      link: link || id,
      author: author,
      category: category,
      published: xmlText(b, 'pubDate'),
      updated: xmlText(b, 'pubDate'),
      summary: xmlText(b, 'description')
    });
  }
  return entries;
}

function parseFeed(xml) {
  let list = [];
  if (/<entry\b/i.test(xml)) list = parseAtom(xml);
  else if (/<item\b/i.test(xml)) list = parseRss(xml);

  // 按顺序去重（订阅源是新 → 旧）
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (!e.id || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}

async function fetchFeed(cfg) {
  let res;
  try {
    res = await httpRequest(cfg.feed.url, {
      method: 'GET',
      timeoutMs: cfg.feed.timeoutSec * 1000,
      headers: {
        'User-Agent': cfg.feed.userAgent,
        Accept: 'application/atom+xml, application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      }
    });
  } catch (e) {
    throw new Error(`连不上订阅源 ${cfg.feed.url}：${e.message}`);
  }
  if (res.status !== 200) {
    const err = new Error(`订阅源返回 HTTP ${res.status}`);
    err.status = res.status;
    const ra = Number(res.headers['retry-after']);
    if (isFinite(ra) && ra > 0) err.retryAfter = ra;
    throw err;
  }
  const entries = parseFeed(res.body);
  if (!entries.length) {
    throw new Error('订阅源里没有解析到任何帖子（返回内容可能不是 Atom/RSS，可运行 --check 查看）');
  }
  return entries;
}

/* ============================================================
 * 七、过滤与消息拼装
 * ============================================================ */

function cleanSummary(s) {
  let t = String(s || '').replace(/\r\n?/g, '\n');
  t = t.replace(/<[^>]{1,200}>/g, ' '); // 去掉可能混入的 HTML 标签
  t = t.replace(/\bimage\.webp\b/gi, '🖼️');
  // 论坛正文里的图片文件名占位（如 Screenshot_xxx.webp）统一换成图片符号
  t = t.replace(/[\w\u4e00-\u9fa5.\-()（）\[\]【】]+\.(?:webp|png|jpe?g|gif|bmp|avif)\b/gi, '🖼️');
  t = t.replace(/(?:🖼️\s*){2,}/g, '🖼️ ');
  t = t.replace(/[ \t\u00a0]+/g, ' ');
  t = t.replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

function truncateChars(s, max) {
  const arr = Array.from(s);
  if (arr.length <= max) return s;
  return arr.slice(0, max).join('') + '…';
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function passFilter(e, filter) {
  const forum = String(e.category || '').trim();
  const incF = filter.includeForums;
  const excF = filter.excludeForums;
  if (incF.length && incF.indexOf(forum) < 0) return { ok: false, why: '版块不在 includeForums 里（' + forum + '）' };
  if (excF.length && excF.indexOf(forum) >= 0) return { ok: false, why: '版块在 excludeForums 里（' + forum + '）' };

  const hay = (String(e.title || '') + '\n' + String(e.summary || '')).toLowerCase();
  if (filter.includeKeywords.length) {
    let hit = false;
    for (const k of filter.includeKeywords) {
      if (k && hay.indexOf(k.toLowerCase()) >= 0) {
        hit = true;
        break;
      }
    }
    if (!hit) return { ok: false, why: '不包含 includeKeywords 里的关键词' };
  }
  for (const k of filter.excludeKeywords) {
    if (k && hay.indexOf(k.toLowerCase()) >= 0) return { ok: false, why: '命中 excludeKeywords：' + k };
  }
  return { ok: true, why: '' };
}

function buildMessage(e, cfg) {
  const forum = String(e.category || '').trim();
  const title = escapeHtml(e.title || '(无标题)');
  const link = escapeHtml(e.link || '');
  const lines = [];

  lines.push('🆕 <b>烧饼论坛新帖</b>' + (forum ? ' · ' + escapeHtml(forum) : ''));
  lines.push(link ? `<b><a href="${link}">${title}</a></b>` : `<b>${title}</b>`);

  const meta = [];
  if (e.author) meta.push('👤 ' + escapeHtml(e.author));
  const t = formatTimeShort(e.published, cfg.app.timeZone);
  if (t) meta.push('🕐 ' + t);
  if (meta.length) lines.push(meta.join('  ·  '));

  const sm = cleanSummary(e.summary);
  if (sm) {
    lines.push('');
    lines.push(escapeHtml(truncateChars(sm, cfg.behavior.summaryMaxLength)));
  }

  lines.push('');
  const tag = forum.replace(/[^\w\u4e00-\u9fa5]/g, '');
  lines.push('#烧饼论坛' + (tag ? ' #' + tag : ''));

  let text = lines.join('\n');
  if (text.length > 4096) text = Array.from(text).slice(0, 4090).join('') + '…';
  return text;
}

/* ============================================================
 * 八、Telegram Bot API
 * ============================================================ */

async function tgCall(cfg, method, payload, timeoutSec) {
  const base = String(cfg.telegram.apiBase || DEFAULT_CONFIG.telegram.apiBase).replace(/\/+$/, '');
  const url = base + '/bot' + cfg.telegram.botToken + '/' + method;
  const res = await httpRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
    body: JSON.stringify(payload || {}),
    timeoutMs: (timeoutSec || 20) * 1000,
    maxRedirects: 0
  });
  let data = null;
  try {
    data = JSON.parse(res.body);
  } catch (e) {
    data = null;
  }
  if (res.status === 200 && data && data.ok) return data.result;

  const desc = (data && data.description) || 'HTTP ' + res.status;
  let retryAfter = 0;
  if (data && data.parameters && data.parameters.retry_after != null) {
    retryAfter = Number(data.parameters.retry_after) || 0;
  } else if (res.headers && res.headers['retry-after'] != null) {
    retryAfter = Number(res.headers['retry-after']) || 0;
  }
  const err = new Error(desc);
  err.status = res.status;
  err.retryAfter = retryAfter;
  throw err;
}

function explainTgError(err) {
  if (!err) return;
  const code = err.code || '';
  const status = err.status;
  if (status === 401) {
    console.error('  → Bot Token 无效：请到 Telegram @BotFather 重新查看/生成 Token，并更新 config.json 的 telegram.botToken');
  } else if (status === 404) {
    console.error('  → 接口地址不对或网络被劫持：请检查 telegram.apiBase 是否为 https://api.telegram.org');
  } else if (status === 400 && /chat not found|chat_id/i.test(err.message || '')) {
    console.error('  → chat_id 不对，或你还没在 Telegram 里给机器人发过消息：先搜索机器人点 Start 发一条 /start，再运行 --chat-id 重新确认');
  } else if (status === 403) {
    console.error('  → 机器人被对方屏蔽/踢出，或群里权限不足：解除屏蔽，或把机器人设为频道管理员后再试');
  } else if (status === 429) {
    console.error('  → 请求过于频繁被 Telegram 限流，稍等一会再试（程序运行时会自动等待重试）');
  } else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || /超时/.test(err.message || '')) {
    console.error('  → 这台 VPS 连不上 api.telegram.org：检查 VPS 外网与 DNS；若 VPS 在国内，可把 telegram.apiBase 改成可用的 Telegram 反代地址');
  } else if (/certificate|self-signed|CERT_|UNABLE_TO_VERIFY|SSL/i.test(err.message || '')) {
    console.error('  → HTTPS 证书校验失败：检查 VPS 系统时间，并执行 apt update && apt install -y ca-certificates；若网络有 HTTPS 拦截需换网络环境');
  }
}

/* ============================================================
 * 九、轮询 + 推送
 * ============================================================ */

function prepPending(e) {
  return {
    id: e.id,
    title: e.title,
    link: e.link,
    author: e.author || '',
    category: e.category || '',
    published: e.published || '',
    summary: e.summary || '',
    queuedAt: nowIso(),
    attempts: 0,
    lastError: ''
  };
}

async function flushPending(ctx) {
  const cfg = ctx.cfg;
  const state = ctx.state;
  const dryRun = !!ctx.dryRun;
  let sent = 0;

  while (state.pending.length > 0) {
    const item = state.pending[0];
    const text = buildMessage(item, cfg);
    const results = [];

    for (let i = 0; i < cfg.telegram.chatIds.length; i++) {
      const chatId = cfg.telegram.chatIds[i];
      if (dryRun) {
        results.push({ chatId: chatId, ok: true });
        continue;
      }
      if (i > 0) await sleep(600);
      try {
        await tgCall(
          cfg,
          'sendMessage',
          {
            chat_id: chatId,
            text: text,
            parse_mode: 'HTML',
            disable_web_page_preview: !!cfg.telegram.disablePreview
          },
          20
        );
        results.push({ chatId: chatId, ok: true });
      } catch (err) {
        results.push({ chatId: chatId, ok: false, error: err });
      }
    }

    const okAny = results.some((r) => r.ok);
    const bad = results.filter((r) => !r.ok);

    if (okAny) {
      state.pending.shift();
      state.stats.pushed = (state.stats.pushed || 0) + 1;
      state.stats.lastPushAt = nowIso();
      ctx.save();
      sent++;
      if (dryRun) {
        log(`[dry-run] 模拟推送《${item.title}》→ ${cfg.telegram.chatIds.join(', ')}\n${text}\n`);
      } else {
        const okIds = results.filter((r) => r.ok).map((r) => r.chatId).join(', ');
        const failNote = bad.length ? '；部分会话失败：' + bad.map((b) => `${b.chatId}（${b.error.message}）`).join('、') : '';
        log(`已推送《${item.title}》→ ${okIds}${failNote}`);
        if (state.pending.length) await sleep(1100); // 连续推送时稍作间隔，避免触发 Telegram 限流
      }
      continue;
    }

    // —— 全部会话都失败 ——
    const first = bad[0].error || new Error('未知错误');

    // 配置类错误：保留待推送队列，反复提示，等用户修好配置后自动补发
    const isConfigError =
      first.status === 401 ||
      first.status === 404 ||
      (first.status === 400 &&
        /chat not found|chat_id|pe[_ ]?er_id|user not found|bot was blocked|bot was kicked|CHAT_WRITE_FORBIDDEN|not enough rights/i.test(first.message || ''));
    if (isConfigError) {
      log(
        `Telegram 配置有问题：${first.message}（HTTP ${first.status || '?'}）。待推送的 ${state.pending.length} 条已保留，修好 config.json 并重启后会自动补发。`,
        'ERROR'
      );
      break;
    }

    item.attempts = (item.attempts || 0) + 1;
    item.lastError = first.message || String(first);

    if (first.status === 429 && first.retryAfter > 0 && first.retryAfter <= 120 && item.attempts < cfg.behavior.maxAttempts) {
      ctx.save();
      log(`Telegram 限流（429），等待 ${first.retryAfter} 秒后重试《${item.title}》…`, 'WARN');
      await sleep(first.retryAfter * 1000);
      continue;
    }

    if (item.attempts >= cfg.behavior.maxAttempts) {
      state.pending.shift();
      state.stats.dropped = (state.stats.dropped || 0) + 1;
      ctx.save();
      log(`放弃推送《${item.title}》：连续 ${item.attempts} 次失败（${item.lastError}）`, 'ERROR');
      continue;
    }

    ctx.save();
    log(`推送失败《${item.title}》（第 ${item.attempts}/${cfg.behavior.maxAttempts} 次）：${item.lastError}`, 'WARN');
    break; // 本轮先不继续尝试后面的，下一轮再试
  }

  return sent;
}

async function pollOnce(ctx) {
  const cfg = ctx.cfg;
  const state = ctx.state;

  let entries;
  try {
    entries = await fetchFeed(cfg);
  } catch (err) {
    state.stats.lastPollAt = nowIso();
    state.stats.lastPollOk = false;
    state.stats.lastError = err.message;
    ctx.save();
    throw err;
  }

  state.stats.lastPollAt = nowIso();
  state.stats.lastPollOk = true;
  state.stats.lastError = '';

  const seenSet = new Set(state.seen);
  const pendingSet = new Set(state.pending.map((x) => x.id));
  let added = 0;
  let skipped = 0;

  if (!state.initialized) {
    // 首次运行：把订阅源里现有的帖子记为基线，避免把 50 条历史帖全推一遍
    for (const e of entries) {
      if (!seenSet.has(e.id)) {
        seenSet.add(e.id);
        state.seen.push(e.id);
      }
    }
    state.initialized = true;
    state.initializedAt = nowIso();
    log(`首次运行：已把订阅源里现有的 ${entries.length} 条帖子记为基线（不会推送历史帖）`);

    if (cfg.behavior.pushExistingOnFirstRun) {
      const n = cfg.behavior.firstRunPushCount > 0 ? cfg.behavior.firstRunPushCount : entries.length;
      const list = entries.slice(0, n).reverse();
      for (const e of list) {
        const f = passFilter(e, cfg.filter);
        if (!f.ok) {
          skipped++;
          continue;
        }
        state.pending.push(prepPending(e));
        pendingSet.add(e.id);
        added++;
      }
      if (added) log(`已把最近 ${added} 条历史帖加入推送队列（pushExistingOnFirstRun=true）`);
    }
    ctx.save();
  } else {
    const fresh = entries.filter((e) => !seenSet.has(e.id) && !pendingSet.has(e.id));
    fresh.reverse(); // 订阅源是新 → 旧，反过来按时间顺序推送
    for (const e of fresh) {
      seenSet.add(e.id);
      state.seen.push(e.id);
      const f = passFilter(e, cfg.filter);
      if (!f.ok) {
        skipped++;
        log(`跳过新帖《${e.title}》（${f.why}）`);
        continue;
      }
      state.pending.push(prepPending(e));
      pendingSet.add(e.id);
      added++;
      log(`发现新帖：《${e.title}》${e.category ? ' [' + e.category + ']' : ''} ${e.link}`);
    }
    if (state.seen.length > 2000) state.seen = state.seen.slice(-2000);
    ctx.save();
  }

  await flushPending(ctx);
  return { total: entries.length, added: added, skipped: skipped };
}

/* ============================================================
 * 十、各子命令
 * ============================================================ */

function describeFeedError(err) {
  let msg = err && err.message ? err.message : String(err);
  const s = String(msg);
  if (err && (err.status === 403 || err.status === 404)) {
    msg += `（HTTP ${err.status}：可能是这台 VPS 的 IP 被 sb.sb 地区限制/拦截，换一台海外 VPS 试试；若是 404 也请确认 feed.url 没写错）`;
  } else if (err && err.status === 429) {
    msg += '（429：请求过于频繁，稍后会自动退避重试）';
  } else if (/certificate|self-signed|CERT_|UNABLE_TO_VERIFY|SSL/i.test(s)) {
    msg += '（HTTPS 证书校验失败：可能是 VPS 网络拦截了 HTTPS、系统时间不对或 CA 证书过旧，可执行 apt update && apt install -y ca-certificates 后重试）';
  }
  return msg;
}

async function cmdCheck(cfg) {
  let entries;
  try {
    entries = await fetchFeed(cfg);
  } catch (err) {
    console.error('\n[失败] 订阅源检查不通过：' + describeFeedError(err) + '\n');
    console.error('排查建议：');
    console.error('  1) 在能正常上网的电脑上打开 https://sb.sb/atom.xml，确认订阅源本身正常；');
    console.error('  2) 若提示 HTTP 403/404：多半是这台 VPS 的 IP 被 sb.sb 地区限制/拦截，换一台海外 VPS 再部署（404 也请确认 feed.url 没写错）；');
    console.error('  3) 若提示证书/SSL 错误：执行 apt update && apt install -y ca-certificates 并校准系统时间后重试；');
    console.error('  4) 若提示超时 / DNS 错误：检查 VPS 的网络与 DNS 设置。');
    process.exitCode = 1;
    return false;
  }

  console.log('[成功] 订阅源可访问：' + cfg.feed.url);
  console.log('共解析到 ' + entries.length + ' 条帖子，最新 8 条如下：\n');
  entries.slice(0, 8).forEach((e, i) => {
    console.log(String(i + 1).padStart(2, ' ') + '. [' + (e.category || '未知版块') + '] ' + e.title);
    const bits = [];
    if (e.author) bits.push('作者: ' + e.author);
    const t = formatTimeShort(e.published, cfg.app.timeZone);
    if (t) bits.push(t);
    console.log('    ' + e.link + (bits.length ? '  ' + bits.join('  ') : ''));
  });

  const pass = entries.filter((e) => passFilter(e, cfg.filter).ok).length;
  console.log('');
  console.log(`按当前过滤规则：${entries.length} 条中 ${pass} 条会被推送。`);

  const pendingCount = cfg.telegram.chatIds.length;
  if (!pendingCount) {
    console.log('[提示] config.json 里还没有填 telegram.chatIds，填好后才能推送。');
  }
  return true;
}

async function cmdPreview(cfg, count) {
  let entries;
  try {
    entries = await fetchFeed(cfg);
  } catch (err) {
    console.error('[失败] 无法获取订阅源：' + describeFeedError(err));
    process.exitCode = 1;
    return false;
  }
  const picked = [];
  for (const e of entries) {
    if (passFilter(e, cfg.filter).ok) picked.push(e);
    if (picked.length >= count) break;
  }
  if (!picked.length) {
    console.log('订阅源里没有符合当前过滤条件的帖子。');
    return true;
  }
  console.log(`下面是最新 ${picked.length} 条符合条件的帖子，实际推送到 Telegram 时渲染为：\n`);
  picked.forEach((e, i) => {
    console.log(`—— 第 ${i + 1} 条 ————————————————————`);
    console.log(buildMessage(e, cfg));
    console.log('');
  });
  return true;
}

async function cmdTest(cfg) {
  dieIfTelegramInvalid(cfg);

  process.stdout.write('正在调用 Telegram getMe 校验 Bot Token … ');
  let me;
  try {
    me = await tgCall(cfg, 'getMe', {}, 20);
  } catch (err) {
    console.log('失败');
    console.error(`[失败] Telegram 校验不通过：${err.message}${err.status ? '（HTTP ' + err.status + '）' : ''}`);
    explainTgError(err);
    process.exitCode = 1;
    return false;
  }
  console.log(`成功（机器人 @${me.username}）`);

  let allOk = true;
  const text =
    '✅ 烧饼论坛新帖推送 · 测试消息\n' +
    '时间：' + formatTimeShort(nowIso(), cfg.app.timeZone) + '\n' +
    '配置成功！论坛有新帖时会自动推送到这里。';

  for (const chatId of cfg.telegram.chatIds) {
    try {
      await tgCall(cfg, 'sendMessage', { chat_id: chatId, text: text, disable_web_page_preview: true }, 20);
      console.log(`[成功] 已向 chat_id=${chatId} 发送测试消息，请到 Telegram 查看。`);
    } catch (err) {
      allOk = false;
      console.error(`[失败] 向 chat_id=${chatId} 发送失败：${err.message}${err.status ? '（HTTP ' + err.status + '）' : ''}`);
      explainTgError(err);
    }
  }
  if (!allOk) process.exitCode = 1;
  return allOk;
}

async function cmdChatId(cfg) {
  if (!cfg.telegram.botToken) {
    die('还没有配置 botToken：请先在 config.json 的 telegram.botToken 里填入 @BotFather 给你的 Token，然后再运行 --chat-id。');
  }
  log('正在向 Telegram 查询机器人最近收到的消息（getUpdates）…');
  let updates;
  try {
    updates = await tgCall(
      cfg,
      'getUpdates',
      { limit: 100, timeout: 0, allowed_updates: ['message', 'edited_message', 'channel_post', 'my_chat_member', 'chat_member'] },
      20
    );
  } catch (err) {
    if (/webhook/i.test(err.message || '')) {
      die(`这个机器人设置了 Webhook，无法用 getUpdates 探测 chat_id（${err.message}）。\n  可以手动填写 chat_id：群/超级群/频道一般是 -100 开头的数字；个人会话是与机器人对话后，用 @userinfobot 之类的机器人查看自己的数字 ID。`);
    }
    console.error(`[失败] 查询失败：${err.message}${err.status ? '（HTTP ' + err.status + '）' : ''}`);
    explainTgError(err);
    process.exitCode = 1;
    return false;
  }

  const found = new Map();
  for (const u of updates || []) {
    const obj = u.message || u.edited_message || u.channel_post || u.my_chat_member || u.chat_member || u.callback_query;
    const chat = obj && (obj.chat || (obj.message && obj.message.chat));
    if (chat && chat.id != null && !found.has(String(chat.id))) {
      const name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || '';
      found.set(String(chat.id), { id: String(chat.id), type: chat.type || '', title: name });
    }
  }

  if (!found.size) {
    console.log('');
    console.log('没有查到任何会话。请按下面步骤操作后再运行一次 --chat-id：');
    console.log('  1) 在 Telegram 搜索你刚创建的机器人，点 Start 发一条消息（如 /start）；');
    console.log('  2) 如果要推到群/频道：先把机器人拉进群（或设为频道管理员），再在群里发一条消息；');
    console.log('  3) 重新运行本命令。');
    console.log('');
    return true;
  }

  console.log('');
  console.log('找到以下会话（把 chat_id 填到 config.json 的 telegram.chatIds 里，多个用逗号分隔）：');
  for (const c of found.values()) {
    console.log(`  chat_id: ${c.id}   类型: ${c.type || '-'}   名称: ${c.title || '-'}`);
  }
  console.log('');
  return true;
}

function cmdStatus(cfg, cfgPath, statePath, state) {
  console.log('sb-tg-push v' + VERSION);
  console.log('配置文件：' + cfgPath);
  console.log('状态文件：' + statePath);
  console.log('订阅源：  ' + cfg.feed.url + `（每 ${cfg.feed.intervalSec} 秒轮询）`);
  console.log('推送会话：' + (cfg.telegram.chatIds.length ? cfg.telegram.chatIds.join(', ') : '（未配置）'));
  const f = cfg.filter;
  console.log(
    '过滤规则：' +
      (f.includeForums.length ? '仅版块[' + f.includeForums.join('、') + '] ' : '版块不限 ') +
      (f.excludeForums.length ? '排除版块[' + f.excludeForums.join('、') + '] ' : '') +
      (f.includeKeywords.length ? '含关键词[' + f.includeKeywords.join('、') + '] ' : '') +
      (f.excludeKeywords.length ? '排除关键词[' + f.excludeKeywords.join('、') + ']' : '')
  );
  console.log('已初始化：' + (state.initialized ? '是' : '否（首次运行后会建立基线）'));
  console.log(`已记录帖子：${state.seen.length} 条 ｜ 待推送：${state.pending.length} 条`);
  console.log(`累计推送：${state.stats.pushed || 0} 条 ｜ 放弃：${state.stats.dropped || 0} 条`);
  if (state.stats.lastPollAt) {
    console.log(`最近轮询：${formatTimeShort(state.stats.lastPollAt, cfg.app.timeZone)}（${state.stats.lastPollOk ? '成功' : '失败'}）`);
  }
  if (state.stats.lastError) console.log('最近错误：' + state.stats.lastError);
  if (state.stats.lastPushAt) console.log('最近推送：' + formatTimeShort(state.stats.lastPushAt, cfg.app.timeZone));
  if (state.pending.length) {
    console.log('待推送列表：');
    state.pending.slice(0, 10).forEach((p, i) => console.log(`  ${i + 1}. [${p.category || '未知'}] ${p.title}（已尝试 ${p.attempts || 0} 次）`));
  }
}

async function cmdOnce(ctx) {
  if (!ctx.dryRun) dieIfTelegramInvalid(ctx.cfg);
  try {
    const r = await pollOnce(ctx);
    log(`本轮完成：订阅源 ${r.total} 条，新增待推送 ${r.added} 条，过滤跳过 ${r.skipped} 条，待推送剩余 ${ctx.state.pending.length} 条`);
    if (ctx.state.pending.length > 0) process.exitCode = 1;
    return r.added >= 0;
  } catch (err) {
    log('本轮失败：' + describeFeedError(err), 'ERROR');
    process.exitCode = 1;
    return false;
  }
}

async function runDaemon(ctx) {
  const cfg = ctx.cfg;
  dieIfTelegramInvalid(cfg);

  log(`烧饼论坛新帖 → Telegram 推送已启动（v${VERSION}）`);
  log(`订阅源：${cfg.feed.url} ｜ 轮询间隔：${cfg.feed.intervalSec} 秒 ｜ 推送会话数：${cfg.telegram.chatIds.length}`);
  if (!ctx.state.initialized) {
    log('提示：首次运行会把订阅源里现有的帖子记为基线，之后出现的新帖才会推送。');
  }

  let stop = false;
  let wake = null;
  const onSignal = (sig) => {
    if (stop) return;
    stop = true;
    log(`收到 ${sig}，准备退出…`);
    if (wake) wake();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const wait = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });

  let failures = 0;
  let lastIdleLog = 0;

  while (!stop) {
    let sleepMs = cfg.feed.intervalSec * 1000;
    try {
      const r = await pollOnce(ctx);
      failures = 0;
      if (r.added > 0 || r.skipped > 0) {
        lastIdleLog = Date.now();
      } else if (Date.now() - lastIdleLog >= 5 * 60 * 1000) {
        lastIdleLog = Date.now();
        log(`巡检正常：无新帖（订阅源 ${r.total} 条）`);
      }
    } catch (err) {
      failures++;
      const base = cfg.feed.intervalSec * 1000;
      const retryAfterMs = err && err.retryAfter ? err.retryAfter * 1000 : 0;
      sleepMs = Math.min(Math.max(base * Math.pow(2, failures), retryAfterMs, base), 15 * 60 * 1000);
      log(`本轮失败：${describeFeedError(err)}（连续第 ${failures} 次，${Math.round(sleepMs / 1000)} 秒后重试）`, 'ERROR');
    }
    if (stop) break;
    await wait(sleepMs);
  }

  try {
    ctx.save();
  } catch (e) {
    // ignore
  }
  log('已退出');
}

/* ============================================================
 * 十一、入口
 * ============================================================ */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const cfgPath = path.resolve(args.configPath || process.env.SB_TG_CONFIG || path.join(process.cwd(), 'config.json'));
  const allowMissing = args.mode === 'check' || args.mode === 'preview';
  const cfg = loadConfig(cfgPath, allowMissing);

  LOG_TZ = cfg.app.timeZone || 'Asia/Shanghai';
  if (cfg.behavior.logFile) {
    LOG_FILE = path.isAbsolute(cfg.behavior.logFile) ? cfg.behavior.logFile : path.join(path.dirname(cfgPath), cfg.behavior.logFile);
    try {
      fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    } catch (e) {
      // ignore
    }
  }

  const statePath = resolveStatePath(cfg, cfgPath);
  const state = loadState(statePath);
  const ctx = {
    cfg: cfg,
    cfgPath: cfgPath,
    statePath: statePath,
    state: state,
    dryRun: !!args.dryRun,
    save: () => saveState(statePath, state)
  };

  if (args.mode === 'check') {
    await cmdCheck(cfg);
    return;
  }
  if (args.mode === 'preview') {
    await cmdPreview(cfg, args.previewCount);
    return;
  }
  if (args.mode === 'test') {
    await cmdTest(cfg);
    return;
  }
  if (args.mode === 'chatid') {
    await cmdChatId(cfg);
    return;
  }
  if (args.mode === 'status') {
    cmdStatus(cfg, cfgPath, statePath, state);
    return;
  }
  if (args.mode === 'once') {
    await cmdOnce(ctx);
    return;
  }
  await runDaemon(ctx);
}

main().catch((err) => {
  console.error('[失败] 程序异常退出：' + (err && err.stack ? err.stack : err));
  process.exit(1);
});