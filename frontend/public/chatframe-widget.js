(function () {
  'use strict';

  var config = window.ChatFrameConfig || {};
  var widgetKey = config.widgetKey;
  if (!widgetKey) {
    console.error('ChatFrame: widgetKey is required');
    return;
  }

  var isOpen = false;
  var isExpanded = false;
  var activeTab = 'chat'; // chat | conversations | help
  var widgetConfig = null;
  var currentTicketId = null;
  var messagePollingInterval = null;
  var lastMessageCount = 0;
  var pollFailCount = 0;
  var MAX_POLL_FAILS = 5;

  var scriptEl =
    document.getElementById('chatframe-sdk') ||
    Array.from(document.querySelectorAll('script[src]')).find(function (s) {
      return s.src.indexOf('chatframe-widget') !== -1 || s.src.indexOf('widget.js') !== -1;
    });

  var API_BASE = scriptEl
    ? scriptEl.src.replace(/\/widget\/.*$/, '')
    : 'http://localhost:5000/api';
  var SOCKET_ORIGIN = API_BASE.replace(/\/api\/?$/, '');

  // ── Predefined Q&A Prompts (Question-Answer only, no task execution) ──
  var PREDEFINED_QUESTIONS = [
    {
      title: 'What pricing plans do you offer?',
      subtitle: 'Compare Starter, Pro, and Enterprise plans',
      query: 'What pricing plans do you offer and how much do they cost?'
    },
    {
      title: 'How does ChatFrame work?',
      subtitle: 'Learn about setup, AI training, and widget embedding',
      query: 'How does ChatFrame work and how long does setup take?'
    },
    {
      title: 'Can I customize the chatbot?',
      subtitle: 'Explore prompts, brand colors, and appearance options',
      query: 'Can I customize the chatbot appearance and system prompt?'
    }
  ];

  // ── Voice State ───────────────────────────────────────────────
  var voiceState = 'idle';
  var voiceStarting = false;
  var voiceLanguage = 'auto';
  var voiceSocket = null;
  var captureCtx = null;
  var playbackCtx = null;
  var micStream = null;
  var sourceNode = null;
  var workletNode = null;
  var activeAudioSources = new Set();
  var nextPlayTime = 0;
  var activeTranscriptEls = { customer: null, ai: null };
  var voiceThinkingEl = null;

  function clearVoiceThinking() {
    if (voiceThinkingEl && voiceThinkingEl.parentNode && voiceThinkingEl.parentNode.parentNode) {
      voiceThinkingEl.parentNode.parentNode.removeChild(voiceThinkingEl.parentNode);
    }
    voiceThinkingEl = null;
  }

  var MIC_ICON_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>' +
      '<path d="M19 10v2a7 7 0 0 1-14 0v-2"/>' +
      '<line x1="12" y1="19" x2="12" y2="23"/>' +
      '<line x1="8" y1="23" x2="16" y2="23"/>' +
    '</svg>';

  var STOP_ICON_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="none">' +
      '<rect x="6" y="6" width="12" height="12" rx="2"/>' +
    '</svg>';

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  var ACTIVE_TICKET_TTL_MS = 60 * 60 * 1000; // 1 hour

  function getActiveTicket() {
    try {
      var raw = localStorage.getItem('cf_active_ticket_' + widgetKey);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.ticketId || !parsed.lastActiveAt) return null;
      if (Date.now() - parsed.lastActiveAt > ACTIVE_TICKET_TTL_MS) {
        localStorage.removeItem('cf_active_ticket_' + widgetKey);
        return null;
      }
      return parsed.ticketId;
    } catch (e) {
      return null;
    }
  }

  function touchActiveTicket(ticketId) {
    if (!ticketId) return;
    try {
      localStorage.setItem(
        'cf_active_ticket_' + widgetKey,
        JSON.stringify({ ticketId: ticketId, lastActiveAt: Date.now() })
      );
    } catch (e) {}
  }

  function clearActiveTicket() {
    try {
      localStorage.removeItem('cf_active_ticket_' + widgetKey);
    } catch (e) {}
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    var diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 60) return 'just now';
    var mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + 'm ago';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    var days = Math.floor(hrs / 24);
    if (days < 7) return days + 'd ago';
    var weeks = Math.floor(days / 7);
    return weeks + (weeks === 1 ? ' week ago' : ' weeks ago');
  }

  function renderPredefinedCard() {
    var rows = PREDEFINED_QUESTIONS.map(function (q, idx) {
      return (
        '<button type="button" class="cf-preset-row" data-preset-idx="' + idx + '">' +
          '<div class="cf-preset-text">' +
            '<div class="cf-preset-title">' + escapeHtml(q.title) + '</div>' +
            '<div class="cf-preset-sub">' + escapeHtml(q.subtitle) + '</div>' +
          '</div>' +
          '<span class="cf-preset-arrow" aria-hidden="true">&#8594;</span>' +
        '</button>'
      );
    }).join('');

    return (
      '<div id="cf-welcome-view" class="cf-welcome-view">' +
        '<h2 class="cf-welcome-heading">How can we help?</h2>' +
        '<p class="cf-welcome-sub">Ask a question about our product, pricing, or support.</p>' +
        '<div class="cf-preset-card">' + rows + '</div>' +
      '</div>'
    );
  }

  function createWidget() {
    var widget = document.createElement('div');
    widget.id = 'chatframe-widget';
    widget.innerHTML =
      '<div id="chatframe-button" class="cf-button" aria-label="Open Support Chat">' +
        '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
          '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>' +
        '</svg>' +
      '</div>' +
      '<div id="chatframe-window" class="cf-window cf-hidden">' +
        '<div class="cf-header">' +
          '<div class="cf-brand">' +
            '<div class="cf-brand-icon">' +
              '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">' +
                '<path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l4.9-1.4A10 10 0 1 0 12 2zm1 11h-2v2h-2v-2H7v-2h2V9h2v2h2v2z"/>' +
              '</svg>' +
            '</div>' +
            '<span class="cf-title">ChatFrame</span>' +
          '</div>' +
          '<div class="cf-header-actions">' +
            '<button id="cf-expand" class="cf-icon-btn" type="button" title="Expand" aria-label="Expand">' +
              '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>' +
            '</button>' +
            '<button id="chatframe-close" class="cf-icon-btn" type="button" title="Minimize" aria-label="Minimize">' +
              '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/></svg>' +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="cf-tabs">' +
          '<button type="button" class="cf-tab cf-tab--active" data-tab="chat">Chat</button>' +
          '<button type="button" class="cf-tab" data-tab="conversations">Conversations</button>' +
          '<button type="button" class="cf-tab" data-tab="help">Help</button>' +
        '</div>' +
        '<div id="cf-panel-chat" class="cf-panel">' +
          '<div class="cf-messages" id="chatframe-messages">' +
            renderPredefinedCard() +
          '</div>' +
          '<div class="cf-composer-wrap">' +
            '<div class="cf-composer">' +
              '<textarea id="chatframe-input" rows="2" placeholder="Ask a question..."></textarea>' +
              '<div class="cf-composer-footer">' +
                '<span class="cf-disclaimer">AI assistant &middot; Review important details</span>' +
                '<div class="cf-composer-btns">' +
                  '<button id="chatframe-voice-btn" class="cf-voice-btn" type="button" title="Start Voice Chat" aria-label="Start Voice Chat">' + MIC_ICON_SVG + '</button>' +
                  '<button id="chatframe-send" class="cf-send" type="button" title="Send" aria-label="Send">' +
                    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>' +
                  '</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div id="cf-panel-conversations" class="cf-panel cf-panel--hidden">' +
          '<div id="cf-conversations-list" class="cf-subpanel-scroll"></div>' +
        '</div>' +
        '<div id="cf-panel-help" class="cf-panel cf-panel--hidden">' +
          '<div id="cf-help-list" class="cf-subpanel-scroll"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(widget);
  }

  function createStyles() {
    var accent = config.primaryColor && config.primaryColor !== '#3f3f42' ? config.primaryColor : '#6366f1';
    var posBtn = config.position === 'bottom-left' ? 'left:20px;' : 'right:20px;';
    var posWin = config.position === 'bottom-left' ? 'left:16px;' : 'right:16px;';
    var origin = config.position === 'bottom-left' ? 'bottom left' : 'bottom right';
    var s = document.createElement('style');
    s.textContent = [
      '#chatframe-widget{position:fixed;' + posBtn + 'bottom:20px;z-index:999999;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
      '.cf-button{width:56px;height:56px;border-radius:16px;background:#18181b;color:#fff;border:1px solid #27272a;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 24px rgba(0,0,0,.35);transition:transform .2s ease,opacity .2s ease}',
      '.cf-button:hover{transform:scale(1.05)}',
      '.cf-button.cf-btn-hidden{opacity:0;pointer-events:none;transform:scale(.85)}',
      '.cf-window{position:fixed;top:16px;bottom:16px;' + posWin + 'width:400px;height:calc(100vh - 32px);max-height:860px;background:#141415;color:#f4f4f5;border:1px solid #27272a;border-radius:16px;box-shadow:0 24px 60px rgba(0,0,0,.6);display:flex;flex-direction:column;overflow:hidden;transition:all .22s ease;transform-origin:' + origin + '}',
      '.cf-window.cf-expanded{width:540px}',
      '.cf-hidden{opacity:0;visibility:hidden;transform:scale(.92)}',
      '.cf-header{padding:16px 18px 12px;display:flex;align-items:center;justify-content:space-between}',
      '.cf-brand{display:flex;align-items:center;gap:10px}',
      '.cf-brand-icon{width:30px;height:30px;border-radius:8px;background:#fff;color:#111;display:flex;align-items:center;justify-content:center}',
      '.cf-title{font-weight:600;font-size:15px;color:#fafafa}',
      '.cf-header-actions{display:flex;align-items:center;gap:6px}',
      '.cf-icon-btn{background:transparent;border:none;color:#a1a1aa;width:28px;height:28px;border-radius:6px;cursor:pointer;display:flex;align-items:center;justify-content:center}',
      '.cf-icon-btn:hover{background:#27272a;color:#fff}',
      '.cf-tabs{display:flex;gap:20px;padding:0 18px;border-bottom:1px solid #27272a}',
      '.cf-tab{background:none;border:none;color:#a1a1aa;font-size:13px;font-weight:500;padding:10px 0;cursor:pointer;position:relative}',
      '.cf-tab:hover{color:#e4e4e7}',
      '.cf-tab--active{color:#fff}',
      '.cf-tab--active::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;background:#fff;border-radius:2px}',
      '.cf-panel{flex:1;display:flex;flex-direction:column;min-height:0}',
      '.cf-panel--hidden{display:none}',
      '.cf-messages{flex:1;padding:18px;overflow-y:auto;display:flex;flex-direction:column;gap:12px;scrollbar-width:thin;scrollbar-color:#27272a transparent}',
      '.cf-messages::-webkit-scrollbar{width:5px}',
      '.cf-messages::-webkit-scrollbar-track{background:transparent}',
      '.cf-messages::-webkit-scrollbar-thumb{background:#27272a;border-radius:999px}',
      '.cf-welcome-view{padding-top:12px}',
      '.cf-welcome-heading{margin:0 0 6px;font-size:20px;font-weight:700;color:#fafafa}',
      '.cf-welcome-sub{margin:0 0 18px;font-size:13.5px;color:#a1a1aa;line-height:1.45}',
      '.cf-preset-card{border:1px solid #27272a;border-radius:12px;background:#18181b;overflow:hidden}',
      '.cf-preset-row{width:100%;background:transparent;border:none;border-bottom:1px solid #27272a;padding:14px 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;text-align:left;cursor:pointer;transition:background .15s}',
      '.cf-preset-row:last-child{border-bottom:none}',
      '.cf-preset-row:hover{background:#222225}',
      '.cf-preset-title{font-size:13.5px;font-weight:600;color:#f4f4f5;margin-bottom:3px}',
      '.cf-preset-sub{font-size:12.5px;color:#a1a1aa}',
      '.cf-preset-arrow{color:#a1a1aa;font-size:16px;flex-shrink:0}',
      '.cf-message{display:flex;flex-direction:column;gap:4px}',
      '.cf-message.cf-user{align-items:flex-end}',
      '.cf-message.cf-bot{align-items:flex-start}',
      '.cf-message-text{padding:10px 13px;border-radius:12px;font-size:13.5px;line-height:1.45;max-width:85%;word-break:break-word;white-space:pre-wrap}',
      '.cf-message.cf-user .cf-message-text{background:' + accent + ';color:#fff}',
      '.cf-message.cf-bot .cf-message-text{background:#1f1f23;color:#e4e4e7;border:1px solid #27272a}',
      '.cf-ai-badge{font-size:11px;color:#a1a1aa;display:flex;align-items:center;gap:4px}',
      '.cf-composer-wrap{padding:12px 14px 14px}',
      '.cf-composer{background:#1c1c1e;border:1px solid #3f3f46;border-radius:14px;padding:12px 14px 10px;display:flex;flex-direction:column;gap:8px}',
      '.cf-composer:focus-within{border-color:#71717a}',
      '.cf-composer textarea{background:transparent;border:none;color:#fafafa;font-size:13.5px;line-height:1.4;resize:none;outline:none;width:100%;font-family:inherit}',
      '.cf-composer textarea::placeholder{color:#71717a}',
      '.cf-composer-footer{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.cf-disclaimer{font-size:11px;color:#71717a}',
      '.cf-composer-btns{display:flex;align-items:center;gap:6px}',
      '.cf-voice-btn{width:32px;height:32px;border-radius:50%;background:#27272a;color:#e4e4e7;border:1px solid #3f3f46;cursor:pointer;display:flex;align-items:center;justify-content:center}',
      '.cf-voice-btn:hover{background:#3f3f46;color:#fff}',
      '.cf-voice-btn--active{background:#dc2626;color:#fff;border-color:#dc2626;box-shadow:0 0 0 3px rgba(220,38,38,.28)}',
      '.cf-send{width:32px;height:32px;border-radius:50%;background:#71717a;color:#141415;border:none;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s}',
      '.cf-send:hover,.cf-send--ready{background:#fff;color:#111}',
      '.cf-subpanel-scroll{flex:1;padding:18px;overflow-y:auto;display:flex;flex-direction:column;gap:10px}',
      '.cf-new-btn{background:#27272a;color:#fff;border:1px solid #3f3f46;border-radius:10px;padding:10px 14px;font-size:13px;font-weight:500;cursor:pointer;text-align:center}',
      '.cf-new-btn:hover{background:#3f3f46}',
      '.cf-convo-item{background:#18181b;border:1px solid #27272a;border-radius:10px;padding:12px 14px;cursor:pointer;text-align:left;color:#f4f4f5}',
      '.cf-convo-item:hover{background:#222225}',
      '@media(max-width:480px){.cf-window,.cf-window.cf-expanded{width:calc(100vw - 24px);height:calc(100vh - 96px)}}'
    ].join('');
    document.head.appendChild(s);
  }

  function clearWelcomeIfPresent() {
    var w = document.getElementById('cf-welcome-view');
    if (w && w.parentNode) w.parentNode.removeChild(w);
  }

  function addMessageToDOM(text, type, badgeText) {
    clearWelcomeIfPresent();
    var el = document.getElementById('chatframe-messages');
    if (!el) return null;
    var msg = document.createElement('div');
    msg.className = 'cf-message cf-' + type;
    var badge = badgeText ? '<div class="cf-ai-badge">' + escapeHtml(badgeText) + '</div>' : '';
    msg.innerHTML = badge + '<div class="cf-message-text">' + escapeHtml(text) + '</div>';
    el.appendChild(msg);
    el.scrollTop = el.scrollHeight;
    return msg.querySelector('.cf-message-text');
  }

  function addMessageToDOMWithAI(text, type, confidence, modality) {
    var label = (modality === 'voice' ? '🎙️ ' : '') + 'AI Assistant';
    return addMessageToDOM(text, type, label);
  }

  function setVoiceUI(state, customLabel) {
    voiceState = state;
    var btn = document.getElementById('chatframe-voice-btn');
    if (!btn) return;

    var isLive = state === 'connecting' || state === 'listening' || state === 'speaking' || state === 'interrupted' || state === 'reconnecting';
    if (isLive) {
      btn.classList.add('cf-voice-btn--active');
      btn.innerHTML = STOP_ICON_SVG;
      btn.setAttribute('aria-label', 'Stop Voice Chat');
      btn.title = state === 'connecting' ? 'Connecting... (Click to stop)' : 'Stop Voice Chat';
    } else {
      btn.classList.remove('cf-voice-btn--active');
      btn.innerHTML = MIC_ICON_SVG;
      btn.setAttribute('aria-label', 'Start Voice Chat');
      btn.title = 'Start Voice Chat';
      if (state === 'error' && customLabel) {
        addMessageToDOM(customLabel, 'bot');
      }
    }
  }

  function loadSocketIOClient(cb) {
    if (window.io) return cb(null, window.io);
    var s = document.createElement('script');
    s.src = SOCKET_ORIGIN + '/socket.io/socket.io.js';
    s.onload = function () { cb(null, window.io); };
    s.onerror = function () { cb(new Error('Failed to load real-time voice transport.')); };
    document.head.appendChild(s);
  }

  function createWorkletBlobUrl() {
    var code = [
      'class Pcm16kProcessor extends AudioWorkletProcessor {',
      '  constructor(){super();this.t=16000;this.c=1024;this.b=new Int16Array(this.c);this.o=0;this.r=0;}',
      '  process(inputs){',
      '    var inp=inputs[0];if(!inp||!inp[0]||!inp[0].length)return true;',
      '    var d=inp[0],ratio=sampleRate/this.t,pos=this.r;',
      '    while(pos<d.length){',
      '      var i=Math.floor(pos),f=pos-i,s0=d[i],s1=i+1<d.length?d[i+1]:s0,s=s0+f*(s1-s0);',
      '      var cl=Math.max(-1,Math.min(1,s));',
      '      this.b[this.o++]=cl<0?cl*0x8000:cl*0x7fff;',
      '      if(this.o>=this.c){var out=this.b.slice(0);this.port.postMessage(out.buffer,[out.buffer]);this.o=0;}',
      '      pos+=ratio;',
      '    }',
      '    this.r=pos-d.length;return true;',
      '  }',
      '}',
      'registerProcessor("pcm-16k-processor", Pcm16kProcessor);'
    ].join('\n');
    return URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
  }

  function flushPlayback() {
    activeAudioSources.forEach(function (src) {
      try { src.stop(); src.disconnect(); } catch (e) {}
    });
    activeAudioSources.clear();
    nextPlayTime = playbackCtx ? playbackCtx.currentTime : 0;
  }

  function playPcm24k(buf) {
    if (!playbackCtx) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      playbackCtx = new Ctx({ sampleRate: 24000 });
    }
    if (playbackCtx.state === 'suspended') playbackCtx.resume();
    var rawAb;
    if (buf instanceof ArrayBuffer) {
      rawAb = buf;
    } else if (ArrayBuffer.isView(buf)) {
      rawAb = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    } else if (buf) {
      rawAb = new Uint8Array(buf).buffer;
    } else {
      return;
    }
    var int16 = new Int16Array(rawAb);
    if (!int16.length) return;
    var f32 = new Float32Array(int16.length);
    for (var i = 0; i < int16.length; i++) f32[i] = int16[i] / 0x8000;
    var ab = playbackCtx.createBuffer(1, f32.length, 24000);
    ab.copyToChannel(f32, 0);
    var src = playbackCtx.createBufferSource();
    src.buffer = ab;
    src.connect(playbackCtx.destination);
    var startAt = Math.max(playbackCtx.currentTime + 0.01, nextPlayTime);
    nextPlayTime = startAt + ab.duration;
    activeAudioSources.add(src);
    setVoiceUI('speaking');
    src.onended = function () {
      activeAudioSources.delete(src);
      if (activeAudioSources.size === 0 && (voiceState === 'speaking' || voiceState === 'interrupted')) {
        setVoiceUI('listening');
      }
    };
    src.start(startAt);
  }

  function stopMicCaptureOnly() {
    if (workletNode) { try { workletNode.port.onmessage = null; workletNode.disconnect(); } catch (e) {} workletNode = null; }
    if (sourceNode) { try { sourceNode.disconnect(); } catch (e) {} sourceNode = null; }
    if (micStream) { micStream.getTracks().forEach(function (t) { t.stop(); }); micStream = null; }
    if (captureCtx) { captureCtx.close().catch(function () {}); captureCtx = null; }
  }

  function cleanupVoice(nextState, customLabel) {
    flushPlayback();
    clearVoiceThinking();
    stopMicCaptureOnly();
    if (playbackCtx) { playbackCtx.close().catch(function () {}); playbackCtx = null; }
    if (voiceSocket) {
      try { voiceSocket.emit('voice:stop'); voiceSocket.disconnect(); } catch (e) {}
      voiceSocket = null;
    }
    activeTranscriptEls = { customer: null, ai: null };
    setVoiceUI(nextState || 'disconnected', customLabel);
    if (currentTicketId && isOpen) startPolling();
  }

  function appendVoiceTranscript(entry) {
    if (!entry || !entry.role) return;
    var role = entry.role;
    if (role === 'ai') clearVoiceThinking();
    var other = role === 'customer' ? 'ai' : 'customer';
    if (activeTranscriptEls[other]) activeTranscriptEls[other] = null;

    var el = activeTranscriptEls[role];
    if (el) {
      el.textContent += entry.text || '';
      var box = document.getElementById('chatframe-messages');
      if (box) box.scrollTop = box.scrollHeight;
      if (entry.finished) activeTranscriptEls[role] = null;
      return;
    }
    if (!entry.text) return;
    var type = role === 'customer' ? 'user' : 'bot';
    var badge = role === 'customer' ? '🎙️ You' : '🎙️ AI Assistant';
    var span = addMessageToDOM(entry.text, type, badge);
    if (!entry.finished) activeTranscriptEls[role] = span;
  }

  var awaitingFinalReply = false;

  function startVoice() {
    if (voiceSocket) {
      // If user taps Stop while recording their question (before AI has replied),
      // stop the mic immediately, signal end-of-turn to Gemini, and play the AI reply!
      if (voiceState === 'listening' && micStream && !awaitingFinalReply) {
        awaitingFinalReply = true;
        stopMicCaptureOnly();
        setVoiceUI('disconnected');
        if (!voiceThinkingEl) {
          voiceThinkingEl = addMessageToDOM('Thinking...', 'bot', '🎙️ AI Assistant');
        }
        voiceSocket.emit('voice:end_turn', { closeAfterReply: true });
        return;
      }
      awaitingFinalReply = false;
      return cleanupVoice('disconnected');
    }
    if (voiceStarting) return;
    awaitingFinalReply = false;
    voiceStarting = true;
    setVoiceUI('connecting');
    voiceLanguage = 'auto';

    // Unlock AudioContexts synchronously inside the user-gesture click handler
    try {
      var AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!captureCtx) captureCtx = new AudioCtx();
      if (captureCtx.state === 'suspended') captureCtx.resume().catch(function () {});
      if (!playbackCtx) playbackCtx = new AudioCtx({ sampleRate: 24000 });
      if (playbackCtx.state === 'suspended') playbackCtx.resume().catch(function () {});
    } catch (audioInitErr) {
      voiceStarting = false;
      setVoiceUI('error', 'Browser audio is unavailable: ' + audioInitErr.message);
      return;
    }

    fetch(API_BASE + '/widget/voice/session', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ widgetKey: widgetKey, ticketId: currentTicketId, language: voiceLanguage })
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        voiceStarting = false;
        if (!res.success || !res.data || !res.data.voiceToken) {
          throw new Error((res && res.message) || 'Unable to start voice session.');
        }
        currentTicketId = res.data.ticketId;
        touchActiveTicket(currentTicketId);
        var voiceToken = res.data.voiceToken;

        loadSocketIOClient(function (err, ioLib) {
          if (err || !ioLib) {
            cleanupVoice('error', err ? err.message : 'Socket.IO unavailable');
            return;
          }

          voiceSocket = ioLib(SOCKET_ORIGIN + '/voice', {
            transports: ['websocket', 'polling'],
            auth: { voiceToken: voiceToken },
            reconnection: false
          });

          voiceSocket.on('connect', function () {
            voiceSocket.emit('voice:start', { language: voiceLanguage });
          });

          voiceSocket.on('connect_error', function (e) {
            cleanupVoice('error', e.message || 'Voice auth failed');
          });

          voiceSocket.on('disconnect', function (reason) {
            if (voiceState !== 'handoff_requested' && voiceState !== 'handoff_connected' && voiceState !== 'error' && voiceState !== 'disconnected') {
              cleanupVoice('disconnected', reason === 'io server disconnect' ? 'Session ended' : 'Connection lost — click mic to restart');
            }
          });

          voiceSocket.on('voice:status', function (data) {
            if (data.status === 'ready') {
              navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
              }).then(function (stream) {
                micStream = stream;
                var tracks = stream.getAudioTracks();
                if (tracks[0]) {
                  tracks[0].onended = function () {
                    if (voiceSocket && voiceSocket.connected) {
                      cleanupVoice('error', 'Microphone disconnected — use text chat or reconnect');
                    }
                  };
                }
                if (captureCtx.state === 'suspended') {
                  captureCtx.resume().catch(function () {});
                }
                var blobUrl = createWorkletBlobUrl();
                return captureCtx.audioWorklet.addModule(blobUrl).then(function () {
                  URL.revokeObjectURL(blobUrl);
                  sourceNode = captureCtx.createMediaStreamSource(micStream);
                  workletNode = new AudioWorkletNode(captureCtx, 'pcm-16k-processor');
                  workletNode.port.onmessage = function (ev) {
                    if (voiceSocket && voiceSocket.connected && ev.data) {
                      voiceSocket.emit('voice:audio', ev.data);
                    }
                  };
                  sourceNode.connect(workletNode);
                  setVoiceUI('listening');
                });
              }).catch(function () {
                cleanupVoice('error', 'Microphone permission denied — you can continue in text chat.');
              });
            } else if (data.status === 'disconnected' && voiceState !== 'handoff_requested' && voiceState !== 'handoff_connected' && voiceState !== 'error') {
              cleanupVoice('disconnected');
            }
          });

          voiceSocket.on('voice:audio', function (buf) {
            clearVoiceThinking();
            playPcm24k(buf);
          });

          voiceSocket.on('voice:tool_status', function (t) {
            if (t && t.status === 'running' && !voiceThinkingEl) {
              voiceThinkingEl = addMessageToDOM('Searching knowledge base...', 'bot', '🎙️ AI Assistant');
            }
          });

          voiceSocket.on('voice:transcript', function (entry) {
            appendVoiceTranscript(entry);
          });

          voiceSocket.on('voice:interrupted', function () {
            flushPlayback();
            activeTranscriptEls.ai = null;
            setVoiceUI('interrupted');
            setTimeout(function () {
              if (voiceSocket && voiceSocket.connected) setVoiceUI('listening');
            }, 600);
          });

          voiceSocket.on('voice:turn_complete', function () {
            activeTranscriptEls.customer = null;
            activeTranscriptEls.ai = null;
            clearVoiceThinking();
            if (awaitingFinalReply) {
              awaitingFinalReply = false;
              // Wait briefly for queued 24kHz audio to finish playing before closing
              var delayMs = playbackCtx ? Math.max(400, Math.round((nextPlayTime - playbackCtx.currentTime) * 1000) + 250) : 500;
              setTimeout(function () {
                if (voiceSocket) cleanupVoice('disconnected');
              }, delayMs);
            }
          });

          voiceSocket.on('voice:handoff', function (data) {
            var isAgentJoined = data && data.reason === 'agent_joined';
            addMessageToDOM((data && data.message) || 'Connecting you to a human agent.', 'bot');
            cleanupVoice(isAgentJoined ? 'handoff_connected' : 'handoff_requested');
          });

          voiceSocket.on('voice:error', function (data) {
            cleanupVoice('error', (data && data.message) || 'Voice session error');
          });
        });
      })
      .catch(function (err) {
        voiceStarting = false;
        cleanupVoice('error', err.message || 'Could not start voice');
      });
  }

  function updateWidgetUI() {
    if (!widgetConfig) return;
    var titleEl = document.querySelector('.cf-title');
    if (titleEl) titleEl.textContent = widgetConfig.companyName || 'ChatFrame';
  }

  function loadConfig() {
    fetch(API_BASE + '/widget/config/' + widgetKey)
      .then(function (r) { return r.json(); })
      .then(function (d) { if (d.success) { widgetConfig = d.data; updateWidgetUI(); } })
      .catch(function () {});
  }

  function renderConversationsTab() {
    var listEl = document.getElementById('cf-conversations-list');
    if (!listEl) return;
    listEl.innerHTML =
      '<button type="button" id="cf-new-convo-btn" class="cf-new-btn">+ Start new question</button>' +
      '<div style="color:#a1a1aa;font-size:13px;padding:12px 4px;">Loading conversations...</div>';

    var bindNewBtn = function () {
      var newBtn = document.getElementById('cf-new-convo-btn');
      if (newBtn) {
        newBtn.addEventListener('click', function () {
          if (voiceSocket) cleanupVoice('disconnected');
          currentTicketId = null;
          clearActiveTicket();
          lastMessageCount = 0;
          var msgEl = document.getElementById('chatframe-messages');
          if (msgEl) msgEl.innerHTML = renderPredefinedCard();
          switchTab('chat');
        });
      }
    };
    bindNewBtn();

    fetch(API_BASE + '/widget/conversations?widgetKey=' + encodeURIComponent(widgetKey), {
      credentials: 'include'
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        var html = '<button type="button" id="cf-new-convo-btn" class="cf-new-btn">+ Start new question</button>';
        if (!res.success || !res.data || !res.data.authenticated) {
          html += '<div style="color:#a1a1aa;font-size:13px;padding:12px 4px;">Sign in to view your past conversations.</div>';
          listEl.innerHTML = html;
          bindNewBtn();
          return;
        }

        var items = res.data.conversations || [];
        if (items.length === 0) {
          html += '<div style="color:#a1a1aa;font-size:13px;padding:12px 4px;">No previous conversations yet.</div>';
        } else {
          html += items.map(function (t) {
            return (
              '<button type="button" class="cf-convo-item" data-ticket-id="' + escapeHtml(t.ticketId) + '">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">' +
                  '<span style="font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(t.title || t.preview) + '</span>' +
                  '<span style="font-size:12px;color:#a1a1aa;flex-shrink:0;">' + escapeHtml(formatRelativeTime(t.updatedAt)) + '</span>' +
                '</div>' +
              '</button>'
            );
          }).join('');
        }
        listEl.innerHTML = html;
        bindNewBtn();

        Array.from(listEl.querySelectorAll('.cf-convo-item')).forEach(function (btn) {
          btn.addEventListener('click', function () {
            currentTicketId = btn.getAttribute('data-ticket-id');
            touchActiveTicket(currentTicketId);
            lastMessageCount = 0;
            switchTab('chat');
            pollForMessages();
            startPolling();
          });
        });
      })
      .catch(function () {
        listEl.innerHTML =
          '<button type="button" id="cf-new-convo-btn" class="cf-new-btn">+ Start new question</button>' +
          '<div style="color:#a1a1aa;font-size:13px;padding:12px 4px;">Unable to load conversations.</div>';
        bindNewBtn();
      });
  }

  function renderHelpTab() {
    var helpEl = document.getElementById('cf-help-list');
    if (!helpEl) return;
    helpEl.innerHTML =
      '<div style="font-size:14px;font-weight:600;color:#fafafa;margin-bottom:6px;">Common Questions</div>' +
      renderPredefinedCard().replace('id="cf-welcome-view"', '').replace(/<h2[\s\S]*?<\/p>/, '');
  }

  function switchTab(tab) {
    activeTab = tab;
    Array.from(document.querySelectorAll('.cf-tab')).forEach(function (btn) {
      btn.classList.toggle('cf-tab--active', btn.getAttribute('data-tab') === tab);
    });
    document.getElementById('cf-panel-chat').classList.toggle('cf-panel--hidden', tab !== 'chat');
    document.getElementById('cf-panel-conversations').classList.toggle('cf-panel--hidden', tab !== 'conversations');
    document.getElementById('cf-panel-help').classList.toggle('cf-panel--hidden', tab !== 'help');

    if (tab === 'conversations') renderConversationsTab();
    if (tab === 'help') renderHelpTab();
  }

  function pollForMessages() {
    if (!currentTicketId || voiceSocket) return;
    var controller = new AbortController();
    var tid = setTimeout(function () { controller.abort(); }, 5000);
    fetch(API_BASE + '/widget/messages/' + currentTicketId + '?widgetKey=' + encodeURIComponent(widgetKey), { signal: controller.signal, credentials: 'include' })
      .then(function (r) { clearTimeout(tid); return r.json(); })
      .then(function (data) {
        pollFailCount = 0;
        if (!data.success || !data.data || !Array.isArray(data.data.messages)) return;
        var messages = data.data.messages;
        if (messages.length <= lastMessageCount) return;
        var el = document.getElementById('chatframe-messages');
        if (!el) return;
        el.innerHTML = '';
        messages.forEach(function (msg) {
          var type = msg.senderType === 'customer' ? 'user' : 'bot';
          if (msg.senderType === 'ai') {
            addMessageToDOMWithAI(msg.content, type, msg.aiConfidence, msg.modality);
          } else {
            addMessageToDOM(msg.content, type, msg.modality === 'voice' ? '🎙️ You' : null);
          }
        });
        lastMessageCount = messages.length;
      })
      .catch(function () {
        clearTimeout(tid);
        pollFailCount++;
        if (pollFailCount >= MAX_POLL_FAILS) {
          stopPolling();
          setTimeout(function () {
            if (currentTicketId && isOpen) { pollFailCount = 0; startPolling(); }
          }, 10000);
        }
      });
  }

  function startPolling() {
    if (messagePollingInterval) clearInterval(messagePollingInterval);
    messagePollingInterval = setInterval(pollForMessages, 3000);
  }

  function stopPolling() {
    if (messagePollingInterval) { clearInterval(messagePollingInterval); messagePollingInterval = null; }
  }

  function sendMessage(message) {
    if (!message || !message.trim()) return;
    var clean = message.trim();
    if (activeTab !== 'chat') switchTab('chat');
    if (currentTicketId && !getActiveTicket()) {
      currentTicketId = null;
      lastMessageCount = 0;
      var msgEl = document.getElementById('chatframe-messages');
      if (msgEl) msgEl.innerHTML = renderPredefinedCard();
    }
    addMessageToDOM(clean, 'user');
    fetch(API_BASE + '/widget/message', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ widgetKey: widgetKey, message: clean, ticketId: currentTicketId })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.success) { addMessageToDOM('Sorry, there was an error. Please try again.', 'bot'); return; }
        var wasNew = !currentTicketId;
        currentTicketId = data.data.ticketId;
        touchActiveTicket(currentTicketId);
        pollFailCount = 0;
        if (wasNew) { startPolling(); lastMessageCount = 1; }
        if (data.data.response) {
          setTimeout(function () { addMessageToDOMWithAI(data.data.response, 'bot'); lastMessageCount++; }, 250);
        }
      })
      .catch(function () { addMessageToDOM('Sorry, there was an error. Please try again.', 'bot'); });
  }

  function toggleWidget() {
    var win = document.getElementById('chatframe-window');
    var btn = document.getElementById('chatframe-button');
    isOpen = !isOpen;
    if (isOpen) {
      win.classList.remove('cf-hidden');
      if (btn) btn.classList.add('cf-btn-hidden');
      if (currentTicketId) startPolling();
    } else {
      win.classList.add('cf-hidden');
      if (btn) btn.classList.remove('cf-btn-hidden');
      stopPolling();
      if (voiceSocket) cleanupVoice('disconnected');
    }
  }

  function init() {
    createStyles();
    createWidget();
    document.getElementById('chatframe-button').addEventListener('click', toggleWidget);
    document.getElementById('chatframe-close').addEventListener('click', toggleWidget);
    document.getElementById('cf-expand').addEventListener('click', function () {
      isExpanded = !isExpanded;
      document.getElementById('chatframe-window').classList.toggle('cf-expanded', isExpanded);
    });

    Array.from(document.querySelectorAll('.cf-tab')).forEach(function (tabBtn) {
      tabBtn.addEventListener('click', function () {
        switchTab(tabBtn.getAttribute('data-tab'));
      });
    });

    // Delegate predefined question clicks in both Chat welcome and Help tab
    document.getElementById('chatframe-window').addEventListener('click', function (e) {
      var row = e.target.closest ? e.target.closest('.cf-preset-row') : null;
      if (!row) return;
      var idx = parseInt(row.getAttribute('data-preset-idx'), 10);
      if (!isNaN(idx) && PREDEFINED_QUESTIONS[idx]) {
        sendMessage(PREDEFINED_QUESTIONS[idx].query);
      }
    });

    var input = document.getElementById('chatframe-input');
    var sendBtn = document.getElementById('chatframe-send');
    input.addEventListener('input', function () {
      sendBtn.classList.toggle('cf-send--ready', Boolean(input.value.trim()));
    });
    sendBtn.addEventListener('click', function () {
      var v = input.value;
      input.value = '';
      sendBtn.classList.remove('cf-send--ready');
      sendMessage(v);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        var v = input.value;
        input.value = '';
        sendBtn.classList.remove('cf-send--ready');
        sendMessage(v);
      }
    });

    document.getElementById('chatframe-voice-btn').addEventListener('click', startVoice);
    window.addEventListener('beforeunload', function () {
      if (voiceSocket) cleanupVoice('disconnected');
    });
    currentTicketId = getActiveTicket();
    if (currentTicketId) {
      pollForMessages();
    }
    loadConfig();
  }

  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', init); } else { init(); }
})();
