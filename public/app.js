'use strict';

/* ============================================================
   Pink Room client
   - Text-only input
   - AI voice playback with subtitles
   - Local room history
   ============================================================ */

const setupPage = document.getElementById('setup-page');
const chatPage = document.getElementById('chat-page');
const nicknameInput = document.getElementById('nickname-input');
const enterBtn = document.getElementById('enter-btn');
const genderBtns = document.querySelectorAll('.gender-btn');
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

/* ============================================================
   Utilities
   ============================================================ */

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

/* ============================================================
   History
   ============================================================ */

function normalizeHistoryItem(item) {
  if (!item || typeof item !== 'object') return null;

  const text = String(item.text || '').trim();
  let role = item.role === 'ai' || item.role === 'user' ? item.role : null;
  if (!role && item.sender) role = item.sender === state.name ? 'user' : 'ai';
  if (!role || !text) return null;

  const name = role === 'user' ? state.name : String(item.name || item.sender || 'AI');
  const normalized = { role, name, text };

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
  try {
    localStorage.setItem(historyKey(), JSON.stringify(state.history.slice(-MAX_LOCAL_HISTORY)));
  } catch {
    // Local storage can be unavailable in private mode; chat still works.
  }
}

function addHistory(role, name, text, extra) {
  const item = { role, name, text };

  if (role === 'ai' && extra && extra.rate) {
    item.tts = extra;
  }

  state.history.push(item);
  state.history = state.history.slice(-MAX_LOCAL_HISTORY);
  saveHistory();
}

/* ============================================================
   API requests
   ============================================================ */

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

function showChatError(err) {
  const code = err && err.code;

  if (code === 'EMPTY_TEXT') {
    showToast('先写一句，再发送吧。');
    return;
  }

  if (code === 'TIMEOUT' || code === 'NETWORK_ERROR' || code === 'REQUEST_FAILED') {
    showToast('网络有点慢，再发一次吧。');
    return;
  }

  showToast('她刚才走神了，再叫她一次吧。');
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

/* ============================================================
   Voice playback
   ============================================================ */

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
  document.querySelectorAll('.voice-bubble.playing').forEach((element) => {
    element.classList.remove('playing');
  });
}

let silentAudioUrl = '';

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
    error.code = data && data.error && data.error.code ? data.error.code : 'TTS_FAILED';
    throw error;
  }

  const type = response.headers.get('content-type') || '';
  if (!type.startsWith('audio/')) {
    throw new Error('语音服务没有返回音频。');
  }

  return response.blob();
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

async function playAiVoice({ text, tts, bubble, dot }) {
  if (!text) return;

  stopAudio();
  const generation = ++audioGeneration;
  bubble.classList.add('playing');
  if (dot) dot.classList.remove('active');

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
    console.error(`语音播放失败：${err && err.message}`);
    showToast('语音暂时不可用，先点「转文字」看内容吧。');
  }
}

/* ============================================================
   Message rendering
   ============================================================ */

function showTyping(show) {
  if (show) {
    if (!typingEl) {
      typingEl = document.createElement('div');
      typingEl.className = 'typing';
      typingEl.textContent = '对方正在输入...';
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
  nameDiv.textContent = role === 'user' ? (senderName || state.name) : (senderName || 'AI');

  const bubble = document.createElement('div');
  bubble.className = 'text-bubble';
  bubble.textContent = text;

  msgDiv.append(nameDiv, bubble);
  messagesArea.appendChild(msgDiv);
  scrollToBottom();
}

function appendAiVoiceBubble(sender, text, tts, unread = true) {
  const duration = Math.max(2, Math.round(text.length / 3));
  const msgDiv = document.createElement('div');
  msgDiv.className = 'msg ai';

  const nameDiv = document.createElement('div');
  nameDiv.className = 'sender-name';
  nameDiv.textContent = sender;

  const rowDiv = document.createElement('div');
  rowDiv.className = 'bubble-row';

  const bubble = document.createElement('div');
  bubble.className = 'voice-bubble';
  bubble.tabIndex = 0;
  bubble.setAttribute('role', 'button');
  bubble.setAttribute('aria-label', `播放 ${sender} 的语音`);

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

  const transBtn = document.createElement('div');
  transBtn.className = 'trans-btn';
  transBtn.textContent = '转文字';

  const transText = document.createElement('div');
  transText.className = 'trans-text';
  transText.textContent = text;

  transBtn.addEventListener('click', () => {
    const shown = transText.classList.toggle('show');
    transBtn.dataset.expanded = shown ? '1' : '0';
    transBtn.textContent = shown ? '收起' : '转文字';
  });

  rowDiv.appendChild(transBtn);
  msgDiv.append(nameDiv, rowDiv, transText);
  messagesArea.appendChild(msgDiv);
  scrollToBottom();
}

function renderHistory() {
  state.history.forEach((item) => {
    if (item.role === 'ai' && item.tts) {
      appendAiVoiceBubble(item.name, item.text, item.tts, false);
      return;
    }

    appendTextMessage(item.text, item.role === 'user' ? 'user' : 'ai', item.role === 'user' ? item.name : item.name);
  });
}

/* ============================================================
   Chat flow
   ============================================================ */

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

    if (!data.reply || !data.reply.text) {
      throw Object.assign(new Error('EMPTY_REPLY'), { code: 'EMPTY_REPLY' });
    }

    showTyping(false);
    deliverReply(data.reply);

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
      // The main reply is already visible; skip the follow-up line.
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

/* ============================================================
   Idle and greeting
   ============================================================ */

function resetIdleTimer() {
  clearTimeout(state.idleTimer);
  state.idleTimer = null;
  if (!state.name) return;
  state.idleTimer = window.setTimeout(runIdle, IDLE_DELAY_MS);
}

async function runIdle() {
  if (!state.name || state.busy || state.queueRunning || state.queue.length) return;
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

/* ============================================================
   Entry and events
   ============================================================ */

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

nicknameInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    if (!enterBtn.disabled) enterRoom();
  }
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

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    if (chatPage.classList.contains('active')) scrollToBottom();
  });
}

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

/* ============================================================
   Install prompt
   ============================================================ */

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
  if (!installBtn || isMobile || isStandalone) {
    hideInstallButton();
    return;
  }

  installBtn.hidden = false;
  installBtn.textContent = '电脑端 安装到桌面';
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

if (isMobile || isStandalone) {
  hideInstallButton();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch((err) => {
    console.warn('Service Worker 注册失败：', err);
  });
}