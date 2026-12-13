'use strict';

/* ============================================================
   Pink Room client runtime
   - Room setup, message rendering and playback
   - All network traffic uses same-origin API endpoints
   - Recent conversation context is kept in localStorage
   ============================================================ */

/* ---------------- 1. 元素与状态 ---------------- */

const setupPage = document.getElementById('setup-page');
const chatPage = document.getElementById('chat-page');
const nicknameInput = document.getElementById('nickname-input');
const enterBtn = document.getElementById('enter-btn');
const genderBtns = document.querySelectorAll('.identity-card');
const displayName = document.getElementById('display-name');
const messagesArea = document.getElementById('messages');
const chatInput = document.getElementById('chat-input');
const sendBtn = document.getElementById('send-btn');
const toastEl = document.getElementById('toast');
const installBtn = document.getElementById('install-btn');

const STORAGE_PREFIX = 'pink_room_history_';
const MAX_LOCAL_HISTORY = 20;
const MAX_API_HISTORY = 20;
const IDLE_DELAY_MS = 5000;
const INTERJECT_DELAY_MS = 1500;
const TEXT = {
  unnamed: '未命名',
  install: '电脑端 安装到桌面',
  typing: '对方正在输入...',
  transShow: '转文字',
  transHide: '收起',
};

function t(key) {
  return TEXT[key] || key;
}

function displayAiName(name) {
  return name || 'AI';
}

// 旧记录里 tts.voice 是 female / male，迁移时按角色名回到原来的神经音色。
const VOICE_PRESETS = {
  '御姐': { voice: 'zh-TW-HsiaoChenNeural', rate: '+33%', pitch: '+15Hz', volume: '+4%' },
  '甜妹': { voice: 'zh-CN-XiaoyiNeural', rate: '+13%', pitch: '+14Hz', volume: '+5%' },
  '暖男': { voice: 'zh-CN-YunxiNeural', rate: '+3%', pitch: '-4Hz', volume: '+5%' },
  '霸总': { voice: 'zh-TW-YunJheNeural', rate: '+17%', pitch: '-10Hz', volume: '+9%' },
};

let myGender = 'male';

const state = {
  gender: 'male',
  name: '',
  history: [],
  busy: false,
  token: 0,
  queue: [],
  queueRunning: false,
  idleTimer: null,
};

let typingEl = null;
let currentAudio = null;
let audioGeneration = 0;
let toastTimer = null;

/* ---------------- 2. 通用工具 ---------------- */

function scrollToBottom() {
  window.requestAnimationFrame(() => {
    messagesArea.scrollTop = messagesArea.scrollHeight;
  });
}

function showToast(text) {
  if (!toastEl) return;
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function historyKey() {
  return `${STORAGE_PREFIX}${state.gender}_${state.name}`;
}

/** 兼容旧版本地记录：保留文字与 AI 语音参数，不再展示旧录音。 */
function normalizeHistoryItem(item) {
  if (!item || typeof item !== 'object') return null;

  const text = String(item.text || '').trim();

  let role = item.role === 'ai' || item.role === 'user' ? item.role : null;
  if (!role && item.sender) role = item.sender === state.name ? 'user' : 'ai';
  if (!role) return null;

  if (!text) return null;

  const name = role === 'user' ? state.name : String(item.name || item.sender || 'AI');
  const normalized = { role, name, text };

  // 新的记录带神经音色参数，刷新后 AI 消息仍以语音气泡显示
  if (role === 'ai' && item.tts && typeof item.tts === 'object') {
    const preset = VOICE_PRESETS[name] || VOICE_PRESETS['御姐'];
    const voice = typeof item.tts.voice === 'string' && /Neural$/.test(item.tts.voice)
      ? item.tts.voice
      : preset.voice;
    const rate = /^[+-]?\d{1,3}%$/.test(String(item.tts.rate || ''))
      ? String(item.tts.rate)
      : preset.rate;
    const pitch = /^[+-]?\d{1,3}Hz$/.test(String(item.tts.pitch || ''))
      ? String(item.tts.pitch)
      : preset.pitch;
    const volume = /^[+-]?\d{1,3}%$/.test(String(item.tts.volume || ''))
      ? String(item.tts.volume)
      : preset.volume;

    normalized.tts = { voice, rate, pitch, volume };
  }

  return normalized;
}

function loadHistory() {
  try {
    // 兼容旧键名 history_{gender}_{name}，让同名同性别继续读到原来的记录
    const current = localStorage.getItem(historyKey());
    const legacy = localStorage.getItem(`history_${state.gender}_${state.name}`);
    const raw = JSON.parse(current || legacy || '[]');

    if (!Array.isArray(raw)) return [];

    return raw
      .map((item) => normalizeHistoryItem(item))
      .filter(Boolean)
      .slice(-MAX_LOCAL_HISTORY);
  } catch {
    return [];
  }
}

function saveHistory() {
  const key = historyKey();
  const items = state.history.slice(-MAX_LOCAL_HISTORY).map((item) => ({ ...item }));

  try {
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // 存储不可用时保留当前会话，不影响聊天
  }
}

function addHistory(role, name, text, extra) {
  const item = { role, name, text };

  if (role === 'ai' && extra && extra.rate) {
    item.tts = extra;
  }

  if (role === 'user' && extra && extra.audio) {
    item.audio = extra.audio;
    item.duration = extra.duration || 2;
  }

  state.history.push(item);
  state.history = state.history.slice(-MAX_LOCAL_HISTORY);
  saveHistory();
}

/* ---------------- 3. 网络请求 ---------------- */

async function requestJson(path, { method = 'GET', headers = {}, body, timeout = 30000 } = {}) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeout);

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body,
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (err) {
    const error = new Error(err && err.name === 'AbortError'
      ? '请求超时，请检查网络后重试。'
      : '网络连接失败，请稍后重试。');
    error.code = err && err.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
    throw error;
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data || data.ok === false) {
    const error = new Error(data && data.error && data.error.message
      ? data.error.message
      : `请求失败（HTTP ${response.status}）`);

    error.code = data && data.error && data.error.code
      ? data.error.code
      : 'REQUEST_FAILED';
    error.status = response.status;
    throw error;
  }
  return data;
}

/** 聊天室的错误提示：限流/空回复用轻提示，配置错误才显示系统消息。 */
function showChatError(err) {
  if (err && (err.code === 'UPSTREAM_BUSY' || err.code === 'EMPTY_REPLY')) {
    showToast('她刚才走神了，再叫她一次吧。');
    return;
  }

  appendSystemMessage(err && err.message ? err.message : '网络开小差了，再试一次吧。');
}

function requestReply(options = {}) {
  const payload = {
    mode: options.mode || 'chat',
    source: options.source || 'text',
    gender: state.gender,
    username: state.name,
    hour: new Date().getHours(),
    text: options.text || '',
    previous: options.previous || '',
    previousSpeaker: options.previousSpeaker || '',
    history: state.history.slice(-MAX_API_HISTORY).map((item) => ({
      role: item.role,
      name: item.name,
      text: item.text,
    })),
  };

  return requestJson('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    timeout: 45000,
  });
}

/* ---------------- 4. 语音播放（/api/tts） ---------------- */

function pauseLocalAudio() {
  if (!currentAudio) return;
  try {
    currentAudio.pause();
    currentAudio.currentTime = 0;
  } catch {
    // ignore
  }
}

function stopAudio() {
  pauseLocalAudio();
  currentAudio = null;
  // 切换气泡或停止播放时，统一清掉所有残留动画，避免波形一直流动。
  document.querySelectorAll('.voice-bubble.playing').forEach((element) => {
    element.classList.remove('playing');
  });
}

let silentAudioUrl = '';

/** 生成一段极短的静音片段，用于解锁移动端音频播放。 */
function encodeSilentWav() {
  const samples = 800;
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);

  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeText(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, samples * 2, true);

  return new Blob([buffer], { type: 'audio/wav' });
}

function getSilentAudioUrl() {
  if (!silentAudioUrl) silentAudioUrl = URL.createObjectURL(encodeSilentWav());
  return silentAudioUrl;
}

function playAudioBlob(blob, bubble, dot, audio) {
  const generation = ++audioGeneration;
  stopAudio();

  const url = URL.createObjectURL(blob);
  const player = audio || new Audio();
  currentAudio = player;

  let finished = false;
  let onTimeUpdate = null;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (generation === audioGeneration) {
      bubble.classList.remove('playing');
      currentAudio = null;
    }
    if (onTimeUpdate) player.removeEventListener('timeupdate', onTimeUpdate);
    URL.revokeObjectURL(url);
  };

  bubble.classList.add('playing');
  if (dot) dot.classList.remove('active');

  onTimeUpdate = () => {
    const duration = player.duration;
    if (Number.isFinite(duration) && duration > 0 && player.currentTime >= duration - 0.08) {
      finish();
    }
  };

  player.addEventListener('ended', finish, { once: true });
  player.addEventListener('timeupdate', onTimeUpdate);
  player.addEventListener('error', () => {
    finish();
    showToast('语音播放失败，先看文字吧。');
  }, { once: true });

  try {
    player.pause();
    player.volume = 1;
    player.src = url;
    player.load();
    player.play().catch(() => {
      finish();
      showToast('点击后仍未能播放，请检查浏览器是否静音。');
    });
  } catch {
    finish();
    showToast('语音播放失败，先看文字吧。');
  }
}

async function requestAudio(payload) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 30000);

  let response;
  try {
    response = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (err) {
    const error = new Error(err && err.name === 'AbortError'
      ? '语音生成超时，请再点一次。'
      : '网络连接失败，请稍后重试。');
    error.code = err && err.name === 'AbortError' ? 'TTS_TIMEOUT' : 'NETWORK_ERROR';
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    const error = new Error(data && data.error && data.error.message
      ? data.error.message
      : `语音生成失败（HTTP ${response.status}）`);
    error.code = data && data.error && data.error.code
      ? data.error.code
      : 'TTS_FAILED';
    error.status = response.status;
    throw error;
  }

  const type = response.headers.get('content-type') || '';
  if (!type.startsWith('audio/')) {
    throw new Error('语音服务没有返回音频。');
  }

  return response.blob();
}

async function playAiVoice({ text, tts, bubble, dot }) {
  if (!text) return;

  // 先停掉上一条，避免旧气泡的播放状态和动画残留。
  stopAudio();

  const generation = ++audioGeneration;
  bubble.classList.add('playing');
  if (dot) dot.classList.remove('active');

  // 在点击的同一个任务里播放静音片段，解锁 iOS/Android 的音频播放权限。
  const player = new Audio(getSilentAudioUrl());
  player.volume = 0;
  currentAudio = player;
  player.play().catch(() => {});

  try {
    const blob = await requestAudio({
      text,
      voice: tts && tts.voice,
      rate: tts && tts.rate,
      pitch: tts && tts.pitch,
      volume: tts && tts.volume,
    });

    if (generation !== audioGeneration) {
      player.pause();
      return;
    }

    playAudioBlob(blob, bubble, dot, player);
  } catch (err) {
    if (generation !== audioGeneration) return;

    player.pause();
    bubble.classList.remove('playing');
    console.error(`AI 报错：TTS/${err && err.message}`);

    if (err && err.code === 'TTS_NOT_CONFIGURED') {
      showToast('语音服务还没配置，先点「转文字」看内容吧。');
    } else {
      showToast('语音暂时不可用，先点「转文字」看内容吧。');
    }
  }
}

/* ---------------- 5. 消息渲染 ---------------- */

function showTyping(show) {
  if (show) {
    if (!typingEl) {
      typingEl = document.createElement('div');
      typingEl.className = 'typing';
      typingEl.textContent = t('typing');
      messagesArea.appendChild(typingEl);
      scrollToBottom();
    }
  } else if (typingEl) {
    typingEl.remove();
    typingEl = null;
  }
}

function appendTextMessage(text, role, senderName) {
  const msgDiv = document.createElement('div');
  msgDiv.className = `msg ${role}`;

  const nameDiv = document.createElement('div');
  nameDiv.className = 'sender-name';
  if (role === 'user') {
    nameDiv.textContent = senderName || state.name;
  } else {
    nameDiv.dataset.aiName = senderName || 'AI';
    nameDiv.textContent = displayAiName(senderName || 'AI');
  }

  const bubble = document.createElement('div');
  bubble.className = 'text-bubble';
  bubble.textContent = text;

  msgDiv.append(nameDiv, bubble);
  messagesArea.appendChild(msgDiv);
  scrollToBottom();
}

function appendSystemMessage(text) {
  const msgDiv = document.createElement('div');
  msgDiv.className = 'msg system';

  const note = document.createElement('div');
  note.className = 'system-note';
  note.textContent = text;

  msgDiv.appendChild(note);
  messagesArea.appendChild(msgDiv);
  scrollToBottom();
}

function appendAiVoiceBubble(sender, text, tts, unread = true, audioUrl = '') {
  const duration = Math.max(2, Math.round(text.length / 3));
  const msgDiv = document.createElement('div');
  msgDiv.className = 'msg ai';

  const nameDiv = document.createElement('div');
  nameDiv.className = 'sender-name';
  nameDiv.dataset.aiName = sender;
  nameDiv.textContent = displayAiName(sender);

  const rowDiv = document.createElement('div');
  rowDiv.className = 'bubble-row';

  const bubble = document.createElement('div');
  bubble.className = 'voice-bubble';
  bubble.tabIndex = 0;
  bubble.setAttribute('role', 'button');
  bubble.setAttribute('aria-label', `播放 ${displayAiName(sender)} 的语音`);

  const wave = document.createElement('div');
  wave.className = 'wave';
  wave.innerHTML = '<span></span><span></span><span></span>';

  const durationEl = document.createElement('span');
  durationEl.textContent = `${duration}"`;

  const dot = document.createElement('div');
  dot.className = unread ? 'red-dot active' : 'red-dot';

  bubble.append(wave, durationEl, dot);

  const play = () => {
    dot.classList.remove('active');

    if (audioUrl) {
      const generation = ++audioGeneration;
      stopAudio();
      bubble.classList.add('playing');
      const audio = new Audio(audioUrl);
      currentAudio = audio;
      const finish = () => {
        if (generation === audioGeneration) {
          bubble.classList.remove('playing');
          currentAudio = null;
        }
      };
      audio.addEventListener('ended', finish, { once: true });
      audio.addEventListener('error', finish, { once: true });
      audio.play().catch(() => {
        finish();
        showToast('语音播放失败。');
      });
      return;
    }

    playAiVoice({ text, tts, bubble, dot });
  };

  bubble.addEventListener('click', play);
  bubble.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      play();
    }
  });

  rowDiv.appendChild(bubble);

  // 字幕默认收起，点「转文字」再展开
  const transBtn = document.createElement('div');
  transBtn.className = 'trans-btn';
  transBtn.textContent = t('transShow');

  const transText = document.createElement('div');
  transText.className = 'trans-text';
  transText.textContent = text;

  transBtn.addEventListener('click', () => {
    const shown = transText.classList.toggle('show');
    transBtn.dataset.expanded = shown ? '1' : '0';
    transBtn.textContent = shown ? t('transHide') : t('transShow');
  });

  rowDiv.appendChild(transBtn);
  msgDiv.append(nameDiv, rowDiv, transText);
  messagesArea.appendChild(msgDiv);
  scrollToBottom();
}

function renderHistory() {
  state.history.forEach((item) => {
    if (item.role === 'ai' && item.audio) {
      appendAiVoiceBubble(item.name, item.text, item.tts, false, item.audio);
      return;
    }

    if (item.role === 'ai' && item.tts) {
      appendAiVoiceBubble(item.name, item.text, item.tts, false);
      return;
    }

    appendTextMessage(item.text, item.role === 'user' ? 'user' : 'ai', item.role === 'user' ? item.name : (item.name || 'AI'));
  });
  saveHistory();
}

/* ---------------- 6. 聊天主流程 ---------------- */

function setBusy(busy) {
  state.busy = busy;
}

function deliverReply(reply) {
  if (!reply || !reply.text) return;
  appendAiVoiceBubble(reply.sender, reply.text, reply.tts);
  addHistory('ai', reply.sender, reply.text, reply.tts);
}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function enqueueTurn(text, source = 'text') {
  state.queue.push({ text, source });
  runQueue();
}

async function runQueue() {
  if (state.queueRunning) return;

  state.queueRunning = true;

  try {
    while (state.queue.length) {
      const turn = state.queue.shift();
      await runChatTurn(turn);
    }
  } finally {
    state.queueRunning = false;

    if (state.queue.length) {
      runQueue();
    } else if (state.name) {
      resetIdleTimer();
    }
  }
}

async function runChatTurn(turn) {
  const { text, source } = turn;
  addHistory('user', state.name, text);

  const token = ++state.token;
  setBusy(true);
  showTyping(true);

  try {
    const data = await requestReply({ mode: 'chat', text, source });
    if (token !== state.token) return;

    showTyping(false);
    deliverReply(data.reply);

    // Let the second character reply after a short pause, then process the next turn.
    await wait(INTERJECT_DELAY_MS);
    if (token !== state.token) return;

    try {
      const interject = await requestReply({
        mode: 'interject',
        text,
        previous: data.reply.text,
        previousSpeaker: data.reply.sender,
      });

      if (token === state.token) deliverReply(interject.reply);
    } catch {
      // 插话失败不打扰用户，主回复已经完整展示
    }
  } catch (err) {
    if (token === state.token) {
      showTyping(false);
      showChatError(err);
    }
  } finally {
    if (token === state.token) setBusy(false);
  }
}

function sendTextMessage() {
  const text = chatInput.value.trim();
  if (!text) return;

  appendTextMessage(text, 'user', state.name);

  chatInput.value = '';
  sendBtn.style.display = 'none';

  enqueueTurn(text, 'text');
}
/* ---------------- 7. 冷场时角色主动开口 ---------------- */

function resetIdleTimer() {
  clearTimeout(state.idleTimer);
  state.idleTimer = null;

  if (!state.name) return;

  state.idleTimer = window.setTimeout(runIdle, IDLE_DELAY_MS);
}

async function runIdle() {
  if (!state.name || state.busy || state.queueRunning || state.queue.length) return;

  // 页面不可见时不发起模型请求，等回到前台再继续
  if (document.visibilityState !== 'visible') return;

  state.queueRunning = true;
  const token = ++state.token;
  setBusy(true);
  showTyping(true);

  try {
    const data = await requestReply({ mode: 'idle' });
    if (token !== state.token) return;

    showTyping(false);
    deliverReply(data.reply);
  } catch (err) {
    if (token === state.token) {
      showTyping(false);
      console.error(`AI 报错：永动/${err && err.message}`);
    }
  } finally {
    if (token === state.token) {
      setBusy(false);
      state.queueRunning = false;

      if (state.queue.length) {
        runQueue();
      } else {
        resetIdleTimer();
      }
    }
  }
}

/* ---------------- 8. 进房问候 ---------------- */

async function sendGreeting() {
  state.queueRunning = true;
  const token = ++state.token;
  setBusy(true);
  showTyping(true);

  try {
    const data = await requestReply({ mode: 'greeting' });
    if (token !== state.token) return;

    showTyping(false);
    deliverReply(data.reply);
  } catch (err) {
    if (token === state.token) {
      showTyping(false);
      showChatError(err);
    }
  } finally {
    if (token === state.token) {
      setBusy(false);
      state.queueRunning = false;

      if (state.queue.length) {
        runQueue();
      } else {
        resetIdleTimer();
      }
    }
  }
}

/* ---------------- 10. 入场与事件绑定 ---------------- */

function enterRoom() {
  const name = nicknameInput.value.trim();
  if (!name) return;

  state.gender = myGender;
  state.name = name;
  state.queue = [];
  state.queueRunning = false;

  setupPage.classList.remove('active');
  chatPage.classList.add('active');
  displayName.textContent = name;
  messagesArea.innerHTML = '';

  state.history = loadHistory();
  renderHistory();
  scrollToBottom();

  sendGreeting();
}

nicknameInput.addEventListener('input', () => {
  enterBtn.disabled = nicknameInput.value.trim().length === 0;
});

genderBtns.forEach((button) => {
  button.addEventListener('click', () => {
    genderBtns.forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    myGender = button.dataset.gender === 'female' ? 'female' : 'male';
  });
});

enterBtn.addEventListener('click', enterRoom);

sendBtn.addEventListener('click', sendTextMessage);

chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    sendTextMessage();
  }
});

chatInput.addEventListener('input', () => {
  sendBtn.style.display = chatInput.value.trim() ? 'block' : 'none';
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    return;
  }

  if (state.name && !state.busy) resetIdleTimer();
});

window.addEventListener('pagehide', () => {
  stopAudio();
});

/* ---------------- 11. 安装到桌面与离线缓存 ---------------- */

let deferredInstallPrompt = null;

const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  || window.matchMedia('(hover: none) and (pointer: coarse)').matches
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches
  || window.navigator.standalone === true;

function hideInstallButton() {
  if (installBtn) installBtn.hidden = true;
}

function showInstallButton() {
  // 明确禁止手机端安装入口：手机只用于聊天，不提供 PWA 安装。
  if (!installBtn || isMobile || isStandalone) {
    hideInstallButton();
    return;
  }

  installBtn.hidden = false;
  installBtn.textContent = t('install');
}

function installHint() {
  showToast('请用 Chrome / Edge 打开本页，再从地址栏安装。');
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();

  if (isMobile) {
    hideInstallButton();
    return;
  }

  deferredInstallPrompt = event;
  showInstallButton();
});

installBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) {
    installHint();
    return;
  }

  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;

  deferredInstallPrompt = null;
  installBtn.hidden = true;
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  installBtn.hidden = true;
});

// 手机端无论浏览器是否触发安装事件，都不显示入口。
if (isMobile || isStandalone) {
  hideInstallButton();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch((err) => {
    console.warn('Service Worker 注册失败：', err);
  });
}
