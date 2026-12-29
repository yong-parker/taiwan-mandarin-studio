/* =========================================================
 * Taiwan Mandarin Studio — Main Application Controller
 * ========================================================= */
(function () {
  'use strict';

  const D = window.TMDict;
  const STORAGE_KEY = 'taiwan_mandarin_studio_v2';

  const DEFAULT_PREFS = {
    showPinyin: true,
    toneColors: true,
    showZhuyin: false,
    showKo: true,
    ttsEnabled: true,
    playbackRate: 1.0
  };

  let state = loadState();
  let viewMode = 'studio'; // 'studio' | 'notebook'
  let panelTab = 'script'; // 'script' | 'vocab'
  let vocabFilter = 'all';
  let vocabSearch = '';
  let memoMode = 'list'; // 'list' | 'flash'
  let memoFilterChapter = 'all';
  let memoFilterLevel = 'all';
  let memoFilterStatus = 'all';
  let memoSearch = '';
  let flashIndex = 0;
  let flashFlipped = false;
  let flashShowFrontPinyin = false;
  let flashOrder = [];

  // Playback state
  let currentTime = 0;
  let isPlaying = false;
  let loopSentence = false;
  let activeSentenceIdx = 0;
  let simTimer = null;
  let ytPlayer = null;
  let ytReady = false;
  let ytPollTimer = null;
  let ytErrorFallback = false;
  let lastSpokenIdx = -1;

  // Modal mode: 'new' | 'edit'
  let modalMode = 'new';

  // --- Persistence ---
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.chapters) && parsed.chapters.length) {
          return {
            chapters: parsed.chapters,
            activeChapterId: parsed.activeChapterId || parsed.chapters[0].id,
            savedIds: Array.isArray(parsed.savedIds) ? parsed.savedIds : [],
            masteredIds: Array.isArray(parsed.masteredIds) ? parsed.masteredIds : [],
            prefs: Object.assign({}, DEFAULT_PREFS, parsed.prefs || {})
          };
        }
      }
    } catch (_) { /* ignore */ }

    return {
      chapters: JSON.parse(JSON.stringify(window.TM_STARTER_CHAPTERS || [])),
      activeChapterId: (window.TM_STARTER_CHAPTERS && window.TM_STARTER_CHAPTERS[0]?.id) || '',
      savedIds: (window.TM_DEFAULT_SAVED_IDS || []).slice(),
      masteredIds: [],
      prefs: Object.assign({}, DEFAULT_PREFS)
    };
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) { /* ignore quota */ }
  }

  function getActiveChapter() {
    return state.chapters.find(c => c.id === state.activeChapterId) || state.chapters[0];
  }

  function getChapterDuration(ch) {
    if (!ch || !ch.sentences || !ch.sentences.length) return 30;
    const last = ch.sentences[ch.sentences.length - 1];
    return Math.max(Number(ch.duration || 0), Number(last.end || last.start + 4), 10);
  }

  function getChapterVocab(ch) {
    if (!ch) return [];
    return D.extractVocabFromSentences(ch.sentences || [], ch.id);
  }

  function getAllSavedEntries() {
    const savedSet = new Set(state.savedIds);
    const masteredSet = new Set(state.masteredIds);
    const entries = [];

    state.chapters.forEach(ch => {
      const vocab = getChapterVocab(ch);
      vocab.forEach(item => {
        if (savedSet.has(item.id)) {
          entries.push(Object.assign({}, item, {
            chapterLabel: ch.label,
            chapterTitle: ch.title,
            mastered: masteredSet.has(item.id)
          }));
        }
      });
    });

    return entries;
  }

  // --- Toast ---
  function toast(msg) {
    const box = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  // --- Web Speech TTS (zh-TW) ---
  function speakZh(text, onEnd) {
    if (!('speechSynthesis' in window) || !text) {
      if (onEnd) onEnd();
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'zh-TW';
      utter.rate = state.prefs.playbackRate || 1.0;
      const voices = window.speechSynthesis.getVoices();
      const twVoice = voices.find(v => /zh[-_]TW/i.test(v.lang)) || voices.find(v => /zh/i.test(v.lang));
      if (twVoice) utter.voice = twVoice;
      if (onEnd) {
        utter.onend = onEnd;
        utter.onerror = onEnd;
      }
      window.speechSynthesis.speak(utter);
    } catch (_) {
      if (onEnd) onEnd();
    }
  }

  function stopSpeech() {
    try {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    } catch (_) { /* ignore */ }
  }

  // --- YouTube IFrame API ---
  let ytScriptLoading = false;
  function ensureYouTubeApi(cb) {
    if (window.YT && window.YT.Player) {
      cb();
      return;
    }
    if (ytScriptLoading) {
      const check = setInterval(() => {
        if (window.YT && window.YT.Player) {
          clearInterval(check);
          cb();
        }
      }, 150);
      setTimeout(() => clearInterval(check), 7000);
      return;
    }
    ytScriptLoading = true;
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function () {
      if (typeof prevReady === 'function') prevReady();
      cb();
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => {
      ytErrorFallback = true;
      renderVideoStage();
    };
    document.head.appendChild(tag);
  }

  function destroyYouTube() {
    if (ytPollTimer) {
      clearInterval(ytPollTimer);
      ytPollTimer = null;
    }
    if (ytPlayer && typeof ytPlayer.destroy === 'function') {
      try { ytPlayer.destroy(); } catch (_) { /* ignore */ }
    }
    ytPlayer = null;
    ytReady = false;
  }

  function isUsingYouTube(ch) {
    return Boolean(ch && ch.videoId && !ytErrorFallback);
  }

  // --- Playback Engine ---
  function stopPlayback() {
    isPlaying = false;
    if (simTimer) {
      clearInterval(simTimer);
      simTimer = null;
    }
    if (ytPlayer && ytReady && typeof ytPlayer.pauseVideo === 'function') {
      try { ytPlayer.pauseVideo(); } catch (_) { /* ignore */ }
    }
    stopSpeech();
    updatePlayUI();
  }

  function startPlayback() {
    const ch = getActiveChapter();
    if (!ch || !ch.sentences.length) return;

    if (isUsingYouTube(ch) && ytPlayer && ytReady) {
      try {
        ytPlayer.setPlaybackRate(state.prefs.playbackRate || 1.0);
        ytPlayer.playVideo();
        isPlaying = true;
        updatePlayUI();
        return;
      } catch (_) {
        ytErrorFallback = true;
        renderVideoStage();
      }
    }

    isPlaying = true;
    updatePlayUI();
    lastSpokenIdx = -1;
    const dur = getChapterDuration(ch);
    if (currentTime >= dur - 0.3) {
      currentTime = 0;
      activeSentenceIdx = 0;
    }

    // 현재 문장 음성 즉시 재생
    const curSent = ch.sentences[activeSentenceIdx];
    if (state.prefs.ttsEnabled && curSent) {
      lastSpokenIdx = activeSentenceIdx;
      speakZh(curSent.zh);
    }

    const tickMs = 100;
    if (simTimer) clearInterval(simTimer);
    simTimer = setInterval(() => {
      if (!isPlaying) return;
      const chapter = getActiveChapter();
      const total = getChapterDuration(chapter);
      const sent = chapter.sentences[activeSentenceIdx];

      currentTime += (tickMs / 1000) * (state.prefs.playbackRate || 1.0);

      if (loopSentence && sent && currentTime >= sent.end) {
        currentTime = sent.start;
        lastSpokenIdx = -1;
      } else if (currentTime >= total) {
        currentTime = total;
        stopPlayback();
        syncActiveSentence(true);
        return;
      }

      syncActiveSentence(false);
    }, tickMs);
  }

  function seekTo(sec, autoPlay) {
    const ch = getActiveChapter();
    if (!ch) return;
    const dur = getChapterDuration(ch);
    currentTime = Math.max(0, Math.min(dur, Number(sec) || 0));
    lastSpokenIdx = -1;

    if (isUsingYouTube(ch) && ytPlayer && ytReady && typeof ytPlayer.seekTo === 'function') {
      try { ytPlayer.seekTo(currentTime, true); } catch (_) { /* ignore */ }
    }

    syncActiveSentence(true);
    if (autoPlay) {
      if (!isPlaying) startPlayback();
      else if (state.prefs.ttsEnabled && !isUsingYouTube(ch)) {
        const s = ch.sentences[activeSentenceIdx];
        if (s) {
          lastSpokenIdx = activeSentenceIdx;
          speakZh(s.zh);
        }
      }
    }
  }

  function findSentenceIndexAt(ch, t) {
    const list = ch.sentences || [];
    if (!list.length) return 0;
    for (let i = 0; i < list.length; i++) {
      if (t >= list[i].start && t < list[i].end) return i;
    }
    if (t >= list[list.length - 1].end) return list.length - 1;
    return 0;
  }

  function syncActiveSentence(forceScroll) {
    const ch = getActiveChapter();
    if (!ch) return;
    const dur = getChapterDuration(ch);

    const slider = document.getElementById('seekSlider');
    slider.max = String(dur);
    slider.value = String(Math.min(dur, currentTime));
    document.getElementById('timeDisplay').textContent = `${D.formatTime(currentTime)} / ${D.formatTime(dur)}`;

    const nextIdx = findSentenceIndexAt(ch, currentTime);
    const changed = nextIdx !== activeSentenceIdx || forceScroll;
    activeSentenceIdx = nextIdx;

    if (changed) {
      document.querySelectorAll('.sentence-row').forEach((row, i) => {
        row.classList.toggle('active', i === activeSentenceIdx);
      });
      const activeRow = document.querySelector(`.sentence-row[data-idx="${activeSentenceIdx}"]`);
      if (activeRow && panelTab === 'script') {
        activeRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      renderSpotlight();
      updateStageOverlay();

      if (isPlaying && !isUsingYouTube(ch) && state.prefs.ttsEnabled && lastSpokenIdx !== activeSentenceIdx) {
        const s = ch.sentences[activeSentenceIdx];
        if (s) {
          lastSpokenIdx = activeSentenceIdx;
          speakZh(s.zh);
        }
      }
    }
  }

  function updatePlayUI() {
    const btn = document.getElementById('playPauseBtn');
    const stage = document.getElementById('videoStage');
    btn.textContent = isPlaying ? '❚❚ 일시정지' : '▶ 재생';
    stage.classList.toggle('is-playing', isPlaying);
  }

  // --- Rendering ---
  function renderAll() {
    renderHeaderCounts();
    renderChapterShelf();
    renderToggles();

    document.getElementById('studioView').hidden = viewMode !== 'studio';
    document.getElementById('notebookView').hidden = viewMode !== 'notebook';
    document.getElementById('navStudioBtn').classList.toggle('active', viewMode === 'studio');
    document.getElementById('navNotebookBtn').classList.toggle('active', viewMode === 'notebook');

    if (viewMode === 'studio') {
      renderSpotlight();
      renderScriptList();
      renderVocabList();
      updateStageOverlay();
    } else {
      renderNotebook();
    }
  }

  function renderHeaderCounts() {
    document.getElementById('globalMemoCount').textContent = String(state.savedIds.length);
    document.getElementById('chapterTotalCount').textContent = String(state.chapters.length);
  }

  function renderChapterShelf() {
    const shelf = document.getElementById('chapterShelf');
    const savedSet = new Set(state.savedIds);

    const cards = state.chapters.map((ch, idx) => {
      const active = ch.id === state.activeChapterId;
      const vocab = getChapterVocab(ch);
      const savedInCh = vocab.filter(v => savedSet.has(v.id)).length;
      const lvCls = ch.level === '중급' ? 'lv-intermediate' : 'lv-beginner';
      const thumbSrc = ch.thumbnail || 'assets/mrt.jpg';
      return `
        <div class="chapter-card${active ? ' active' : ''}" data-chapter-id="${D.escapeHtml(ch.id)}" role="button" tabindex="0">
          <img class="chapter-thumb" src="${D.escapeHtml(thumbSrc)}" alt="${D.escapeHtml(ch.title)}" />
          <div class="chapter-info">
            <div class="chapter-meta-row">
              <span class="ch-label">${D.escapeHtml(ch.label || `Ch.${idx + 1}`)}</span>
              <span class="level-pill ${lvCls}">${D.escapeHtml(ch.level || '초급')}</span>
            </div>
            <p class="chapter-title" title="${D.escapeHtml(ch.title)}">${D.escapeHtml(ch.title)}</p>
            <div class="chapter-stats">
              <span>${(ch.sentences || []).length}문장</span>
              <span>단어 ${vocab.length}</span>
              ${savedInCh ? `<span style="color:var(--accent); font-weight:700;">암기 ${savedInCh}</span>` : ''}
            </div>
          </div>
          <div class="ch-actions">
            <button type="button" class="ch-icon-btn" data-rename-ch="${D.escapeHtml(ch.id)}" title="챕터 이름 수정">✎</button>
            <button type="button" class="ch-icon-btn" data-delete-ch="${D.escapeHtml(ch.id)}" title="챕터 삭제">✕</button>
          </div>
        </div>
      `;
    }).join('');

    shelf.innerHTML = cards + `
      <button type="button" id="shelfAddTile" class="chapter-add-tile">
        <span style="font-size:20px; line-height:1;">＋</span>
        <span>새 챕터 추가</span>
      </button>
    `;

    shelf.querySelectorAll('.chapter-card').forEach(el => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('.ch-actions')) return;
        switchChapter(el.dataset.chapterId);
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          switchChapter(el.dataset.chapterId);
        }
      });
    });

    shelf.querySelectorAll('[data-rename-ch]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.renameCh;
        const target = state.chapters.find(c => c.id === id);
        if (!target) return;
        const nextTitle = prompt('새 챕터 이름을 입력하세요:', target.title);
        if (nextTitle && nextTitle.trim()) {
          target.title = nextTitle.trim();
          saveState();
          renderChapterShelf();
          toast('챕터 이름이 변경되었습니다.');
        }
      });
    });

    shelf.querySelectorAll('[data-delete-ch]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.chapters.length <= 1) {
          toast('최소 1개의 챕터는 유지해야 합니다.');
          return;
        }
        const id = btn.dataset.deleteCh;
        const target = state.chapters.find(c => c.id === id);
        if (!target) return;
        if (!confirm(`"${target.title}" 챕터를 삭제할까요?`)) return;
        state.chapters = state.chapters.filter(c => c.id !== id);
        state.savedIds = state.savedIds.filter(sid => !sid.startsWith(`${id}::`));
        state.masteredIds = state.masteredIds.filter(sid => !sid.startsWith(`${id}::`));
        if (state.activeChapterId === id) {
          state.activeChapterId = state.chapters[0].id;
          ytErrorFallback = false;
          stopPlayback();
          currentTime = 0;
          activeSentenceIdx = 0;
          renderVideoStage();
        }
        saveState();
        renderAll();
        toast('챕터가 삭제되었습니다.');
      });
    });

    const addTile = document.getElementById('shelfAddTile');
    if (addTile) addTile.addEventListener('click', () => openImportModal('new'));
  }

  function renderVideoStage() {
    const ch = getActiveChapter();
    const stage = document.getElementById('videoStage');
    destroyYouTube();

    if (!ch) return;

    if (isUsingYouTube(ch)) {
      stage.innerHTML = `<div id="ytMount" class="yt-mount"></div>`;
      ensureYouTubeApi(() => {
        if (!document.getElementById('ytMount')) return;
        ytPlayer = new window.YT.Player('ytMount', {
          videoId: ch.videoId,
          playerVars: {
            rel: 0,
            modestbranding: 1,
            cc_load_policy: 1
          },
          events: {
            onReady: () => {
              ytReady = true;
              const d = ytPlayer.getDuration && ytPlayer.getDuration();
              if (d && d > 0) ch.duration = Math.max(ch.duration || 0, Math.round(d));
              syncActiveSentence(false);
            },
            onStateChange: (ev) => {
              if (ev.data === window.YT.PlayerState.PLAYING) {
                isPlaying = true;
                updatePlayUI();
                if (!ytPollTimer) {
                  ytPollTimer = setInterval(() => {
                    if (!ytPlayer || !ytReady || !ytPlayer.getCurrentTime) return;
                    const t = ytPlayer.getCurrentTime();
                    const curCh = getActiveChapter();
                    const sent = curCh && curCh.sentences[activeSentenceIdx];
                    if (loopSentence && sent && t >= sent.end) {
                      ytPlayer.seekTo(sent.start, true);
                      currentTime = sent.start;
                    } else {
                      currentTime = t;
                    }
                    syncActiveSentence(false);
                  }, 200);
                }
              } else {
                isPlaying = false;
                updatePlayUI();
                if (ytPollTimer) {
                  clearInterval(ytPollTimer);
                  ytPollTimer = null;
                }
              }
            },
            onError: () => {
              ytErrorFallback = true;
              toast('YouTube 임베드 재생이 제한되어 동기화 미리보기로 전환합니다.');
              renderVideoStage();
            }
          }
        });
      });
      return;
    }

    const thumb = ch.thumbnail || 'assets/mrt.jpg';
    const badgeLabel = ch.videoId ? '동기화 오디오 미리보기' : '샘플 미리보기 · 대만 표준어';
    stage.innerHTML = `
      <img class="sim-stage-img" src="${D.escapeHtml(thumb)}" alt="${D.escapeHtml(ch.title)}" />
      <div class="sim-scrim"></div>
      <div class="stage-top-badge">
        <span class="stage-pill"><span class="live-dot"></span> ${D.escapeHtml(ch.label || '')} · ${badgeLabel}</span>
        <span class="stage-pill">${D.escapeHtml(ch.level || '초급')}${ch.tocfl ? ` · ${D.escapeHtml(ch.tocfl)}` : ''}</span>
      </div>
      <button type="button" id="stageClickPlay" class="stage-click-play" aria-label="재생 또는 일시정지">
        <span class="big-play-btn">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;">
            <path d="M8 5v14l11-7z"/>
          </svg>
        </span>
      </button>
      <div class="stage-overlay-sub">
        <div id="overlayZh" class="zh-line zh-font"></div>
        <div id="overlayKo" class="ko-line"></div>
      </div>
    `;
    document.getElementById('stageClickPlay').addEventListener('click', () => {
      if (isPlaying) stopPlayback();
      else startPlayback();
    });
    updateStageOverlay();
    updatePlayUI();
  }

  function updateStageOverlay() {
    const ch = getActiveChapter();
    const zhEl = document.getElementById('overlayZh');
    const koEl = document.getElementById('overlayKo');
    if (!ch || !zhEl || !koEl) return;
    const sent = ch.sentences[activeSentenceIdx];
    if (!sent) return;
    zhEl.innerHTML = D.renderSentenceHTML(sent.zh, state.prefs, false);
    koEl.textContent = state.prefs.showKo ? (sent.ko || '') : '';
  }

  function renderSpotlight() {
    const ch = getActiveChapter();
    if (!ch) return;
    const sent = ch.sentences[activeSentenceIdx];
    if (!sent) {
      document.getElementById('spotlightZh').textContent = '아직 스크립트가 없습니다.';
      document.getElementById('spotlightKo').textContent = '';
      document.getElementById('spotlightTip').hidden = true;
      return;
    }

    document.getElementById('spotlightTag').textContent =
      `● 현재 문장 · ${D.formatTime(sent.start)}${sent.speaker ? ` · ${sent.speaker}` : ''}`;
    const zhBox = document.getElementById('spotlightZh');
    zhBox.innerHTML = D.renderSentenceHTML(sent.zh, state.prefs, true);
    bindWordPopovers(zhBox);

    document.getElementById('spotlightKo').textContent = state.prefs.showKo ? (sent.ko || '') : '';
    const tipEl = document.getElementById('spotlightTip');
    if (sent.tip) {
      tipEl.textContent = `TIP · ${sent.tip}`;
      tipEl.hidden = false;
    } else {
      tipEl.hidden = true;
    }
  }

  function renderToggles() {
    document.getElementById('togglePinyinBtn').classList.toggle('on', state.prefs.showPinyin);
    document.getElementById('toggleToneColorBtn').classList.toggle('on', state.prefs.toneColors);
    document.getElementById('toggleZhuyinBtn').classList.toggle('on', state.prefs.showZhuyin);
    document.getElementById('toggleKoBtn').classList.toggle('on', state.prefs.showKo);
    document.getElementById('ttsToggleBtn').classList.toggle('active', state.prefs.ttsEnabled);
    document.getElementById('loopSentBtn').classList.toggle('active', loopSentence);
    document.getElementById('speedSelect').value = String(state.prefs.playbackRate || 1);
  }

  function renderScriptList() {
    const ch = getActiveChapter();
    const list = document.getElementById('scriptList');
    const sentences = (ch && ch.sentences) || [];
    document.getElementById('scriptCount').textContent = String(sentences.length);

    if (!sentences.length) {
      list.innerHTML = `
        <div class="empty-state">
          <p>스크립트 문장이 없습니다.</p>
          <button type="button" class="btn btn-primary btn-sm" id="emptyPasteBtn">스크립트 붙여넣기</button>
        </div>
      `;
      const b = document.getElementById('emptyPasteBtn');
      if (b) b.addEventListener('click', () => openImportModal('edit'));
      return;
    }

    list.innerHTML = sentences.map((sent, idx) => `
      <div class="sentence-row${idx === activeSentenceIdx ? ' active' : ''}" data-idx="${idx}">
        <span class="time-jump mono-time">${D.formatTime(sent.start)}</span>
        <div>
          ${sent.speaker ? `<div class="sentence-speaker">${D.escapeHtml(sent.speaker)}</div>` : ''}
          <div class="sentence-zh zh-font">${D.renderSentenceHTML(sent.zh, state.prefs, true)}</div>
          ${state.prefs.showKo && sent.ko ? `<div class="sentence-ko">${D.escapeHtml(sent.ko)}</div>` : ''}
          ${sent.tip ? `<div class="sentence-tip-badge">💡 ${D.escapeHtml(sent.tip)}</div>` : ''}
        </div>
        <button type="button" class="row-speak-btn" data-speak-idx="${idx}" title="문장 발음 듣기" aria-label="문장 발음 듣기">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
            <path d="M15.5 8.5a5 5 0 0 1 0 7"/>
            <path d="M19 5a10 10 0 0 1 0 14"/>
          </svg>
        </button>
      </div>
    `).join('');

    list.querySelectorAll('.sentence-row').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.word-token') || e.target.closest('.row-speak-btn')) return;
        const idx = Number(row.dataset.idx);
        const target = sentences[idx];
        if (target) seekTo(target.start, true);
      });
    });

    list.querySelectorAll('[data-speak-idx]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const s = sentences[Number(btn.dataset.speakIdx)];
        if (s) speakZh(s.zh);
      });
    });

    bindWordPopovers(list);
  }

  function getFilteredVocab() {
    const ch = getActiveChapter();
    const all = getChapterVocab(ch);
    const savedSet = new Set(state.savedIds);
    const q = vocabSearch.trim().toLowerCase();

    return all.filter(item => {
      if (vocabFilter === '초급' && item.level !== '초급') return false;
      if (vocabFilter === '중급' && item.level !== '중급') return false;
      if (vocabFilter === 'tw' && !item.twNote) return false;
      if (vocabFilter === 'saved' && !savedSet.has(item.id)) return false;
      if (q) {
        const hay = `${item.word} ${item.pinyin} ${item.meaning} ${item.twNote}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderVocabList() {
    const ch = getActiveChapter();
    const all = getChapterVocab(ch);
    document.getElementById('vocabCount').textContent = String(all.length);

    const savedSet = new Set(state.savedIds);
    const filtered = getFilteredVocab();
    const box = document.getElementById('vocabList');

    if (!filtered.length) {
      box.innerHTML = `<div class="empty-state"><p>조건에 맞는 단어가 없습니다.</p></div>`;
      return;
    }

    box.innerHTML = filtered.map(item => {
      const isSaved = savedSet.has(item.id);
      const lvCls = item.level === '중급' ? 'lv-intermediate' : 'lv-beginner';
      const pyArr = item.pinyin.split(/\s+/);
      const zyArr = item.zhuyin ? item.zhuyin.split(/\s+/) : [];
      const exHtml = item.example && item.example.zh
        ? D.renderSentenceHTML(item.example.zh, { showPinyin: state.prefs.showPinyin, toneColors: state.prefs.toneColors, showZhuyin: false }, false)
        : '';

      return `
        <article class="vocab-card${isSaved ? ' saved' : ''}">
          <div class="vocab-card-top">
            <div>
              <div class="vocab-headword">
                <span class="vocab-zh zh-font">${D.renderRubyWord(item.word, pyArr, zyArr, { showPinyin: true, showZhuyin: state.prefs.showZhuyin, toneColors: state.prefs.toneColors })}</span>
              </div>
              <div class="vocab-meta">
                <span class="level-pill ${lvCls}">${D.escapeHtml(item.level)}</span>
                <span class="meta-chip">${D.escapeHtml(item.pos)}</span>
                <span class="meta-chip">${D.escapeHtml(D.toneLabel(item.tones))}</span>
                ${item.zhuyin && !state.prefs.showZhuyin ? `<span class="meta-chip zh-font">${D.escapeHtml(item.zhuyin)}</span>` : ''}
                ${item.twNote ? `<span class="meta-chip tw">대만 표현</span>` : ''}
              </div>
            </div>
            <button type="button" class="check-memo-btn${isSaved ? ' checked' : ''}" data-toggle-memo="${D.escapeHtml(item.id)}">
              <span>${isSaved ? '✓' : '＋'}</span>
              <span>${isSaved ? '암기장 저장됨' : '암기장 체크'}</span>
            </button>
          </div>

          <div class="vocab-meaning">${D.escapeHtml(item.meaning)}</div>
          ${item.twNote ? `<div class="vocab-tw-note">🇹🇼 ${D.escapeHtml(item.twNote)}</div>` : ''}

          ${item.example && item.example.zh ? `
            <div class="vocab-example">
              <div style="min-width:0;">
                <div class="vocab-ex-zh zh-font">${exHtml}</div>
                <div class="vocab-ex-ko">${D.escapeHtml(item.example.ko || '')}</div>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-speak-text="${D.escapeHtml(item.example.zh)}" title="예문 듣기">🔊</button>
            </div>
          ` : ''}

          <div class="vocab-footer">
            <button type="button" class="btn btn-ghost btn-sm mono-time" data-jump-sent="${item.firstSentenceIndex}">
              ↗ ${D.formatTime(item.firstTime)} 문장 보기
            </button>
            <button type="button" class="btn btn-secondary btn-sm" data-speak-text="${D.escapeHtml(item.word)}">단어 듣기</button>
          </div>
        </article>
      `;
    }).join('');

    box.querySelectorAll('[data-toggle-memo]').forEach(btn => {
      btn.addEventListener('click', () => toggleMemoWord(btn.dataset.toggleMemo));
    });
    box.querySelectorAll('[data-speak-text]').forEach(btn => {
      btn.addEventListener('click', () => speakZh(btn.dataset.speakText));
    });
    box.querySelectorAll('[data-jump-sent]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sIdx = Number(btn.dataset.jumpSent);
        const sent = getActiveChapter().sentences[sIdx];
        switchPanelTab('script');
        if (sent) seekTo(sent.start, true);
      });
    });
  }

  function toggleMemoWord(wordId) {
    const idx = state.savedIds.indexOf(wordId);
    if (idx >= 0) {
      state.savedIds.splice(idx, 1);
      state.masteredIds = state.masteredIds.filter(id => id !== wordId);
      toast('암기장에서 제외했습니다.');
    } else {
      state.savedIds.push(wordId);
      toast('암기장에 추가했습니다.');
    }
    saveState();
    renderHeaderCounts();
    renderChapterShelf();
    if (viewMode === 'studio') renderVocabList();
    else renderNotebook();
  }

  function toggleMastered(wordId) {
    const idx = state.masteredIds.indexOf(wordId);
    if (idx >= 0) state.masteredIds.splice(idx, 1);
    else state.masteredIds.push(wordId);
    saveState();
    renderNotebook();
  }

  // --- Word Quick Popover ---
  function bindWordPopovers(container) {
    container.querySelectorAll('.word-token').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.dataset.word;
        openWordPopover(key, btn);
      });
    });
  }

  function openWordPopover(wordKey, anchorEl) {
    const entry = D.TW_DICT[wordKey];
    const ch = getActiveChapter();
    if (!entry || !ch) return;

    const id = `${ch.id}::${wordKey}`;
    const isSaved = state.savedIds.includes(id);
    const pop = document.getElementById('wordPopover');
    const pyArr = entry.p.split(/\s+/);
    const zyArr = entry.z ? entry.z.split(/\s+/) : [];

    pop.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
        <div>
          <div class="zh-font" style="font-size:24px; font-weight:700; line-height:2.05;">
            ${D.renderRubyWord(wordKey, pyArr, zyArr, { showPinyin: true, showZhuyin: true, toneColors: true })}
          </div>
          <div style="font-size:12px; color:var(--text-muted);">${D.escapeHtml(entry.pos)} · ${D.escapeHtml(entry.lv)} · ${D.escapeHtml(D.toneLabel(pyArr.map(D.detectTone)))}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="popCloseBtn">✕</button>
      </div>
      <div style="font-size:15px; font-weight:700;">${D.escapeHtml(entry.ko)}</div>
      ${entry.tw ? `<div class="vocab-tw-note">${D.escapeHtml(entry.tw)}</div>` : ''}
      ${entry.ex ? `
        <div style="background:var(--surface-soft); padding:8px 10px; border-radius:8px; font-size:12.5px;">
          <div class="zh-font" style="font-weight:600;">${D.escapeHtml(entry.ex.zh)}</div>
          <div style="color:var(--text-muted); margin-top:2px;">${D.escapeHtml(entry.ex.ko)}</div>
        </div>
      ` : ''}
      <div style="display:flex; gap:6px; margin-top:2px;">
        <button type="button" class="btn btn-secondary btn-sm" id="popSpeakBtn">🔊 듣기</button>
        <button type="button" class="btn ${isSaved ? 'btn-accent-soft' : 'btn-primary'} btn-sm" style="flex:1;" id="popSaveBtn">
          ${isSaved ? '✓ 암기장 저장됨' : '＋ 암기장에 체크'}
        </button>
      </div>
    `;

    pop.hidden = false;
    const rect = anchorEl.getBoundingClientRect();
    const popW = Math.min(320, window.innerWidth - 24);
    let left = rect.left;
    if (left + popW > window.innerWidth - 12) left = window.innerWidth - popW - 12;
    left = Math.max(12, left);
    let top = rect.bottom + 8;
    if (top + 240 > window.innerHeight) top = Math.max(12, rect.top - 250);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    document.getElementById('popCloseBtn').addEventListener('click', closeWordPopover);
    document.getElementById('popSpeakBtn').addEventListener('click', () => speakZh(wordKey));
    document.getElementById('popSaveBtn').addEventListener('click', () => {
      toggleMemoWord(id);
      openWordPopover(wordKey, anchorEl);
    });
  }

  function closeWordPopover() {
    document.getElementById('wordPopover').hidden = true;
  }

  // --- Notebook (암기장) View ---
  function renderNotebook() {
    const allSaved = getAllSavedEntries();
    const masteredCount = allSaved.filter(x => x.mastered).length;
    const learningCount = allSaved.length - masteredCount;
    const pct = allSaved.length ? Math.round((masteredCount / allSaved.length) * 100) : 0;

    document.getElementById('statTotalMemo').textContent = String(allSaved.length);
    document.getElementById('statLearningMemo').textContent = String(learningCount);
    document.getElementById('statMasteredMemo').textContent = String(masteredCount);
    document.getElementById('memoProgressFill').style.width = `${pct}%`;

    // Populate chapter filter dropdown
    const chSel = document.getElementById('memoChapterFilter');
    chSel.innerHTML = `<option value="all">전체 챕터 (${state.chapters.length})</option>` +
      state.chapters.map(c => `<option value="${D.escapeHtml(c.id)}">${D.escapeHtml(c.label)} · ${D.escapeHtml(c.title)}</option>`).join('');
    chSel.value = memoFilterChapter;

    const q = memoSearch.trim().toLowerCase();
    const filtered = allSaved.filter(item => {
      if (memoFilterChapter !== 'all' && item.chapterId !== memoFilterChapter) return false;
      if (memoFilterLevel !== 'all' && item.level !== memoFilterLevel) return false;
      if (memoFilterStatus === 'learning' && item.mastered) return false;
      if (memoFilterStatus === 'mastered' && !item.mastered) return false;
      if (q) {
        const hay = `${item.word} ${item.pinyin} ${item.meaning} ${item.chapterTitle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    document.getElementById('memoListModeBtn').classList.toggle('active', memoMode === 'list');
    document.getElementById('memoFlashModeBtn').classList.toggle('active', memoMode === 'flash');
    document.getElementById('memoListContainer').hidden = memoMode !== 'list';
    document.getElementById('memoFlashContainer').hidden = memoMode !== 'flash';

    if (memoMode === 'list') renderMemoList(filtered);
    else renderFlashcards(filtered);
  }

  function renderMemoList(items) {
    const box = document.getElementById('memoListContainer');
    if (!items.length) {
      box.innerHTML = `
        <div class="empty-state" style="grid-column:1/-1; background:var(--surface); border:1px dashed var(--border-strong); border-radius:14px;">
          <p style="font-weight:700; margin:0;">조건에 해당하는 암기 단어가 없습니다.</p>
          <p style="font-size:13px; margin:0;">학습 스튜디오의 단어장 탭에서 외우고 싶은 단어를 체크하면 이곳에 모여요.</p>
          <button type="button" class="btn btn-primary btn-sm" id="goStudioFromMemoBtn">학습 스튜디오로 이동</button>
        </div>
      `;
      const b = document.getElementById('goStudioFromMemoBtn');
      if (b) b.addEventListener('click', () => { viewMode = 'studio'; switchPanelTab('vocab'); renderAll(); });
      return;
    }

    box.innerHTML = items.map(item => {
      const pyArr = item.pinyin.split(/\s+/);
      const zyArr = item.zhuyin ? item.zhuyin.split(/\s+/) : [];
      const lvCls = item.level === '중급' ? 'lv-intermediate' : 'lv-beginner';
      return `
        <article class="memo-card${item.mastered ? ' mastered' : ''}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
            <button type="button" class="source-ch-pill" data-jump-chapter="${D.escapeHtml(item.chapterId)}" data-jump-sent="${item.firstSentenceIndex}">
              ${D.escapeHtml(item.chapterLabel)} · ${D.escapeHtml(item.chapterTitle)}
            </button>
            <span class="level-pill ${lvCls}">${D.escapeHtml(item.level)}</span>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div class="vocab-zh zh-font">${D.renderRubyWord(item.word, pyArr, zyArr, { showPinyin: true, showZhuyin: state.prefs.showZhuyin, toneColors: state.prefs.toneColors })}</div>
            <button type="button" class="btn btn-ghost btn-sm" data-speak-text="${D.escapeHtml(item.word)}">🔊</button>
          </div>
          <div class="vocab-meaning">${D.escapeHtml(item.meaning)}</div>
          ${item.twNote ? `<div class="vocab-tw-note">🇹🇼 ${D.escapeHtml(item.twNote)}</div>` : ''}
          ${item.example && item.example.zh ? `
            <div style="background:var(--surface-soft); padding:8px 10px; border-radius:8px; font-size:13px;">
              <div class="zh-font" style="line-height:2.1;">${D.renderSentenceHTML(item.example.zh, { showPinyin: true, toneColors: state.prefs.toneColors }, false)}</div>
              <div style="color:var(--text-muted); font-size:12px;">${D.escapeHtml(item.example.ko || '')}</div>
            </div>
          ` : ''}
          <div style="display:flex; gap:6px; margin-top:auto; padding-top:4px;">
            <button type="button" class="btn ${item.mastered ? 'btn-primary' : 'btn-secondary'} btn-sm" style="flex:1;" data-master-id="${D.escapeHtml(item.id)}">
              ${item.mastered ? '✓ 외움 완료' : '외웠어요 체크'}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" data-remove-memo="${D.escapeHtml(item.id)}" title="암기장에서 제거">삭제</button>
          </div>
        </article>
      `;
    }).join('');

    box.querySelectorAll('[data-master-id]').forEach(b => {
      b.addEventListener('click', () => toggleMastered(b.dataset.masterId));
    });
    box.querySelectorAll('[data-remove-memo]').forEach(b => {
      b.addEventListener('click', () => toggleMemoWord(b.dataset.removeMemo));
    });
    box.querySelectorAll('[data-speak-text]').forEach(b => {
      b.addEventListener('click', () => speakZh(b.dataset.speakText));
    });
    box.querySelectorAll('[data-jump-chapter]').forEach(b => {
      b.addEventListener('click', () => {
        const chId = b.dataset.jumpChapter;
        const sIdx = Number(b.dataset.jumpSent);
        viewMode = 'studio';
        switchChapter(chId);
        switchPanelTab('script');
        const target = getActiveChapter().sentences[sIdx];
        if (target) seekTo(target.start, false);
      });
    });
  }

  function renderFlashcards(items) {
    const box = document.getElementById('memoFlashContainer');
    if (!items.length) {
      box.innerHTML = `<div class="empty-state"><p>플래시카드로 학습할 단어가 없습니다.</p></div>`;
      return;
    }

    if (flashOrder.length !== items.length || flashOrder.some(id => !items.find(it => it.id === id))) {
      flashOrder = items.map(it => it.id);
      flashIndex = 0;
      flashFlipped = false;
    }
    flashIndex = Math.max(0, Math.min(flashOrder.length - 1, flashIndex));
    const current = items.find(it => it.id === flashOrder[flashIndex]) || items[0];
    const pyArr = current.pinyin.split(/\s+/);
    const zyArr = current.zhuyin ? current.zhuyin.split(/\s+/) : [];

    box.innerHTML = `
      <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap; justify-content:center;">
        <span class="flashcard-counter mono-time">${flashIndex + 1} / ${flashOrder.length}</span>
        <button type="button" class="toggle-chip${flashShowFrontPinyin ? ' on' : ''}" id="flashPinyinBtn">앞면 병음 보기</button>
        <button type="button" class="btn btn-secondary btn-sm" id="flashShuffleBtn">섞기</button>
      </div>

      <div class="flashcard-3d">
        <div id="flashCardInner" class="flashcard-inner${flashFlipped ? ' flipped' : ''}" role="button" tabindex="0" aria-label="카드 뒤집기">
          <div class="flash-face">
            <span class="source-ch-pill">${D.escapeHtml(current.chapterLabel)} · ${D.escapeHtml(current.level)}</span>
            <div class="flash-hanzi zh-font">
              ${D.renderRubyWord(current.word, pyArr, zyArr, { showPinyin: flashShowFrontPinyin, showZhuyin: false, toneColors: state.prefs.toneColors })}
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="flashSpeakFrontBtn">🔊 발음 듣기</button>
            <span style="font-size:12px; color:var(--text-subtle);">카드를 클릭하거나 Space 키로 뜻 확인</span>
          </div>

          <div class="flash-face flash-back">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span class="source-ch-pill">${D.escapeHtml(current.chapterLabel)} · ${D.escapeHtml(current.chapterTitle)}</span>
              <span class="meta-chip">${D.escapeHtml(D.toneLabel(current.tones))}</span>
            </div>
            <div>
              <div class="zh-font" style="font-size:28px; font-weight:700; line-height:2.05;">
                ${D.renderRubyWord(current.word, pyArr, zyArr, { showPinyin: true, showZhuyin: true, toneColors: true })}
              </div>
              <div style="font-size:20px; font-weight:800; color:var(--primary); margin-top:4px;">${D.escapeHtml(current.meaning)}</div>
              ${current.twNote ? `<div class="vocab-tw-note" style="margin-top:8px;">${D.escapeHtml(current.twNote)}</div>` : ''}
            </div>
            ${current.example && current.example.zh ? `
              <div style="background:var(--surface-soft); padding:10px 12px; border-radius:10px;">
                <div class="zh-font" style="font-size:15px; line-height:2.2;">${D.renderSentenceHTML(current.example.zh, { showPinyin: true, toneColors: true }, false)}</div>
                <div style="font-size:12.5px; color:var(--text-muted);">${D.escapeHtml(current.example.ko || '')}</div>
              </div>
            ` : ''}
          </div>
        </div>
      </div>

      <div class="flash-actions">
        <button type="button" class="btn btn-secondary" id="flashPrevBtn">← 이전</button>
        <button type="button" class="btn btn-accent-soft" id="flashAgainBtn">다시 보기</button>
        <button type="button" class="btn btn-primary" id="flashMasterBtn">
          ${current.mastered ? '✓ 외움 완료됨' : '외웠어요!'}
        </button>
        <button type="button" class="btn btn-secondary" id="flashNextBtn">다음 →</button>
      </div>
    `;

    const flipCard = () => {
      flashFlipped = !flashFlipped;
      document.getElementById('flashCardInner').classList.toggle('flipped', flashFlipped);
    };

    document.getElementById('flashCardInner').addEventListener('click', (e) => {
      if (e.target.closest('#flashSpeakFrontBtn')) return;
      flipCard();
    });
    document.getElementById('flashSpeakFrontBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      speakZh(current.word);
    });
    document.getElementById('flashPinyinBtn').addEventListener('click', () => {
      flashShowFrontPinyin = !flashShowFrontPinyin;
      renderFlashcards(items);
    });
    document.getElementById('flashShuffleBtn').addEventListener('click', () => {
      for (let i = flashOrder.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [flashOrder[i], flashOrder[j]] = [flashOrder[j], flashOrder[i]];
      }
      flashIndex = 0;
      flashFlipped = false;
      renderFlashcards(items);
      toast('카드를 무작위로 섞었습니다.');
    });
    document.getElementById('flashPrevBtn').addEventListener('click', () => {
      flashIndex = (flashIndex - 1 + flashOrder.length) % flashOrder.length;
      flashFlipped = false;
      renderFlashcards(items);
    });
    document.getElementById('flashNextBtn').addEventListener('click', () => {
      flashIndex = (flashIndex + 1) % flashOrder.length;
      flashFlipped = false;
      renderFlashcards(items);
    });
    document.getElementById('flashAgainBtn').addEventListener('click', () => {
      state.masteredIds = state.masteredIds.filter(id => id !== current.id);
      saveState();
      flashIndex = (flashIndex + 1) % flashOrder.length;
      flashFlipped = false;
      renderNotebook();
    });
    document.getElementById('flashMasterBtn').addEventListener('click', () => {
      if (!state.masteredIds.includes(current.id)) state.masteredIds.push(current.id);
      saveState();
      flashIndex = (flashIndex + 1) % flashOrder.length;
      flashFlipped = false;
      renderNotebook();
    });
  }

  // --- Navigation Helpers ---
  function switchChapter(chapterId) {
    if (state.activeChapterId === chapterId && viewMode === 'studio') return;
    stopPlayback();
    state.activeChapterId = chapterId;
    ytErrorFallback = false;
    currentTime = 0;
    activeSentenceIdx = 0;
    closeWordPopover();
    saveState();
    renderVideoStage();
    renderAll();
  }

  function switchPanelTab(tab) {
    panelTab = tab;
    document.getElementById('tabScriptBtn').classList.toggle('active', tab === 'script');
    document.getElementById('tabVocabBtn').classList.toggle('active', tab === 'vocab');
    document.getElementById('tabScriptBtn').setAttribute('aria-selected', String(tab === 'script'));
    document.getElementById('tabVocabBtn').setAttribute('aria-selected', String(tab === 'vocab'));
    document.getElementById('scriptTabPane').hidden = tab !== 'script';
    document.getElementById('vocabTabPane').hidden = tab !== 'vocab';
  }

  // --- Import / Extract Modal ---
  function openImportModal(mode, prefill) {
    modalMode = mode || 'new';
    const note = document.getElementById('modalStatusNote');
    const titleEl = document.getElementById('modalTitleInput');
    const urlEl = document.getElementById('modalUrlInput');
    const lvEl = document.getElementById('modalLevelSelect');
    const textEl = document.getElementById('modalScriptInput');
    const heading = document.getElementById('importModalTitle');

    note.hidden = true;
    note.className = 'status-note';

    if (modalMode === 'edit') {
      const ch = getActiveChapter();
      heading.textContent = `스크립트 편집 — ${ch.title}`;
      titleEl.value = ch.title;
      urlEl.value = ch.url || '';
      lvEl.value = ch.level || '초급';
      textEl.value = (ch.sentences || []).map(s => `${D.formatTime(s.start)} ${s.zh}${s.ko ? ` | ${s.ko}` : ''}`).join('\n');
    } else {
      heading.textContent = '새 챕터 스크립트 가져오기';
      titleEl.value = (prefill && prefill.title) || '';
      urlEl.value = (prefill && prefill.url) || '';
      lvEl.value = (prefill && prefill.level) || '초급';
      textEl.value = '';
      if (prefill && prefill.note) {
        note.textContent = prefill.note;
        note.className = prefill.warn ? 'status-note warn' : 'status-note';
        note.hidden = false;
      }
    }

    updateModalPreview();
    document.getElementById('importModal').hidden = false;
  }

  function closeImportModal() {
    document.getElementById('importModal').hidden = true;
  }

  function updateModalPreview() {
    const parsed = D.parseRawScript(document.getElementById('modalScriptInput').value);
    const vocab = D.extractVocabFromSentences(parsed, 'preview');
    document.getElementById('modalPreviewInfo').textContent = parsed.length
      ? `미리보기: 문장 ${parsed.length}개 · 자동 사전 매칭 단어 ${vocab.length}개 (병음·성조·주음 자동 표시)`
      : '자막(SRT/VTT)이나 중국어 문장을 붙여넣으면 한자 위에 병음과 성조가 자동으로 표시됩니다.';
  }

  async function handleYouTubeSubmit(e) {
    e.preventDefault();
    const url = document.getElementById('ytUrlInput').value.trim();
    const level = document.getElementById('ytLevelSelect').value;
    if (!url) {
      openImportModal('new', { level, note: 'YouTube 링크 없이도 스크립트만 붙여넣어 새 챕터를 만들 수 있어요.' });
      return;
    }

    const videoId = D.extractVideoId(url);
    if (!videoId) {
      toast('올바른 YouTube 링크를 입력해 주세요.');
      return;
    }

    const btn = document.getElementById('addChapterBtn');
    const origLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '추출 중...';

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 9000);
      const resp = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, level }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (resp.ok) {
        const data = await resp.json();
        if (data.ok && Array.isArray(data.sentences) && data.sentences.length > 0) {
          const nextNum = state.chapters.length + 1;
          const newCh = {
            id: `ch-${Date.now()}`,
            label: `Ch.${nextNum}`,
            title: data.title || `YouTube 챕터 ${nextNum}`,
            subtitle: data.author || '',
            level: level,
            tocfl: level === '중급' ? 'B1' : 'A1–A2',
            videoId: data.videoId,
            url: data.url,
            sourceType: 'youtube',
            thumbnail: data.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            duration: data.sentences[data.sentences.length - 1].end + 2,
            createdAt: Date.now(),
            sentences: data.sentences
          };
          state.chapters.push(newCh);
          document.getElementById('ytUrlInput').value = '';
          saveState();
          switchChapter(newCh.id);
          toast(`${data.sentences.length}개 문장을 자동으로 가져왔습니다!`);
          return;
        }
        // Backend reachable but no captions found
        openImportModal('new', {
          url: `https://www.youtube.com/watch?v=${videoId}`,
          title: data.title || '',
          level,
          warn: true,
          note: data.message || '자동 자막 추출에 실패했습니다. 아래에 스크립트나 SRT를 붙여넣어 주세요.'
        });
        return;
      }
      throw new Error('Backend unavailable');
    } catch (_) {
      openImportModal('new', {
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: '',
        level,
        warn: true,
        note: '정적 실행 모드에서는 YouTube 자막 자동 스크래핑이 제한됩니다. 스크립트/SRT를 붙여넣으면 YouTube 미리보기 영상과 자동 병음·단어장이 바로 연결됩니다. (자동 추출은 python3 server.py 실행 시 활성화)'
      });
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  function handleSaveModal() {
    const title = document.getElementById('modalTitleInput').value.trim();
    const url = document.getElementById('modalUrlInput').value.trim();
    const level = document.getElementById('modalLevelSelect').value;
    const raw = document.getElementById('modalScriptInput').value;
    const sentences = D.parseRawScript(raw);

    if (!sentences.length) {
      toast('최소 1개 이상의 스크립트 문장을 입력해 주세요.');
      return;
    }

    const videoId = url ? D.extractVideoId(url) : null;

    if (modalMode === 'edit') {
      const ch = getActiveChapter();
      ch.title = title || ch.title;
      ch.level = level;
      ch.url = url;
      ch.videoId = videoId;
      ch.sentences = sentences;
      ch.duration = sentences[sentences.length - 1].end + 2;
      if (videoId && ch.sourceType === 'sample') {
        ch.thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        ch.sourceType = 'youtube';
      }
      ytErrorFallback = false;
      activeSentenceIdx = 0;
      currentTime = 0;
      saveState();
      closeImportModal();
      renderVideoStage();
      renderAll();
      toast('스크립트가 업데이트되었습니다.');
    } else {
      const nextNum = state.chapters.length + 1;
      const newCh = {
        id: `ch-${Date.now()}`,
        label: `Ch.${nextNum}`,
        title: title || `새 챕터 ${nextNum}`,
        subtitle: '',
        level,
        tocfl: level === '중급' ? 'B1' : 'A1–A2',
        videoId,
        url,
        sourceType: videoId ? 'youtube' : 'custom',
        thumbnail: videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : 'assets/boba.jpg',
        duration: sentences[sentences.length - 1].end + 2,
        createdAt: Date.now(),
        sentences
      };
      state.chapters.push(newCh);
      document.getElementById('ytUrlInput').value = '';
      saveState();
      closeImportModal();
      viewMode = 'studio';
      switchChapter(newCh.id);
      toast(`"${newCh.title}" 챕터가 추가되었습니다!`);
    }
  }

  function exportNotebookCsv() {
    const rows = getAllSavedEntries();
    if (!rows.length) {
      toast('내보낼 암기 단어가 없습니다.');
      return;
    }
    const header = ['챕터', '레벨', '단어(繁體)', '병음', '주음부호', '성조', '뜻', '예문', '예문 해석', '대만 표현 팁', '외움 여부'];
    const esc = v => `"${String(v || '').replace(/"/g, '""')}"`;
    const lines = [header.map(esc).join(',')].concat(
      rows.map(r => [
        r.chapterLabel,
        r.level,
        r.word,
        r.pinyin,
        r.zhuyin,
        D.toneLabel(r.tones),
        r.meaning,
        (r.example && r.example.zh) || '',
        (r.example && r.example.ko) || '',
        r.twNote || '',
        r.mastered ? '완료' : '학습중'
      ].map(esc).join(','))
    );
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'taiwan_mandarin_notebook.csv';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('CSV 파일을 다운로드했습니다.');
  }

  // --- Event Wiring ---
  function bindEvents() {
    document.getElementById('ytForm').addEventListener('submit', handleYouTubeSubmit);
    document.getElementById('navStudioBtn').addEventListener('click', () => {
      viewMode = 'studio';
      closeWordPopover();
      renderAll();
    });
    document.getElementById('navNotebookBtn').addEventListener('click', () => {
      stopPlayback();
      closeWordPopover();
      viewMode = 'notebook';
      renderAll();
    });

    document.getElementById('openPasteModalBtn').addEventListener('click', () => openImportModal('new'));
    document.getElementById('editScriptBtn').addEventListener('click', () => openImportModal('edit'));
    document.getElementById('closeModalBtn').addEventListener('click', closeImportModal);
    document.getElementById('cancelModalBtn').addEventListener('click', closeImportModal);
    document.getElementById('saveModalBtn').addEventListener('click', handleSaveModal);
    document.getElementById('modalScriptInput').addEventListener('input', updateModalPreview);
    document.getElementById('importModal').addEventListener('click', (e) => {
      if (e.target.id === 'importModal') closeImportModal();
    });

    // Transport
    document.getElementById('playPauseBtn').addEventListener('click', () => {
      if (isPlaying) stopPlayback();
      else startPlayback();
    });
    document.getElementById('prevSentBtn').addEventListener('click', () => {
      const ch = getActiveChapter();
      const idx = Math.max(0, activeSentenceIdx - 1);
      if (ch.sentences[idx]) seekTo(ch.sentences[idx].start, isPlaying);
    });
    document.getElementById('nextSentBtn').addEventListener('click', () => {
      const ch = getActiveChapter();
      const idx = Math.min(ch.sentences.length - 1, activeSentenceIdx + 1);
      if (ch.sentences[idx]) seekTo(ch.sentences[idx].start, isPlaying);
    });
    document.getElementById('loopSentBtn').addEventListener('click', () => {
      loopSentence = !loopSentence;
      renderToggles();
      toast(loopSentence ? '현재 문장 반복을 켰습니다.' : '문장 반복을 껐습니다.');
    });
    document.getElementById('ttsToggleBtn').addEventListener('click', () => {
      state.prefs.ttsEnabled = !state.prefs.ttsEnabled;
      if (!state.prefs.ttsEnabled) stopSpeech();
      saveState();
      renderToggles();
    });
    document.getElementById('speedSelect').addEventListener('change', (e) => {
      state.prefs.playbackRate = Number(e.target.value) || 1.0;
      if (ytPlayer && ytReady && ytPlayer.setPlaybackRate) {
        try { ytPlayer.setPlaybackRate(state.prefs.playbackRate); } catch (_) { /* ignore */ }
      }
      saveState();
    });
    document.getElementById('seekSlider').addEventListener('input', (e) => {
      seekTo(Number(e.target.value), false);
    });
    document.getElementById('spotlightSpeakBtn').addEventListener('click', () => {
      const s = getActiveChapter().sentences[activeSentenceIdx];
      if (s) speakZh(s.zh);
    });

    // Display Toggles
    const togglePref = (key) => {
      state.prefs[key] = !state.prefs[key];
      saveState();
      renderToggles();
      renderSpotlight();
      renderScriptList();
      renderVocabList();
      updateStageOverlay();
    };
    document.getElementById('togglePinyinBtn').addEventListener('click', () => togglePref('showPinyin'));
    document.getElementById('toggleToneColorBtn').addEventListener('click', () => togglePref('toneColors'));
    document.getElementById('toggleZhuyinBtn').addEventListener('click', () => togglePref('showZhuyin'));
    document.getElementById('toggleKoBtn').addEventListener('click', () => togglePref('showKo'));

    // Study panel tabs
    document.getElementById('tabScriptBtn').addEventListener('click', () => switchPanelTab('script'));
    document.getElementById('tabVocabBtn').addEventListener('click', () => switchPanelTab('vocab'));

    // Vocab filters
    document.getElementById('vocabSearchInput').addEventListener('input', (e) => {
      vocabSearch = e.target.value;
      renderVocabList();
    });
    document.querySelectorAll('#vocabFilterPills .filter-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('#vocabFilterPills .filter-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        vocabFilter = pill.dataset.filter;
        renderVocabList();
      });
    });
    document.getElementById('checkAllVocabBtn').addEventListener('click', () => {
      const visible = getFilteredVocab();
      const allSaved = visible.every(v => state.savedIds.includes(v.id));
      if (allSaved) {
        const rm = new Set(visible.map(v => v.id));
        state.savedIds = state.savedIds.filter(id => !rm.has(id));
        toast('표시된 단어를 암기장에서 해제했습니다.');
      } else {
        visible.forEach(v => {
          if (!state.savedIds.includes(v.id)) state.savedIds.push(v.id);
        });
        toast(`표시된 단어 ${visible.length}개를 암기장에 추가했습니다.`);
      }
      saveState();
      renderHeaderCounts();
      renderChapterShelf();
      renderVocabList();
    });

    // Notebook controls
    document.getElementById('memoChapterFilter').addEventListener('change', (e) => {
      memoFilterChapter = e.target.value;
      renderNotebook();
    });
    document.getElementById('memoLevelFilter').addEventListener('change', (e) => {
      memoFilterLevel = e.target.value;
      renderNotebook();
    });
    document.getElementById('memoStatusFilter').addEventListener('change', (e) => {
      memoFilterStatus = e.target.value;
      renderNotebook();
    });
    document.getElementById('memoSearchInput').addEventListener('input', (e) => {
      memoSearch = e.target.value;
      renderNotebook();
    });
    document.getElementById('memoListModeBtn').addEventListener('click', () => {
      memoMode = 'list';
      renderNotebook();
    });
    document.getElementById('memoFlashModeBtn').addEventListener('click', () => {
      memoMode = 'flash';
      flashFlipped = false;
      renderNotebook();
    });
    document.getElementById('exportCsvBtn').addEventListener('click', exportNotebookCsv);

    // Close popover when clicking outside
    document.addEventListener('click', (e) => {
      const pop = document.getElementById('wordPopover');
      if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('.word-token')) {
        closeWordPopover();
      }
    });

    // Keyboard shortcuts for flashcard view
    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea, select')) return;
      if (viewMode === 'notebook' && memoMode === 'flash') {
        if (e.code === 'Space') {
          e.preventDefault();
          const card = document.getElementById('flashCardInner');
          if (card) card.click();
        } else if (e.key === 'ArrowRight') {
          const n = document.getElementById('flashNextBtn');
          if (n) n.click();
        } else if (e.key === 'ArrowLeft') {
          const p = document.getElementById('flashPrevBtn');
          if (p) p.click();
        }
      } else if (e.key === 'Escape') {
        closeWordPopover();
        closeImportModal();
      }
    });
  }

  // --- Boot ---
  bindEvents();
  renderVideoStage();
  renderAll();
  syncActiveSentence(false);
})();
