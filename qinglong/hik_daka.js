#!/usr/bin/env node

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');

const API_BASE = 'https://api.hikiot.com';
const SIGN_SALT = 'WE1mfER7artAoJEwXKaCjw==';

const DEFAULTS = {
  location: '江苏省南京市浦口区江浦街道南京农业大学滨江校区农学院南京农业大学(滨江校区)',
  address: '江苏省南京市浦口区江浦街道南京农业大学滨江校区农学院南京农业大学(滨江校区)',
  longitude: 118.636838,
  latitude: 32.011898,
  wifiName: 'NJAU',
  wifiMac: '58:ae:a8:32:59:90',
  randomRadius: 50,
  retries: 3,
  retryDelayMs: 5000,
  timeoutMs: 30000,
};

// 请假当天是否照常打卡：false = 请假不打卡，true = 请假也打卡。
// 这个开关直接改脚本，不通过青龙环境变量配置。
const ALLOW_LEAVE_DAYS = false;
const MISSING_CARD_RATE = 0.1;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 所有「今天」的判断固定用北京时间（UTC+8），不依赖运行环境的本地时区：
// 青龙容器的时区不一定是 Asia/Shanghai，用本地时间会在境外机器上判错日期。
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const getChinaNow = (date = new Date()) => new Date(date.getTime() + CHINA_OFFSET_MS);
const chinaHour = (date = new Date()) => getChinaNow(date).getUTCHours();
const chinaDateKey = (date = new Date()) => {
  const d = getChinaNow(date);
  return [
    d.getUTCFullYear(),
    String(d.getUTCMonth() + 1).padStart(2, '0'),
    String(d.getUTCDate()).padStart(2, '0'),
  ].join('-');
};

// 部分 Node 构建缺 zh-CN locale 数据，toLocaleString 会退回英文格式，手动拼接更稳。
const timestamp = () => {
  const d = getChinaNow();
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
const log = (message) => console.log(`[${timestamp()}] ${message}`);

const withRetry = async (operation, label, attempts = 2, delayMs = 2000) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (error.code === 'AUTH_EXPIRED') throw error;
      if (attempt < attempts) {
        log(`${label}失败，${delayMs / 1000} 秒后重试`);
        await sleep(delayMs);
      }
    }
  }
  throw lastError;
};

const readNumber = (name, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`环境变量 ${name} 的值无效`);
  }
  return value;
};

const readBoolean = (name, fallback = false) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
};

const parseArgs = () => {
  const args = new Set(process.argv.slice(2));
  const readArg = (name) => {
    const prefix = `--${name}=`;
    const item = [...args].find((arg) => arg.startsWith(prefix));
    return item ? item.slice(prefix.length) : undefined;
  };
  return {
    checkOnly: args.has('--check'),
    shift: readArg('shift'),
    delaySeconds: Number(readArg('delay') || 0),
  };
};

const md5 = (value) => crypto.createHash('md5').update(value, 'utf8').digest('hex');

const getSign = (payload) => {
  const base = Object.keys(payload)
    .sort()
    .map((key) => `${key}=${payload[key]}`)
    .join('&');
  return md5(md5(base).toUpperCase() + SIGN_SALT).toUpperCase();
};

const makeApiError = (status, data, fallback = '接口请求失败') => {
  const message = String(data?.msg || data?.message || fallback);
  if (status === 401 || Number(data?.code) === 401 || /invalid access token|token (?:expired|invalid)|登录(?:状态)?(?:已)?(?:过期|失效)/i.test(message)) {
    const error = new Error('登录已过期或失效，无法继续处理本次考勤。请在 Token 管理页更新 Cookie，或启用账号密码自动登录；已启用时请检查最近更新状态。');
    error.code = 'AUTH_EXPIRED';
    return error;
  }
  const safe = message.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[Token 已隐藏]');
  return new Error(`${status >= 400 ? `HTTP ${status}：` : ''}${safe.slice(0, 200)}`);
};

const requestJson = (method, path, token, body, extraHeaders = {}, timeoutMs = DEFAULTS.timeoutMs) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const url = new URL(path, API_BASE);
    const headers = {
      Authorization: `Bearer ${token}`,
      terminal: '0',
      'UNI-Request-Source': '4',
      Pragma: 'no-cache',
      'content-type': 'application/json',
      ...extraHeaders,
    };
    if (payload) headers['content-length'] = Buffer.byteLength(payload);

    const req = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          // 接口的业务报错（如「不在打卡时间」）通常在响应体里，丢了没法排障。
          let data;
          try { data = JSON.parse(text); } catch { data = { msg: text }; }
          reject(makeApiError(res.statusCode, data));
          return;
        }
        try {
          const data = JSON.parse(text);
          const error = makeApiError(res.statusCode, data);
          if (error.code === 'AUTH_EXPIRED') reject(error);
          else resolve(data);
        } catch {
          reject(new Error('接口返回了无法解析的数据'));
        }
      });
    });

    req.on('timeout', () => req.destroy(new Error(`请求超过 ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

const requestPublicJson = (urlString, timeoutMs = 12000) =>
  new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = https.get(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'qinglong-hik-daka/1.0',
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const snippet = text.trim().slice(0, 200);
          reject(new Error(`节假日数据 HTTP ${res.statusCode}${snippet ? `：${snippet}` : ''}`));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error('节假日数据无法解析'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('查询节假日数据超时')));
    req.on('error', reject);
  });

// 节假日数据缓存：raw.githubusercontent 和 jsdelivr 在大陆的可达性不稳定，
// 全部在线源失败时回退缓存，避免网络抖动直接变成漏打卡。缓存写入失败不影响打卡。
const HOLIDAY_CACHE_DIR = process.env.HIK_DAKA_CACHE_DIR || path.join(__dirname, '.holiday-cache');

const readHolidayCache = (year) => {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(HOLIDAY_CACHE_DIR, `${year}.json`), 'utf8'));
    if (Number(data?.year) === year && Array.isArray(data?.days)) return data;
  } catch {
    // 缓存不存在或损坏时按无缓存处理
  }
  return null;
};

const writeHolidayCache = (year, data) => {
  try {
    fs.mkdirSync(HOLIDAY_CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(HOLIDAY_CACHE_DIR, `${year}.json`), JSON.stringify(data));
  } catch (error) {
    log(`写入节假日缓存失败（不影响打卡）：${error.message}`);
  }
};

const fetchHolidayYear = async (year) => {
  const sources = [
    `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
    `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
  ];
  let lastError;
  for (const source of sources) {
    try {
      const data = await requestPublicJson(source);
      if (Number(data?.year) !== year || !Array.isArray(data?.days)) {
        throw new Error(`${year} 年节假日数据格式不正确`);
      }
      writeHolidayCache(year, data);
      return data;
    } catch (error) {
      lastError = error;
    }
  }
  // 节假日数据发布后不会变，用旧缓存判定今天比直接报错不打卡更安全。
  const cached = readHolidayCache(year);
  if (cached) {
    log(`节假日在线查询失败（${lastError?.message || '未知错误'}），使用本地缓存 ${year}.json`);
    return cached;
  }
  throw lastError || new Error(`无法获取 ${year} 年节假日数据`);
};

const holidayDatesToCheck = (date) => {
  const chinaNow = getChinaNow(date);
  const dayOfWeek = chinaNow.getUTCDay();
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  const chinaDay = Date.UTC(chinaNow.getUTCFullYear(), chinaNow.getUTCMonth(), chinaNow.getUTCDate());
  // 周六、周日按同一个周末处理；周五或周一放假也算与周末相连。
  const saturday = chinaDay - (dayOfWeek === 0 ? 1 : 0) * 86400000;
  const datesToCheck = isWeekend
    ? [-1, 0, 1, 2].map((offset) => new Date(saturday + offset * 86400000))
    : [new Date(chinaDay)];
  return { isWeekend, datesToCheck };
};

const classifyHolidayDate = (date, days) => {
  const { isWeekend, datesToCheck } = holidayDatesToCheck(date);
  const entries = new Map(days.map((item) => [item.date, item]));
  const offDay = datesToCheck
    .map((day) => entries.get(day.toISOString().slice(0, 10)))
    .find((entry) => entry?.isOffDay === true);
  // 日期散列让同一天上、下班及所有账号保持同一决定；长期约 50% 的普通周末会打卡。
  const weekendPunch = isWeekend && !offDay
    ? crypto.createHash('sha256').update(chinaDateKey(date)).digest().readUInt32BE(0) / 0x100000000 < 0.5
    : false;
  return { isOffDay: Boolean(offDay), isWeekend, weekendPunch, name: offDay?.name || '' };
};

// 按账号、日期和班次固定抽样：重跑同一任务不会把原定缺卡改成补卡。
// 上、下班各自独立抽样，因此允许同一天缺一个班次或两个班次都缺。
const isRandomMissingCard = (accountId, shift, date = new Date()) =>
  crypto.createHash('sha256').update(`${accountId}:${chinaDateKey(date)}:${shift}:missing-card-v1`).digest().readUInt32BE(0) / 0x100000000 < MISSING_CARD_RATE;

const getChinaHolidayStatus = async (date = new Date()) => {
  const { datesToCheck } = holidayDatesToCheck(date);
  const years = [...new Set(datesToCheck.map((day) => day.getUTCFullYear()))];
  const datasets = [];
  for (const dataYear of years) datasets.push(await fetchHolidayYear(dataYear));
  return classifyHolidayDate(date, datasets.flatMap((item) => item.days));
};

const addRandomOffset = (latitude, longitude, radiusMeters) => {
  // sqrt(random) makes points uniformly distributed inside a circle.
  const distance = Math.sqrt(Math.random()) * radiusMeters;
  const angle = Math.random() * Math.PI * 2;
  const northMeters = Math.cos(angle) * distance;
  const eastMeters = Math.sin(angle) * distance;
  const latitudeOffset = northMeters / 111000;
  const longitudeScale = Math.max(0.01, Math.abs(Math.cos((latitude * Math.PI) / 180)));
  const longitudeOffset = eastMeters / (111000 * longitudeScale);
  return {
    latitude: latitude + latitudeOffset,
    longitude: longitude + longitudeOffset,
  };
};

const collectDetails = (status) => [
  ...(status?.current?.details || []),
  ...(status?.others || []).flatMap((item) => item?.details || []),
];

const getDetailLabel = (item) => `${item?.desc || ''} ${item?.name || ''} ${item?.clockName || ''}`;

const matchShift = (label, shift) => {
  if (shift === 'morning') return label.includes('上班') || label.includes('签到');
  if (shift === 'evening') return label.includes('下班') || label.includes('签退');
  return true;
};

const isAlreadyCheckedIn = (status, shift) => collectDetails(status).some((item) => {
  const statusText = String(item?.statusDesc || '');
  const completed = statusText.includes('已打卡') || statusText.includes('正常');
  if (!completed) return false;
  return matchShift(getDetailLabel(item), shift);
});

// 请假等各种“假”都不需要打卡。海康用 statusDesc 文本表达考勤结论，具体文案随企业配置变化。
const LEAVE_KEYWORDS = ['请假', '休假', '调休', '年假', '事假', '病假', '婚假', '产假', '陪产假', '丧假', '公假'];

// 日期字段能按「年-月-日」解析且与今天不符的记录不是今天的；解析不了时保持原行为，避免误杀今日记录。
const isSameChinaDay = (value) => {
  const matched = String(value ?? '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (!matched) return true;
  const [year, month, day] = chinaDateKey().split('-');
  return (
    Number(matched[1]) === Number(year) &&
    Number(matched[2]) === Number(month) &&
    Number(matched[3]) === Number(day)
  );
};

const detailDate = (item) => item?.date || item?.day || item?.clockDate || item?.workDate;

// 请假只认今日记录：others 可能混入其它日期的记录，误判会导致漏打卡。
const getTodayDetails = (status) => {
  const currentDetails = status?.current?.details || [];
  if (currentDetails.length) return currentDetails;
  return (status?.others || [])
    .filter((item) => isSameChinaDay(detailDate(item)))
    .flatMap((item) => item?.details || [])
    .filter((item) => isSameChinaDay(detailDate(item)));
};

const isOnLeave = (status, shift) => getTodayDetails(status).some((item) => {
  if (!matchShift(getDetailLabel(item), shift)) return false;
  const statusText = String(item?.statusDesc || '');
  return LEAVE_KEYWORDS.some((keyword) => statusText.includes(keyword));
});

// 通知里的班次行，例如「上班 08:30 → 08:16 正常」「上班 08:30 → 请假」
const formatShiftLine = (item) => {
  const desc = item?.desc || item?.name || item?.clockName || '班次';
  const label = item?.standardTime ? `${desc} ${item.standardTime}` : desc;
  const statusText = String(item?.statusDesc || '').trim();
  const clockTime = String(item?.clockTime || '').trim();
  const clocked = item?.clocked && clockTime && clockTime !== '--';
  const actual = clocked ? clockTime : (statusText || '未打卡');
  const suffix = clocked && statusText && statusText !== actual ? ` ${statusText}` : '';
  return `${label} → ${actual}${suffix}`;
};

const getAccount = async (token, timeoutMs) => {
  const result = await requestJson('GET', '/api-saas/v1/account/detail', token, undefined, {}, timeoutMs);
  if (result?.code !== 0 || !result?.data) throw new Error(result?.msg || 'Token 校验失败');
  return result.data;
};

const getRule = async (token, timeoutMs) => {
  const result = await requestJson(
    'GET',
    '/api-attendance/mobile-clock/v1/individual-clock-rules',
    token,
    undefined,
    {},
    timeoutMs,
  );
  if (result?.code !== 0) throw new Error(result?.msg || '获取考勤规则失败');
  return String(result?.data?.shiftDetail || '');
};

const getTodayStatus = async (token, timeoutMs) => {
  const result = await requestJson(
    'GET',
    '/api-attendance/mobile-clock/v1/require-commuting',
    token,
    undefined,
    {},
    timeoutMs,
  );
  if (result?.code !== 0) throw new Error(result?.msg || '获取今日状态失败');
  return result?.data || {};
};

const checkIn = async (token, config) => {
  const point = addRandomOffset(config.latitude, config.longitude, config.randomRadius);
  const payload = {
    deviceSerial: '',
    longitude: point.longitude,
    latitude: point.latitude,
    clockSite: config.location,
    address: config.address,
    deviceName: '微信小程序',
    wifiName: config.wifiName,
    wifiMac: config.wifiMac,
  };
  const headers = {
    sign: getSign(payload),
    timestamp: Date.now().toString(),
    authPerm: 'PUNCHCLOCKFUN',
    appNo: '__UNI__89A1A02',
  };
  return requestJson(
    'POST',
    '/api-attendance/mobile-clock/v1/normal',
    token,
    payload,
    headers,
    config.timeoutMs,
  );
};

const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// HIK_DAKA_TOKEN_3 ↔ HIK_DAKA_PUSH_KEY_3。按编号配对，不依赖环境变量的排序。
const pushEnvNameFor = (tokenEnvName) => tokenEnvName.replace('HIK_DAKA_TOKEN', 'HIK_DAKA_PUSH_KEY');

const getConfiguredAccounts = (environment = process.env) => {
  const entries = Object.entries(environment)
    .filter(([name, value]) => /^HIK_DAKA_TOKEN(?:_\d+)?$/.test(name) && String(value || '').trim())
    .sort(([left], [right]) => {
      if (left === 'HIK_DAKA_TOKEN') return -1;
      if (right === 'HIK_DAKA_TOKEN') return 1;
      return left.localeCompare(right, 'zh-CN', { numeric: true });
    });

  const seen = new Set();
  return entries.flatMap(([envName, value]) => {
    const token = String(value).trim();
    if (seen.has(token)) return [];
    seen.add(token);
    const pushEnvName = pushEnvNameFor(envName);
    // 没配 SendKey 的账号只进管理员汇总，不推给本人。
    const pushKey = String(environment[pushEnvName] || '').trim();
    return [{ envName, token, pushEnvName, pushKey }];
  });
};

const accountDelaySeconds = (envName, shift, defaultMax, environment, random) => {
  const name = envName.replace('HIK_DAKA_TOKEN', `HIK_DAKA_DELAY_${shift.toUpperCase()}`);
  const value = String(environment[name] ?? '').trim();
  const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(value);
  const min = value ? Number(match?.[1]) : 0;
  const max = value ? Number(match?.[2] ?? match?.[1]) : Math.floor(defaultMax);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max || max > 7200) {
    throw new Error(`环境变量 ${name} 无效：请输入 0 到 7200 的整数秒数，或较小值-较大值`);
  }
  return min === max ? min : min + Math.floor(random() * (max - min + 1));
};

const STATUS_ICONS = {
  success: '✅',
  skipped: '⏭️',
  failed: '❌',
};

// Server酱直连推送。个人推送必须自带 SendKey，不能复用 sendNotify.js：
// 那里的 key 是模块加载时从 process.env.PUSH_KEY 拍下的快照，函数不接受 key 参数。
const SERVER_CHAN_TURBO_PATTERN = /^sctp(\d+)t/i;

const getServerChanUrl = (sendKey) => {
  const matched = String(sendKey).match(SERVER_CHAN_TURBO_PATTERN);
  return matched && matched[1]
    ? `https://${matched[1]}.push.ft07.com/send/${sendKey}.send`
    : `https://sctapi.ftqq.com/${sendKey}.send`;
};

// 日志里只出现前 6 位，避免完整 SendKey 落盘。
const maskKey = (sendKey) => (sendKey ? `${String(sendKey).slice(0, 6)}…` : '');

const requestForm = (urlString, fields, timeoutMs) => new Promise((resolve, reject) => {
  const payload = new URLSearchParams(fields).toString();
  const url = new URL(urlString);
  const req = https.request({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || 443,
    path: `${url.pathname}${url.search}`,
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': Buffer.byteLength(payload),
      'User-Agent': 'qinglong-hik-daka/1.0',
    },
    timeout: timeoutMs,
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const snippet = text.trim().slice(0, 200);
        reject(new Error(`Server酱 HTTP ${res.statusCode}${snippet ? `：${snippet}` : ''}`));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Server酱返回了无法解析的数据'));
      }
    });
  });

  req.on('timeout', () => req.destroy(new Error(`Server酱请求超过 ${timeoutMs}ms`)));
  req.on('error', reject);
  req.write(payload);
  req.end();
});

const pushToServerChan = async (sendKey, title, content, timeoutMs = 15000, maxAttempts = 2) => {
  // 微信里单个 \n 不换行，需要两个，与 sendNotify.js 的处理保持一致。
  // 旧版接口收 text，Turbo 版收 title，两个都带以兼容两代 SendKey。
  const desp = content.replace(/[\n\r]/g, '\n\n');
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const data = await requestForm(getServerChanUrl(sendKey), { title, text: title, desp }, timeoutMs);
      if (data?.errno === 0 || data?.code === 0) return { duplicate: false };
      // 1024：一分钟内发送了相同内容，说明前一条已经送达，不当成失败。
      if (data?.errno === 1024) return { duplicate: true };
      lastError = new Error(data?.errmsg || data?.message || JSON.stringify(data));
    } catch (error) {
      lastError = error;
    }
    if (attempt < maxAttempts) await sleep(1000);
  }
  throw lastError || new Error('Server酱推送失败');
};

// 优先显示考勤系统里的真实姓名，昵称放在括号里便于和环境变量备注对照。
const displayName = (result) => {
  const personName = String(result.personName || '').trim();
  const accountName = String(result.accountName || '').trim();
  if (personName && accountName && personName !== accountName) return `${personName}（${accountName}）`;
  return personName || accountName || '未知账号';
};

// 账号的班次明细，汇总通知和个人推送共用，保证两处排版一致。
const buildAccountLines = (result) => {
  const lines = [];
  if (result.rule) lines.push(`· 班次规则 ${result.rule}`);
  for (const item of (result.details || []).slice(0, 4)) {
    lines.push(`· ${formatShiftLine(item)}`);
  }
  if (result.attempts > 1) lines.push(`· 共尝试 ${result.attempts} 次`);
  return lines;
};

// 汇总标题保持固定，便于在青龙通知记录中识别。
const buildNotificationContent = (results, globalMessage = '') => {
  const lines = [];
  if (globalMessage) lines.push(globalMessage);

  for (const result of results) {
    const note = result.pushError ? `｜本人推送失败：${result.pushError}` : '';
    lines.push(`${STATUS_ICONS[result.status] || 'ℹ️'} ${displayName(result)}：${result.message}${note}`);
    lines.push(...buildAccountLines(result));
  }

  if (results.length) {
    const countOf = (status) => results.filter((item) => item.status === status).length;
    lines.push('', `成功 ${countOf('success')} 个，跳过 ${countOf('skipped')} 个，失败 ${countOf('failed')} 个`);
  }

  lines.push(`时间：${timestamp()}`);
  return lines.join('\n');
};

// 推送给本人的正文。跳过（请假/已打卡/休息）只发一行，不附带班次明细，减少打扰。
const buildPersonalContent = (result) => {
  const icon = STATUS_ICONS[result.status] || 'ℹ️';
  if (result.status === 'skipped') {
    return [`${icon} ${displayName(result)}：${result.shortMessage || result.message}`, '', `时间：${timestamp()}`].join('\n');
  }
  return [`${icon} ${displayName(result)}：${result.message}`, ...buildAccountLines(result), '', `时间：${timestamp()}`].join('\n');
};

const sendSummaryNotification = async (shift, results, globalMessage = '') => {
  const shiftName = shift === 'morning' ? '上班' : '下班';
  const title = `海康${shiftName}打卡结果`;
  const content = buildNotificationContent(results, globalMessage);
  let ownedClient;

  try {
    let qlApi = globalThis.QLAPI;
    if (typeof qlApi?.systemNotify !== 'function') {
      process.env.QL_DIR ||= '/ql';
      ownedClient = require(path.join(process.env.QL_DIR, 'shell/preload/client.js'));
      qlApi = ownedClient;
    }
    if (typeof qlApi.systemNotify !== 'function') throw new Error('青龙客户端不支持 systemNotify');
    const response = await qlApi.systemNotify({ title, content });
    if (Number(response?.code) !== 200) {
      throw new Error(response?.message || `青龙通知接口返回 ${response?.code ?? '空响应'}`);
    }
    log('所有账号的汇总通知已发送');
  } catch (error) {
    log(`汇总通知发送失败：${error.message}`);
  } finally {
    ownedClient?.close?.();
  }
};

// 推送给本人。返回错误信息（供管理员汇总标注），成功返回空串。
const sendPersonalNotification = async (account, shift, result, config) => {
  if (!account.pushKey) return '';
  const shiftName = shift === 'morning' ? '上班' : '下班';
  const label = displayName(result);
  try {
    const sent = await pushToServerChan(
      account.pushKey,
      `海康${shiftName}打卡结果`,
      buildPersonalContent(result),
      config.timeoutMs,
    );
    log(`[${label}] 已推送给本人（${account.pushEnvName}，密钥 ${maskKey(account.pushKey)}）${sent.duplicate ? '，内容重复已忽略' : ''}`);
    return '';
  } catch (error) {
    log(`[${label}] 推送给本人失败：${error.message}`);
    return error.message;
  }
};

const runAccount = async ({ envName, token }, config, args, shift) => {
  if (!TOKEN_PATTERN.test(token)) throw new Error(`${envName} 不是有效的 Token`);

  const account = await withRetry(
    () => getAccount(token, config.timeoutMs),
    `${envName} 账号校验`,
  );
  const accountName = String(account?.nickName || account?.name || account?.accountNo || envName);
  const accountLog = (message) => log(`[${accountName}] ${message}`);
  accountLog(`Token 有效（来源：${envName}）`);

  let rule, todayStatus;
  try {
    [rule, todayStatus] = await Promise.all([
      withRetry(() => getRule(token, config.timeoutMs), `[${accountName}] 获取考勤规则`),
      withRetry(() => getTodayStatus(token, config.timeoutMs), `[${accountName}] 获取今日状态`),
    ]);
  } catch (error) {
    Object.assign(error, { accountId: String(account.accountNo || ''), accountName });
    throw error;
  }

  const personName = String(todayStatus?.personName || '').trim();
  const context = { accountId: String(account.accountNo || ''), accountName, personName, rule, details: getTodayDetails(todayStatus) };

  if (!ALLOW_LEAVE_DAYS && isOnLeave(todayStatus, shift)) {
    const shiftName = shift === 'morning' ? '上班' : '下班';
    accountLog(`今日${shiftName}状态为请假，无需打卡，本次跳过`);
    return { ...context, status: 'skipped', message: '请假无需打卡，跳过', shortMessage: '今日请假，无需打卡' };
  }
  if (isAlreadyCheckedIn(todayStatus, shift)) {
    accountLog('今日对应班次已完成打卡，本次安全跳过');
    return { ...context, status: 'skipped', message: '已完成打卡，跳过', shortMessage: '今日已完成打卡' };
  }
  if (rule.includes('休息') && !config.allowRestDay) {
    accountLog('今日考勤规则为休息，本次安全跳过');
    return { ...context, status: 'skipped', message: '考勤规则为休息，跳过', shortMessage: '今日考勤规则为休息' };
  }
  if (args.checkOnly) {
    accountLog('检查模式完成：尚未打卡，但不会提交打卡请求');
    return { ...context, status: 'skipped', message: '检查通过，未提交打卡', shortMessage: '检查通过，未提交打卡' };
  }
  if (isRandomMissingCard(context.accountId || envName, shift)) {
    accountLog(`命中 ${MISSING_CARD_RATE * 100}% 随机缺卡，本次不提交打卡`);
    return { ...context, status: 'skipped', message: `随机缺卡（${MISSING_CARD_RATE * 100}%），本次不打卡`, shortMessage: `随机缺卡（${MISSING_CARD_RATE * 100}%）` };
  }

  // 打卡成功后重新读一次今日状态，通知里才会显示打卡后的结果，
  // 否则会出现「打卡成功」和「上班 → 未打卡」并列的矛盾信息。读取失败就退回打卡前的状态。
  const refreshAfterPunch = async () => {
    try {
      const latest = await getTodayStatus(token, config.timeoutMs);
      const details = getTodayDetails(latest);
      return details.length ? details : context.details;
    } catch (error) {
      accountLog(`打卡后刷新状态失败，通知沿用打卡前状态：${error.message}`);
      return context.details;
    }
  };

  let lastError = null;
  for (let attempt = 1; attempt <= config.retries; attempt += 1) {
    try {
      accountLog(`提交打卡（第 ${attempt}/${config.retries} 次）`);
      const result = await checkIn(token, config);
      if (result?.code === 0) {
        accountLog('打卡成功');
        return {
          ...context,
          details: await refreshAfterPunch(),
          status: 'success',
          message: '打卡成功',
          attempts: attempt,
        };
      }
      lastError = new Error(result?.msg || '接口返回打卡失败');
    } catch (error) {
      lastError = error;
    }

    if (lastError.code === 'AUTH_EXPIRED') {
      Object.assign(lastError, context, { attempts: attempt });
      throw lastError;
    }
    accountLog(`本次失败：${lastError.message}`);
    if (attempt < config.retries) {
      const delay = config.retryDelayMs * (2 ** (attempt - 1));
      accountLog(`${delay / 1000} 秒后重试`);
      await sleep(delay);
    }
  }

  // 重试耗尽后复核一次：请求可能已被服务端受理但响应丢失，复核发现已打卡就按成功收尾，
  // 避免把成功当成失败，也避免随后手动补卡造成重复提交。
  try {
    const latest = await getTodayStatus(token, config.timeoutMs);
    if (isAlreadyCheckedIn(latest, shift)) {
      accountLog('复核发现对应班次已完成打卡，按打卡成功处理');
      return {
        ...context,
        details: getTodayDetails(latest),
        status: 'success',
        message: '打卡成功',
        attempts: config.retries,
      };
    }
  } catch (error) {
    accountLog(`失败后复核失败：${error.message}`);
  }

  // 把账号和班次信息挂到错误上，失败时汇总通知里也能看到是谁、哪个班次、考勤状态如何。
  const failure = lastError || new Error('打卡失败');
  failure.accountId = context.accountId;
  failure.accountName = accountName;
  failure.personName = personName;
  failure.rule = rule;
  failure.details = context.details;
  failure.attempts = config.retries;
  throw failure;
};

const recoverExpiredAccount = async (account) => {
  try {
    const config = JSON.parse(fs.readFileSync('/ql/data/config/hik-auto-login-bridge.json', 'utf8'));
    const response = await fetch(config.url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
      body: JSON.stringify({ envName: account.envName, token: account.token }), signal: AbortSignal.timeout(150000),
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error();
    return data;
  } catch {
    return { recovered: false, notify: true, message: 'Cookie 已失效，自动登录恢复服务不可用，请检查 Token 管理服务' };
  }
};

const runWithRecovery = async (account, config, args, shift, operation = runAccount, recover = recoverExpiredAccount) => {
  try { return await operation(account, config, args, shift); }
  catch (initial) {
    if (initial.code !== 'AUTH_EXPIRED' || args.checkOnly) throw initial;
    const recovery = await recover(account);
    const metadata = { expiryEvent: true };
    if (!recovery.recovered) {
      initial.message = recovery.message;
      Object.assign(initial, metadata);
      throw initial;
    }
    account.token = recovery.token;
    try {
      const result = await operation(account, config, args, shift);
      return { ...result, ...metadata, message: `${recovery.message}；${result.message}` };
    } catch (error) {
      Object.assign(error, metadata);
      error.message = `${recovery.message}；后续处理失败：${error.message}`;
      throw error; // Never recover twice, even when the new login is immediately rejected.
    }
  }
};

const recordAccountResult = (result, shift, filename = '/ql/data/config/hik-attendance-history.jsonl') => {
  if (!result.accountId) return;
  const row = { at: new Date().toISOString(), shift, accountId: result.accountId, personName: result.personName || '', status: result.status,
    message: String(result.message || '').replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '[Token 已隐藏]'), details: result.details || [] };
  try { fs.appendFileSync(filename, JSON.stringify(row) + '\n', { mode: 0o600 }); }
  catch { log('无法保存本次考勤记录'); }
};

const runScheduledAccounts = (accounts, config, args, shift, {
  environment = process.env, wait = sleep, random = Math.random, run = runWithRecovery,
  notify = sendPersonalNotification, record = recordAccountResult,
} = {}) => Promise.all(accounts.map(async (account) => {
  let result;
  try {
    const delay = accountDelaySeconds(account.envName, shift, args.delaySeconds, environment, random);
    if (!args.checkOnly && delay > 0) {
      log(`[${account.envName}] 独立等待 ${delay} 秒后执行`);
      await wait(delay * 1000);
    }
    result = await run(account, config, args, shift);
  } catch (error) {
    const accountName = error.accountName || account.envName;
    result = {
      accountName,
      expiryEvent: error.expiryEvent,
      accountId: error.accountId,
      personName: error.personName,
      status: 'failed',
      message: error.message,
      rule: error.rule,
      details: error.details,
      attempts: error.attempts,
    };
    log(`[${accountName}] 处理失败：${error.message}`);
  }

  // 单个账号完成后即发个人通知，最终汇总保留原账号顺序。
  if (!args.checkOnly) {
    result.pushError = await notify(account, shift, result, config);
    record(result, shift);
  }
  return result;
}));

const main = async () => {
  const args = parseArgs();
  const accounts = getConfiguredAccounts();
  if (!accounts.length) throw new Error('请在青龙环境变量中设置 HIK_DAKA_TOKEN 或 HIK_DAKA_TOKEN_2 等账号 Token');

  if (!Number.isFinite(args.delaySeconds) || args.delaySeconds < 0 || args.delaySeconds > 7200) {
    throw new Error('--delay 必须是 0 到 7200 之间的秒数');
  }

  const currentHour = chinaHour();
  const shift = args.shift || (currentHour < 12 ? 'morning' : 'evening');
  if (!['morning', 'evening'].includes(shift)) throw new Error('--shift 只能是 morning 或 evening');

  const config = {
    location: process.env.HIK_DAKA_LOCATION || DEFAULTS.location,
    address: process.env.HIK_DAKA_ADDRESS || process.env.HIK_DAKA_LOCATION || DEFAULTS.address,
    longitude: readNumber('HIK_DAKA_LONGITUDE', DEFAULTS.longitude, { min: -180, max: 180 }),
    latitude: readNumber('HIK_DAKA_LATITUDE', DEFAULTS.latitude, { min: -90, max: 90 }),
    wifiName: process.env.HIK_DAKA_WIFI || DEFAULTS.wifiName,
    wifiMac: process.env.HIK_DAKA_WIFI_MAC || DEFAULTS.wifiMac,
    randomRadius: readNumber('HIK_DAKA_RANDOM_RADIUS', DEFAULTS.randomRadius, { min: 0, max: 1000 }),
    retries: readNumber('HIK_DAKA_RETRIES', DEFAULTS.retries, { min: 1, max: 5, integer: true }),
    retryDelayMs: readNumber('HIK_DAKA_RETRY_DELAY_MS', DEFAULTS.retryDelayMs, { min: 1000, max: 60000, integer: true }),
    timeoutMs: readNumber('HIK_DAKA_TIMEOUT_MS', DEFAULTS.timeoutMs, { min: 3000, max: 60000, integer: true }),
    allowRestDay: readBoolean('HIK_DAKA_ALLOW_REST', false),
  };

  log(`任务开始：${shift === 'morning' ? '上班' : '下班'}检查，共 ${accounts.length} 个账号`);
  const holiday = await getChinaHolidayStatus();
  if (holiday.isOffDay || (holiday.isWeekend && !holiday.weekendPunch)) {
    const reason = holiday.isOffDay
      ? `${holiday.isWeekend ? '与官方节假日相连的周末' : '官方节假日'}${holiday.name ? `（${holiday.name}）` : ''}`
      : '普通周末，今日未命中 50% 打卡日期';
    log(`今天是${reason}，本次安全跳过`);
    if (!args.checkOnly) {
      await sendSummaryNotification(
        shift,
        [],
        `⏭️ ${reason}，全部 ${accounts.length} 个账号跳过`,
      );
    }
    return;
  } else if (holiday.isWeekend) {
    log('今天是普通周末，命中 50% 打卡日期，继续检查考勤状态');
  } else {
    log('官方节假日检查通过');
  }

  const results = await runScheduledAccounts(accounts, config, args, shift);

  if (!args.checkOnly) await sendSummaryNotification(shift, results);

  const failureCount = results.filter((result) => result.status === 'failed').length;
  if (failureCount) {
    log(`${failureCount}/${accounts.length} 个账号处理失败`);
    process.exitCode = 1;
    return;
  }
  log(`全部 ${accounts.length} 个账号处理完成`);
};

if (require.main === module) {
  main().catch(async (error) => {
    console.error(`[${timestamp()}] 任务失败：${error.message}`);
    if (!process.argv.includes('--check')) {
      const shiftArg = process.argv.find((arg) => arg.startsWith('--shift='));
      const shift = shiftArg?.split('=', 2)[1] || (chinaHour() < 12 ? 'morning' : 'evening');
      await sendSummaryNotification(shift, [{
        accountName: '任务',
        status: 'failed',
        message: error.message,
      }]);
    }
    process.exitCode = 1;
  });
}

module.exports = {
  getTodayStatus,
  getTodayDetails,
  getRule,
  recordAccountResult,
  runWithRecovery,
  runScheduledAccounts,
  recoverExpiredAccount,
  makeApiError,
  withRetry,
  buildNotificationContent,
  buildPersonalContent,
  classifyHolidayDate,
  isRandomMissingCard,
  getAccount,
  getConfiguredAccounts,
  getChinaHolidayStatus,
  getServerChanUrl,
  isOnLeave,
  pushEnvNameFor,
  pushToServerChan,
  sendSummaryNotification,
};
